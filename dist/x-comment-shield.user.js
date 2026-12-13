// ==UserScript==
// @name         X Comment Shield - 智能评论净化与事实核查
// @namespace    https://github.com/x-comment-shield
// @version      1.3.0
// @author       monkey
// @description  基于 Gemini Decision 1 与多级漏斗的 X(Twitter) 评论毛玻璃屏蔽与联网多模态事实核查工具
// @match        https://x.com/*
// @match        https://twitter.com/*
// @connect      generativelanguage.googleapis.com
// @connect      pbs.twimg.com
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// @connect      gist.githubusercontent.com
// @connect      openrouter.ai
// @connect      api.typesafe.ai
// @connect      *
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const MAX_CAPTURED_TWEETS = 5e3;
  const MAX_AST_DEPTH = 64;
  const X_API_URL_PATTERN = /\/i\/api\/(graphql|2)\//;
  const tweetStore = /* @__PURE__ */ new Map();
  const captureListeners = /* @__PURE__ */ new Set();
  const hookedWindows = /* @__PURE__ */ new WeakSet();
  function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
  function asNonEmptyString(value) {
    if (typeof value === "string") {
      return value.length > 0 ? value : void 0;
    }
    return void 0;
  }
  function asNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : void 0;
  }
  function stripLeadingAt(handle) {
    return handle.trim().replace(/^@+/, "");
  }
  function decodeHtmlEntities(text) {
    if (!text.includes("&")) return text;
    return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  }
  function getTargetWindow() {
    try {
      if (typeof unsafeWindow !== "undefined" && unsafeWindow) {
        return unsafeWindow;
      }
    } catch {
    }
    return window;
  }
  function mergeAuthors(existing, incoming) {
    const incomingHasNumericId = Boolean(incoming.userId && !incoming.userId.startsWith("@"));
    const existingHasNumericId = Boolean(existing.userId && !existing.userId.startsWith("@"));
    let userId = incoming.userId || existing.userId;
    if (incomingHasNumericId) {
      userId = incoming.userId;
    } else if (existingHasNumericId) {
      userId = existing.userId;
    }
    const merged = {
      userId,
      screenName: incoming.screenName || existing.screenName,
      displayName: incoming.displayName || existing.displayName,
      bio: incoming.bio || existing.bio
    };
    const createdAt = incoming.createdAt ?? existing.createdAt;
    if (createdAt !== void 0) merged.createdAt = createdAt;
    const followersCount = incoming.followersCount ?? existing.followersCount;
    if (followersCount !== void 0) merged.followersCount = followersCount;
    const followingCount = incoming.followingCount ?? existing.followingCount;
    if (followingCount !== void 0) merged.followingCount = followingCount;
    const statusesCount = incoming.statusesCount ?? existing.statusesCount;
    if (statusesCount !== void 0) merged.statusesCount = statusesCount;
    const isBlueVerified = incoming.isBlueVerified ?? existing.isBlueVerified;
    if (isBlueVerified !== void 0) merged.isBlueVerified = isBlueVerified;
    const following = incoming.following ?? existing.following;
    if (following !== void 0) merged.following = following;
    const defaultAvatar = incoming.defaultAvatar ?? existing.defaultAvatar;
    if (defaultAvatar !== void 0) merged.defaultAvatar = defaultAvatar;
    return merged;
  }
  function mergeTweets(existing, incoming) {
    const incomingIsAuthoritative = Boolean(
      incoming.author.userId && !incoming.author.userId.startsWith("@")
    );
    const text = incomingIsAuthoritative && incoming.text ? incoming.text : incoming.text.length >= existing.text.length && incoming.text ? incoming.text : existing.text || incoming.text;
    const mediaUrls = incoming.mediaUrls.length > 0 ? Array.from(new Set(incoming.mediaUrls)) : existing.mediaUrls;
    const merged = {
      tweetId: incoming.tweetId,
      text,
      mediaUrls,
      author: mergeAuthors(existing.author, incoming.author)
    };
    const createdAt = incoming.createdAt ?? existing.createdAt;
    if (createdAt !== void 0) merged.createdAt = createdAt;
    const conversationId = incoming.conversationId ?? existing.conversationId;
    if (conversationId !== void 0) merged.conversationId = conversationId;
    const inReplyToTweetId = incoming.inReplyToTweetId ?? existing.inReplyToTweetId;
    if (inReplyToTweetId !== void 0) merged.inReplyToTweetId = inReplyToTweetId;
    const quotedText = incoming.quotedText ?? existing.quotedText;
    if (quotedText !== void 0) merged.quotedText = quotedText;
    const communityNote = incoming.communityNote ?? existing.communityNote;
    if (communityNote !== void 0) merged.communityNote = communityNote;
    const linkUrls = Array.from(/* @__PURE__ */ new Set([...existing.linkUrls ?? [], ...incoming.linkUrls ?? []]));
    if (linkUrls.length > 0) merged.linkUrls = linkUrls;
    if (existing.isPromoted || incoming.isPromoted) merged.isPromoted = true;
    return merged;
  }
  function upsertCapturedTweet(tweet) {
    if (!tweet || !tweet.tweetId) return;
    const existing = tweetStore.get(tweet.tweetId);
    const next = existing ? mergeTweets(existing, tweet) : { ...tweet, mediaUrls: Array.from(new Set(tweet.mediaUrls)) };
    if (existing) {
      tweetStore.delete(tweet.tweetId);
    }
    tweetStore.set(tweet.tweetId, next);
    while (tweetStore.size > MAX_CAPTURED_TWEETS) {
      const oldestKey = tweetStore.keys().next().value;
      if (oldestKey === void 0) break;
      tweetStore.delete(oldestKey);
    }
  }
  function getCapturedTweet(tweetId) {
    if (!tweetId) return void 0;
    const found = tweetStore.get(tweetId);
    if (!found) return void 0;
    tweetStore.delete(tweetId);
    tweetStore.set(tweetId, found);
    return found;
  }
  function getTweetContext(tweetId) {
    const tweet = tweetStore.get(tweetId);
    if (!tweet) return {};
    const context = {};
    if (tweet.conversationId && tweet.conversationId !== tweetId) {
      const rootTweet = tweetStore.get(tweet.conversationId);
      if (rootTweet && rootTweet.text) {
        context.rootTweetText = rootTweet.text;
      }
    }
    let parentText;
    if (tweet.inReplyToTweetId && tweet.inReplyToTweetId !== tweetId) {
      const parentTweet = tweetStore.get(tweet.inReplyToTweetId);
      if (parentTweet && parentTweet.text) {
        parentText = parentTweet.text;
      }
    }
    if (!parentText && tweet.quotedText) {
      parentText = tweet.quotedText;
    }
    if (parentText) {
      context.parentTweetText = parentText;
    }
    return context;
  }
  function onTweetsCaptured(cb) {
    captureListeners.add(cb);
    return () => {
      captureListeners.delete(cb);
    };
  }
  function notifyListeners(tweets) {
    if (tweets.length === 0 || captureListeners.size === 0) return;
    for (const listener of captureListeners) {
      try {
        listener(tweets);
      } catch {
      }
    }
  }
  function unwrapTweetResultNode(rawNode) {
    if (!isRecord(rawNode)) return null;
    if (rawNode.__typename === "TweetWithVisibilityResults" && isRecord(rawNode.tweet)) {
      return { tweetNode: rawNode.tweet, wrapper: rawNode };
    }
    const hasRestId = typeof rawNode.rest_id === "string" && rawNode.rest_id.length > 0;
    if (!hasRestId) return null;
    if (rawNode.__typename === "Tweet") {
      if (isRecord(rawNode.legacy) || isRecord(rawNode.note_tweet)) {
        return { tweetNode: rawNode };
      }
      return null;
    }
    if (isRecord(rawNode.legacy) && typeof rawNode.legacy.full_text === "string" && isRecord(rawNode.core) && (isRecord(rawNode.core.user_results) || isRecord(rawNode.core.user_result))) {
      return { tweetNode: rawNode };
    }
    return null;
  }
  function extractTweetTextFromNode(tweetNode) {
    if (isRecord(tweetNode.note_tweet) && isRecord(tweetNode.note_tweet.note_tweet_results)) {
      const noteResult = tweetNode.note_tweet.note_tweet_results.result;
      if (isRecord(noteResult)) {
        const noteText = asNonEmptyString(noteResult.text);
        if (noteText !== void 0) {
          return decodeHtmlEntities(noteText);
        }
      }
    }
    if (isRecord(tweetNode.legacy)) {
      const fullText = asNonEmptyString(tweetNode.legacy.full_text) ?? asNonEmptyString(tweetNode.legacy.text);
      if (fullText !== void 0) {
        return decodeHtmlEntities(fullText);
      }
    }
    return "";
  }
  function extractAuthorFromNode(tweetNode) {
    const core = isRecord(tweetNode.core) ? tweetNode.core : void 0;
    const userResults = isRecord(core == null ? void 0 : core.user_results) ? core.user_results : isRecord(core == null ? void 0 : core.user_result) ? core.user_result : void 0;
    let user = isRecord(userResults == null ? void 0 : userResults.result) ? userResults.result : void 0;
    if (user && !user.rest_id && isRecord(user.user)) {
      user = user.user;
    }
    const userLegacy = isRecord(user == null ? void 0 : user.legacy) ? user.legacy : void 0;
    const userCore = isRecord(user == null ? void 0 : user.core) ? user.core : void 0;
    const profileBio = isRecord(user == null ? void 0 : user.profile_bio) ? user.profile_bio : void 0;
    const relationshipPerspectives = isRecord(user == null ? void 0 : user.relationship_perspectives) ? user.relationship_perspectives : void 0;
    const tweetLegacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : void 0;
    const rawScreenName = asNonEmptyString(userLegacy == null ? void 0 : userLegacy.screen_name) ?? asNonEmptyString(userCore == null ? void 0 : userCore.screen_name) ?? "";
    const screenName = stripLeadingAt(rawScreenName);
    const displayName = asNonEmptyString(userLegacy == null ? void 0 : userLegacy.name) ?? asNonEmptyString(userCore == null ? void 0 : userCore.name) ?? "";
    const bio = asNonEmptyString(userLegacy == null ? void 0 : userLegacy.description) ?? asNonEmptyString(profileBio == null ? void 0 : profileBio.description) ?? "";
    const userId = asNonEmptyString(user == null ? void 0 : user.rest_id) ?? asNonEmptyString(tweetLegacy == null ? void 0 : tweetLegacy.user_id_str) ?? (screenName ? `@${screenName.toLowerCase()}` : "");
    const author = {
      userId,
      screenName,
      displayName,
      bio,
      isBlueVerified: Boolean(user == null ? void 0 : user.is_blue_verified),
      following: Boolean((userLegacy == null ? void 0 : userLegacy.following) || (relationshipPerspectives == null ? void 0 : relationshipPerspectives.following)),
      defaultAvatar: Boolean(userLegacy == null ? void 0 : userLegacy.default_profile_image)
    };
    const createdAt = asNonEmptyString(userLegacy == null ? void 0 : userLegacy.created_at) ?? asNonEmptyString(userCore == null ? void 0 : userCore.created_at);
    if (createdAt !== void 0) author.createdAt = createdAt;
    const followersCount = asNumber(userLegacy == null ? void 0 : userLegacy.followers_count);
    if (followersCount !== void 0) author.followersCount = followersCount;
    const followingCount = asNumber(userLegacy == null ? void 0 : userLegacy.friends_count);
    if (followingCount !== void 0) author.followingCount = followingCount;
    const statusesCount = asNumber(userLegacy == null ? void 0 : userLegacy.statuses_count);
    if (statusesCount !== void 0) author.statusesCount = statusesCount;
    return author;
  }
  function extractMediaUrlsFromLegacy(legacy) {
    if (!legacy) return [];
    const urls = /* @__PURE__ */ new Set();
    const collectFromContainer = (entitiesObj) => {
      if (!isRecord(entitiesObj) || !Array.isArray(entitiesObj.media)) return;
      for (const item of entitiesObj.media) {
        if (!isRecord(item)) continue;
        const mediaUrl = asNonEmptyString(item.media_url_https) ?? asNonEmptyString(item.media_url);
        if (mediaUrl) {
          urls.add(mediaUrl);
        }
      }
    };
    collectFromContainer(legacy.extended_entities);
    collectFromContainer(legacy.entities);
    return Array.from(urls);
  }
  function extractCommunityNote(tweetNode, wrapper) {
    const pivot = isRecord(tweetNode.birdwatch_pivot) ? tweetNode.birdwatch_pivot : isRecord(wrapper == null ? void 0 : wrapper.birdwatch_pivot) ? wrapper.birdwatch_pivot : void 0;
    if (!pivot) return void 0;
    const subtitleText = isRecord(pivot.subtitle) ? asNonEmptyString(pivot.subtitle.text) : void 0;
    if (subtitleText) return subtitleText;
    const noteSummaryText = isRecord(pivot.note) && isRecord(pivot.note.summary) ? asNonEmptyString(pivot.note.summary.text) : void 0;
    if (noteSummaryText) return noteSummaryText;
    return asNonEmptyString(pivot.title);
  }
  function extractQuotedText(tweetNode) {
    const legacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : void 0;
    const quotedContainer = isRecord(tweetNode.quoted_status_result) ? tweetNode.quoted_status_result : isRecord(legacy == null ? void 0 : legacy.quoted_status_result) ? legacy.quoted_status_result : void 0;
    if (!quotedContainer) return void 0;
    const unwrapped = unwrapTweetResultNode(quotedContainer.result);
    if (!unwrapped) return void 0;
    const text = extractTweetTextFromNode(unwrapped.tweetNode);
    return text.length > 0 ? text : void 0;
  }
  const CARD_LINK_KEYS = /* @__PURE__ */ new Set(["vanity_url", "website_url", "domain"]);
  function extractLinkUrls(tweetNode, legacy) {
    const urls = /* @__PURE__ */ new Set();
    const entities = isRecord(legacy == null ? void 0 : legacy.entities) ? legacy.entities : void 0;
    if (entities && Array.isArray(entities.urls)) {
      for (const item of entities.urls) {
        if (!isRecord(item)) continue;
        const expanded = asNonEmptyString(item.expanded_url);
        if (expanded) urls.add(expanded);
      }
    }
    const card = isRecord(tweetNode.card) ? tweetNode.card : void 0;
    const cardLegacy = isRecord(card == null ? void 0 : card.legacy) ? card.legacy : void 0;
    if (cardLegacy && Array.isArray(cardLegacy.binding_values)) {
      for (const binding of cardLegacy.binding_values) {
        if (!isRecord(binding) || typeof binding.key !== "string" || !CARD_LINK_KEYS.has(binding.key)) continue;
        const value = isRecord(binding.value) ? asNonEmptyString(binding.value.string_value) : void 0;
        if (value) urls.add(value);
      }
    }
    return Array.from(urls);
  }
  function promotedTweetIdFromItem(node) {
    if (!isRecord(node.promotedMetadata) || !isRecord(node.tweet_results)) return void 0;
    const unwrapped = unwrapTweetResultNode(node.tweet_results.result);
    return unwrapped ? asNonEmptyString(unwrapped.tweetNode.rest_id) : void 0;
  }
  function parseGraphqlTweetNode(tweetNode, wrapper) {
    const tweetId = asNonEmptyString(tweetNode.rest_id);
    if (!tweetId) return null;
    const legacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : void 0;
    if (legacy && isRecord(legacy.retweeted_status_result)) {
      return null;
    }
    const text = extractTweetTextFromNode(tweetNode);
    const author = extractAuthorFromNode(tweetNode);
    const mediaUrls = extractMediaUrlsFromLegacy(legacy);
    const captured = {
      tweetId,
      text,
      mediaUrls,
      author
    };
    const createdAt = asNonEmptyString(legacy == null ? void 0 : legacy.created_at);
    if (createdAt !== void 0) captured.createdAt = createdAt;
    const conversationId = asNonEmptyString(legacy == null ? void 0 : legacy.conversation_id_str);
    if (conversationId !== void 0) captured.conversationId = conversationId;
    const inReplyToTweetId = asNonEmptyString(legacy == null ? void 0 : legacy.in_reply_to_status_id_str);
    if (inReplyToTweetId !== void 0) captured.inReplyToTweetId = inReplyToTweetId;
    const quotedText = extractQuotedText(tweetNode);
    if (quotedText !== void 0) captured.quotedText = quotedText;
    const communityNote = extractCommunityNote(tweetNode, wrapper);
    if (communityNote !== void 0) captured.communityNote = communityNote;
    const linkUrls = extractLinkUrls(tweetNode, legacy);
    if (linkUrls.length > 0) captured.linkUrls = linkUrls;
    return captured;
  }
  function extractRestV2GlobalObjects(payload, collected) {
    if (!isRecord(payload.globalObjects)) return;
    const tweetsObj = isRecord(payload.globalObjects.tweets) ? payload.globalObjects.tweets : void 0;
    if (!tweetsObj) return;
    const usersObj = isRecord(payload.globalObjects.users) ? payload.globalObjects.users : {};
    for (const [key, rawTweet] of Object.entries(tweetsObj)) {
      if (!isRecord(rawTweet)) continue;
      if (rawTweet.retweeted_status_id_str) continue;
      const tweetId = asNonEmptyString(rawTweet.id_str) ?? key;
      if (!tweetId) continue;
      const userId = asNonEmptyString(rawTweet.user_id_str) ?? "";
      const rawUser = userId && isRecord(usersObj[userId]) ? usersObj[userId] : void 0;
      const screenName = stripLeadingAt(asNonEmptyString(rawUser == null ? void 0 : rawUser.screen_name) ?? "");
      const author = {
        userId: userId || (screenName ? `@${screenName.toLowerCase()}` : ""),
        screenName,
        displayName: asNonEmptyString(rawUser == null ? void 0 : rawUser.name) ?? "",
        bio: asNonEmptyString(rawUser == null ? void 0 : rawUser.description) ?? "",
        isBlueVerified: Boolean((rawUser == null ? void 0 : rawUser.ext_is_blue_verified) || (rawUser == null ? void 0 : rawUser.is_blue_verified)),
        following: Boolean(rawUser == null ? void 0 : rawUser.following),
        defaultAvatar: Boolean(rawUser == null ? void 0 : rawUser.default_profile_image)
      };
      const userCreatedAt = asNonEmptyString(rawUser == null ? void 0 : rawUser.created_at);
      if (userCreatedAt !== void 0) author.createdAt = userCreatedAt;
      const followersCount = asNumber(rawUser == null ? void 0 : rawUser.followers_count);
      if (followersCount !== void 0) author.followersCount = followersCount;
      const followingCount = asNumber(rawUser == null ? void 0 : rawUser.friends_count);
      if (followingCount !== void 0) author.followingCount = followingCount;
      const statusesCount = asNumber(rawUser == null ? void 0 : rawUser.statuses_count);
      if (statusesCount !== void 0) author.statusesCount = statusesCount;
      const rawText = asNonEmptyString(rawTweet.full_text) ?? asNonEmptyString(rawTweet.text) ?? "";
      const captured = {
        tweetId,
        text: decodeHtmlEntities(rawText),
        mediaUrls: extractMediaUrlsFromLegacy(rawTweet),
        author
      };
      const createdAt = asNonEmptyString(rawTweet.created_at);
      if (createdAt !== void 0) captured.createdAt = createdAt;
      const conversationId = asNonEmptyString(rawTweet.conversation_id_str);
      if (conversationId !== void 0) captured.conversationId = conversationId;
      const inReplyToTweetId = asNonEmptyString(rawTweet.in_reply_to_status_id_str);
      if (inReplyToTweetId !== void 0) captured.inReplyToTweetId = inReplyToTweetId;
      const quotedId = asNonEmptyString(rawTweet.quoted_status_id_str);
      if (quotedId && isRecord(tweetsObj[quotedId])) {
        const qObj = tweetsObj[quotedId];
        const qText = asNonEmptyString(qObj.full_text) ?? asNonEmptyString(qObj.text);
        if (qText) captured.quotedText = decodeHtmlEntities(qText);
      }
      const existing = collected.get(tweetId);
      collected.set(tweetId, existing ? mergeTweets(existing, captured) : captured);
    }
  }
  function extractTweetsFromPayload(payload) {
    if (!payload || typeof payload !== "object") return [];
    const visited = /* @__PURE__ */ new WeakSet();
    const collected = /* @__PURE__ */ new Map();
    const promotedIds = /* @__PURE__ */ new Set();
    if (isRecord(payload)) {
      extractRestV2GlobalObjects(payload, collected);
    }
    const walk = (node, depth) => {
      if (depth > MAX_AST_DEPTH || !node || typeof node !== "object") return;
      if (visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }
      const promotedId = promotedTweetIdFromItem(node);
      if (promotedId) promotedIds.add(promotedId);
      const unwrapped = unwrapTweetResultNode(node);
      if (unwrapped) {
        if (unwrapped.wrapper && unwrapped.tweetNode !== node) {
          visited.add(unwrapped.tweetNode);
        }
        const parsed = parseGraphqlTweetNode(unwrapped.tweetNode, unwrapped.wrapper);
        if (parsed) {
          const existing = collected.get(parsed.tweetId);
          collected.set(parsed.tweetId, existing ? mergeTweets(existing, parsed) : parsed);
        }
        for (const value of Object.values(unwrapped.tweetNode)) {
          if (value && typeof value === "object") {
            walk(value, depth + 1);
          }
        }
        if (unwrapped.wrapper) {
          for (const value of Object.values(unwrapped.wrapper)) {
            if (value && typeof value === "object" && value !== unwrapped.tweetNode) {
              walk(value, depth + 1);
            }
          }
        }
        return;
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === "object") {
          walk(value, depth + 1);
        }
      }
    };
    walk(payload, 0);
    for (const id of promotedIds) {
      const tweet = collected.get(id);
      if (tweet) tweet.isPromoted = true;
    }
    const tweets = [];
    for (const tweet of collected.values()) {
      upsertCapturedTweet(tweet);
      const stored = tweetStore.get(tweet.tweetId) ?? tweet;
      tweets.push(stored);
    }
    if (tweets.length > 0) {
      notifyListeners(tweets);
    }
    return tweets;
  }
  function resolveFetchUrl(input) {
    try {
      if (typeof input === "string") return input;
      if (typeof URL !== "undefined" && input instanceof URL) return input.href;
      if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
        return input.url;
      }
    } catch {
    }
    return "";
  }
  function installNetworkInterceptor() {
    const win = getTargetWindow();
    if (!win || typeof win !== "object") return;
    if (hookedWindows.has(win)) return;
    hookedWindows.add(win);
    if (typeof win.fetch === "function") {
      const originalFetch = win.fetch;
      const wrappedFetch = function(input, init) {
        const url = resolveFetchUrl(input);
        const responsePromise = Reflect.apply(originalFetch, this ?? win, [
          input,
          init
        ]);
        if (url && X_API_URL_PATTERN.test(url)) {
          Promise.resolve(responsePromise).then((res) => {
            try {
              if (!res || typeof res.clone !== "function") return;
              const cloned = res.clone();
              cloned.json().then((jsonPayload) => {
                try {
                  extractTweetsFromPayload(jsonPayload);
                } catch {
                }
              }).catch(() => {
              });
            } catch {
            }
          }).catch(() => {
          });
        }
        return responsePromise;
      };
      try {
        win.fetch = wrappedFetch;
      } catch {
      }
    }
    try {
      const XhrCtor = win.XMLHttpRequest;
      if (XhrCtor && XhrCtor.prototype) {
        const proto = XhrCtor.prototype;
        const originalOpen = proto.open;
        const originalSend = proto.send;
        const trackedUrls = /* @__PURE__ */ new WeakMap();
        const listenerAttached = /* @__PURE__ */ new WeakSet();
        proto.open = function(method, url, ...rest) {
          try {
            const urlStr = typeof url === "string" ? url : url ? String(url) : "";
            if (urlStr && X_API_URL_PATTERN.test(urlStr)) {
              trackedUrls.set(this, urlStr);
            } else {
              trackedUrls.delete(this);
            }
          } catch {
          }
          return Reflect.apply(originalOpen, this, [method, url, ...rest]);
        };
        proto.send = function(body) {
          try {
            if (trackedUrls.has(this) && !listenerAttached.has(this)) {
              listenerAttached.add(this);
              this.addEventListener("load", () => {
                try {
                  const respType = this.responseType;
                  let parsed = void 0;
                  if (respType === "" || respType === "text") {
                    const text = this.responseText;
                    if (text && text.length > 0) {
                      parsed = JSON.parse(text);
                    }
                  } else if (this.response && typeof this.response === "object") {
                    parsed = this.response;
                  }
                  if (parsed !== void 0) {
                    extractTweetsFromPayload(parsed);
                  }
                } catch {
                }
              });
            }
          } catch {
          }
          return Reflect.apply(originalSend, this, [body]);
        };
      }
    } catch {
    }
  }
  const ANY_STATUS_ID_RE = /\/status\/(\d+)/;
  const USER_STATUS_PATH_RE = /(?:^|https?:\/\/(?:www\.)?(?:x|twitter)\.com)\/(?!i\/)([A-Za-z0-9_]{1,20})\/status\/(\d+)/i;
  const FOCAL_PATH_RE = /^\/(?:i\/web|[^/]+)\/status\/(\d+)(?:\/|$)/;
  const EXACT_HANDLE_RE = /^@([A-Za-z0-9_]{1,20})$/;
  const INLINE_HANDLE_RE = /@([A-Za-z0-9_]{1,20})/;
  function getActiveLocationPathname() {
    var _a;
    try {
      const win = typeof unsafeWindow !== "undefined" && unsafeWindow ? unsafeWindow : window;
      return ((_a = win == null ? void 0 : win.location) == null ? void 0 : _a.pathname) ?? "";
    } catch {
      return "";
    }
  }
  function getFocalStatusIdFromPathname(pathname) {
    const match = FOCAL_PATH_RE.exec(pathname);
    return match ? match[1] : null;
  }
  function isInsideQuotedCard(el, articleEl) {
    var _a;
    const container = (_a = el.parentElement) == null ? void 0 : _a.closest('div[role="link"], [data-testid="quoteTweet"]');
    return Boolean(container && container !== articleEl && articleEl.contains(container));
  }
  function extractRichText(root) {
    let result = "";
    for (const child of Array.from(root.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        result += child.nodeValue ?? "";
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child;
        const tag = el.tagName.toUpperCase();
        if (tag === "IMG") {
          const alt = el.getAttribute("alt");
          if (alt) {
            result += alt;
          } else {
            const src = el.getAttribute("src") ?? "";
            if (/1f1e8-1f1f3\.(?:svg|png)/i.test(src)) {
              result += "🇨🇳";
            }
          }
        } else if (tag === "BR") {
          result += "\n";
        } else {
          result += extractRichText(el);
        }
      }
    }
    return result;
  }
  const AD_LABELS = /* @__PURE__ */ new Set([
    "ad",
    "ads",
    "promoted",
    "广告",
    "廣告",
    "推广",
    "已推广",
    "推廣",
    "広告",
    "プロモーション",
    "광고",
    "anzeige",
    "gesponsert",
    "publicité",
    "sponsorisé",
    "anuncio",
    "promocionado",
    "patrocinado",
    "promovido",
    "реклама"
  ]);
  function hasOuterTimestamp(articleEl) {
    for (const timeEl of Array.from(articleEl.querySelectorAll("time"))) {
      if (!isInsideQuotedCard(timeEl, articleEl)) return true;
    }
    return false;
  }
  function isPromotedArticle(articleEl) {
    if (hasOuterTimestamp(articleEl)) return false;
    for (const span of Array.from(articleEl.querySelectorAll("span"))) {
      if (span.children.length > 0) continue;
      if (span.closest('[data-testid="tweetText"]')) continue;
      if (isInsideQuotedCard(span, articleEl)) continue;
      const label = (span.textContent ?? "").trim().toLowerCase();
      if (label && AD_LABELS.has(label)) return true;
    }
    return false;
  }
  function extractDomLinkUrls(articleEl) {
    const urls = /* @__PURE__ */ new Set();
    for (const anchor of Array.from(articleEl.querySelectorAll("a[href]"))) {
      if (isInsideQuotedCard(anchor, articleEl)) continue;
      const href = anchor.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href) && !/^https?:\/\/t\.co\//i.test(href)) urls.add(href);
      else if (/^\/i\//.test(href)) urls.add(`https://x.com${href}`);
      const shown = (anchor.textContent ?? "").trim().replace(/…$/, "");
      if (/^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(shown)) urls.add(shown);
    }
    for (const card of Array.from(articleEl.querySelectorAll('[data-testid="card.wrapper"]'))) {
      if (isInsideQuotedCard(card, articleEl)) continue;
      for (const span of Array.from(card.querySelectorAll("span"))) {
        if (span.children.length > 0) continue;
        const m = /(?:^|\s)([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec((span.textContent ?? "").trim());
        if (m) urls.add(m[1]);
      }
    }
    return Array.from(urls);
  }
  function hashText(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }
  function extractDomMediaUrls(articleEl) {
    const urls = /* @__PURE__ */ new Set();
    const images = articleEl.querySelectorAll('[data-testid="tweetPhoto"] img');
    for (const img of Array.from(images)) {
      if (isInsideQuotedCard(img, articleEl)) continue;
      const src = img.getAttribute("src") || img.src || "";
      if (src && /^https?:\/\//i.test(src)) {
        urls.add(src);
      }
    }
    return Array.from(urls);
  }
  function findOuterTweetIdentity(articleEl) {
    let fallbackCreatedAt;
    const timeElements = articleEl.querySelectorAll("time");
    for (const timeEl of Array.from(timeElements)) {
      if (isInsideQuotedCard(timeEl, articleEl)) continue;
      const dt = timeEl.getAttribute("datetime") || void 0;
      if (!fallbackCreatedAt && dt) {
        fallbackCreatedAt = dt;
      }
      const parentAnchor = timeEl.closest("a[href]");
      if (!parentAnchor || !articleEl.contains(parentAnchor)) continue;
      const href = parentAnchor.getAttribute("href") ?? "";
      const statusMatch = ANY_STATUS_ID_RE.exec(href);
      if (statusMatch) {
        const userMatch = USER_STATUS_PATH_RE.exec(href);
        return {
          tweetId: statusMatch[1],
          screenNameFromHref: userMatch ? userMatch[1] : void 0,
          createdAt: dt ?? fallbackCreatedAt
        };
      }
    }
    const anchors = articleEl.querySelectorAll('a[href*="/status/"]');
    for (const anchor of Array.from(anchors)) {
      if (isInsideQuotedCard(anchor, articleEl)) continue;
      const href = anchor.getAttribute("href") ?? "";
      const statusMatch = ANY_STATUS_ID_RE.exec(href);
      if (statusMatch) {
        const userMatch = USER_STATUS_PATH_RE.exec(href);
        return {
          tweetId: statusMatch[1],
          screenNameFromHref: userMatch ? userMatch[1] : void 0,
          createdAt: fallbackCreatedAt
        };
      }
    }
    return null;
  }
  function extractAuthorFromUserNameDom(articleEl, tweetId, screenNameFromHref) {
    let userNameEl = null;
    const candidates = articleEl.querySelectorAll('[data-testid="User-Name"]');
    for (const el of Array.from(candidates)) {
      if (!isInsideQuotedCard(el, articleEl)) {
        userNameEl = el;
        break;
      }
    }
    let screenName = "";
    let displayName = "";
    if (userNameEl) {
      const spansAndLinks = userNameEl.querySelectorAll("span, a");
      for (const node of Array.from(spansAndLinks)) {
        const txt = (node.textContent ?? "").trim();
        const exactMatch = EXACT_HANDLE_RE.exec(txt);
        if (exactMatch) {
          screenName = exactMatch[1];
          break;
        }
      }
      const fullUserText = extractRichText(userNameEl);
      if (!screenName) {
        const inlineMatch = INLINE_HANDLE_RE.exec(fullUserText);
        if (inlineMatch) {
          screenName = inlineMatch[1];
        }
      }
      if (!screenName && screenNameFromHref) {
        screenName = screenNameFromHref;
      }
      if (screenName) {
        const profileAnchors = userNameEl.querySelectorAll("a[href]");
        for (const anchor of Array.from(profileAnchors)) {
          const href = (anchor.getAttribute("href") ?? "").replace(/^https?:\/\/[^/]+/i, "");
          if (href.toLowerCase() === `/${screenName.toLowerCase()}`) {
            const anchorText = extractRichText(anchor).trim();
            if (anchorText && !anchorText.startsWith("@")) {
              displayName = anchorText;
              break;
            }
          }
        }
      }
      if (!displayName) {
        const atIndex = fullUserText.indexOf("@");
        if (atIndex > 0) {
          displayName = fullUserText.slice(0, atIndex).replace(/[·•\s]+$/g, "").trim();
        }
      }
      if (!displayName) {
        for (const node of Array.from(spansAndLinks)) {
          if (node.querySelector("time")) continue;
          const txt = extractRichText(node).trim();
          if (txt && !txt.startsWith("@") && txt !== "·" && txt !== "•") {
            displayName = txt;
            break;
          }
        }
      }
    } else if (screenNameFromHref) {
      screenName = screenNameFromHref;
    }
    if (!displayName) {
      displayName = screenName;
    }
    const isBlueVerified = Boolean(
      userNameEl && userNameEl.querySelector(
        '[data-testid="icon-verified"], svg[aria-label*="Verified"], svg[aria-label*="认证"]'
      )
    );
    const userId = screenName ? `@${screenName.toLowerCase()}` : `@unknown_${tweetId}`;
    return {
      userId,
      screenName,
      displayName,
      bio: "",
      isBlueVerified
    };
  }
  function extractTweetFromArticle(articleEl) {
    var _a, _b;
    if (!articleEl || typeof articleEl.querySelectorAll !== "function") {
      return null;
    }
    const promoted = isPromotedArticle(articleEl);
    let identity = findOuterTweetIdentity(articleEl);
    if (!identity && promoted) {
      const author2 = extractAuthorFromUserNameDom(articleEl, "promoted");
      const body = ((_a = articleEl.querySelector('[data-testid="tweetText"]')) == null ? void 0 : _a.textContent) ?? "";
      identity = { tweetId: `promoted-${author2.screenName || "unknown"}-${hashText(body)}` };
    }
    if (!identity) {
      return null;
    }
    const { tweetId, screenNameFromHref, createdAt } = identity;
    const focalStatusId = getFocalStatusIdFromPathname(getActiveLocationPathname());
    const isFocalMainTweet = Boolean(focalStatusId && focalStatusId === tweetId);
    const existing = getCapturedTweet(tweetId);
    if (existing) {
      let updated = existing;
      let dirty = false;
      if (existing.mediaUrls.length === 0) {
        const domMedia = extractDomMediaUrls(articleEl);
        if (domMedia.length > 0) {
          updated = { ...updated, mediaUrls: domMedia };
          dirty = true;
        }
      }
      if (promoted && !updated.isPromoted) {
        updated = { ...updated, isPromoted: true };
        dirty = true;
      }
      if (promoted && !((_b = updated.linkUrls) == null ? void 0 : _b.length)) {
        const domLinks = extractDomLinkUrls(articleEl);
        if (domLinks.length > 0) {
          updated = { ...updated, linkUrls: domLinks };
          dirty = true;
        }
      }
      if (!updated.conversationId && focalStatusId) {
        updated = { ...updated, conversationId: focalStatusId };
        dirty = true;
      }
      if (!updated.author.displayName) {
        const domAuthor = extractAuthorFromUserNameDom(articleEl, tweetId, screenNameFromHref);
        if (domAuthor.displayName) {
          updated = {
            ...updated,
            author: { ...updated.author, displayName: domAuthor.displayName }
          };
          dirty = true;
        }
      }
      if (dirty) {
        upsertCapturedTweet(updated);
        updated = getCapturedTweet(tweetId) ?? updated;
      }
      return { tweet: updated, isFocalMainTweet };
    }
    let outerText = "";
    let quotedText;
    const textElements = articleEl.querySelectorAll('[data-testid="tweetText"]');
    for (const el of Array.from(textElements)) {
      if (isInsideQuotedCard(el, articleEl)) {
        if (quotedText === void 0) {
          const q = extractRichText(el).trim();
          if (q) quotedText = q;
        }
      } else if (!outerText) {
        outerText = extractRichText(el).trim();
      }
    }
    const mediaUrls = extractDomMediaUrls(articleEl);
    const author = extractAuthorFromUserNameDom(articleEl, tweetId, screenNameFromHref);
    const fallbackTweet = {
      tweetId,
      text: outerText,
      mediaUrls,
      author
    };
    if (createdAt) {
      fallbackTweet.createdAt = createdAt;
    }
    if (focalStatusId) {
      fallbackTweet.conversationId = focalStatusId;
    }
    if (quotedText) {
      fallbackTweet.quotedText = quotedText;
    }
    if (promoted) {
      fallbackTweet.isPromoted = true;
    }
    const linkUrls = extractDomLinkUrls(articleEl);
    if (linkUrls.length > 0) {
      fallbackTweet.linkUrls = linkUrls;
    }
    upsertCapturedTweet(fallbackTweet);
    return {
      tweet: getCapturedTweet(tweetId) ?? fallbackTweet,
      isFocalMainTweet
    };
  }
  let currentLanguage = "zh";
  function setUiLanguage(lang) {
    currentLanguage = lang === "en" ? "en" : "zh";
  }
  function getUiLanguage() {
    return currentLanguage;
  }
  function tr(zh, en) {
    return currentLanguage === "en" ? en : zh;
  }
  const REASON_EN = {
    // AI categories
    "直球辱骂/人身攻击": "Direct abuse / personal attack",
    "疑似网评员/极端话术": "Suspected paid troll / extremist talking points",
    "疑似 AI 生成废话": "Suspected AI-generated slop",
    "正常讨论/反讽豁免": "Normal discussion / irony (allowed)",
    "AI 过滤类别均已关闭": "All AI filter categories are off",
    "AI 未返回分类(已放行)": "AI returned no classification (allowed)",
    "AI 未返回结果(已放行)": "AI returned no result (allowed)",
    "AI 网络异常(已放行)": "AI network error (allowed)",
    "未配置 API Key": "No API key configured",
    "插件已暂停": "Shield is paused",
    // Local rules
    "主贴放行": "Main post (allowed)",
    "白名单放行": "Whitelisted (allowed)",
    "已关注账号放行": "Followed account (allowed)",
    "云端黑名单拦截": "Blocked by cloud blacklist",
    "本地黑名单拦截": "Blocked by local blacklist",
    "命中关键词白名单放行": "Matched whitelist keyword (allowed)",
    "ID 含中国国旗拦截": "Blocked: 🇨🇳 in name or handle",
    "命中自定义屏蔽词": "Matched custom block word",
    "马一龙广告拦截": "Blocked: Elon Ad",
    "高危网评/水军号拦截": "Blocked: high-risk troll account",
    "高危垃圾引流机器人": "Blocked: high-risk spam bot",
    "短评无害放行": "Harmless short reply (allowed)",
    "手动白名单放行": "Manually whitelisted (allowed)",
    // User RL teaching overrides
    "已纠错放行": "False positive (allowed)",
    "直球辱骂/人身攻击 (人工标注)": "Direct abuse / personal attack (labeled)",
    "疑似网评员/极端话术 (人工标注)": "Suspected paid troll / extremist talking points (labeled)",
    "疑似 AI 生成废话 (人工标注)": "Suspected AI-generated slop (labeled)",
    // Blacklist entry reasons
    "违规账号": "Violating account",
    "云端共享黑名单": "Cloud shared blacklist",
    "备份导入": "Imported from backup",
    "设置面板手动拉黑": "Blocked manually in settings",
    "违规拦截": "Violation"
  };
  function trReason(label) {
    if (currentLanguage !== "en" || !label) return label;
    return REASON_EN[label] ?? label;
  }
  const VERDICT_EN = {
    accurate: "✅ Largely accurate",
    misleading: "⚠️ Exaggerated or out of context",
    outdated: "🕒 Old news / recycled image",
    false: "❌ Unsupported or false",
    unverified: "❓ Cannot verify yet"
  };
  function trVerdict(verdict, storedLabel) {
    if (currentLanguage !== "en" || !verdict) return storedLabel;
    return VERDICT_EN[verdict] ?? storedLabel;
  }
  const DEFAULT_SETTINGS = {
    enabled: true,
    uiLanguage: "zh",
    provider: "gemini",
    geminiApiKey: "",
    jevApiKey: "",
    openrouterApiKey: "",
    openrouterFilterModel: "google/gemini-3.5-flash-lite",
    openrouterFactModel: "google/gemini-4-hydrogen:online",
    strictness: "standard",
    categories: {
      direct_abuse: true,
      propaganda_troll: true,
      ai_slop: true,
      custom_keyword: true,
      elon_ads: true
    },
    autoWhitelistFollowing: true,
    // Off by default: AI false positives would otherwise become silent permanent blocks.
    autoBlacklistStrikes: 0,
    // Off by default: hides accounts by identity rather than by what they wrote.
    blockChinaFlagInId: false,
    whitelistKeywordsEnabled: true,
    whitelistKeywords: [],
    customKeywords: [],
    showFactCheckButton: true,
    factCheckThinkingLevel: "low",
    factCheckTimeoutSec: 90,
    factCheckIncludeImages: true,
    factCheckImageTimeoutSec: 8,
    factCheckImageQuality: "medium",
    factCheckAutoRetry: true,
    rlEnabled: true,
    showMissedTeachButton: true,
    rlAutoThreshold: true,
    rlCategoryOffsets: {
      direct_abuse: 0,
      propaganda_troll: 0,
      ai_slop: 0
    },
    rlDistilledRules: "",
    gistToken: "",
    gistId: "",
    subscriptions: []
  };
  const DEFAULT_STATS = {
    localBlocked: 0,
    aiBlocked: 0,
    aiEvaluated: 0,
    factChecked: 0
  };
  const KV_SETTINGS_KEY = "xshield_settings_v1";
  const KV_STATS_KEY = "xshield_stats_v1";
  const IDB_NAME = "x_comment_shield_db";
  const IDB_VERSION = 2;
  const STORE_WHITELIST = "whitelist";
  const STORE_BLACKLIST = "blacklist";
  const STORE_META = "meta";
  const STORE_DECISIONS = "decisions";
  const STORE_FACT_CHECKS = "fact_checks";
  const STORE_STRIKES = "strikes";
  const STORE_RL_FEEDBACK = "rl_feedback";
  const MAX_DECISION_CACHE = 5e3;
  const MAX_FACT_CHECK_CACHE = 1e3;
  const MAX_RL_FEEDBACK = 200;
  const MIN_RL_OFFSET = -0.18;
  const MAX_RL_OFFSET = 0.22;
  const memoryKv = /* @__PURE__ */ new Map();
  let currentSettings = cloneSettings(DEFAULT_SETTINGS);
  let currentStats = { ...DEFAULT_STATS };
  let kvHydrated = false;
  const settingsListeners = /* @__PURE__ */ new Set();
  const whitelistMap = /* @__PURE__ */ new Map();
  const whitelistHandleIndex = /* @__PURE__ */ new Map();
  const localBlacklistMap = /* @__PURE__ */ new Map();
  const blacklistHandleIndex = /* @__PURE__ */ new Map();
  const remoteBlacklistSet = /* @__PURE__ */ new Set();
  const strikesMap = /* @__PURE__ */ new Map();
  const decisionCache = /* @__PURE__ */ new Map();
  const factCheckCache = /* @__PURE__ */ new Map();
  const rlFeedbackMap = /* @__PURE__ */ new Map();
  let dbInstance = null;
  let initPromise = null;
  function clampRlOffset(val) {
    const num = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(num)) return 0;
    return Number(Math.min(MAX_RL_OFFSET, Math.max(MIN_RL_OFFSET, num)).toFixed(4));
  }
  function normalizeRlOffsets(raw) {
    return {
      direct_abuse: clampRlOffset((raw == null ? void 0 : raw.direct_abuse) ?? DEFAULT_SETTINGS.rlCategoryOffsets.direct_abuse),
      propaganda_troll: clampRlOffset(
        (raw == null ? void 0 : raw.propaganda_troll) ?? DEFAULT_SETTINGS.rlCategoryOffsets.propaganda_troll
      ),
      ai_slop: clampRlOffset((raw == null ? void 0 : raw.ai_slop) ?? DEFAULT_SETTINGS.rlCategoryOffsets.ai_slop)
    };
  }
  function cloneSettings(s) {
    return {
      ...s,
      categories: { ...s.categories },
      whitelistKeywords: [...s.whitelistKeywords],
      customKeywords: [...s.customKeywords],
      rlCategoryOffsets: { ...s.rlCategoryOffsets },
      subscriptions: s.subscriptions.map((sub) => ({ ...sub }))
    };
  }
  function mergeWithDefaultSettings(raw) {
    var _a, _b, _c, _d, _e;
    if (!raw || typeof raw !== "object") {
      return cloneSettings(DEFAULT_SETTINGS);
    }
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SETTINGS.enabled,
      uiLanguage: raw.uiLanguage === "en" || raw.uiLanguage === "zh" ? raw.uiLanguage : DEFAULT_SETTINGS.uiLanguage,
      provider: raw.provider === "gemini" || raw.provider === "jev" || raw.provider === "openrouter" ? raw.provider : DEFAULT_SETTINGS.provider,
      geminiApiKey: typeof raw.geminiApiKey === "string" ? raw.geminiApiKey : DEFAULT_SETTINGS.geminiApiKey,
      jevApiKey: typeof raw.jevApiKey === "string" ? raw.jevApiKey : DEFAULT_SETTINGS.jevApiKey,
      openrouterApiKey: typeof raw.openrouterApiKey === "string" ? raw.openrouterApiKey : DEFAULT_SETTINGS.openrouterApiKey,
      openrouterFilterModel: typeof raw.openrouterFilterModel === "string" && raw.openrouterFilterModel.trim() ? raw.openrouterFilterModel.trim() : DEFAULT_SETTINGS.openrouterFilterModel,
      openrouterFactModel: typeof raw.openrouterFactModel === "string" && raw.openrouterFactModel.trim() ? raw.openrouterFactModel.trim() : DEFAULT_SETTINGS.openrouterFactModel,
      strictness: raw.strictness === "relaxed" || raw.strictness === "standard" || raw.strictness === "strict" ? raw.strictness : DEFAULT_SETTINGS.strictness,
      categories: {
        direct_abuse: typeof ((_a = raw.categories) == null ? void 0 : _a.direct_abuse) === "boolean" ? raw.categories.direct_abuse : DEFAULT_SETTINGS.categories.direct_abuse,
        propaganda_troll: typeof ((_b = raw.categories) == null ? void 0 : _b.propaganda_troll) === "boolean" ? raw.categories.propaganda_troll : DEFAULT_SETTINGS.categories.propaganda_troll,
        ai_slop: typeof ((_c = raw.categories) == null ? void 0 : _c.ai_slop) === "boolean" ? raw.categories.ai_slop : DEFAULT_SETTINGS.categories.ai_slop,
        custom_keyword: typeof ((_d = raw.categories) == null ? void 0 : _d.custom_keyword) === "boolean" ? raw.categories.custom_keyword : DEFAULT_SETTINGS.categories.custom_keyword,
        elon_ads: typeof ((_e = raw.categories) == null ? void 0 : _e.elon_ads) === "boolean" ? raw.categories.elon_ads : DEFAULT_SETTINGS.categories.elon_ads
      },
      autoWhitelistFollowing: typeof raw.autoWhitelistFollowing === "boolean" ? raw.autoWhitelistFollowing : DEFAULT_SETTINGS.autoWhitelistFollowing,
      autoBlacklistStrikes: typeof raw.autoBlacklistStrikes === "number" && Number.isFinite(raw.autoBlacklistStrikes) ? Math.max(0, Math.floor(raw.autoBlacklistStrikes)) : DEFAULT_SETTINGS.autoBlacklistStrikes,
      blockChinaFlagInId: typeof raw.blockChinaFlagInId === "boolean" ? raw.blockChinaFlagInId : DEFAULT_SETTINGS.blockChinaFlagInId,
      whitelistKeywordsEnabled: typeof raw.whitelistKeywordsEnabled === "boolean" ? raw.whitelistKeywordsEnabled : DEFAULT_SETTINGS.whitelistKeywordsEnabled,
      whitelistKeywords: Array.isArray(raw.whitelistKeywords) ? raw.whitelistKeywords.filter((k) => typeof k === "string") : [...DEFAULT_SETTINGS.whitelistKeywords],
      customKeywords: Array.isArray(raw.customKeywords) ? raw.customKeywords.filter((k) => typeof k === "string") : [...DEFAULT_SETTINGS.customKeywords],
      showFactCheckButton: typeof raw.showFactCheckButton === "boolean" ? raw.showFactCheckButton : DEFAULT_SETTINGS.showFactCheckButton,
      factCheckThinkingLevel: raw.factCheckThinkingLevel === "low" || raw.factCheckThinkingLevel === "medium" || raw.factCheckThinkingLevel === "high" || raw.factCheckThinkingLevel === "xhigh" ? raw.factCheckThinkingLevel : DEFAULT_SETTINGS.factCheckThinkingLevel,
      factCheckTimeoutSec: typeof raw.factCheckTimeoutSec === "number" && Number.isFinite(raw.factCheckTimeoutSec) ? Math.min(300, Math.max(15, Math.round(raw.factCheckTimeoutSec))) : DEFAULT_SETTINGS.factCheckTimeoutSec,
      factCheckIncludeImages: typeof raw.factCheckIncludeImages === "boolean" ? raw.factCheckIncludeImages : DEFAULT_SETTINGS.factCheckIncludeImages,
      factCheckImageTimeoutSec: typeof raw.factCheckImageTimeoutSec === "number" && Number.isFinite(raw.factCheckImageTimeoutSec) ? Math.min(60, Math.max(3, Math.round(raw.factCheckImageTimeoutSec))) : DEFAULT_SETTINGS.factCheckImageTimeoutSec,
      factCheckImageQuality: raw.factCheckImageQuality === "low" || raw.factCheckImageQuality === "medium" || raw.factCheckImageQuality === "high" ? raw.factCheckImageQuality : DEFAULT_SETTINGS.factCheckImageQuality,
      factCheckAutoRetry: typeof raw.factCheckAutoRetry === "boolean" ? raw.factCheckAutoRetry : DEFAULT_SETTINGS.factCheckAutoRetry,
      rlEnabled: typeof raw.rlEnabled === "boolean" ? raw.rlEnabled : DEFAULT_SETTINGS.rlEnabled,
      showMissedTeachButton: typeof raw.showMissedTeachButton === "boolean" ? raw.showMissedTeachButton : DEFAULT_SETTINGS.showMissedTeachButton,
      rlAutoThreshold: typeof raw.rlAutoThreshold === "boolean" ? raw.rlAutoThreshold : DEFAULT_SETTINGS.rlAutoThreshold,
      rlCategoryOffsets: normalizeRlOffsets(raw.rlCategoryOffsets),
      rlDistilledRules: typeof raw.rlDistilledRules === "string" ? raw.rlDistilledRules : DEFAULT_SETTINGS.rlDistilledRules,
      ...typeof raw.rlLastDistilledAt === "number" && Number.isFinite(raw.rlLastDistilledAt) ? { rlLastDistilledAt: raw.rlLastDistilledAt } : {},
      gistToken: typeof raw.gistToken === "string" ? raw.gistToken : DEFAULT_SETTINGS.gistToken,
      gistId: typeof raw.gistId === "string" ? raw.gistId : DEFAULT_SETTINGS.gistId,
      subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions.filter((sub) => sub && typeof sub.url === "string").map((sub) => ({
        url: sub.url,
        name: typeof sub.name === "string" ? sub.name : sub.url,
        enabled: typeof sub.enabled === "boolean" ? sub.enabled : true,
        ...typeof sub.lastSyncedAt === "number" ? { lastSyncedAt: sub.lastSyncedAt } : {},
        ...typeof sub.count === "number" ? { count: sub.count } : {}
      })) : []
    };
  }
  function normalizeHandle(handle) {
    if (!handle) return "";
    return handle.trim().replace(/^@+/, "").toLowerCase();
  }
  function normalizeIdKey(rawId) {
    const trimmed = rawId.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("@")) {
      const h = normalizeHandle(trimmed);
      return h ? `@${h}` : "";
    }
    if (/^\d+$/.test(trimmed)) {
      return trimmed;
    }
    return `@${trimmed.toLowerCase()}`;
  }
  function normalizeRemoteIdToken(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (/^\d+$/.test(trimmed)) {
      return trimmed;
    }
    const h = normalizeHandle(trimmed);
    if (!h || !/^[a-z0-9_]{1,30}$/i.test(h)) {
      return "";
    }
    return `@${h}`;
  }
  function readKvRaw(key) {
    try {
      if (typeof GM_getValue === "function") {
        const val = GM_getValue(key, void 0);
        if (val !== void 0 && val !== null) {
          return val;
        }
      }
    } catch {
    }
    try {
      if (typeof localStorage !== "undefined" && localStorage !== null) {
        const val = localStorage.getItem(key);
        if (val !== null) {
          return val;
        }
      }
    } catch {
    }
    return memoryKv.get(key);
  }
  function writeKvRaw(key, value) {
    const serialized = JSON.stringify(value);
    memoryKv.set(key, serialized);
    let wroteGm = false;
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, serialized);
        wroteGm = true;
      }
    } catch {
    }
    if (!wroteGm) {
      try {
        if (typeof localStorage !== "undefined" && localStorage !== null) {
          localStorage.setItem(key, serialized);
        }
      } catch {
      }
    }
  }
  function parseKvJson(raw) {
    if (raw === void 0 || raw === null) return null;
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (typeof raw === "object") {
      return raw;
    }
    return null;
  }
  function ensureKvHydrated() {
    if (kvHydrated) return;
    kvHydrated = true;
    const rawSettings = parseKvJson(readKvRaw(KV_SETTINGS_KEY));
    if (rawSettings) {
      currentSettings = mergeWithDefaultSettings(rawSettings);
      setUiLanguage(currentSettings.uiLanguage);
    }
    const rawStats = parseKvJson(readKvRaw(KV_STATS_KEY));
    if (rawStats) {
      currentStats = {
        localBlocked: Number(rawStats.localBlocked) || 0,
        aiBlocked: Number(rawStats.aiBlocked) || 0,
        aiEvaluated: Number(rawStats.aiEvaluated) || 0,
        factChecked: Number(rawStats.factChecked) || 0
      };
    }
  }
  function openIndexedDb() {
    if (typeof indexedDB === "undefined" || indexedDB === null) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      try {
        const request = indexedDB.open(IDB_NAME, IDB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_WHITELIST)) {
            db.createObjectStore(STORE_WHITELIST, { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains(STORE_BLACKLIST)) {
            db.createObjectStore(STORE_BLACKLIST, { keyPath: "userId" });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains(STORE_DECISIONS)) {
            db.createObjectStore(STORE_DECISIONS, { keyPath: "tweetId" });
          }
          if (!db.objectStoreNames.contains(STORE_FACT_CHECKS)) {
            db.createObjectStore(STORE_FACT_CHECKS, { keyPath: "tweetId" });
          }
          if (!db.objectStoreNames.contains(STORE_STRIKES)) {
            db.createObjectStore(STORE_STRIKES, { keyPath: "userId" });
          }
          if (!db.objectStoreNames.contains(STORE_RL_FEEDBACK)) {
            db.createObjectStore(STORE_RL_FEEDBACK, { keyPath: "id" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  function idbGetAll(db, storeName) {
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }
  function idbPut(db, storeName, value) {
    if (!db) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  function idbDelete(db, storeName, key) {
    if (!db) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  function putWhitelistInMemory(id, screenName) {
    const cleanHandle = normalizeHandle(screenName);
    const key = normalizeIdKey(id || (cleanHandle ? `@${cleanHandle}` : ""));
    if (!key) return null;
    const inferredHandle = cleanHandle || (key.startsWith("@") ? key.slice(1) : void 0);
    whitelistMap.set(key, inferredHandle);
    if (inferredHandle) {
      whitelistHandleIndex.set(inferredHandle, key);
    }
    return { id: key, ...inferredHandle ? { screenName: inferredHandle } : {} };
  }
  function putBlacklistInMemory(entry) {
    var _a, _b;
    const cleanHandle = normalizeHandle(entry.screenName);
    const rawUserId = ((_a = entry.userId) == null ? void 0 : _a.trim()) || (cleanHandle ? `@${cleanHandle}` : "");
    const key = normalizeIdKey(rawUserId);
    if (!key) return null;
    const normalizedEntry = {
      userId: key,
      screenName: cleanHandle || (key.startsWith("@") ? key.slice(1) : ""),
      displayName: ((_b = entry.displayName) == null ? void 0 : _b.trim()) || cleanHandle || key,
      reason: entry.reason || "违规账号",
      addedAt: typeof entry.addedAt === "number" ? entry.addedAt : Date.now(),
      source: entry.source === "auto" || entry.source === "cloud" ? entry.source : "manual"
    };
    const prev = localBlacklistMap.get(key);
    if (prev == null ? void 0 : prev.screenName) {
      blacklistHandleIndex.delete(normalizeHandle(prev.screenName));
    }
    localBlacklistMap.set(key, normalizedEntry);
    if (normalizedEntry.screenName) {
      blacklistHandleIndex.set(normalizedEntry.screenName, key);
    }
    return normalizedEntry;
  }
  async function initStorage() {
    kvHydrated = false;
    ensureKvHydrated();
    if (initPromise) {
      return initPromise;
    }
    initPromise = (async () => {
      dbInstance = await openIndexedDb();
      if (!dbInstance) return;
      const [whitelistRows, blacklistRows, metaRows, decisionRows, factRows, strikeRows, rlRows] = await Promise.all([
        idbGetAll(dbInstance, STORE_WHITELIST),
        idbGetAll(dbInstance, STORE_BLACKLIST),
        idbGetAll(dbInstance, STORE_META),
        idbGetAll(dbInstance, STORE_DECISIONS),
        idbGetAll(dbInstance, STORE_FACT_CHECKS),
        idbGetAll(dbInstance, STORE_STRIKES),
        idbGetAll(dbInstance, STORE_RL_FEEDBACK)
      ]);
      for (const row of whitelistRows) {
        if (row && typeof row.id === "string") {
          putWhitelistInMemory(row.id, row.screenName);
        }
      }
      for (const entry of blacklistRows) {
        if (entry && typeof entry.userId === "string") {
          putBlacklistInMemory(entry);
        }
      }
      for (const meta of metaRows) {
        if ((meta == null ? void 0 : meta.key) === "remote_blacklist" && Array.isArray(meta.ids)) {
          for (const id of meta.ids) {
            const tok = normalizeRemoteIdToken(id);
            if (tok) remoteBlacklistSet.add(tok);
          }
        }
      }
      const sortedDecisions = decisionRows.filter((d) => d && typeof d.tweetId === "string").sort((a, b) => (a.evaluatedAt || 0) - (b.evaluatedAt || 0)).slice(-MAX_DECISION_CACHE);
      for (const d of sortedDecisions) {
        decisionCache.set(d.tweetId, d);
      }
      const sortedFacts = factRows.filter((f) => f && typeof f.tweetId === "string").sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0)).slice(-MAX_FACT_CHECK_CACHE);
      for (const f of sortedFacts) {
        factCheckCache.set(f.tweetId, f);
      }
      for (const s of strikeRows) {
        if (s && typeof s.userId === "string" && typeof s.count === "number") {
          strikesMap.set(s.userId, s);
        }
      }
      const sortedRl = rlRows.filter((r) => r && typeof r.id === "string" && typeof r.tweetText === "string").sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-MAX_RL_FEEDBACK);
      for (const r of sortedRl) {
        rlFeedbackMap.set(r.id, r);
      }
    })();
    return initPromise;
  }
  function getSettings() {
    ensureKvHydrated();
    return cloneSettings(currentSettings);
  }
  async function saveSettings(partial) {
    ensureKvHydrated();
    const merged = mergeWithDefaultSettings({
      ...currentSettings,
      ...partial,
      categories: {
        ...currentSettings.categories,
        ...partial.categories ?? {}
      },
      rlCategoryOffsets: {
        ...currentSettings.rlCategoryOffsets,
        ...partial.rlCategoryOffsets ?? {}
      }
    });
    currentSettings = merged;
    setUiLanguage(currentSettings.uiLanguage);
    writeKvRaw(KV_SETTINGS_KEY, currentSettings);
    const snapshot = cloneSettings(currentSettings);
    for (const listener of settingsListeners) {
      try {
        listener(cloneSettings(snapshot));
      } catch {
      }
    }
    return snapshot;
  }
  function onSettingsChanged(cb) {
    settingsListeners.add(cb);
    return () => {
      settingsListeners.delete(cb);
    };
  }
  function isWhitelisted(userId, screenName) {
    const key = userId ? normalizeIdKey(userId) : "";
    if (key && whitelistMap.has(key)) {
      return true;
    }
    const cleanHandle = normalizeHandle(screenName) || (key.startsWith("@") ? key.slice(1) : "");
    if (cleanHandle) {
      if (whitelistMap.has(`@${cleanHandle}`) || whitelistHandleIndex.has(cleanHandle)) {
        return true;
      }
    }
    return false;
  }
  async function addWhitelist(userId, screenName) {
    const record = putWhitelistInMemory(userId, screenName);
    if (!record) return;
    await idbPut(dbInstance, STORE_WHITELIST, record);
  }
  async function removeWhitelist(userId) {
    const key = normalizeIdKey(userId);
    if (!key) return;
    const keysToDelete = /* @__PURE__ */ new Set();
    if (whitelistMap.has(key)) {
      keysToDelete.add(key);
    }
    const handle = key.startsWith("@") ? key.slice(1) : normalizeHandle(userId);
    if (handle) {
      const mappedKey = whitelistHandleIndex.get(handle);
      if (mappedKey) {
        keysToDelete.add(mappedKey);
      }
      if (whitelistMap.has(`@${handle}`)) {
        keysToDelete.add(`@${handle}`);
      }
    }
    for (const k of keysToDelete) {
      const associatedHandle = whitelistMap.get(k);
      whitelistMap.delete(k);
      if (associatedHandle && whitelistHandleIndex.get(associatedHandle) === k) {
        whitelistHandleIndex.delete(associatedHandle);
      }
      await idbDelete(dbInstance, STORE_WHITELIST, k);
    }
  }
  function getWhitelist() {
    return Array.from(whitelistMap.keys());
  }
  function isBlacklisted(userId, screenName) {
    const key = userId ? normalizeIdKey(userId) : "";
    const cleanHandle = normalizeHandle(screenName) || (key.startsWith("@") ? key.slice(1) : "");
    if (key) {
      const direct = localBlacklistMap.get(key);
      if (direct) return { ...direct };
    }
    if (cleanHandle) {
      const byAtKey = localBlacklistMap.get(`@${cleanHandle}`);
      if (byAtKey) return { ...byAtKey };
      const mappedId = blacklistHandleIndex.get(cleanHandle);
      if (mappedId) {
        const mappedEntry = localBlacklistMap.get(mappedId);
        if (mappedEntry) return { ...mappedEntry };
      }
    }
    const hitRemote = key && remoteBlacklistSet.has(key) || cleanHandle && remoteBlacklistSet.has(`@${cleanHandle}`);
    if (hitRemote) {
      return {
        userId: key || `@${cleanHandle}`,
        screenName: cleanHandle,
        displayName: cleanHandle ? `@${cleanHandle}` : key,
        reason: "云端共享黑名单",
        addedAt: 0,
        source: "cloud"
      };
    }
    return null;
  }
  async function addBlacklist(entry) {
    const normalized = putBlacklistInMemory(entry);
    if (!normalized) return;
    await idbPut(dbInstance, STORE_BLACKLIST, normalized);
  }
  async function removeBlacklist(userId) {
    const key = normalizeIdKey(userId);
    if (!key) return;
    const keysToDelete = /* @__PURE__ */ new Set();
    if (localBlacklistMap.has(key)) {
      keysToDelete.add(key);
    }
    const handle = key.startsWith("@") ? key.slice(1) : normalizeHandle(userId);
    if (handle) {
      const mapped = blacklistHandleIndex.get(handle);
      if (mapped) keysToDelete.add(mapped);
      if (localBlacklistMap.has(`@${handle}`)) {
        keysToDelete.add(`@${handle}`);
      }
    }
    for (const k of keysToDelete) {
      const existing = localBlacklistMap.get(k);
      localBlacklistMap.delete(k);
      if (existing == null ? void 0 : existing.screenName) {
        const h = normalizeHandle(existing.screenName);
        if (blacklistHandleIndex.get(h) === k) {
          blacklistHandleIndex.delete(h);
        }
      }
      strikesMap.delete(k);
      await Promise.all([
        idbDelete(dbInstance, STORE_BLACKLIST, k),
        idbDelete(dbInstance, STORE_STRIKES, k)
      ]);
    }
  }
  function getBlacklist() {
    return Array.from(localBlacklistMap.values()).map((entry) => ({ ...entry })).sort((a, b) => b.addedAt - a.addedAt);
  }
  async function setRemoteBlacklistIds(ids) {
    remoteBlacklistSet.clear();
    for (const raw of ids) {
      if (typeof raw === "string") {
        const tok = normalizeRemoteIdToken(raw);
        if (tok) remoteBlacklistSet.add(tok);
      }
    }
    await idbPut(dbInstance, STORE_META, {
      key: "remote_blacklist",
      ids: Array.from(remoteBlacklistSet)
    });
  }
  async function recordViolationAndMaybeBlacklist(author, reason, confidence) {
    var _a;
    const settings = getSettings();
    const threshold = settings.autoBlacklistStrikes;
    if (threshold <= 0) {
      return false;
    }
    const rawId = author.userId || (author.screenName ? `@${normalizeHandle(author.screenName)}` : "");
    const key = normalizeIdKey(rawId);
    if (!key) {
      return false;
    }
    if (author.following || isWhitelisted(key, author.screenName)) {
      return false;
    }
    if (localBlacklistMap.has(key)) {
      return false;
    }
    const prev = ((_a = strikesMap.get(key)) == null ? void 0 : _a.count) ?? 0;
    const nextCount = prev + 1;
    const strikeRecord = {
      userId: key,
      count: nextCount,
      updatedAt: Date.now()
    };
    strikesMap.set(key, strikeRecord);
    await idbPut(dbInstance, STORE_STRIKES, strikeRecord);
    const shouldBlacklist = threshold === 1 ? confidence >= 0.85 || nextCount >= 2 : nextCount >= threshold;
    if (!shouldBlacklist) {
      return false;
    }
    await addBlacklist({
      userId: key,
      screenName: author.screenName || "",
      displayName: author.displayName || author.screenName || key,
      reason,
      addedAt: Date.now(),
      source: "auto"
    });
    return true;
  }
  async function revertStrikeOnFalsePositive(author) {
    const rawId = author.userId || (author.screenName ? `@${normalizeHandle(author.screenName)}` : "");
    const key = normalizeIdKey(rawId);
    if (!key) return false;
    const existingStrike = strikesMap.get(key);
    const nextCount = existingStrike ? Math.max(0, existingStrike.count - 1) : 0;
    if (existingStrike) {
      if (nextCount === 0) {
        strikesMap.delete(key);
        await idbDelete(dbInstance, STORE_STRIKES, key);
      } else {
        const updated = {
          userId: key,
          count: nextCount,
          updatedAt: Date.now()
        };
        strikesMap.set(key, updated);
        await idbPut(dbInstance, STORE_STRIKES, updated);
      }
    }
    const bl = localBlacklistMap.get(key);
    const threshold = getSettings().autoBlacklistStrikes;
    if (bl && bl.source === "auto" && threshold > 0 && nextCount < threshold) {
      localBlacklistMap.delete(key);
      if (bl.screenName) {
        const h = normalizeHandle(bl.screenName);
        if (blacklistHandleIndex.get(h) === key) {
          blacklistHandleIndex.delete(h);
        }
      }
      await idbDelete(dbInstance, STORE_BLACKLIST, key);
      return true;
    }
    return false;
  }
  function getRlFeedbackEntries() {
    return Array.from(rlFeedbackMap.values()).map((entry) => ({ ...entry })).sort((a, b) => b.createdAt - a.createdAt);
  }
  async function addRlFeedbackEntry(entry) {
    if (!(entry == null ? void 0 : entry.id) || !entry.tweetText) return;
    const normalized = {
      ...entry,
      tweetText: entry.tweetText.trim().slice(0, 500),
      ...entry.contextText ? { contextText: entry.contextText.trim().slice(0, 300) } : {},
      createdAt: typeof entry.createdAt === "number" ? entry.createdAt : Date.now()
    };
    if (rlFeedbackMap.has(normalized.id)) {
      rlFeedbackMap.delete(normalized.id);
    } else if (rlFeedbackMap.size >= MAX_RL_FEEDBACK) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [id, item] of rlFeedbackMap.entries()) {
        if (item.createdAt < oldestTs) {
          oldestTs = item.createdAt;
          oldestId = id;
        }
      }
      if (oldestId) {
        rlFeedbackMap.delete(oldestId);
        void idbDelete(dbInstance, STORE_RL_FEEDBACK, oldestId);
      }
    }
    rlFeedbackMap.set(normalized.id, normalized);
    await idbPut(dbInstance, STORE_RL_FEEDBACK, normalized);
  }
  async function removeRlFeedbackEntry(id) {
    if (!id || !rlFeedbackMap.has(id)) return;
    rlFeedbackMap.delete(id);
    await idbDelete(dbInstance, STORE_RL_FEEDBACK, id);
  }
  async function clearRlFeedbackEntries() {
    const ids = Array.from(rlFeedbackMap.keys());
    rlFeedbackMap.clear();
    for (const id of ids) {
      await idbDelete(dbInstance, STORE_RL_FEEDBACK, id);
    }
  }
  function getCachedDecision(tweetId) {
    if (!tweetId) return null;
    const hit = decisionCache.get(tweetId);
    if (!hit) return null;
    decisionCache.delete(tweetId);
    decisionCache.set(tweetId, hit);
    return { ...hit };
  }
  async function setCachedDecision(decision) {
    if (!(decision == null ? void 0 : decision.tweetId)) return;
    if (decisionCache.has(decision.tweetId)) {
      decisionCache.delete(decision.tweetId);
    } else if (decisionCache.size >= MAX_DECISION_CACHE) {
      const oldestKey = decisionCache.keys().next().value;
      if (oldestKey !== void 0) {
        decisionCache.delete(oldestKey);
        void idbDelete(dbInstance, STORE_DECISIONS, oldestKey);
      }
    }
    const copy = { ...decision };
    decisionCache.set(copy.tweetId, copy);
    await idbPut(dbInstance, STORE_DECISIONS, copy);
  }
  function getCachedFactCheck(tweetId) {
    if (!tweetId) return null;
    const hit = factCheckCache.get(tweetId);
    if (!hit) return null;
    factCheckCache.delete(tweetId);
    factCheckCache.set(tweetId, hit);
    return {
      ...hit,
      citations: hit.citations.map((c) => ({ ...c }))
    };
  }
  async function setCachedFactCheck(result) {
    if (!(result == null ? void 0 : result.tweetId)) return;
    if (factCheckCache.has(result.tweetId)) {
      factCheckCache.delete(result.tweetId);
    } else if (factCheckCache.size >= MAX_FACT_CHECK_CACHE) {
      const oldestKey = factCheckCache.keys().next().value;
      if (oldestKey !== void 0) {
        factCheckCache.delete(oldestKey);
        void idbDelete(dbInstance, STORE_FACT_CHECKS, oldestKey);
      }
    }
    const copy = {
      ...result,
      citations: Array.isArray(result.citations) ? result.citations.map((c) => ({ ...c })) : []
    };
    factCheckCache.set(copy.tweetId, copy);
    await idbPut(dbInstance, STORE_FACT_CHECKS, copy);
  }
  function getStats() {
    ensureKvHydrated();
    return { ...currentStats };
  }
  async function incrementStats(delta) {
    ensureKvHydrated();
    currentStats = {
      localBlocked: currentStats.localBlocked + (Number(delta.localBlocked) || 0),
      aiBlocked: currentStats.aiBlocked + (Number(delta.aiBlocked) || 0),
      aiEvaluated: currentStats.aiEvaluated + (Number(delta.aiEvaluated) || 0),
      factChecked: currentStats.factChecked + (Number(delta.factChecked) || 0)
    };
    writeKvRaw(KV_STATS_KEY, currentStats);
  }
  function exportBackupJson() {
    ensureKvHydrated();
    const payload = {
      version: 2,
      exportedAt: Date.now(),
      blacklist: getBlacklist(),
      whitelist: getWhitelist(),
      whitelistKeywords: [...currentSettings.whitelistKeywords],
      customKeywords: [...currentSettings.customKeywords],
      rlFeedback: getRlFeedbackEntries(),
      rlCategoryOffsets: { ...currentSettings.rlCategoryOffsets },
      rlDistilledRules: currentSettings.rlDistilledRules
    };
    return JSON.stringify(payload, null, 2);
  }
  async function importBackupJson(jsonStr) {
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      throw new Error(tr("无效的 JSON 备份文件格式", "Invalid JSON backup file"));
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(tr("备份文件内容必须为 JSON 对象", "Backup file must contain a JSON object"));
    }
    const data = parsed;
    let blacklistAdded = 0;
    let whitelistAdded = 0;
    if (Array.isArray(data.blacklist)) {
      for (const item of data.blacklist) {
        if (!item || typeof item !== "object") continue;
        const entry = item;
        const cleanHandle = normalizeHandle(entry.screenName);
        const rawId = typeof entry.userId === "string" && entry.userId.trim() || (cleanHandle ? `@${cleanHandle}` : "");
        const key = normalizeIdKey(rawId);
        if (!key) continue;
        const alreadyExists = localBlacklistMap.has(key) || Boolean(cleanHandle) && blacklistHandleIndex.has(cleanHandle);
        if (!alreadyExists) {
          await addBlacklist({
            userId: key,
            screenName: typeof entry.screenName === "string" ? entry.screenName : "",
            displayName: typeof entry.displayName === "string" ? entry.displayName : typeof entry.screenName === "string" ? entry.screenName : key,
            reason: typeof entry.reason === "string" ? entry.reason : "备份导入",
            addedAt: typeof entry.addedAt === "number" ? entry.addedAt : Date.now(),
            source: entry.source === "auto" || entry.source === "cloud" || entry.source === "manual" ? entry.source : "manual"
          });
          blacklistAdded++;
        }
      }
    }
    if (Array.isArray(data.whitelist)) {
      for (const item of data.whitelist) {
        if (typeof item === "string") {
          const key = normalizeIdKey(item);
          if (key && !isWhitelisted(key)) {
            await addWhitelist(key);
            whitelistAdded++;
          }
        } else if (item && typeof item === "object") {
          const obj = item;
          const raw = obj.id || obj.userId || obj.screenName || "";
          const key = normalizeIdKey(raw);
          if (key && !isWhitelisted(key, obj.screenName)) {
            await addWhitelist(key, obj.screenName);
            whitelistAdded++;
          }
        }
      }
    }
    if (Array.isArray(data.whitelistKeywords) && data.whitelistKeywords.length > 0) {
      ensureKvHydrated();
      const mergedWhitelistKeywords = Array.from(
        /* @__PURE__ */ new Set([
          ...currentSettings.whitelistKeywords,
          ...data.whitelistKeywords.filter((k) => typeof k === "string" && k.trim().length > 0)
        ])
      );
      if (mergedWhitelistKeywords.length !== currentSettings.whitelistKeywords.length) {
        await saveSettings({ whitelistKeywords: mergedWhitelistKeywords });
      }
    }
    if (Array.isArray(data.customKeywords) && data.customKeywords.length > 0) {
      ensureKvHydrated();
      const mergedKeywords = Array.from(
        /* @__PURE__ */ new Set([
          ...currentSettings.customKeywords,
          ...data.customKeywords.filter((k) => typeof k === "string" && k.trim().length > 0)
        ])
      );
      if (mergedKeywords.length !== currentSettings.customKeywords.length) {
        await saveSettings({ customKeywords: mergedKeywords });
      }
    }
    if (Array.isArray(data.rlFeedback) && data.rlFeedback.length > 0) {
      for (const rawItem of data.rlFeedback) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const item = rawItem;
        if (typeof item.id !== "string" || !item.id.trim() || typeof item.tweetText !== "string" || !item.tweetText.trim()) {
          continue;
        }
        if (rlFeedbackMap.has(item.id)) continue;
        const verdict = item.verdict === "block" ? "block" : "allow";
        const targetCategory = item.targetCategory === "direct_abuse" || item.targetCategory === "propaganda_troll" || item.targetCategory === "ai_slop" || item.targetCategory === "normal_or_irony" ? item.targetCategory : verdict === "allow" ? "normal_or_irony" : "propaganda_troll";
        await addRlFeedbackEntry({
          id: item.id,
          tweetText: item.tweetText,
          ...typeof item.contextText === "string" && item.contextText.trim() ? { contextText: item.contextText } : {},
          ...typeof item.authorHandle === "string" && item.authorHandle.trim() ? { authorHandle: item.authorHandle } : {},
          verdict,
          ...item.originalCategory ? { originalCategory: item.originalCategory } : {},
          targetCategory,
          createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now()
        });
      }
    }
    if (data.rlCategoryOffsets && typeof data.rlCategoryOffsets === "object") {
      ensureKvHydrated();
      const isDefaultOffsets = currentSettings.rlCategoryOffsets.direct_abuse === 0 && currentSettings.rlCategoryOffsets.propaganda_troll === 0 && currentSettings.rlCategoryOffsets.ai_slop === 0;
      if (isDefaultOffsets) {
        await saveSettings({
          rlCategoryOffsets: normalizeRlOffsets(data.rlCategoryOffsets)
        });
      }
    }
    if (typeof data.rlDistilledRules === "string" && data.rlDistilledRules.trim()) {
      ensureKvHydrated();
      if (!currentSettings.rlDistilledRules.trim()) {
        await saveSettings({ rlDistilledRules: data.rlDistilledRules.trim() });
      }
    }
    return { blacklistAdded, whitelistAdded };
  }
  const ELON_AD_ACCOUNTS = /* @__PURE__ */ new Set([
    "starlink",
    "spacex",
    "tesla",
    "tesla_ai",
    "teslacharging",
    "teslasolar",
    "premium",
    "verified",
    "x",
    "xmoney",
    "xbusiness",
    "grok",
    "xai"
  ]);
  const ELON_AD_DOMAINS = ["starlink.com", "spacex.com", "tesla.com", "tesla.cn", "grok.com", "x.ai"];
  const X_PRODUCT_PATH_RE = /^\/i\/(?:premium|premium_sign_up|verified|verified-choose|money|grok)(?:[/?#]|$)/i;
  const ELON_PRODUCT_TEXT_RE = /\bstarlink\b|\bx\s*premium\b|\bpremium\s*\+|\bx\s*money\b|\btesla\b|\bcybertruck\b|\bcybercab\b|\bmodel\s*[3syx]\b|\bfull\s*self[-\s]?driving\b|\bsuper\s*grok\b|\bgrok\b|\bxai\b|星链|特斯拉|赛博皮卡|X\s*(?:会员|會員)|高级会员/i;
  function hostMatches(host) {
    const h = host.toLowerCase().replace(/^www\./, "");
    return ELON_AD_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
  }
  function isElonProductUrl(raw) {
    const value = (raw || "").trim();
    if (!value) return false;
    let url;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    } catch {
      return false;
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (hostMatches(host)) return true;
    if (host === "money.x.com") return true;
    if (host === "x.com" || host === "twitter.com" || host === "mobile.x.com" || host === "mobile.twitter.com") {
      return X_PRODUCT_PATH_RE.test(url.pathname);
    }
    return false;
  }
  function detectElonAd(tweet) {
    if (!tweet.isPromoted) return null;
    const handle = (tweet.author.screenName || "").replace(/^@+/, "").toLowerCase();
    if (handle && ELON_AD_ACCOUNTS.has(handle)) return "account";
    if ((tweet.linkUrls || []).some(isElonProductUrl)) return "link";
    if (ELON_PRODUCT_TEXT_RE.test(`${tweet.text || ""}
${tweet.author.displayName || ""}`)) {
      return "text";
    }
    return null;
  }
  const HARMLESS_SHORT_REACTIONS = /* @__PURE__ */ new Set([
    "哈哈",
    "哈哈哈",
    "哈哈哈哈",
    "笑死",
    "好",
    "好的",
    "好耶",
    "赞",
    "点赞",
    "牛",
    "牛逼",
    "牛啊",
    "厉害",
    "支持",
    "顶",
    "沙发",
    "插眼",
    "码住",
    "收藏",
    "已收藏",
    "感谢",
    "谢谢",
    "感谢分享",
    "谢谢分享",
    "学习了",
    "受教了",
    "确实",
    "同意",
    "真实",
    "太真实",
    "mark",
    "mk",
    "cy",
    "lol",
    "lmao",
    "rofl",
    "nice",
    "cool",
    "good",
    "great",
    "true",
    "real",
    "based",
    "facts",
    "yes",
    "yep",
    "yup",
    "wow",
    "thx",
    "thanks",
    "ty",
    "+1",
    "6",
    "666",
    "6666"
  ]);
  const DIRECT_ABUSE_PATTERNS = [
    /操你妈/,
    /肏你妈/,
    /草泥马/,
    /曹尼玛/,
    /日你妈/,
    /你妈死了/,
    /亲妈死了/,
    /死全家/,
    /全家暴毙/,
    /全家死光/,
    /死妈玩意/,
    /傻逼东西/,
    /傻屄东西/,
    /狗杂种/,
    /杂种东西/,
    /脑残玩意/,
    /智障玩意/,
    /贱畜/,
    /畜生不如/,
    /去死吧你/,
    /(?:^|[^a-z0-9])nmsl(?:$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])cnmb?(?:$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])kys(?:$|[^a-z0-9])/i,
    /\bkill\s+yourself\b/i,
    /\bgo\s+kill\s+yourself\b/i,
    /\bfuck\s+your\s+mother\b/i
  ];
  const BOT_COMMERCIAL_SPAM_REGEX = /(?:看我主页|点我头像|私信领|免费领取|同城上门|同城约炮|全国可飞|电报群|飞机群|成人福利|黄推福利|t\.me\/[a-z0-9_]+|wa\.me\/\d+|check\s+my\s+(?:bio|pinned)|dm\s+me\s+for\s+(?:promo|signals)|100x\s*gem\s*airdrop)/i;
  const BOT_TROLL_SLOGAN_REGEX = /(?:行走的50万|行走的五十万|收了多少美刀|狗粮断了|美狗汉奸|汉奸卖国贼|殖人蛙蛙|留岛不留人|1450收钱)/i;
  function stripQuotedSpans(text) {
    return text.replace(/“[^”]*”/g, " ").replace(/‘[^’]*’/g, " ").replace(/「[^」]*」/g, " ").replace(/『[^』]*』/g, " ").replace(/"[^"\r\n]*"/g, " ").replace(/(?:^|[\s，。！？：；、(（])'[^'\r\n]+'(?=$|[\s，。！？：；、)）.,!?;:])/g, " ");
  }
  function stripMentionsAndUrls(text) {
    return text.replace(/https?:\/\/\S+/gi, " ").replace(/@[a-zA-Z0-9_]{1,30}/g, " ").trim();
  }
  function isPureEmojiOrPunctuation(text) {
    if (!text) return true;
    const remaining = text.replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").trim();
    return remaining.length === 0;
  }
  function hasBotAccountProfileIndicators(tweet) {
    const { author } = tweet;
    const hasLongDigitSuffix = /\d{7,}$/.test(author.screenName || "");
    if (author.defaultAvatar && hasLongDigitSuffix) {
      return true;
    }
    if (hasLongDigitSuffix && typeof author.followersCount === "number" && author.followersCount <= 2 && typeof author.followingCount === "number" && author.followingCount >= 200) {
      return true;
    }
    const profileBlob = `${author.displayName || ""} ${author.bio || ""}`;
    if (BOT_COMMERCIAL_SPAM_REGEX.test(profileBlob)) {
      return true;
    }
    return false;
  }
  function matchCustomKeyword(text, patterns) {
    if (!text || patterns.length === 0) return null;
    const lowerText = text.toLowerCase();
    for (const raw of patterns) {
      const keyword = raw.trim();
      if (!keyword) continue;
      if (keyword.length > 2 && keyword.startsWith("/")) {
        const lastSlash = keyword.lastIndexOf("/");
        if (lastSlash > 1) {
          const body = keyword.slice(1, lastSlash);
          const rawFlags = keyword.slice(lastSlash + 1);
          if (/^[gimsuyv]*$/.test(rawFlags)) {
            try {
              const safeFlags = rawFlags.replace(/[gy]/g, "");
              const regex = new RegExp(body, safeFlags || "i");
              if (regex.test(text)) {
                return keyword;
              }
              continue;
            } catch {
            }
          }
        }
      }
      if (lowerText.includes(keyword.toLowerCase())) {
        return keyword;
      }
    }
    return null;
  }
  const RI_START = 127462;
  const RI_END = 127487;
  const RI_C = 127464;
  const RI_N = 127475;
  const VARIATION_SELECTOR_16 = 65039;
  function containsChinaFlagEmoji(text) {
    if (!text) return false;
    let currentRun = [];
    const hasChinaPair = (run) => {
      for (let i = 0; i + 1 < run.length; i += 2) {
        if (run[i] === RI_C && run[i + 1] === RI_N) {
          return true;
        }
      }
      return false;
    };
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp === void 0) continue;
      if (cp >= RI_START && cp <= RI_END) {
        currentRun.push(cp);
      } else if (cp === VARIATION_SELECTOR_16 && currentRun.length > 0) {
        continue;
      } else if (currentRun.length > 0) {
        if (hasChinaPair(currentRun)) return true;
        currentRun = [];
      }
    }
    return currentRun.length > 0 && hasChinaPair(currentRun);
  }
  function matchKeywordWhitelist(tweet, patterns) {
    if (patterns.length === 0) return null;
    const byText = matchCustomKeyword(tweet.text, patterns);
    if (byText) return byText;
    const byDisplay = matchCustomKeyword(tweet.author.displayName, patterns);
    if (byDisplay) return byDisplay;
    if (tweet.author.screenName) {
      const handleWithAt = `@${tweet.author.screenName.replace(/^@+/, "")}`;
      return matchCustomKeyword(handleWithAt, patterns);
    }
    return null;
  }
  function matchDirectAbuseOutsideQuotes(text) {
    if (!text) return false;
    const unquoted = stripQuotedSpans(text);
    if (!unquoted.trim()) return false;
    return DIRECT_ABUSE_PATTERNS.some((pattern) => pattern.test(unquoted));
  }
  function runLocalFunnel(tweet, settings, isMainFocalTweet) {
    const now = Date.now();
    if (!settings.enabled || isMainFocalTweet) {
      return {
        tweetId: tweet.tweetId,
        blocked: false,
        category: "normal_or_irony",
        reasonLabel: "主贴放行",
        confidence: 1,
        source: "whitelist",
        evaluatedAt: now
      };
    }
    const { author } = tweet;
    const manuallyWhitelisted = isWhitelisted(author.userId, author.screenName);
    const followingWhitelisted = Boolean(settings.autoWhitelistFollowing && author.following);
    const blacklistEntry = !manuallyWhitelisted && !followingWhitelisted ? isBlacklisted(author.userId, author.screenName) : null;
    if (manuallyWhitelisted) {
      return {
        tweetId: tweet.tweetId,
        blocked: false,
        category: "normal_or_irony",
        reasonLabel: "白名单放行",
        confidence: 1,
        source: "whitelist",
        evaluatedAt: now
      };
    }
    if (!blacklistEntry) {
      const earlyCached = getCachedDecision(tweet.tweetId);
      if (earlyCached && earlyCached.source === "user_feedback") {
        const aiCatDisabled = earlyCached.blocked && (earlyCached.category === "direct_abuse" || earlyCached.category === "propaganda_troll" || earlyCached.category === "ai_slop") && !settings.categories[earlyCached.category];
        if (!aiCatDisabled) {
          return {
            ...earlyCached
          };
        }
      }
    }
    if (settings.categories.elon_ads && detectElonAd(tweet)) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: "elon_ad",
        reasonLabel: "马一龙广告拦截",
        confidence: 1,
        source: "local_rule",
        evaluatedAt: now
      };
    }
    if (followingWhitelisted) {
      return {
        tweetId: tweet.tweetId,
        blocked: false,
        category: "normal_or_irony",
        reasonLabel: "已关注账号放行",
        confidence: 1,
        source: "whitelist",
        evaluatedAt: now
      };
    }
    if (blacklistEntry) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: "blacklist",
        reasonLabel: blacklistEntry.source === "cloud" ? "云端黑名单拦截" : "本地黑名单拦截",
        confidence: 1,
        source: "blacklist",
        evaluatedAt: now
      };
    }
    if (settings.whitelistKeywordsEnabled && settings.whitelistKeywords.length > 0) {
      const matchedWl = matchKeywordWhitelist(tweet, settings.whitelistKeywords);
      if (matchedWl) {
        return {
          tweetId: tweet.tweetId,
          blocked: false,
          category: "normal_or_irony",
          reasonLabel: "命中关键词白名单放行",
          confidence: 1,
          source: "whitelist",
          evaluatedAt: now
        };
      }
    }
    if (settings.blockChinaFlagInId && (containsChinaFlagEmoji(author.displayName) || containsChinaFlagEmoji(author.screenName))) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: "china_flag_id",
        reasonLabel: "ID 含中国国旗拦截",
        confidence: 1,
        source: "local_rule",
        evaluatedAt: now
      };
    }
    if (settings.categories.custom_keyword && settings.customKeywords.length > 0) {
      const matchedKw = matchCustomKeyword(tweet.text, settings.customKeywords);
      if (matchedKw) {
        return {
          tweetId: tweet.tweetId,
          blocked: true,
          category: "custom_keyword",
          reasonLabel: "命中自定义屏蔽词",
          confidence: 1,
          source: "local_rule",
          evaluatedAt: now
        };
      }
    }
    if (settings.categories.direct_abuse && matchDirectAbuseOutsideQuotes(tweet.text)) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: "direct_abuse",
        reasonLabel: "直球辱骂/人身攻击",
        confidence: 0.98,
        source: "local_rule",
        evaluatedAt: now
      };
    }
    const isSuspiciousBurnerProfile = Boolean(author.defaultAvatar) && /\d{7,}$/.test(author.screenName || "");
    if (isSuspiciousBurnerProfile) {
      if (settings.categories.propaganda_troll && BOT_TROLL_SLOGAN_REGEX.test(stripQuotedSpans(tweet.text))) {
        return {
          tweetId: tweet.tweetId,
          blocked: true,
          category: "propaganda_troll",
          reasonLabel: "高危网评/水军号拦截",
          confidence: 0.93,
          source: "local_rule",
          evaluatedAt: now
        };
      }
      if ((settings.categories.ai_slop || settings.categories.propaganda_troll) && BOT_COMMERCIAL_SPAM_REGEX.test(`${tweet.text} ${author.bio || ""}`)) {
        return {
          tweetId: tweet.tweetId,
          blocked: true,
          category: settings.categories.ai_slop ? "ai_slop" : "propaganda_troll",
          reasonLabel: "高危垃圾引流机器人",
          confidence: 0.95,
          source: "local_rule",
          evaluatedAt: now
        };
      }
    }
    const strippedText = stripMentionsAndUrls(tweet.text);
    const normalizedShort = strippedText.replace(/[。.!！~～?？,，、]+$/g, "").trim().toLowerCase();
    const isHarmlessShort = strippedText.length === 0 || isPureEmojiOrPunctuation(strippedText) || normalizedShort.length <= 6 && HARMLESS_SHORT_REACTIONS.has(normalizedShort);
    if (isHarmlessShort && !hasBotAccountProfileIndicators(tweet)) {
      return {
        tweetId: tweet.tweetId,
        blocked: false,
        category: "normal_or_irony",
        reasonLabel: "短评无害放行",
        confidence: 0.95,
        source: "local_rule",
        evaluatedAt: now
      };
    }
    const cached = getCachedDecision(tweet.tweetId);
    if (cached && cached.source === "ai") {
      const aiCatDisabled = cached.blocked && (cached.category === "direct_abuse" || cached.category === "propaganda_troll" || cached.category === "ai_slop") && !settings.categories[cached.category];
      if (!aiCatDisabled) {
        return {
          ...cached,
          source: "cache"
        };
      }
    }
    return null;
  }
  const GIST_BACKUP_FILENAME = "x-comment-shield-backup.json";
  const GITHUB_API_BASE = "https://api.github.com";
  const MAX_SUBSCRIPTION_CHARS = 5e6;
  const MAX_IDS_PER_SUBSCRIPTION = 2e5;
  const CSV_HEADER_TOKENS = /* @__PURE__ */ new Set([
    "id",
    "userid",
    "user_id",
    "rest_id",
    "restid",
    "screen_name",
    "screenname",
    "handle",
    "username",
    "name",
    "reason",
    "source",
    "added_at",
    "addedat"
  ]);
  function httpRequestText(url, options = {}) {
    const method = options.method ?? "GET";
    const headers = options.headers ?? {};
    const timeout = options.timeoutMs ?? 15e3;
    if (typeof GM_xmlhttpRequest === "function") {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method,
          url,
          headers,
          data: options.body,
          timeout,
          onload: (resp) => {
            resolve({
              status: resp.status,
              text: typeof resp.responseText === "string" ? resp.responseText : ""
            });
          },
          onerror: (err) => {
            reject(new Error(tr(`网络请求失败 (${url}): ${String(err)}`, `Network request failed (${url}): ${String(err)}`)));
          },
          ontimeout: () => {
            reject(new Error(tr(`网络请求超时 (${url})`, `Network request timed out (${url})`)));
          }
        });
      });
    }
    return (async () => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: options.body,
          ...controller ? { signal: controller.signal } : {}
        });
        const text = await res.text();
        return { status: res.status, text };
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
  }
  function collectIdsFromJsonItem(item, out) {
    if (typeof item === "string" || typeof item === "number") {
      const tok = normalizeRemoteIdToken(String(item));
      if (tok && !CSV_HEADER_TOKENS.has(tok.replace(/^@/, ""))) {
        out.add(tok);
      }
      return;
    }
    if (item && typeof item === "object") {
      const rec = item;
      const candidateFields = [
        rec.userId,
        rec.user_id,
        rec.rest_id,
        rec.restId,
        rec.id,
        rec.screen_name,
        rec.screenName,
        rec.handle,
        rec.username
      ];
      for (const field of candidateFields) {
        if (typeof field === "string" || typeof field === "number") {
          const str = String(field).trim();
          if (!str) continue;
          const isHandleField = field === rec.screen_name || field === rec.screenName || field === rec.handle || field === rec.username;
          const tok = normalizeRemoteIdToken(isHandleField && !/^\d+$/.test(str) ? `@${str}` : str);
          if (tok) {
            out.add(tok);
          }
        }
      }
    }
  }
  function parseSubscriptionContent(rawText) {
    const trimmed = rawText.trim();
    if (!trimmed) return [];
    const collected = /* @__PURE__ */ new Set();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        let list = null;
        if (Array.isArray(parsed)) {
          list = parsed;
        } else if (parsed && typeof parsed === "object") {
          const obj = parsed;
          for (const key of ["blacklist", "users", "ids", "data", "items"]) {
            if (Array.isArray(obj[key])) {
              list = obj[key];
              break;
            }
          }
        }
        if (list) {
          for (const entry of list) {
            collectIdsFromJsonItem(entry, collected);
          }
          return Array.from(collected);
        }
      } catch {
      }
    }
    const lines = trimmed.split(/\r?\n/);
    for (const rawLine of lines) {
      const withoutComment = rawLine.replace(/(?:^|[\s,])#.*$/, "").trim();
      if (!withoutComment || withoutComment.startsWith("//")) {
        continue;
      }
      const columns = withoutComment.split(/[,\t;]/).map((col) => col.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      if (columns.length === 0) continue;
      if (columns.every((c) => CSV_HEADER_TOKENS.has(c.toLowerCase()))) {
        continue;
      }
      if (CSV_HEADER_TOKENS.has(columns[0].toLowerCase()) && columns.length > 1) {
        continue;
      }
      const maxCols = Math.min(columns.length, 2);
      for (let i = 0; i < maxCols; i++) {
        const cell = columns[i];
        if (!cell || CSV_HEADER_TOKENS.has(cell.toLowerCase())) continue;
        if (/^\d+$/.test(cell)) {
          collected.add(cell);
        } else if (/^@?[a-zA-Z0-9_]{1,20}$/.test(cell)) {
          const lower = cell.replace(/^@/, "").toLowerCase();
          if (i === 1 && (lower === "auto" || lower === "manual" || lower === "cloud")) {
            continue;
          }
          const tok = normalizeRemoteIdToken(`@${lower}`);
          if (tok) collected.add(tok);
        }
      }
    }
    return Array.from(collected);
  }
  async function syncAllSubscriptions(settings) {
    var _a;
    const allRemoteIds = /* @__PURE__ */ new Set();
    const updatedSources = [];
    for (const sub of settings.subscriptions) {
      const cleanUrl = (_a = sub.url) == null ? void 0 : _a.trim();
      if (!sub.enabled || !cleanUrl) {
        updatedSources.push({ ...sub });
        continue;
      }
      const res = await httpRequestText(cleanUrl, {
        method: "GET",
        headers: { Accept: "application/json, text/plain, */*" }
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(tr(`订阅源拉取失败 (${sub.name || cleanUrl}): HTTP ${res.status}`, `Failed to fetch subscription (${sub.name || cleanUrl}): HTTP ${res.status}`));
      }
      if (res.text.length > MAX_SUBSCRIPTION_CHARS) {
        throw new Error(tr(`订阅源过大，已拒绝 (${sub.name || cleanUrl})`, `Subscription too large, rejected (${sub.name || cleanUrl})`));
      }
      const ids = parseSubscriptionContent(res.text);
      if (ids.length > MAX_IDS_PER_SUBSCRIPTION) {
        throw new Error(tr(`订阅源条目过多，已拒绝 (${sub.name || cleanUrl}): ${ids.length}`, `Subscription has too many entries, rejected (${sub.name || cleanUrl}): ${ids.length}`));
      }
      for (const id of ids) {
        allRemoteIds.add(id);
      }
      updatedSources.push({
        ...sub,
        url: cleanUrl,
        lastSyncedAt: Date.now(),
        count: ids.length
      });
    }
    await setRemoteBlacklistIds(Array.from(allRemoteIds));
    await saveSettings({ subscriptions: updatedSources });
    return {
      totalIds: allRemoteIds.size,
      updatedSources
    };
  }
  async function syncWithGist(settings) {
    var _a, _b, _c, _d;
    const token = (_a = settings.gistToken) == null ? void 0 : _a.trim();
    if (!token) {
      throw new Error(tr("请先填写 GitHub Personal Access Token (需勾选 gist 权限)", "Enter a GitHub Personal Access Token first (with gist scope)"));
    }
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    const existingGistId = (_b = settings.gistId) == null ? void 0 : _b.trim();
    if (existingGistId) {
      const getRes = await httpRequestText(
        `${GITHUB_API_BASE}/gists/${encodeURIComponent(existingGistId)}`,
        {
          method: "GET",
          headers
        }
      );
      if (getRes.status < 200 || getRes.status >= 300) {
        throw new Error(tr(`读取 GitHub Gist 失败: HTTP ${getRes.status}`, `Failed to read GitHub Gist: HTTP ${getRes.status}`));
      }
      const gistData = JSON.parse(getRes.text);
      const remoteFile = (_c = gistData.files) == null ? void 0 : _c[GIST_BACKUP_FILENAME];
      if ((remoteFile == null ? void 0 : remoteFile.content) && remoteFile.content.trim()) {
        await importBackupJson(remoteFile.content);
      }
      const mergedPayload = exportBackupJson();
      const patchRes = await httpRequestText(
        `${GITHUB_API_BASE}/gists/${encodeURIComponent(existingGistId)}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            description: "X Comment Shield 黑白名单与配置同步备份",
            files: {
              [GIST_BACKUP_FILENAME]: {
                content: mergedPayload
              }
            }
          })
        }
      );
      if (patchRes.status < 200 || patchRes.status >= 300) {
        throw new Error(tr(`更新 GitHub Gist 失败: HTTP ${patchRes.status}`, `Failed to update GitHub Gist: HTTP ${patchRes.status}`));
      }
      const mergedCount2 = getBlacklist().length + getWhitelist().length;
      return {
        gistId: existingGistId,
        mergedCount: mergedCount2
      };
    }
    const initialPayload = exportBackupJson();
    const createRes = await httpRequestText(`${GITHUB_API_BASE}/gists`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        description: "X Comment Shield 黑白名单与配置同步备份",
        public: false,
        files: {
          [GIST_BACKUP_FILENAME]: {
            content: initialPayload
          }
        }
      })
    });
    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(tr(`创建 GitHub Gist 失败: HTTP ${createRes.status}`, `Failed to create GitHub Gist: HTTP ${createRes.status}`));
    }
    const createdGist = JSON.parse(createRes.text);
    const newGistId = (_d = createdGist.id) == null ? void 0 : _d.trim();
    if (!newGistId) {
      throw new Error(tr("GitHub Gist 创建响应缺少 id 字段", "GitHub Gist create response is missing the id field"));
    }
    await saveSettings({ gistId: newGistId });
    const mergedCount = getBlacklist().length + getWhitelist().length;
    return {
      gistId: newGistId,
      mergedCount
    };
  }
  const DEFAULT_JSON_TIMEOUT_MS = 2e4;
  const DEFAULT_IMAGE_TIMEOUT_MS = 12e3;
  function createAbortError() {
    const err = new Error("Request aborted");
    err.name = "AbortError";
    return err;
  }
  function resolveGmXhr() {
    if (typeof GM_xmlhttpRequest === "function") {
      return GM_xmlhttpRequest;
    }
    const g = globalThis;
    if (typeof g.GM_xmlhttpRequest === "function") {
      return g.GM_xmlhttpRequest;
    }
    return null;
  }
  function extractErrorMessage(status, rawText) {
    var _a;
    const trimmed = (rawText || "").trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof (parsed == null ? void 0 : parsed.error) === "object" && ((_a = parsed.error) == null ? void 0 : _a.message)) {
          return `HTTP ${status}: ${parsed.error.message}`;
        }
        if (typeof (parsed == null ? void 0 : parsed.error) === "string") {
          return `HTTP ${status}: ${parsed.error}`;
        }
        if (typeof (parsed == null ? void 0 : parsed.message) === "string") {
          return `HTTP ${status}: ${parsed.message}`;
        }
      } catch {
      }
      return `HTTP ${status}: ${trimmed.slice(0, 240)}`;
    }
    return `HTTP ${status}`;
  }
  async function httpPostJson(url, body, headers, timeoutMs = DEFAULT_JSON_TIMEOUT_MS, signal) {
    if (signal == null ? void 0 : signal.aborted) {
      throw createAbortError();
    }
    const finalHeaders = {
      "Content-Type": "application/json",
      ...headers
    };
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const gmXhr = resolveGmXhr();
    if (gmXhr) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let reqHandle;
        const onAbort = () => {
          var _a;
          if (settled) return;
          settled = true;
          cleanup();
          try {
            (_a = reqHandle == null ? void 0 : reqHandle.abort) == null ? void 0 : _a.call(reqHandle);
          } catch {
          }
          reject(createAbortError());
        };
        const cleanup = () => {
          signal == null ? void 0 : signal.removeEventListener("abort", onAbort);
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        reqHandle = gmXhr({
          method: "POST",
          url,
          headers: finalHeaders,
          data: payload,
          responseType: "text",
          timeout: timeoutMs,
          onload: (res) => {
            if (settled) return;
            settled = true;
            cleanup();
            const text = typeof res.responseText === "string" && res.responseText.length > 0 ? res.responseText : typeof res.response === "string" ? res.response : "";
            if (res.status < 200 || res.status >= 300) {
              reject(new Error(extractErrorMessage(res.status, text)));
              return;
            }
            if (res.response && typeof res.response === "object" && !text) {
              resolve(res.response);
              return;
            }
            try {
              resolve(JSON.parse(text));
            } catch {
              reject(new Error("Invalid JSON response from API"));
            }
          },
          onerror: () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`Network error while requesting ${url}`));
          },
          ontimeout: () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`Request timed out after ${timeoutMs}ms`));
          }
        });
      });
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: finalHeaders,
        body: payload,
        signal: controller.signal
      });
      const rawText = typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
      if (!res.ok) {
        throw new Error(extractErrorMessage(res.status, rawText));
      }
      try {
        return JSON.parse(rawText);
      } catch {
        throw new Error("Invalid JSON response from API");
      }
    } catch (err) {
      if (signal == null ? void 0 : signal.aborted) {
        throw createAbortError();
      }
      if (timedOut || err instanceof Error && err.name === "AbortError") {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal == null ? void 0 : signal.removeEventListener("abort", onExternalAbort);
    }
  }
  function parseContentTypeHeader(rawHeaders) {
    var _a;
    if (!rawHeaders) return void 0;
    const match = rawHeaders.match(/^\s*content-type\s*:\s*([^\r\n;]+)/im);
    return (_a = match == null ? void 0 : match[1]) == null ? void 0 : _a.trim().toLowerCase();
  }
  function detectImageMimeType(bytes, headerContentType, url) {
    if (bytes.length >= 4) {
      if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
        return "image/jpeg";
      }
      if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
        return "image/png";
      }
      if (bytes.length >= 12 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) {
        return "image/webp";
      }
      if (bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70) {
        return "image/gif";
      }
    }
    const ct = (headerContentType == null ? void 0 : headerContentType.toLowerCase()) ?? "";
    if (ct.includes("image/png")) return "image/png";
    if (ct.includes("image/webp")) return "image/webp";
    if (ct.includes("image/gif")) return "image/gif";
    if (ct.includes("image/jpeg") || ct.includes("image/jpg")) return "image/jpeg";
    const lowerUrl = (url || "").toLowerCase();
    if (lowerUrl.includes("format=png") || /\.png(?:\?|$)/.test(lowerUrl)) {
      return "image/png";
    }
    if (lowerUrl.includes("format=webp") || /\.webp(?:\?|$)/.test(lowerUrl)) {
      return "image/webp";
    }
    if (lowerUrl.includes("format=gif") || /\.gif(?:\?|$)/.test(lowerUrl)) {
      return "image/gif";
    }
    return "image/jpeg";
  }
  function uint8ArrayToBase64(bytes) {
    const CHUNK_SIZE = 32768;
    const chunks = [];
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const slice = bytes.subarray(i, i + CHUNK_SIZE);
      chunks.push(String.fromCharCode(...slice));
    }
    return btoa(chunks.join(""));
  }
  async function httpRequestBinary(url, timeoutMs, signal) {
    var _a, _b;
    if (signal == null ? void 0 : signal.aborted) {
      throw createAbortError();
    }
    const gmXhr = resolveGmXhr();
    if (gmXhr) {
      return new Promise((resolve, reject) => {
        let settled = false;
        let reqHandle;
        const onAbort = () => {
          var _a2;
          if (settled) return;
          settled = true;
          cleanup();
          try {
            (_a2 = reqHandle == null ? void 0 : reqHandle.abort) == null ? void 0 : _a2.call(reqHandle);
          } catch {
          }
          reject(createAbortError());
        };
        const cleanup = () => {
          signal == null ? void 0 : signal.removeEventListener("abort", onAbort);
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        reqHandle = gmXhr({
          method: "GET",
          url,
          responseType: "arraybuffer",
          timeout: timeoutMs,
          onload: (res) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (res.status < 200 || res.status >= 300) {
              reject(new Error(`HTTP ${res.status}`));
              return;
            }
            const raw = res.response;
            let bytes = null;
            if (raw instanceof ArrayBuffer) {
              bytes = new Uint8Array(raw);
            } else if (ArrayBuffer.isView(raw)) {
              bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
            }
            if (!bytes || bytes.byteLength === 0) {
              reject(new Error("Empty binary response"));
              return;
            }
            resolve({
              bytes,
              contentType: parseContentTypeHeader(res.responseHeaders)
            });
          },
          onerror: () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("Binary network error"));
          },
          ontimeout: () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error("Binary request timeout"));
          }
        });
      });
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const res = await fetch(url, {
        method: "GET",
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength === 0) {
        throw new Error("Empty binary response");
      }
      const contentType = ((_b = (_a = res.headers) == null ? void 0 : _a.get) == null ? void 0 : _b.call(_a, "content-type")) ?? void 0;
      return { bytes, contentType };
    } catch (err) {
      if (signal == null ? void 0 : signal.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        throw new Error("Binary request timeout");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal == null ? void 0 : signal.removeEventListener("abort", onExternalAbort);
    }
  }
  async function httpGetBase64Image(url, timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS, signal) {
    if (signal == null ? void 0 : signal.aborted) {
      throw createAbortError();
    }
    if (!url || !/^https?:\/\//i.test(url.trim())) {
      return null;
    }
    try {
      const { bytes, contentType } = await httpRequestBinary(url.trim(), timeoutMs, signal);
      const mimeType = detectImageMimeType(bytes, contentType, url);
      const data = uint8ArrayToBase64(bytes);
      if (!data) return null;
      return { data, mimeType };
    } catch (err) {
      if ((signal == null ? void 0 : signal.aborted) || err instanceof Error && err.name === "AbortError") {
        throw createAbortError();
      }
      return null;
    }
  }
  const RL_FP_THRESHOLD_STEP = 0.03;
  const RL_FN_THRESHOLD_STEP = -0.025;
  const MIN_CATEGORY_OFFSET = -0.18;
  const MAX_CATEGORY_OFFSET = 0.22;
  const MIN_EFFECTIVE_THRESHOLD = 0.35;
  const MAX_EFFECTIVE_THRESHOLD = 0.93;
  const GEMINI_INTERACTIONS_ENDPOINT$1 = "https://generativelanguage.googleapis.com/v1beta/interactions";
  const GEMINI_DISTILL_MODEL = "gemini-4-hydrogen";
  const GEMINI_INTERACTIONS_API_REVISION$1 = "2026-05-20";
  const OPENROUTER_CHAT_ENDPOINT$2 = "https://openrouter.ai/api/v1/chat/completions";
  const DEFAULT_OPENROUTER_DISTILL_MODEL = "google/gemini-3.5-flash-lite";
  const CATEGORY_REASON_LABELS = {
    direct_abuse: "直球辱骂/人身攻击",
    propaganda_troll: "疑似网评员/极端话术",
    ai_slop: "疑似 AI 生成废话"
  };
  const IRONY_CUE_REGEX = /(?:反讽|高级黑|狗头|乐了|绷不住|笑死|幽默|纯路人|一眼丁真|赢麻了|遥遥领先|太对了哥|\/s\b)/i;
  const QUOTE_CUE_REGEX = /[“”「」『』"]/;
  function isAiViolationCategory(cat) {
    return cat === "direct_abuse" || cat === "propaganda_troll" || cat === "ai_slop";
  }
  function clampCategoryOffset(value) {
    if (!Number.isFinite(value)) return 0;
    return Number(Math.min(MAX_CATEGORY_OFFSET, Math.max(MIN_CATEGORY_OFFSET, value)).toFixed(4));
  }
  function getEffectiveCategoryThreshold(baseThreshold, category, settings) {
    var _a;
    if (!settings.rlEnabled || !settings.rlAutoThreshold) {
      return baseThreshold;
    }
    const rawOffset = ((_a = settings.rlCategoryOffsets) == null ? void 0 : _a[category]) ?? 0;
    const offset = clampCategoryOffset(rawOffset);
    const adjusted = baseThreshold + offset;
    return Number(
      Math.min(MAX_EFFECTIVE_THRESHOLD, Math.max(MIN_EFFECTIVE_THRESHOLD, adjusted)).toFixed(4)
    );
  }
  function extractSimilarityTokens(text) {
    const tokens = /* @__PURE__ */ new Set();
    const raw = (text || "").trim();
    if (!raw) return tokens;
    if (QUOTE_CUE_REGEX.test(raw)) {
      tokens.add("__quote__");
    }
    if (IRONY_CUE_REGEX.test(raw)) {
      tokens.add("__irony_cue__");
    }
    if (/[?？]/.test(raw)) {
      tokens.add("__question__");
    }
    const cleaned = raw.replace(/https?:\/\/\S+/gi, " ").replace(/@[a-zA-Z0-9_]{1,30}/g, " ").toLowerCase();
    const asciiWords = cleaned.match(/[a-z0-9]{2,}/g) ?? [];
    for (const w of asciiWords) {
      tokens.add(w);
    }
    const cjkRuns = cleaned.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
        continue;
      }
      for (let i = 0; i < run.length - 1; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
    return tokens;
  }
  function diceSimilarity(a, b) {
    if (a.size === 0 || b.size === 0) return 0;
    let overlap = 0;
    for (const tok of a) {
      if (b.has(tok)) overlap += 1;
    }
    return 2 * overlap / (a.size + b.size);
  }
  function selectRelevantFeedbackForBatch(items, entries, maxTotal = 8) {
    if (!entries || entries.length === 0 || !items || items.length === 0 || maxTotal <= 0) {
      return [];
    }
    const queryTokenSets = items.map(
      ({ tweet, context }) => extractSimilarityTokens(
        `${tweet.text} ${tweet.quotedText || ""} ${context.rootTweetText || ""} ${context.parentTweetText || ""}`
      )
    );
    const now = Date.now();
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1e3;
    const scored = entries.map((entry) => {
      const entryTokens = extractSimilarityTokens(
        `${entry.tweetText} ${entry.contextText || ""}`
      );
      let maxSim = 0;
      for (const qSet of queryTokenSets) {
        const sim = diceSimilarity(qSet, entryTokens);
        if (sim > maxSim) maxSim = sim;
      }
      const ageMs = Math.max(0, now - (entry.createdAt || now));
      const recencyBonus = Math.exp(-ageMs / THIRTY_DAYS_MS) * 0.12;
      const score = maxSim + recencyBonus;
      return { entry, score };
    });
    scored.sort((a, b) => b.score - a.score);
    const allowCap = Math.min(5, Math.ceil(maxTotal * 5 / 8));
    const blockCap = Math.max(1, maxTotal - allowCap);
    const pickedAllow = [];
    const pickedBlock = [];
    const remainder = [];
    for (const { entry } of scored) {
      if (entry.verdict === "allow") {
        if (pickedAllow.length < allowCap) {
          pickedAllow.push(entry);
        } else {
          remainder.push(entry);
        }
      } else if (pickedBlock.length < blockCap) {
        pickedBlock.push(entry);
      } else {
        remainder.push(entry);
      }
    }
    const combined = [...pickedAllow, ...pickedBlock];
    for (const extra of remainder) {
      if (combined.length >= maxTotal) break;
      combined.push(extra);
    }
    return combined.slice(0, maxTotal);
  }
  function buildContextSummary(tweet, context) {
    const raw = (context.parentTweetText || context.rootTweetText || tweet.quotedText || "").trim();
    return raw ? raw.slice(0, 180) : void 0;
  }
  async function recordFalsePositiveFeedback(tweet, context, decision) {
    const settings = getSettings();
    const contextText = buildContextSummary(tweet, context);
    await addRlFeedbackEntry({
      id: `fp_${tweet.tweetId}`,
      tweetText: tweet.text,
      ...contextText ? { contextText } : {},
      ...tweet.author.screenName ? { authorHandle: `@${tweet.author.screenName.replace(/^@+/, "")}` } : {},
      verdict: "allow",
      originalCategory: decision.category,
      targetCategory: "normal_or_irony",
      createdAt: Date.now()
    });
    let offsetDelta = 0;
    let nextOffsets = { ...settings.rlCategoryOffsets };
    if (settings.rlEnabled && settings.rlAutoThreshold && isAiViolationCategory(decision.category)) {
      const prev = nextOffsets[decision.category] ?? 0;
      const updated = clampCategoryOffset(prev + RL_FP_THRESHOLD_STEP);
      offsetDelta = Number((updated - prev).toFixed(4));
      nextOffsets = {
        ...nextOffsets,
        [decision.category]: updated
      };
      await saveSettings({ rlCategoryOffsets: nextOffsets });
    }
    const unblacklisted = await revertStrikeOnFalsePositive(tweet.author);
    await setCachedDecision({
      tweetId: tweet.tweetId,
      blocked: false,
      category: "normal_or_irony",
      reasonLabel: "已纠错放行",
      confidence: 1,
      source: "user_feedback",
      evaluatedAt: Date.now()
    });
    return { offsetDelta, unblacklisted, nextOffsets };
  }
  async function recordFalseNegativeFeedback(tweet, context, targetCategory) {
    const settings = getSettings();
    const contextText = buildContextSummary(tweet, context);
    const reasonLabel = `${CATEGORY_REASON_LABELS[targetCategory]} (人工标注)`;
    await addRlFeedbackEntry({
      id: `fn_${tweet.tweetId}`,
      tweetText: tweet.text,
      ...contextText ? { contextText } : {},
      ...tweet.author.screenName ? { authorHandle: `@${tweet.author.screenName.replace(/^@+/, "")}` } : {},
      verdict: "block",
      targetCategory,
      createdAt: Date.now()
    });
    let offsetDelta = 0;
    let nextOffsets = { ...settings.rlCategoryOffsets };
    if (settings.rlEnabled && settings.rlAutoThreshold) {
      const prev = nextOffsets[targetCategory] ?? 0;
      const updated = clampCategoryOffset(prev + RL_FN_THRESHOLD_STEP);
      offsetDelta = Number((updated - prev).toFixed(4));
      nextOffsets = {
        ...nextOffsets,
        [targetCategory]: updated
      };
      await saveSettings({ rlCategoryOffsets: nextOffsets });
    }
    const decision = {
      tweetId: tweet.tweetId,
      blocked: true,
      category: targetCategory,
      reasonLabel,
      confidence: 1,
      source: "user_feedback",
      evaluatedAt: Date.now()
    };
    await setCachedDecision(decision);
    const autoBlacklisted = await recordViolationAndMaybeBlacklist(tweet.author, reasonLabel, 0.95);
    return { decision, autoBlacklisted, offsetDelta, nextOffsets };
  }
  function extractInteractionPlainText(resp) {
    var _a, _b, _c, _d, _e, _f, _g;
    if (typeof resp.output_text === "string" && resp.output_text.trim()) {
      return resp.output_text.trim();
    }
    if (Array.isArray(resp.outputs)) {
      for (let i = resp.outputs.length - 1; i >= 0; i--) {
        const text = (_a = resp.outputs[i]) == null ? void 0 : _a.text;
        if (typeof text === "string" && text.trim()) {
          return text.trim();
        }
      }
    }
    if (Array.isArray(resp.steps)) {
      for (let i = resp.steps.length - 1; i >= 0; i--) {
        const step = resp.steps[i];
        if (Array.isArray(step == null ? void 0 : step.content)) {
          for (let j = step.content.length - 1; j >= 0; j--) {
            const text = (_b = step.content[j]) == null ? void 0 : _b.text;
            if (typeof text === "string" && text.trim()) {
              return text.trim();
            }
          }
        }
      }
    }
    const candText = (_g = (_f = (_e = (_d = (_c = resp.candidates) == null ? void 0 : _c[0]) == null ? void 0 : _d.content) == null ? void 0 : _e.parts) == null ? void 0 : _f[0]) == null ? void 0 : _g.text;
    return typeof candText === "string" ? candText.trim() : "";
  }
  function normalizeDistilledRules(raw) {
    const lines = raw.replace(/\r/g, "").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => line.startsWith("-") || line.startsWith("•") ? `- ${line.replace(/^[-•]\s*/, "")}` : `- ${line.replace(/^\d+[.)]\s*/, "")}`).slice(0, 6);
    const joined = lines.join("\n");
    return joined.length > 420 ? `${joined.slice(0, 417)}...` : joined;
  }
  function synthesizeLocalFallbackRules(entries) {
    const allows = entries.filter((e) => e.verdict === "allow");
    const blocks = entries.filter((e) => e.verdict === "block");
    const lines = [];
    if (allows.length > 0) {
      const sampleQuotes = allows.slice(0, 3).map((e) => `「${e.tweetText.slice(0, 22)}${e.tweetText.length > 22 ? "…" : ""}」`).join(tr("、", ", "));
      lines.push(
        tr(
          `- 【降低误拦优先】用户已标记 ${allows.length} 条误拦放行样本（如 ${sampleQuotes}）。遇到类似反讽、玩梗、引用批驳或正常吐槽，请判定为 normal_or_irony。`,
          `- [Minimize false positives] User marked ${allows.length} false-positive allow examples (${sampleQuotes}). Classify similar irony, memes, critical quotes, or casual remarks as normal_or_irony.`
        )
      );
    }
    const fpByCat = /* @__PURE__ */ new Map();
    for (const e of allows) {
      if (isAiViolationCategory(e.originalCategory)) {
        fpByCat.set(e.originalCategory, (fpByCat.get(e.originalCategory) ?? 0) + 1);
      }
    }
    const catEnMap = {
      direct_abuse: "Direct abuse / personal attack",
      propaganda_troll: "Paid troll / extremist talking points",
      ai_slop: "AI-generated slop"
    };
    for (const [cat, count] of fpByCat.entries()) {
      const label = CATEGORY_REASON_LABELS[cat];
      const enLabel = catEnMap[cat];
      lines.push(
        tr(
          `- 谨慎判定「${label}」（已有 ${count} 次误伤反馈），语境存疑时一律放行。`,
          `- Be conservative before flagging "${enLabel}" (${count} false-positive corrections); allow when context is ambiguous.`
        )
      );
    }
    if (blocks.length > 0) {
      const sampleBlocks = blocks.slice(0, 3).map((e) => `「${e.tweetText.slice(0, 22)}${e.tweetText.length > 22 ? "…" : ""}」`).join(tr("、", ", "));
      lines.push(
        tr(
          `- 【补足漏拦召回】用户已标注 ${blocks.length} 条应拦未拦样本（如 ${sampleBlocks}）。再次识别到同类表达或话术特征时应予以拦截。`,
          `- [Recall on missed posts] User flagged ${blocks.length} missed replies (${sampleBlocks}); block posts sharing those patterns.`
        )
      );
    }
    return normalizeDistilledRules(lines.join("\n"));
  }
  async function distillPersonalPolicyRules(entries, settings) {
    var _a, _b, _c, _d, _e;
    if (!entries || entries.length === 0) {
      throw new Error(
        tr(
          "请先通过「纠错放行」或「补拦」收集至少 1 条反馈样本",
          'Collect at least 1 feedback sample via "False positive" or "Flag" first'
        )
      );
    }
    const recent = [...entries].sort((a, b) => b.createdAt - a.createdAt).slice(0, 30).map((e, idx) => ({
      idx: idx + 1,
      userDecision: e.verdict === "allow" ? "SHOULD_ALLOW (误判放行)" : `SHOULD_BLOCK:${e.targetCategory} (漏判拦截)`,
      originalAiCategory: e.originalCategory ?? null,
      text: e.tweetText,
      context: e.contextText ?? null
    }));
    const isEn = getUiLanguage() === "en";
    const prompt = isEn ? [
      "You are a preference policy distiller for X Comment Shield.",
      "Summarize the user corrections below (SHOULD_ALLOW = false positive on normal discussion/irony/memes; SHOULD_BLOCK = missed violation) into 3-6 concise bullet rules in English to guide future AI moderation (prioritize preventing false positives).",
      "Requirements:",
      '1. Output ONLY plain bullet lines starting with "- " (no titles or code fences).',
      "2. Stay under 400 characters.",
      "3. Clearly capture tolerance boundaries (irony, critical quoting, jokes) and block criteria.",
      "",
      JSON.stringify(recent, null, 2)
    ].join("\n") : [
      "你是 X (Twitter) 评论净化助手的偏好强化学习策略提炼器。",
      "请根据以下用户的纠错教学样本（SHOULD_ALLOW 表示此前误伤了用户不想屏蔽的正常讨论/反讽/玩梗；SHOULD_BLOCK 表示漏判），总结出 3～6 条简明扼要的中文「个人专属判别边界准则」，用于指导后续 AI 审核分类模型（重点防止误伤）。",
      "要求：",
      "1. 只输出 `- ` 开头的纯文本列表项，不要输出标题、解释或 Markdown 代码块；",
      "2. 总字数严格控制在 400 字以内；",
      "3. 准确描述用户的容忍边界（例如反讽、引用批评、吐槽、梗句）与禁止边界。",
      "",
      JSON.stringify(recent, null, 2)
    ].join("\n");
    let distilledText = "";
    if (settings.provider === "gemini" && ((_a = settings.geminiApiKey) == null ? void 0 : _a.trim())) {
      const resp = await httpPostJson(
        GEMINI_INTERACTIONS_ENDPOINT$1,
        {
          model: GEMINI_DISTILL_MODEL,
          store: false,
          generation_config: {
            thinking_level: "low"
          },
          input: [
            {
              type: "text",
              text: prompt
            }
          ]
        },
        {
          "x-goog-api-key": settings.geminiApiKey.trim(),
          "Content-Type": "application/json",
          "Api-Revision": GEMINI_INTERACTIONS_API_REVISION$1
        },
        3e4
      );
      distilledText = extractInteractionPlainText(resp);
    } else if (settings.provider === "openrouter" && ((_b = settings.openrouterApiKey) == null ? void 0 : _b.trim())) {
      const model = (settings.openrouterFilterModel || "").trim() || DEFAULT_OPENROUTER_DISTILL_MODEL;
      const resp = await httpPostJson(
        OPENROUTER_CHAT_ENDPOINT$2,
        {
          model,
          temperature: 0.1,
          max_tokens: 512,
          messages: [{ role: "user", content: prompt }]
        },
        {
          Authorization: `Bearer ${settings.openrouterApiKey.trim()}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://x.com",
          "X-Title": "X Comment Shield"
        },
        25e3
      );
      distilledText = (((_e = (_d = (_c = resp == null ? void 0 : resp.choices) == null ? void 0 : _c[0]) == null ? void 0 : _d.message) == null ? void 0 : _e.content) || "").trim();
    } else {
      distilledText = synthesizeLocalFallbackRules(entries);
    }
    const normalized = normalizeDistilledRules(distilledText) || synthesizeLocalFallbackRules(entries);
    await saveSettings({
      rlDistilledRules: normalized,
      rlLastDistilledAt: Date.now()
    });
    return normalized;
  }
  const GEMINI_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
  const GEMINI_DECISION_MODEL = "gemini-decision-1";
  const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
  const OPENROUTER_CHAT_ENDPOINT$1 = "https://openrouter.ai/api/v1/chat/completions";
  const DEFAULT_OPENROUTER_FILTER_MODEL = "google/gemini-3.5-flash-lite";
  const BATCH_WINDOW_MS = 150;
  const MAX_BATCH_SIZE = 12;
  const MAX_CONCURRENT_BATCHES = 2;
  const AI_VIOLATION_CATEGORIES = [
    "direct_abuse",
    "propaganda_troll",
    "ai_slop"
  ];
  const STRICTNESS_THRESHOLDS = {
    strict: 0.55,
    standard: 0.68,
    relaxed: 0.8
  };
  const VIOLATION_REASON_LABELS = {
    direct_abuse: "直球辱骂/人身攻击",
    propaganda_troll: "疑似网评员/极端话术",
    ai_slop: "疑似 AI 生成废话"
  };
  const CHOICE_CRITERIA = {
    ai_slop: "AI-generated engagement-bait reply: robotic restatement/summary of the main tweet, preachy generic filler, obvious LLM reply-guy bot.",
    direct_abuse: "Direct personal insults, slurs, profanity, curses, or malicious harassment targeting someone.",
    normal_or_irony: "Normal discussion, opinion, joke, emotional reaction, OR ironic/sarcastic mockery and critical quotation of bad takes.",
    propaganda_troll: "Distorting facts without logic, rabid extreme nationalism/jingoism, or coordinated state/paid troll talking points (网评员/洗地控评水军)."
  };
  const pendingQueue = [];
  const inFlightByTweetId = /* @__PURE__ */ new Map();
  let batchTimer = null;
  let activeBatchCount = 0;
  function makeQuestionKey(tweetId, index) {
    const sanitized = tweetId.replace(/[^a-zA-Z0-9_]/g, "_");
    return sanitized ? `c_${sanitized}` : `c_idx_${index}`;
  }
  function getActiveApiKey(settings) {
    switch (settings.provider) {
      case "gemini":
        return (settings.geminiApiKey || "").trim();
      case "jev":
        return (settings.jevApiKey || "").trim();
      case "openrouter":
        return (settings.openrouterApiKey || "").trim();
      default:
        return "";
    }
  }
  function getEnabledAiCategories(settings) {
    return AI_VIOLATION_CATEGORIES.filter((cat) => {
      var _a;
      return Boolean((_a = settings.categories) == null ? void 0 : _a[cat]);
    });
  }
  function clampProb(value) {
    const num = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(num)) return 0;
    return Math.min(1, Math.max(0, num));
  }
  function buildBatchPreferenceMemory(items) {
    var _a;
    const sampleSettings = (_a = items[0]) == null ? void 0 : _a.settings;
    if (!(sampleSettings == null ? void 0 : sampleSettings.rlEnabled)) {
      return { distilledRules: "", fewShotExamples: [] };
    }
    const distilledRules = (sampleSettings.rlDistilledRules || "").trim();
    const entries = getRlFeedbackEntries();
    const fewShotExamples = entries.length > 0 ? selectRelevantFeedbackForBatch(items, entries, 8) : [];
    return { distilledRules, fewShotExamples };
  }
  function buildBatchInputPayload(items, memory) {
    const comments = items.map(({ tweet, context }) => ({
      tweetId: tweet.tweetId,
      text: tweet.text,
      createdAt: tweet.createdAt ?? null,
      quotedText: tweet.quotedText ?? null,
      communityNote: tweet.communityNote ?? null,
      rootTweetText: context.rootTweetText ?? null,
      parentTweetText: context.parentTweetText ?? null,
      hasMedia: Array.isArray(tweet.mediaUrls) && tweet.mediaUrls.length > 0,
      author: {
        displayName: tweet.author.displayName,
        screenName: tweet.author.screenName ? `@${tweet.author.screenName.replace(/^@/, "")}` : "",
        bio: tweet.author.bio,
        createdAt: tweet.author.createdAt ?? null,
        followersCount: tweet.author.followersCount ?? null,
        followingCount: tweet.author.followingCount ?? null,
        isBlueVerified: Boolean(tweet.author.isBlueVerified),
        defaultAvatar: Boolean(tweet.author.defaultAvatar)
      }
    }));
    const payload = {
      task: "X (Twitter) reply semantic moderation batch with irony/sarcasm protection",
      comments
    };
    if (memory.distilledRules || memory.fewShotExamples.length > 0) {
      payload.userPreferenceMemory = {
        ...memory.distilledRules ? { personalRules: memory.distilledRules } : {},
        ...memory.fewShotExamples.length > 0 ? {
          userCorrectedExamples: memory.fewShotExamples.map((ex) => ({
            text: ex.tweetText,
            context: ex.contextText ?? null,
            expectedCategory: ex.targetCategory,
            userVerdict: ex.verdict === "allow" ? "ALLOW (false positive reported by user)" : `BLOCK (${ex.targetCategory} missed-block reported by user)`
          }))
        } : {}
      };
    }
    return JSON.stringify(payload, null, 2);
  }
  function buildQuestionInstructions(tweetId, memory) {
    const base = `Evaluate comment tweetId=${tweetId} in reply to its rootTweetText / parentTweetText. Classify it into one category. CRITICAL RULE: Distinguish irony, sarcasm, counter-mockery, or quoting toxic/propaganda speech to criticize it (反讽/高级黑/引用批评) — those MUST be classified as 'normal_or_irony', NOT blocked.`;
    if (!memory.distilledRules && memory.fewShotExamples.length === 0) {
      return base;
    }
    return `${base} STRICTLY honor input.userPreferenceMemory (personalRules and userCorrectedExamples): if a comment resembles user-corrected ALLOW examples (normal discussions, jokes, memes, or sarcasm), classify it as 'normal_or_irony'.`;
  }
  function buildChoiceQuestions(items, memory) {
    const questions = {};
    const keyToItem = /* @__PURE__ */ new Map();
    items.forEach((item, idx) => {
      let qKey = makeQuestionKey(item.tweet.tweetId, idx);
      if (keyToItem.has(qKey)) {
        qKey = `${qKey}_${idx}`;
      }
      keyToItem.set(qKey, item);
      questions[qKey] = {
        type: "choice",
        instructions: buildQuestionInstructions(item.tweet.tweetId, memory),
        criteria: { ...CHOICE_CRITERIA }
      };
    });
    return { questions, keyToItem };
  }
  function extractProbabilitiesMap(raw) {
    const empty = {
      ai_slop: 0,
      direct_abuse: 0,
      normal_or_irony: 0,
      propaganda_troll: 0
    };
    if (!raw || typeof raw !== "object") {
      return { probs: empty, hasExplicitProbs: false };
    }
    const candidateMap = (raw.probabilities && typeof raw.probabilities === "object" ? raw.probabilities : null) ?? (raw.scores && typeof raw.scores === "object" ? raw.scores : null) ?? (raw.distribution && typeof raw.distribution === "object" ? raw.distribution : null);
    if (candidateMap) {
      return {
        probs: {
          ai_slop: clampProb(candidateMap.ai_slop),
          direct_abuse: clampProb(candidateMap.direct_abuse),
          normal_or_irony: clampProb(candidateMap.normal_or_irony),
          propaganda_troll: clampProb(candidateMap.propaganda_troll)
        },
        hasExplicitProbs: true
      };
    }
    if (typeof raw.normal_or_irony === "number" || typeof raw.direct_abuse === "number" || typeof raw.propaganda_troll === "number" || typeof raw.ai_slop === "number") {
      return {
        probs: {
          ai_slop: clampProb(raw.ai_slop),
          direct_abuse: clampProb(raw.direct_abuse),
          normal_or_irony: clampProb(raw.normal_or_irony),
          propaganda_troll: clampProb(raw.propaganda_troll)
        },
        hasExplicitProbs: true
      };
    }
    const choice = raw.choice;
    const conf = clampProb(raw.confidence ?? 0.85);
    if (choice === "ai_slop" || choice === "direct_abuse" || choice === "normal_or_irony" || choice === "propaganda_troll") {
      empty[choice] = conf;
      if (choice !== "normal_or_irony") {
        empty.normal_or_irony = Math.max(0, 1 - conf);
      }
    }
    return { probs: empty, hasExplicitProbs: false };
  }
  function evaluateChoiceForTweet(tweetId, rawAnswer, settings) {
    const now = Date.now();
    const enabledCats = getEnabledAiCategories(settings);
    if (enabledCats.length === 0 || !rawAnswer) {
      return {
        tweetId,
        blocked: false,
        category: "normal_or_irony",
        reasonLabel: enabledCats.length === 0 ? "AI 过滤类别均已关闭" : "AI 未返回分类(已放行)",
        confidence: 0,
        source: "ai",
        evaluatedAt: now
      };
    }
    const baseThreshold = STRICTNESS_THRESHOLDS[settings.strictness] ?? STRICTNESS_THRESHOLDS.standard;
    const { probs, hasExplicitProbs } = extractProbabilitiesMap(rawAnswer);
    let enabledViolationSum = 0;
    for (const cat of enabledCats) {
      enabledViolationSum += probs[cat] ?? 0;
    }
    const allThreeEnabled = enabledCats.length === AI_VIOLATION_CATEGORIES.length;
    const nonNormalProb = 1 - probs.normal_or_irony;
    const effectiveViolationScore = allThreeEnabled ? Math.max(enabledViolationSum, nonNormalProb) : enabledViolationSum;
    const rawConfidence = clampProb(rawAnswer.confidence ?? 0);
    let winningCat = null;
    let winningProb = -1;
    for (const cat of enabledCats) {
      const p = probs[cat] ?? 0;
      const catThreshold = getEffectiveCategoryThreshold(baseThreshold, cat, settings);
      const hitByProbabilities = hasExplicitProbs && effectiveViolationScore >= catThreshold && p >= catThreshold * 0.75;
      const hitByDirectChoice = rawAnswer.choice === cat && rawConfidence >= catThreshold && (!hasExplicitProbs || p >= catThreshold * 0.75);
      if ((hitByProbabilities || hitByDirectChoice) && p > winningProb) {
        winningProb = p;
        winningCat = cat;
      }
    }
    if (winningCat) {
      const finalConfidence = Number(
        (hasExplicitProbs ? probs[winningCat] : rawConfidence).toFixed(4)
      );
      return {
        tweetId,
        blocked: true,
        category: winningCat,
        reasonLabel: VIOLATION_REASON_LABELS[winningCat],
        confidence: finalConfidence,
        source: "ai",
        evaluatedAt: now
      };
    }
    const fallbackConf = clampProb(
      rawAnswer.confidence ?? probs[enabledCats[0]] ?? 0
    );
    return {
      tweetId,
      blocked: false,
      category: "normal_or_irony",
      reasonLabel: "正常讨论/反讽豁免",
      confidence: Number(
        (hasExplicitProbs ? probs.normal_or_irony : rawAnswer.choice === "normal_or_irony" ? fallbackConf : Math.max(0, 1 - fallbackConf)).toFixed(4)
      ),
      source: "ai",
      evaluatedAt: now
    };
  }
  function makeFailOpenDecision(tweetId, reasonLabel) {
    return {
      tweetId,
      blocked: false,
      category: "normal_or_irony",
      reasonLabel,
      confidence: 0,
      source: "ai",
      evaluatedAt: Date.now()
    };
  }
  function parseJsonObjectLenient(rawText) {
    const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      const firstBrace = cleaned.indexOf("{");
      const lastBrace = cleaned.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          const sub = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
          if (sub && typeof sub === "object") {
            return sub;
          }
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  async function runGeminiDecisionsBatch(items, apiKey) {
    const memory = buildBatchPreferenceMemory(items);
    const input = buildBatchInputPayload(items, memory);
    const { questions, keyToItem } = buildChoiceQuestions(items, memory);
    const response = await httpPostJson(
      GEMINI_DECISIONS_ENDPOINT,
      {
        model: GEMINI_DECISION_MODEL,
        input,
        questions
      },
      {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json"
      },
      18e3
    );
    const answers = (response == null ? void 0 : response.answers) ?? {};
    const results = /* @__PURE__ */ new Map();
    for (const [qKey, item] of keyToItem.entries()) {
      const rawAns = answers[qKey];
      results.set(
        item.tweet.tweetId,
        evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings)
      );
    }
    return results;
  }
  async function runJevDecisionsBatch(items, apiKey) {
    const memory = buildBatchPreferenceMemory(items);
    const input = buildBatchInputPayload(items, memory);
    const { questions, keyToItem } = buildChoiceQuestions(items, memory);
    const response = await httpPostJson(
      JEV_ENDPOINT,
      {
        input,
        questions
      },
      {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      18e3
    );
    const answersContainer = (response == null ? void 0 : response.answers) && typeof response.answers === "object" ? response.answers : response;
    const results = /* @__PURE__ */ new Map();
    for (const [qKey, item] of keyToItem.entries()) {
      const rawAns = answersContainer == null ? void 0 : answersContainer[qKey];
      results.set(
        item.tweet.tweetId,
        evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings)
      );
    }
    return results;
  }
  async function runOpenRouterBatch(items, apiKey, filterModel) {
    var _a, _b, _c;
    const memory = buildBatchPreferenceMemory(items);
    const input = buildBatchInputPayload(items, memory);
    const { keyToItem } = buildChoiceQuestions(items, memory);
    const expectedKeys = Array.from(keyToItem.keys());
    const systemLines = [
      "You are a high-precision semantic comment moderator for X (Twitter).",
      'Classify each candidate comment into EXACTLY ONE category: "normal_or_irony", "direct_abuse", "propaganda_troll", or "ai_slop".',
      'CRITICAL RULE: Distinguish irony, sarcasm, counter-mockery, or quoting toxic/propaganda speech to criticize it (反讽/高级黑/引用批评) — those MUST be classified as "normal_or_irony", NOT blocked.',
      "Category definitions:",
      `- ai_slop: ${CHOICE_CRITERIA.ai_slop}`,
      `- direct_abuse: ${CHOICE_CRITERIA.direct_abuse}`,
      `- normal_or_irony: ${CHOICE_CRITERIA.normal_or_irony}`,
      `- propaganda_troll: ${CHOICE_CRITERIA.propaganda_troll}`
    ];
    if (memory.distilledRules) {
      systemLines.push(
        "USER PERSONAL POLICY RULES (highest priority for this user):",
        memory.distilledRules
      );
    }
    if (memory.fewShotExamples.length > 0) {
      systemLines.push(
        "Follow the user-corrected examples inside input.userPreferenceMemory.userCorrectedExamples carefully, especially ALLOW examples to avoid false positives."
      );
    }
    systemLines.push(
      `Return strict JSON with structure: { "answers": { "<questionKey>": { "choice": "<category>", "confidence": 0.0-1.0, "probabilities": { "ai_slop": 0.0, "direct_abuse": 0.0, "normal_or_irony": 0.0, "propaganda_troll": 0.0 } } } } for keys: ${expectedKeys.join(", ")}.`
    );
    const systemPrompt = systemLines.join("\n");
    const response = await httpPostJson(
      OPENROUTER_CHAT_ENDPOINT$1,
      {
        model: filterModel,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: input }
        ]
      },
      {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://x.com",
        "X-Title": "X Comment Shield"
      },
      22e3
    );
    const content = ((_c = (_b = (_a = response == null ? void 0 : response.choices) == null ? void 0 : _a[0]) == null ? void 0 : _b.message) == null ? void 0 : _c.content) ?? "";
    const parsed = parseJsonObjectLenient(content) ?? {};
    const answersObj = (parsed.answers && typeof parsed.answers === "object" ? parsed.answers : null) ?? (parsed.results && typeof parsed.results === "object" ? parsed.results : parsed);
    const results = /* @__PURE__ */ new Map();
    for (const [qKey, item] of keyToItem.entries()) {
      const rawAns = (answersObj == null ? void 0 : answersObj[qKey]) ?? (answersObj == null ? void 0 : answersObj[item.tweet.tweetId]);
      results.set(
        item.tweet.tweetId,
        evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings)
      );
    }
    return results;
  }
  function popNextProviderBatch() {
    if (pendingQueue.length === 0) return [];
    const targetProvider = pendingQueue[0].settings.provider;
    const batch = [];
    let i = 0;
    while (i < pendingQueue.length && batch.length < MAX_BATCH_SIZE) {
      if (pendingQueue[i].settings.provider === targetProvider) {
        batch.push(pendingQueue.splice(i, 1)[0]);
      } else {
        i += 1;
      }
    }
    return batch;
  }
  async function executeBatch(batch) {
    if (batch.length === 0) return;
    const sampleSettings = batch[0].settings;
    const provider = sampleSettings.provider;
    const apiKey = getActiveApiKey(sampleSettings);
    if (!apiKey) {
      for (const item of batch) {
        item.resolve(makeFailOpenDecision(item.tweet.tweetId, "未配置 API Key"));
      }
      return;
    }
    try {
      let resultMap;
      if (provider === "jev") {
        resultMap = await runJevDecisionsBatch(batch, apiKey);
      } else if (provider === "openrouter") {
        resultMap = await runOpenRouterBatch(
          batch,
          apiKey,
          (sampleSettings.openrouterFilterModel || "").trim() || DEFAULT_OPENROUTER_FILTER_MODEL
        );
      } else {
        resultMap = await runGeminiDecisionsBatch(batch, apiKey);
      }
      for (const item of batch) {
        const decision = resultMap.get(item.tweet.tweetId) ?? makeFailOpenDecision(item.tweet.tweetId, "AI 未返回结果(已放行)");
        item.resolve(decision);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[X-Shield] AI 批量语义评估失败 (${provider})，已自动放行:`, msg);
      for (const item of batch) {
        item.resolve(makeFailOpenDecision(item.tweet.tweetId, "AI 网络异常(已放行)"));
      }
    }
  }
  function flushQueue() {
    if (batchTimer !== null && pendingQueue.length === 0) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    while (activeBatchCount < MAX_CONCURRENT_BATCHES && pendingQueue.length > 0) {
      const batch = popNextProviderBatch();
      if (batch.length === 0) break;
      activeBatchCount += 1;
      void executeBatch(batch).finally(() => {
        activeBatchCount -= 1;
        if (pendingQueue.length > 0) {
          if (pendingQueue.length >= MAX_BATCH_SIZE) {
            flushQueue();
          } else if (batchTimer === null) {
            batchTimer = setTimeout(() => {
              batchTimer = null;
              flushQueue();
            }, BATCH_WINDOW_MS);
          }
        }
      });
    }
  }
  function enqueueAiEvaluation(tweet, context, settings) {
    if (!settings.enabled) {
      return Promise.resolve(makeFailOpenDecision(tweet.tweetId, "插件已暂停"));
    }
    const enabledCats = getEnabledAiCategories(settings);
    if (enabledCats.length === 0) {
      return Promise.resolve(
        makeFailOpenDecision(tweet.tweetId, "AI 过滤类别均已关闭")
      );
    }
    const apiKey = getActiveApiKey(settings);
    if (!apiKey) {
      return Promise.resolve(makeFailOpenDecision(tweet.tweetId, "未配置 API Key"));
    }
    const existing = inFlightByTweetId.get(tweet.tweetId);
    if (existing) {
      return existing;
    }
    const promise = new Promise((resolve) => {
      pendingQueue.push({
        tweet,
        context,
        settings,
        resolve
      });
      if (pendingQueue.length >= MAX_BATCH_SIZE && activeBatchCount < MAX_CONCURRENT_BATCHES) {
        if (batchTimer !== null) {
          clearTimeout(batchTimer);
          batchTimer = null;
        }
        flushQueue();
      } else if (batchTimer === null) {
        batchTimer = setTimeout(() => {
          batchTimer = null;
          flushQueue();
        }, BATCH_WINDOW_MS);
      }
    }).finally(() => {
      inFlightByTweetId.delete(tweet.tweetId);
    });
    inFlightByTweetId.set(tweet.tweetId, promise);
    return promise;
  }
  async function testAiConnection(settings) {
    const start = Date.now();
    const provider = settings.provider;
    const apiKey = getActiveApiKey(settings);
    if (!apiKey) {
      const label = provider === "jev" ? "TypeSafe Jev" : provider === "openrouter" ? "OpenRouter" : "Google Gemini";
      return {
        ok: false,
        latencyMs: 0,
        message: tr(`请先填写 ${label} API Key`, `Enter your ${label} API key first`)
      };
    }
    try {
      if (provider === "jev") {
        await httpPostJson(
          JEV_ENDPOINT,
          {
            input: "Ping test comment: 感谢分享有价值的技术内容！",
            questions: {
              c_ping: {
                type: "choice",
                instructions: "Classify this test comment.",
                criteria: { ...CHOICE_CRITERIA }
              }
            }
          },
          {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          },
          12e3
        );
        const latencyMs2 = Math.max(1, Date.now() - start);
        return {
          ok: true,
          latencyMs: latencyMs2,
          message: tr(`TypeSafe Jev 连接成功 · ${latencyMs2}ms`, `TypeSafe Jev connected · ${latencyMs2}ms`)
        };
      }
      if (provider === "openrouter") {
        const model = (settings.openrouterFilterModel || "").trim() || DEFAULT_OPENROUTER_FILTER_MODEL;
        await httpPostJson(
          OPENROUTER_CHAT_ENDPOINT$1,
          {
            model,
            max_tokens: 16,
            temperature: 0,
            messages: [{ role: "user", content: 'Reply with JSON: {"ok":true}' }]
          },
          {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://x.com",
            "X-Title": "X Comment Shield"
          },
          12e3
        );
        const latencyMs2 = Math.max(1, Date.now() - start);
        return {
          ok: true,
          latencyMs: latencyMs2,
          message: tr(`OpenRouter (${model}) 连接成功 · ${latencyMs2}ms`, `OpenRouter (${model}) connected · ${latencyMs2}ms`)
        };
      }
      const resp = await httpPostJson(
        GEMINI_DECISIONS_ENDPOINT,
        {
          model: GEMINI_DECISION_MODEL,
          input: "Ping test comment: 感谢博主分享，学到了！",
          questions: {
            c_ping: {
              type: "choice",
              instructions: "Classify this test comment.",
              criteria: { ...CHOICE_CRITERIA }
            }
          }
        },
        {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json"
        },
        12e3
      );
      if (!resp || typeof resp !== "object") {
        throw new Error(tr("响应格式异常", "Unexpected response format"));
      }
      const latencyMs = Math.max(1, Date.now() - start);
      return {
        ok: true,
        latencyMs,
        message: tr(`Gemini Decision 1 连接成功 · ${latencyMs}ms`, `Gemini Decision 1 connected · ${latencyMs}ms`)
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - start);
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        message: tr(`连接失败: ${errMsg}`, `Connection failed: ${errMsg}`)
      };
    }
  }
  const ICON_PATHS = {
    shield: '<path d="M12 2.75l7.25 3.1v5.6c0 4.85-3.1 8.85-7.25 10.1-4.15-1.25-7.25-5.25-7.25-10.1v-5.6L12 2.75z"/><path d="M9.4 12.2l1.85 1.85 3.6-3.95"/>',
    bolt: '<path d="M13 2.75L5.5 13.25h5.75L10.5 21.25 18.5 10.75h-5.75L13 2.75z"/>',
    sliders: '<line x1="6" y1="4" x2="6" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/><line x1="18" y1="4" x2="18" y2="20"/><circle cx="6" cy="9" r="2.1" fill="currentColor"/><circle cx="12" cy="15" r="2.1" fill="currentColor"/><circle cx="18" cy="10" r="2.1" fill="currentColor"/>',
    list: '<circle cx="5.2" cy="6.5" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="6.5" x2="19.5" y2="6.5"/><circle cx="5.2" cy="12" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="12" x2="19.5" y2="12"/><circle cx="5.2" cy="17.5" r="1.15" fill="currentColor" stroke="none"/><line x1="9.2" y1="17.5" x2="19.5" y2="17.5"/>',
    cloud: '<path d="M7.5 18.25h9.25a3.75 3.75 0 0 0 .5-7.46A5.25 5.25 0 0 0 7.1 8.9 4.25 4.25 0 0 0 7.5 18.25z"/>',
    cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="2.2"/><rect x="10" y="10" width="4" height="4" rx="0.8"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3"/>',
    chart: '<path d="M4.5 19.25h15"/><rect x="6.25" y="12.25" width="2.75" height="4.5" rx="0.8"/><rect x="10.65" y="8.25" width="2.75" height="8.5" rx="0.8"/><rect x="15" y="5" width="2.75" height="11.75" rx="0.8"/>',
    eye: '<path d="M2.5 12s3.5-6.25 9.5-6.25S21.5 12 21.5 12s-3.5 6.25-9.5 6.25S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.75"/>',
    eyeOff: '<path d="M3 3l18 18"/><path d="M10.58 10.58A2.75 2.75 0 0 0 13.42 13.42"/><path d="M9.36 5.95A9.6 9.6 0 0 1 12 5.75c6 0 9.5 6.25 9.5 6.25a16.8 16.8 0 0 1-3.32 4.18"/><path d="M6.61 7.61A16.5 16.5 0 0 0 2.5 12s3.5 6.25 9.5 6.25a9.4 9.4 0 0 0 4.39-1.06"/>',
    check: '<polyline points="4.75 12.5 9.5 17.25 19.25 7.25"/>',
    alert: '<path d="M10.45 4.25L3.1 17.2a1.75 1.75 0 0 0 1.52 2.6h14.76a1.75 1.75 0 0 0 1.52-2.6L13.55 4.25a1.75 1.75 0 0 0-3.1 0z"/><line x1="12" y1="9.5" x2="12" y2="13.5"/><circle cx="12" cy="16.5" r="0.9" fill="currentColor" stroke="none"/>',
    clock: '<circle cx="12" cy="12" r="8.25"/><polyline points="12 7.5 12 12.25 15.25 14"/>',
    ban: '<circle cx="12" cy="12" r="8.25"/><line x1="6.2" y1="6.2" x2="17.8" y2="17.8"/>',
    info: '<circle cx="12" cy="12" r="8.25"/><line x1="12" y1="11.25" x2="12" y2="16"/><circle cx="12" cy="8.25" r="0.9" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M20 5.5v4.75h-4.75"/><path d="M4 18.5v-4.75h4.75"/><path d="M18.6 9.6A7.5 7.5 0 0 0 5.8 7.5L4 9.25"/><path d="M5.4 14.4a7.5 7.5 0 0 0 12.8 2.1l1.8-1.75"/>',
    close: '<line x1="6.5" y1="6.5" x2="17.5" y2="17.5"/><line x1="17.5" y1="6.5" x2="6.5" y2="17.5"/>',
    searchSpark: '<circle cx="10.5" cy="10.5" r="6.25"/><line x1="15.2" y1="15.2" x2="20" y2="20"/><path d="M18.5 4.25l.7 1.75 1.75.7-1.75.7-.7 1.75-.7-1.75-1.75-.7 1.75-.7z" fill="currentColor" stroke="none"/>',
    external: '<path d="M14 4.75h5.25V10"/><line x1="19" y1="5" x2="10.5" y2="13.5"/><path d="M18 13.75v4a1.5 1.5 0 0 1-1.5 1.5h-10a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 6.5 6.25h4"/>',
    download: '<path d="M12 4.5v10.25"/><polyline points="7.75 11.25 12 15.5 16.25 11.25"/><path d="M4.75 18.5h14.5"/>',
    upload: '<path d="M12 15.5V5.25"/><polyline points="7.75 8.75 12 4.5 16.25 8.75"/><path d="M4.75 18.5h14.5"/>',
    plus: '<line x1="12" y1="5.5" x2="12" y2="18.5"/><line x1="5.5" y1="12" x2="18.5" y2="12"/>',
    minus: '<line x1="5.5" y1="12" x2="18.5" y2="12"/>',
    chevronRight: '<polyline points="9.25 6.5 14.75 12 9.25 17.5"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><line x1="15.8" y1="15.8" x2="20" y2="20"/>',
    spark: '<path d="M12 3.25l1.9 4.85 4.85 1.9-4.85 1.9L12 16.75l-1.9-4.85-4.85-1.9 4.85-1.9L12 3.25z"/><path d="M18.25 15.5l.75 1.75 1.75.75-1.75.75-.75 1.75-.75-1.75-1.75-.75 1.75-.75.75-1.75z"/>',
    flag: '<path d="M5.5 20V4.75"/><path d="M5.5 5.25h10.25l-1.85 3.6 1.85 3.6H5.5"/>'
  };
  function getIconSvg(name, size = 16) {
    const paths = ICON_PATHS[name];
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  }
  function createIconElement(name, size = 15) {
    const wrap = document.createElement("span");
    wrap.className = "xshield-icon-wrap";
    wrap.style.display = "inline-flex";
    wrap.style.alignItems = "center";
    wrap.style.justifyContent = "center";
    wrap.style.flexShrink = "0";
    wrap.style.lineHeight = "1";
    wrap.innerHTML = getIconSvg(name, size);
    return wrap;
  }
  const STYLE_ELEMENT_ID = "xshield-page-styles";
  let authorListChangedHandler = null;
  function setOnAuthorListChanged(cb) {
    authorListChangedHandler = cb;
  }
  function parseRgbLuminance(colorStr) {
    if (!colorStr) return null;
    const match = colorStr.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!match) return null;
    const alpha = match[4] !== void 0 ? parseFloat(match[4]) : 1;
    if (alpha <= 0.05) return null;
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  function detectXTheme() {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return "lights-out";
    }
    const candidates = [document.body, document.documentElement];
    for (const el of candidates) {
      if (!el) continue;
      try {
        const bg = window.getComputedStyle(el).backgroundColor;
        const lum = parseRgbLuminance(bg);
        if (lum !== null) {
          if (lum > 160) return "light";
          if (lum > 12) return "dim";
          return "lights-out";
        }
      } catch {
      }
    }
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: light)").matches) {
      return "light";
    }
    return "lights-out";
  }
  function ensurePageStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ELEMENT_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = `
    article.xshield-article-host {
      position: relative !important;
    }

    article.xshield-article-host > :not([data-xshield-ui]) {
      transition: filter 0.24s ease, opacity 0.24s ease;
    }

    article.xshield-blurred {
      position: relative !important;
    }

    article.xshield-blurred > :not([data-xshield-ui]) {
      filter: blur(11px) saturate(0.75) !important;
      opacity: 0.26 !important;
      pointer-events: none !important;
      user-select: none !important;
      transition: filter 0.24s ease, opacity 0.24s ease !important;
    }

    /* Dinggao Optical Liquid-Glass Mask Overlay */
    .xshield-mask-overlay {
      position: absolute;
      inset: 4px 8px;
      z-index: 25;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 16px;
      backdrop-filter: blur(16px) saturate(150%);
      -webkit-backdrop-filter: blur(16px) saturate(150%);
      cursor: pointer;
      padding: 10px 16px;
      box-sizing: border-box;
      overflow: hidden;
      transition: background 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
    }

    .xshield-mask-overlay[data-theme="lights-out"] {
      background: radial-gradient(circle at 50% 50%, rgba(56, 189, 248, 0.06), rgba(6, 7, 10, 0.68) 70%);
      border: 1px solid rgba(255, 255, 255, 0.11);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), inset 0 -1px 0 rgba(56, 189, 248, 0.12), 0 8px 26px rgba(0, 0, 0, 0.45);
    }

    .xshield-mask-overlay[data-theme="dim"] {
      background: radial-gradient(circle at 50% 50%, rgba(56, 189, 248, 0.07), rgba(18, 28, 39, 0.66) 70%);
      border: 1px solid rgba(255, 255, 255, 0.13);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.15), inset 0 -1px 0 rgba(56, 189, 248, 0.14), 0 8px 24px rgba(0, 0, 0, 0.32);
    }

    .xshield-mask-overlay[data-theme="light"] {
      background: radial-gradient(circle at 50% 50%, rgba(56, 189, 248, 0.08), rgba(248, 249, 251, 0.72) 70%);
      border: 1px solid rgba(15, 23, 42, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 4px 20px rgba(15, 23, 42, 0.06);
    }

    .xshield-mask-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      max-width: 94%;
      padding: 8px 14px;
      border-radius: 999px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      font-weight: 600;
      line-height: 1.3;
      letter-spacing: 0.01em;
      white-space: nowrap;
      overflow: hidden;
      transition: transform 0.24s cubic-bezier(0.22, 1.15, 0.36, 1), box-shadow 0.2s ease, border-color 0.2s ease;
    }

    .xshield-mask-pill-icon {
      color: #38bdf8;
      display: inline-flex;
      flex-shrink: 0;
    }

    .xshield-mask-overlay[data-theme="light"] .xshield-mask-pill-icon {
      color: #0284c7;
    }

    .xshield-mask-pill-reason {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .xshield-mask-pill-conf {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.14);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.24);
      flex-shrink: 0;
    }

    .xshield-mask-overlay[data-theme="light"] .xshield-mask-pill-conf {
      background: rgba(37, 99, 235, 0.1);
      color: #2563eb;
      border-color: rgba(37, 99, 235, 0.22);
    }

    .xshield-mask-pill-view {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      font-size: 11.5px;
      font-weight: 500;
      opacity: 0.72;
      padding-left: 6px;
      border-left: 1px solid rgba(127, 136, 145, 0.28);
      flex-shrink: 0;
    }

    .xshield-mask-overlay[data-theme="lights-out"] .xshield-mask-pill {
      background: linear-gradient(180deg, rgba(20, 24, 34, 0.94), rgba(11, 13, 19, 0.96));
      color: #f1f5f9;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), inset 0 -1px 0 rgba(56, 189, 248, 0.2), 0 6px 18px rgba(0, 0, 0, 0.52);
    }

    .xshield-mask-overlay[data-theme="dim"] .xshield-mask-pill {
      background: linear-gradient(180deg, rgba(28, 39, 53, 0.94), rgba(18, 26, 36, 0.96));
      color: #f8fafc;
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), inset 0 -1px 0 rgba(56, 189, 248, 0.22), 0 6px 18px rgba(0, 0, 0, 0.36);
    }

    .xshield-mask-overlay[data-theme="light"] .xshield-mask-pill {
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.98), rgba(244, 246, 250, 0.96));
      color: #0b0c10;
      border: 1px solid rgba(15, 23, 42, 0.1);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 4px 16px rgba(15, 23, 42, 0.1);
    }

    .xshield-mask-overlay:hover .xshield-mask-pill {
      transform: translateY(-1.5px) scale(1.015);
      border-color: rgba(56, 189, 248, 0.55);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.26), 0 8px 24px rgba(56, 189, 248, 0.18);
    }

    /* Revealed Unified Floating Action Capsule (Top Right) */
    .xshield-reveal-bar {
      position: absolute;
      top: 8px;
      right: 12px;
      z-index: 28;
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 3px;
      max-width: calc(100% - 24px);
      padding: 3px;
      border-radius: 999px;
      backdrop-filter: blur(16px) saturate(150%);
      -webkit-backdrop-filter: blur(16px) saturate(150%);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }

    .xshield-reveal-bar[data-theme="lights-out"] {
      background: rgba(12, 15, 21, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.13);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 6px 18px rgba(0, 0, 0, 0.52);
    }

    .xshield-reveal-bar[data-theme="dim"] {
      background: rgba(22, 33, 46, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.15);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 6px 18px rgba(0, 0, 0, 0.38);
    }

    .xshield-reveal-bar[data-theme="light"] {
      background: rgba(255, 255, 255, 0.94);
      border: 1px solid rgba(15, 23, 42, 0.1);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 4px 16px rgba(15, 23, 42, 0.1);
    }

    .xshield-action-btn {
      appearance: none;
      border: none;
      outline: none;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.3;
      font-family: inherit;
      white-space: nowrap;
      transition: background 0.16s ease, color 0.16s ease, transform 0.12s ease;
    }

    .xshield-action-btn:active {
      transform: scale(0.96);
    }

    .xshield-reveal-bar[data-theme="lights-out"] .xshield-action-btn,
    .xshield-reveal-bar[data-theme="dim"] .xshield-action-btn {
      background: rgba(255, 255, 255, 0.06);
      color: #e2e8f0;
    }

    .xshield-reveal-bar[data-theme="light"] .xshield-action-btn {
      background: rgba(15, 23, 42, 0.05);
      color: #0f172a;
    }

    .xshield-action-btn[data-kind="collapse"]:hover {
      background: rgba(56, 189, 248, 0.18) !important;
      color: #38bdf8 !important;
    }

    .xshield-action-btn[data-kind="rl-false-positive"]:hover {
      background: rgba(56, 189, 248, 0.2) !important;
      color: #38bdf8 !important;
    }

    .xshield-action-btn[data-kind="whitelist"]:hover {
      background: rgba(16, 185, 129, 0.18) !important;
      color: #10b981 !important;
    }

    .xshield-action-btn[data-kind="blacklist"]:hover {
      background: rgba(244, 63, 94, 0.18) !important;
      color: #f43f5e !important;
    }

    /* Subtle Pending AI Evaluation Indicator */
    .xshield-pending-badge {
      position: absolute;
      top: 8px;
      right: 44px;
      z-index: 15;
      pointer-events: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      opacity: 0.86;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", sans-serif;
      background: rgba(56, 189, 248, 0.1);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.24);
      backdrop-filter: blur(8px);
    }

    .xshield-pending-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.85);
      animation: xshield-pulse 1.1s infinite ease-in-out;
    }

    @keyframes xshield-pulse {
      0%, 100% { opacity: 0.4; transform: scale(0.85); }
      50% { opacity: 1; transform: scale(1.18); }
    }

    /* Specular Toast Notification */
    .xshield-toast-container {
      position: fixed;
      bottom: 24px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483640;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      pointer-events: none;
      max-width: calc(100vw - 32px);
    }

    .xshield-toast {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 9px 16px;
      border-radius: 999px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      font-weight: 600;
      letter-spacing: 0.01em;
      backdrop-filter: blur(20px) saturate(160%);
      -webkit-backdrop-filter: blur(20px) saturate(160%);
      background: linear-gradient(180deg, rgba(18, 22, 31, 0.94), rgba(9, 11, 16, 0.96));
      color: #f8fafc;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.2), inset 0 -1px 0 rgba(56, 189, 248, 0.24), 0 10px 30px rgba(0, 0, 0, 0.46);
      animation: xshield-toast-in 0.24s cubic-bezier(0.22, 1.15, 0.36, 1);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .xshield-toast-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.9);
      flex-shrink: 0;
    }

    @keyframes xshield-toast-in {
      from { opacity: 0; transform: translateY(10px) scale(0.96); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
  `;
    (document.head || document.documentElement).appendChild(style);
  }
  function stripLeadingUiSymbol(message) {
    return message.replace(/^(?:✅|⚠️|🚫|🛡️|⏸️|📤|🖼️|📝|🧠|⏱️|✨|🔄|🔍)\s*/u, "");
  }
  function showShieldToast(message) {
    if (typeof document === "undefined" || !document.body) return;
    ensurePageStyles();
    let container = document.querySelector(".xshield-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.className = "xshield-toast-container";
      document.body.appendChild(container);
    }
    const toast = document.createElement("div");
    toast.className = "xshield-toast";
    const dot = document.createElement("span");
    dot.className = "xshield-toast-dot";
    const txt = document.createElement("span");
    txt.textContent = stripLeadingUiSymbol(message);
    toast.append(dot, txt);
    container.appendChild(toast);
    window.setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.22s ease";
      window.setTimeout(() => {
        toast.remove();
      }, 240);
    }, 2400);
  }
  function syncArticleTweetId(article, tweetId) {
    const prevId = article.getAttribute("data-xshield-tweet-id");
    if (prevId && prevId !== tweetId) {
      clearGlassMask(article);
      article.querySelectorAll("[data-xshield-ui]").forEach((node) => node.remove());
      article.setAttribute("data-xshield-tweet-id", tweetId);
      return true;
    }
    if (!prevId) {
      article.setAttribute("data-xshield-tweet-id", tweetId);
    }
    return false;
  }
  function setPendingBadge(article, visible) {
    ensurePageStyles();
    const existing = article.querySelector('[data-xshield-ui="pending-badge"]');
    if (!visible) {
      existing == null ? void 0 : existing.remove();
      return;
    }
    if (existing || article.classList.contains("xshield-blurred")) return;
    article.classList.add("xshield-article-host");
    const badge = document.createElement("div");
    badge.setAttribute("data-xshield-ui", "pending-badge");
    badge.className = "xshield-pending-badge";
    const dot = document.createElement("span");
    dot.className = "xshield-pending-dot";
    const text = document.createElement("span");
    text.textContent = tr("AI 识别中", "AI checking");
    badge.append(dot, text);
    article.appendChild(badge);
  }
  function clearGlassMask(article) {
    var _a, _b, _c, _d;
    article.classList.remove("xshield-blurred");
    (_a = article.querySelector('[data-xshield-ui="mask-overlay"]')) == null ? void 0 : _a.remove();
    (_b = article.querySelector('[data-xshield-ui="reveal-bar"]')) == null ? void 0 : _b.remove();
    (_c = article.querySelector('[data-xshield-ui="pending-badge"]')) == null ? void 0 : _c.remove();
    (_d = article.querySelector('[data-xshield-ui="teach-card"]')) == null ? void 0 : _d.remove();
  }
  function getConfidenceText(decision) {
    const showPct = decision.confidence > 0 && (decision.source === "ai" || decision.confidence < 0.999);
    return showPct ? `${Math.round(decision.confidence * 100)}%` : null;
  }
  function formatPillTooltip(decision) {
    const pct = getConfidenceText(decision);
    const reason = trReason(decision.reasonLabel);
    const cue = tr("点击查看", "click to view");
    return pct ? `${reason} (${pct}) · ${cue}` : `${reason} · ${cue}`;
  }
  function populateMaskPill(pill, decision) {
    pill.replaceChildren();
    pill.title = formatPillTooltip(decision);
    const icon = createIconElement("shield", 14);
    icon.classList.add("xshield-mask-pill-icon");
    const reasonEl = document.createElement("span");
    reasonEl.className = "xshield-mask-pill-reason";
    reasonEl.textContent = trReason(decision.reasonLabel);
    pill.append(icon, reasonEl);
    const conf = getConfidenceText(decision);
    if (conf) {
      const confEl = document.createElement("span");
      confEl.className = "xshield-mask-pill-conf";
      confEl.textContent = conf;
      pill.appendChild(confEl);
    }
    const viewCue = document.createElement("span");
    viewCue.className = "xshield-mask-pill-view";
    const viewTxt = document.createElement("span");
    viewTxt.textContent = tr("查看", "View");
    viewCue.append(viewTxt, createIconElement("chevronRight", 12));
    pill.appendChild(viewCue);
  }
  function applyGlassMask(article, tweet, decision) {
    var _a;
    ensurePageStyles();
    syncArticleTweetId(article, tweet.tweetId);
    setPendingBadge(article, false);
    const theme = detectXTheme();
    article.classList.add("xshield-article-host");
    const existingRevealBar = article.querySelector('[data-xshield-ui="reveal-bar"]');
    const existingOverlay = article.querySelector('[data-xshield-ui="mask-overlay"]');
    if (existingRevealBar && existingOverlay && existingRevealBar.getAttribute("data-for-tweet") === tweet.tweetId && existingRevealBar.style.display !== "none") {
      existingRevealBar.setAttribute("data-theme", theme);
      existingOverlay.setAttribute("data-theme", theme);
      return;
    }
    existingOverlay == null ? void 0 : existingOverlay.remove();
    existingRevealBar == null ? void 0 : existingRevealBar.remove();
    article.classList.add("xshield-blurred");
    (_a = article.querySelector('[data-xshield-ui="teach-card"]')) == null ? void 0 : _a.remove();
    article.querySelectorAll("[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]").forEach((el) => el.remove());
    const overlay = document.createElement("div");
    overlay.setAttribute("data-xshield-ui", "mask-overlay");
    overlay.setAttribute("data-for-tweet", tweet.tweetId);
    overlay.setAttribute("data-theme", theme);
    overlay.className = "xshield-mask-overlay";
    const pill = document.createElement("div");
    pill.className = "xshield-mask-pill";
    populateMaskPill(pill, decision);
    overlay.appendChild(pill);
    const revealBar = document.createElement("div");
    revealBar.setAttribute("data-xshield-ui", "reveal-bar");
    revealBar.setAttribute("data-for-tweet", tweet.tweetId);
    revealBar.setAttribute("data-theme", theme);
    revealBar.className = "xshield-reveal-bar";
    revealBar.style.display = "none";
    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.className = "xshield-action-btn";
    collapseBtn.setAttribute("data-kind", "collapse");
    const collapseTxt = document.createElement("span");
    collapseTxt.textContent = tr("收起", "Hide");
    collapseBtn.append(createIconElement("eyeOff", 12), collapseTxt);
    const fpTeachBtn = document.createElement("button");
    fpTeachBtn.type = "button";
    fpTeachBtn.className = "xshield-action-btn";
    fpTeachBtn.setAttribute("data-kind", "rl-false-positive");
    fpTeachBtn.title = tr(
      "标记为误拦并放行，用于校准分类阈值与偏好模型（不自动加白作者账号）",
      "Mark as false positive, allow this reply, and calibrate preference model (without whitelisting the author)"
    );
    const fpTxt = document.createElement("span");
    fpTxt.textContent = tr("纠错放行", "False positive");
    fpTeachBtn.append(createIconElement("spark", 12), fpTxt);
    const whitelistBtn = document.createElement("button");
    whitelistBtn.type = "button";
    whitelistBtn.className = "xshield-action-btn";
    whitelistBtn.setAttribute("data-kind", "whitelist");
    whitelistBtn.title = tr(
      "放行此评论并将该作者加入永久信任白名单",
      "Allow and add this author to your permanent trusted whitelist"
    );
    const wlTxt = document.createElement("span");
    wlTxt.textContent = tr("信任作者", "Trust author");
    whitelistBtn.append(createIconElement("check", 12), wlTxt);
    const blacklistBtn = document.createElement("button");
    blacklistBtn.type = "button";
    blacklistBtn.className = "xshield-action-btn";
    blacklistBtn.setAttribute("data-kind", "blacklist");
    const blTxt = document.createElement("span");
    blTxt.textContent = tr("永久拉黑", "Block forever");
    blacklistBtn.append(createIconElement("ban", 12), blTxt);
    revealBar.append(collapseBtn, fpTeachBtn, whitelistBtn, blacklistBtn);
    overlay.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      const currentTheme = detectXTheme();
      revealBar.setAttribute("data-theme", currentTheme);
      article.classList.remove("xshield-blurred");
      overlay.style.display = "none";
      revealBar.style.display = "inline-flex";
    });
    collapseBtn.addEventListener("click", (event) => {
      var _a2;
      event.stopPropagation();
      event.preventDefault();
      const currentTheme = detectXTheme();
      overlay.setAttribute("data-theme", currentTheme);
      revealBar.style.display = "none";
      overlay.style.display = "flex";
      article.classList.add("xshield-blurred");
      (_a2 = article.querySelector('[data-xshield-ui="teach-card"]')) == null ? void 0 : _a2.remove();
      article.querySelectorAll("[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]").forEach((el) => el.remove());
    });
    fpTeachBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      event.preventDefault();
      try {
        const ctx = getTweetContext(tweet.tweetId);
        const { offsetDelta, unblacklisted } = await recordFalsePositiveFeedback(
          tweet,
          ctx,
          decision
        );
        clearGlassMask(article);
        const pctStep = Math.round(offsetDelta * 100);
        const stepHint = offsetDelta > 0 ? tr(
          `，同类拦截阈值已上调 +${pctStep}%`,
          `, category threshold raised +${pctStep}%`
        ) : "";
        const unblHint = unblacklisted ? tr("（已解除自动拉黑）", " (auto-blacklist lifted)") : "";
        showShieldToast(
          tr(
            `已标注为误拦并放行${stepHint}${unblHint}`,
            `Marked as false positive & allowed${stepHint}${unblHint}`
          )
        );
        authorListChangedHandler == null ? void 0 : authorListChangedHandler();
      } catch (err) {
        console.warn("[X-Shield] Failed to record false-positive feedback:", err);
        showShieldToast(tr("纠错记录失败，请重试", "Could not record feedback, please try again"));
      }
    });
    whitelistBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      event.preventDefault();
      const { author } = tweet;
      const handleDisplay = author.screenName ? `@${author.screenName}` : author.userId;
      try {
        const ctx = getTweetContext(tweet.tweetId);
        await recordFalsePositiveFeedback(tweet, ctx, decision);
        await addWhitelist(author.userId, author.screenName || void 0);
        await removeBlacklist(author.userId);
        if (author.screenName) {
          await removeBlacklist(`@${author.screenName.toLowerCase()}`);
        }
        await setCachedDecision({
          tweetId: tweet.tweetId,
          blocked: false,
          category: "normal_or_irony",
          reasonLabel: "手动白名单放行",
          confidence: 1,
          source: "whitelist",
          evaluatedAt: Date.now()
        });
        clearGlassMask(article);
        showShieldToast(
          tr(
            `已将 ${handleDisplay} 加入白名单并同步误拦校准偏好`,
            `Trusted ${handleDisplay} and updated false-positive preferences`
          )
        );
        authorListChangedHandler == null ? void 0 : authorListChangedHandler();
      } catch (err) {
        console.warn("[X-Shield] Failed to whitelist user:", err);
        showShieldToast(tr("加入白名单失败，请重试", "Could not add to whitelist, please try again"));
      }
    });
    blacklistBtn.addEventListener("click", async (event) => {
      var _a2;
      event.stopPropagation();
      event.preventDefault();
      const { author } = tweet;
      const handleDisplay = author.screenName ? `@${author.screenName}` : author.userId;
      try {
        await addBlacklist({
          userId: author.userId,
          screenName: author.screenName,
          displayName: author.displayName,
          reason: decision.reasonLabel,
          addedAt: Date.now(),
          source: "manual"
        });
        const updatedDecision = {
          tweetId: tweet.tweetId,
          blocked: true,
          category: "blacklist",
          reasonLabel: "本地黑名单拦截",
          confidence: 1,
          source: "blacklist",
          evaluatedAt: Date.now()
        };
        await setCachedDecision(updatedDecision);
        populateMaskPill(pill, updatedDecision);
        revealBar.style.display = "none";
        overlay.style.display = "flex";
        article.classList.add("xshield-blurred");
        (_a2 = article.querySelector('[data-xshield-ui="teach-card"]')) == null ? void 0 : _a2.remove();
        article.querySelectorAll("[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]").forEach((el) => el.remove());
        showShieldToast(tr(`已永久拉黑 ${handleDisplay} (ID: ${author.userId})`, `Permanently blocked ${handleDisplay} (ID: ${author.userId})`));
        authorListChangedHandler == null ? void 0 : authorListChangedHandler();
      } catch (err) {
        console.warn("[X-Shield] Failed to blacklist user:", err);
        showShieldToast(tr("拉黑操作失败，请重试", "Could not block, please try again"));
      }
    });
    article.append(overlay, revealBar);
  }
  const GEMINI_INTERACTIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
  const GEMINI_FACT_MODEL = "gemini-4-hydrogen";
  const GEMINI_INTERACTIONS_API_REVISION = "2026-05-20";
  const OPENROUTER_CHAT_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
  const DEFAULT_OPENROUTER_FACT_MODEL = "google/gemini-4-hydrogen:online";
  const MAX_ATTACHED_IMAGES = 2;
  const MAX_CITATIONS = 4;
  const FAST_RETRYABLE_MAX_ELAPSED_MS = 25e3;
  function resolveFactCheckConfig(settings) {
    const thinkingLevel = settings.factCheckThinkingLevel === "low" || settings.factCheckThinkingLevel === "medium" || settings.factCheckThinkingLevel === "high" || settings.factCheckThinkingLevel === "xhigh" ? settings.factCheckThinkingLevel : "low";
    const rawTimeoutSec = Number(settings.factCheckTimeoutSec);
    const timeoutSec = Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0 ? Math.min(300, Math.max(15, Math.round(rawTimeoutSec))) : 90;
    const rawImgTimeoutSec = Number(settings.factCheckImageTimeoutSec);
    const imageTimeoutSec = Number.isFinite(rawImgTimeoutSec) && rawImgTimeoutSec > 0 ? Math.min(60, Math.max(3, Math.round(rawImgTimeoutSec))) : 8;
    const imageQuality = settings.factCheckImageQuality === "low" || settings.factCheckImageQuality === "medium" || settings.factCheckImageQuality === "high" ? settings.factCheckImageQuality : "medium";
    return {
      thinkingLevel,
      timeoutMs: timeoutSec * 1e3,
      includeImages: settings.factCheckIncludeImages !== false,
      imageTimeoutMs: imageTimeoutSec * 1e3,
      imageQuality,
      autoRetry: settings.factCheckAutoRetry !== false
    };
  }
  function optimizeMediaUrlForFactCheck(rawUrl, quality = "medium") {
    const trimmed = (rawUrl || "").trim();
    if (!trimmed) return trimmed;
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== "pbs.twimg.com" || !parsed.pathname.startsWith("/media/")) {
        return trimmed;
      }
      if (quality === "medium") {
        let changed = false;
        if (/:(orig|large)$/i.test(parsed.pathname)) {
          parsed.pathname = parsed.pathname.replace(/:(orig|large)$/i, ":medium");
          changed = true;
        }
        const nameParam = parsed.searchParams.get("name");
        if (nameParam && /^(orig|large|4096x4096)$/i.test(nameParam.trim())) {
          parsed.searchParams.set("name", "medium");
          changed = true;
        }
        return changed ? parsed.toString() : trimmed;
      }
      const targetSize = quality === "low" ? "small" : "large";
      if (/:(orig|large|medium|small)$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/:(orig|large|medium|small)$/i, `:${targetSize}`);
        if (parsed.searchParams.has("name")) {
          parsed.searchParams.set("name", targetSize);
        }
        return parsed.toString();
      }
      parsed.searchParams.set("name", targetSize);
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }
  function formatFactCheckErrorMessage(err) {
    const rawMessage = err instanceof Error ? err.message : String(err ?? "");
    const trimmed = rawMessage.trim();
    if (!trimmed) {
      return tr("联网事实核查失败，请检查左侧栏「🛡️ 净化设置」中的 API Key 配置。", 'Fact check failed. Check the API key in the sidebar "🛡️ Shield Settings".');
    }
    const timeoutMatch = /Request timed out after (\d+)ms/i.exec(trimmed);
    if (timeoutMatch) {
      const seconds = Math.max(1, Math.round(Number(timeoutMatch[1]) / 1e3));
      return tr(`联网核查请求超时（已等待 ${seconds} 秒）：可能是当前网络/代理连接较慢，或该推文涉及多轮跨语种检索。请点击右上角「🔄 重新核查」重试。`, `Fact check timed out after ${seconds}s: the network/proxy may be slow, or this post needs several rounds of cross-language search. Click "🔄 Re-check" at the top right to try again.`);
    }
    if (/Network error while requesting|Failed to fetch|NetworkError/i.test(trimmed)) {
      return tr("网络连接中断：无法连接至 AI 核查接口，请检查网络或代理设置后点击「🔄 重新核查」重试。", 'Connection lost: could not reach the AI fact-check service. Check your network or proxy, then click "🔄 Re-check".');
    }
    if (/^HTTP 429\b/i.test(trimmed)) {
      return tr(`API 调用频率或额度已达上限（${trimmed}），请稍后再试。`, `API rate limit or quota reached (${trimmed}). Please try again later.`);
    }
    if (/^HTTP (?:500|502|503|504)\b/i.test(trimmed)) {
      return tr(`AI 核查服务暂时繁忙（${trimmed}），请稍后点击「🔄 重新核查」重试。`, `The AI fact-check service is busy (${trimmed}). Click "🔄 Re-check" in a moment.`);
    }
    return trimmed;
  }
  function isAbortError(err) {
    return err instanceof Error && err.name === "AbortError";
  }
  function isFastRetryableError(err, elapsedMs, signal) {
    if ((signal == null ? void 0 : signal.aborted) || isAbortError(err) || elapsedMs >= FAST_RETRYABLE_MAX_ELAPSED_MS) {
      return false;
    }
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /Network error while requesting|Failed to fetch|NetworkError|HTTP (?:502|503|504)\b/i.test(msg);
  }
  function sleepWithSignal(ms, signal) {
    if (signal == null ? void 0 : signal.aborted) {
      const err = new Error("Request aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal == null ? void 0 : signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error("Request aborted");
        err.name = "AbortError";
        reject(err);
      };
      signal == null ? void 0 : signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  async function executeWithTransientRetry(task, signal) {
    const startedAt = Date.now();
    try {
      return await task();
    } catch (err) {
      const elapsedMs = Date.now() - startedAt;
      if (!isFastRetryableError(err, elapsedMs, signal)) {
        throw err;
      }
      await sleepWithSignal(600, signal);
      return task();
    }
  }
  const VERDICT_LABELS = {
    accurate: "✅ 基本属实",
    misleading: "⚠️ 夸大或断章取义",
    outdated: "🕒 旧闻新炒 / 旧图新编",
    false: "❌ 查无实据或虚假",
    unverified: "❓ 暂无法核实"
  };
  function normalizeVerdict(raw) {
    if (typeof raw !== "string") return "unverified";
    const v = raw.trim().toLowerCase();
    if (v === "accurate" || v === "misleading" || v === "outdated" || v === "false" || v === "unverified") {
      return v;
    }
    return "unverified";
  }
  function extractDomainTitle(urlStr) {
    try {
      const parsed = new URL(urlStr);
      return parsed.hostname.replace(/^www\./i, "") || urlStr;
    } catch {
      return urlStr;
    }
  }
  function normalizeHttpUrl(rawUrl) {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.toString();
    } catch {
      return null;
    }
  }
  function deduplicateCitations(candidates) {
    const byUrl = /* @__PURE__ */ new Map();
    for (const item of candidates) {
      const validUrl = normalizeHttpUrl(item == null ? void 0 : item.url);
      if (!validUrl) continue;
      const cleanTitle = ((item == null ? void 0 : item.title) || "").trim() || extractDomainTitle(validUrl);
      const existing = byUrl.get(validUrl);
      if (!existing) {
        byUrl.set(validUrl, { title: cleanTitle, url: validUrl });
      } else if (existing.title === extractDomainTitle(validUrl) && cleanTitle !== existing.title) {
        byUrl.set(validUrl, { title: cleanTitle, url: validUrl });
      }
      if (byUrl.size >= MAX_CITATIONS) {
        continue;
      }
    }
    return Array.from(byUrl.values()).slice(0, MAX_CITATIONS);
  }
  function buildFactCheckPrompt(tweet, context, attachedImageCount) {
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const handle = tweet.author.screenName ? `@${tweet.author.screenName.replace(/^@/, "")}` : tweet.author.userId;
    const lines = [
      "You are an objective, rigorous multimodal fact-checking analyst with live Google Search access.",
      `Current UTC Date/Time: ${nowIso}`,
      `Tweet CreatedAt Timestamp: ${tweet.createdAt || "unknown"}`,
      `Tweet Author: ${tweet.author.displayName || handle} (${handle})`
    ];
    if (context.rootTweetText) {
      lines.push(`Root Thread Main Post Context: ${context.rootTweetText}`);
    }
    if (context.parentTweetText && context.parentTweetText !== context.rootTweetText) {
      lines.push(`Parent Tweet Replied To: ${context.parentTweetText}`);
    }
    if (tweet.quotedText) {
      lines.push(`Quoted Tweet Text: ${tweet.quotedText}`);
    }
    if (tweet.communityNote) {
      lines.push(`Existing X Community Note: ${tweet.communityNote}`);
    }
    if (attachedImageCount > 0) {
      lines.push(
        `Attached Images: ${attachedImageCount} image(s) from this tweet are provided inline. Inspect visual details, watermarks, dates, scenes, and reverse-check whether any image comes from an older unrelated event.`
      );
    }
    lines.push(`Target Tweet Text to Fact-Check:
"""
${tweet.text || "(Image-only tweet)"}
"""`);
    lines.push(
      [
        "Instructions:",
        "1. Cross-check the factual claims in the target tweet text and any attached images using focused Google Search queries (aim for 1-2 targeted searches; avoid redundant search loops once authoritative evidence is found or confirmed absent).",
        '2. Pay special attention to temporal accuracy: compare when the real-world event/photo actually occurred against the Tweet CreatedAt timestamp and Current Date to detect old news/old photos recycled as breaking news (旧闻新炒 / 旧图新编 -> verdict "outdated").',
        "3. Classify into one verdict:",
        '   - "accurate": Core factual claims (and images) match authoritative sources.',
        '   - "misleading": Exaggerated, cherry-picked, missing key context, or distorted framing.',
        '   - "outdated": Old news, archival photo, or past incident presented as a new/current event (旧闻新炒/旧图新编).',
        '   - "false": Fabricated, debunked rumor, doctored/AI-faked image claim, or contradicted by solid evidence.',
        '   - "unverified": Pure personal opinion/emotion with no verifiable factual claim, or insufficient public evidence.',
        "4. Return STRICT JSON ONLY (no markdown fences) matching this exact schema:",
        `{ "verdict": "accurate"|"misleading"|"outdated"|"false"|"unverified", "summary": "2-3 concise sentences in ${tr("Simplified Chinese", "English")} summarizing the verification facts and timeline", "sources": [{"title": "Source Title", "url": "https://..."}] }`
      ].join("\n")
    );
    return lines.join("\n\n");
  }
  function parseModelFactJson(rawText) {
    const trimmed = (rawText || "").trim();
    if (!trimmed) return null;
    const stripped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      const direct = JSON.parse(stripped);
      if (direct && typeof direct === "object") {
        return direct;
      }
    } catch {
      const start = stripped.indexOf("{");
      const end = stripped.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          const extracted = JSON.parse(stripped.slice(start, end + 1));
          if (extracted && typeof extracted === "object") {
            return extracted;
          }
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  function collectAnnotationCitations(annotations, target) {
    var _a, _b;
    if (!Array.isArray(annotations)) return;
    for (const ann of annotations) {
      if (!ann || typeof ann !== "object") continue;
      const url = ann.url ?? ((_a = ann.url_citation) == null ? void 0 : _a.url);
      const title = ann.title ?? ((_b = ann.url_citation) == null ? void 0 : _b.title);
      if (ann.type === "url_citation" || typeof url === "string") {
        target.push({ title, url });
      }
    }
  }
  async function runGeminiInteractionsFactCheck(tweet, context, apiKey, config, signal) {
    const candidateImageUrls = config.includeImages ? (tweet.mediaUrls ?? []).map(
      (u) => optimizeMediaUrlForFactCheck(typeof u === "string" ? u : "", config.imageQuality)
    ).filter(Boolean).slice(0, MAX_ATTACHED_IMAGES) : [];
    const fetchedImages = await Promise.all(
      candidateImageUrls.map(
        (url) => httpGetBase64Image(url, config.imageTimeoutMs, signal)
      )
    );
    const validImages = fetchedImages.filter(
      (img) => img !== null
    );
    const promptText = buildFactCheckPrompt(tweet, context, validImages.length);
    const input = [
      {
        type: "text",
        text: promptText
      },
      ...validImages.map((img) => ({
        type: "image",
        data: img.data,
        mime_type: img.mimeType,
        resolution: config.imageQuality
      }))
    ];
    const resp = await httpPostJson(
      GEMINI_INTERACTIONS_ENDPOINT,
      {
        model: GEMINI_FACT_MODEL,
        store: false,
        tools: [{ type: "google_search" }],
        generation_config: {
          thinking_level: config.thinkingLevel
        },
        input
      },
      {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
        "Api-Revision": GEMINI_INTERACTIONS_API_REVISION
      },
      config.timeoutMs,
      signal
    );
    const textChunks = [];
    const annotationCitations = [];
    const searchStepCitations = [];
    if (Array.isArray(resp == null ? void 0 : resp.steps)) {
      for (const step of resp.steps) {
        if (!step || typeof step !== "object") continue;
        if (step.type === "model_output") {
          if (Array.isArray(step.content)) {
            for (const block of step.content) {
              if (!block || typeof block !== "object") continue;
              if ((block.type === "text" || block.type === void 0) && typeof block.text === "string") {
                textChunks.push(block.text);
              }
              collectAnnotationCitations(block.annotations, annotationCitations);
            }
          } else if (typeof step.text === "string") {
            textChunks.push(step.text);
          }
        } else if (step.type === "google_search_result" || Array.isArray(step.results)) {
          if (Array.isArray(step.results)) {
            for (const r of step.results) {
              if (r && typeof r === "object") {
                searchStepCitations.push({
                  title: r.title,
                  url: r.url ?? r.link
                });
              }
            }
          }
          if (Array.isArray(step.content)) {
            for (const c of step.content) {
              if (c && typeof c === "object" && typeof c.url === "string") {
                searchStepCitations.push({ title: c.title, url: c.url });
              }
            }
          }
        }
      }
    }
    if (textChunks.length === 0 && typeof (resp == null ? void 0 : resp.output_text) === "string") {
      textChunks.push(resp.output_text);
    }
    collectAnnotationCitations(resp == null ? void 0 : resp.annotations, annotationCitations);
    const combinedText = textChunks.join("\n").trim();
    const parsed = parseModelFactJson(combinedText);
    const verdict = normalizeVerdict(parsed == null ? void 0 : parsed.verdict);
    const summary = typeof (parsed == null ? void 0 : parsed.summary) === "string" && parsed.summary.trim() || combinedText.slice(0, 360) || tr("已完成联网检索，但暂未提取到明确的核查摘要。", "Search finished, but no clear fact-check summary could be extracted.");
    const jsonSources = Array.isArray(parsed == null ? void 0 : parsed.sources) ? parsed.sources : [];
    const citations = deduplicateCitations([
      ...annotationCitations,
      ...jsonSources,
      ...searchStepCitations
    ]);
    return {
      tweetId: tweet.tweetId,
      verdict,
      verdictLabel: VERDICT_LABELS[verdict],
      summary,
      citations,
      checkedAt: Date.now()
    };
  }
  async function runOpenRouterFactCheck(tweet, context, apiKey, factModel, config, signal) {
    var _a, _b;
    const candidateImageUrls = config.includeImages ? (tweet.mediaUrls ?? []).map(
      (u) => optimizeMediaUrlForFactCheck(typeof u === "string" ? u : "", config.imageQuality)
    ).filter((u) => /^https?:\/\//i.test(u)).slice(0, MAX_ATTACHED_IMAGES) : [];
    const promptText = buildFactCheckPrompt(
      tweet,
      context,
      candidateImageUrls.length
    );
    const contentParts = [
      { type: "text", text: promptText },
      ...candidateImageUrls.map((url) => ({
        type: "image_url",
        image_url: { url }
      }))
    ];
    const resp = await httpPostJson(
      OPENROUTER_CHAT_ENDPOINT,
      {
        model: factModel,
        temperature: 0.1,
        messages: [
          {
            role: "user",
            content: contentParts
          }
        ]
      },
      {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://x.com",
        "X-Title": "X Comment Shield"
      },
      config.timeoutMs,
      signal
    );
    const message = (_b = (_a = resp == null ? void 0 : resp.choices) == null ? void 0 : _a[0]) == null ? void 0 : _b.message;
    const rawText = ((message == null ? void 0 : message.content) || "").trim();
    const parsed = parseModelFactJson(rawText);
    const annotationCitations = [];
    collectAnnotationCitations(message == null ? void 0 : message.annotations, annotationCitations);
    const verdict = normalizeVerdict(parsed == null ? void 0 : parsed.verdict);
    const summary = typeof (parsed == null ? void 0 : parsed.summary) === "string" && parsed.summary.trim() || rawText.slice(0, 360) || tr("已完成联网检索，但暂未提取到明确的核查摘要。", "Search finished, but no clear fact-check summary could be extracted.");
    const jsonSources = Array.isArray(parsed == null ? void 0 : parsed.sources) ? parsed.sources : [];
    const citations = deduplicateCitations([...annotationCitations, ...jsonSources]);
    return {
      tweetId: tweet.tweetId,
      verdict,
      verdictLabel: VERDICT_LABELS[verdict],
      summary,
      citations,
      checkedAt: Date.now()
    };
  }
  async function runFactCheck(tweet, context, settings, signal) {
    const geminiKey = (settings.geminiApiKey || "").trim();
    const openrouterKey = (settings.openrouterApiKey || "").trim();
    const openrouterFactModel = (settings.openrouterFactModel || "").trim() || DEFAULT_OPENROUTER_FACT_MODEL;
    const config = resolveFactCheckConfig(settings);
    let task;
    if (settings.provider === "gemini") {
      if (!geminiKey) {
        throw new Error(
          tr("请先在左侧栏「🛡️ 净化设置」中填写 Google Gemini API Key，即可启用 Gemini 4 Hydrogen 联网与识图事实核查。", 'Add a Google Gemini API key in the sidebar "🛡️ Shield Settings" to enable Gemini 4 Hydrogen fact checking with web search and image analysis.')
        );
      }
      task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
    } else if (settings.provider === "jev") {
      if (geminiKey) {
        task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
      } else if (openrouterKey) {
        task = () => runOpenRouterFactCheck(
          tweet,
          context,
          openrouterKey,
          openrouterFactModel,
          config,
          signal
        );
      } else {
        throw new Error(
          tr("TypeSafe Jev 仅用于高速评论过滤；请在「🛡️ 净化设置」中补充填写 Google Gemini API Key 或 OpenRouter API Key 以启用联网事实核查。", 'TypeSafe Jev is only used for fast comment filtering. Add a Google Gemini or OpenRouter API key in "🛡️ Shield Settings" to enable fact checking.')
        );
      }
    } else if (!openrouterKey) {
      if (geminiKey) {
        task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
      } else {
        throw new Error(
          tr("请先在左侧栏「🛡️ 净化设置」中填写 OpenRouter API Key（或 Google Gemini API Key）以启用联网事实核查。", 'Add an OpenRouter API key (or a Google Gemini API key) in the sidebar "🛡️ Shield Settings" to enable fact checking.')
        );
      }
    } else {
      task = () => runOpenRouterFactCheck(
        tweet,
        context,
        openrouterKey,
        openrouterFactModel,
        config,
        signal
      );
    }
    try {
      return config.autoRetry ? await executeWithTransientRetry(task, signal) : await task();
    } catch (err) {
      if ((signal == null ? void 0 : signal.aborted) || isAbortError(err)) {
        throw err;
      }
      throw new Error(formatFactCheckErrorMessage(err));
    }
  }
  const FACT_STYLE_ID = "xshield-factcheck-styles";
  const articleTweetMap = /* @__PURE__ */ new WeakMap();
  const activeFactEntries = /* @__PURE__ */ new Map();
  function ensureFactCheckStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById(FACT_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = FACT_STYLE_ID;
    style.textContent = `
    .xshield-fact-btn-wrap {
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .xshield-fact-btn {
      appearance: none;
      border: 1px solid transparent;
      outline: none;
      background: transparent;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 999px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      font-weight: 600;
      line-height: 1;
      color: rgb(113, 118, 123);
      transition: color 0.16s ease, background-color 0.16s ease, border-color 0.16s ease, transform 0.12s ease;
    }

    .xshield-fact-btn[data-theme="dim"] {
      color: rgb(139, 152, 165);
    }

    .xshield-fact-btn[data-theme="light"] {
      color: rgb(83, 100, 113);
    }

    .xshield-fact-btn:hover {
      color: #38bdf8 !important;
      background: rgba(56, 189, 248, 0.12);
      border-color: rgba(56, 189, 248, 0.24);
    }

    .xshield-fact-btn[data-active="true"] {
      color: #38bdf8 !important;
      background: rgba(56, 189, 248, 0.14);
      border-color: rgba(56, 189, 248, 0.34);
    }

    .xshield-fact-btn[data-theme="light"]:hover,
    .xshield-fact-btn[data-theme="light"][data-active="true"] {
      color: #0284c7 !important;
      background: rgba(37, 99, 235, 0.08);
      border-color: rgba(37, 99, 235, 0.24);
    }

    .xshield-fact-btn:active {
      transform: scale(0.95);
    }

    .xshield-fact-btn svg {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }

    /* Inline Dinggao Specular Fact-Check Card */
    .xshield-fact-card {
      position: relative;
      margin: 10px 0 6px 0;
      padding: 14px 16px;
      max-width: 100%;
      border-radius: 16px;
      backdrop-filter: blur(16px) saturate(150%);
      -webkit-backdrop-filter: blur(16px) saturate(150%);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13.5px;
      line-height: 1.62;
      box-sizing: border-box;
      overflow: hidden;
      cursor: default;
      animation: xshield-card-fade 0.22s cubic-bezier(0.22, 1.15, 0.36, 1);
    }

    .xshield-fact-card::before {
      content: "";
      position: absolute;
      top: 0;
      left: 14px;
      right: 14px;
      height: 1px;
      opacity: 0.72;
      background: linear-gradient(90deg, transparent, rgba(56, 189, 248, 0.65), transparent);
      pointer-events: none;
    }

    .xshield-fact-card[data-verdict="accurate"]::before {
      background: linear-gradient(90deg, transparent, rgba(16, 185, 129, 0.75), transparent);
    }

    .xshield-fact-card[data-verdict="misleading"]::before {
      background: linear-gradient(90deg, transparent, rgba(245, 158, 11, 0.75), transparent);
    }

    .xshield-fact-card[data-verdict="outdated"]::before {
      background: linear-gradient(90deg, transparent, rgba(167, 139, 250, 0.75), transparent);
    }

    .xshield-fact-card[data-verdict="false"]::before {
      background: linear-gradient(90deg, transparent, rgba(244, 63, 94, 0.8), transparent);
    }

    @keyframes xshield-card-fade {
      from { opacity: 0; transform: translateY(-4px) scale(0.99); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    .xshield-fact-card[data-theme="lights-out"] {
      background: linear-gradient(180deg, rgba(16, 20, 28, 0.88), rgba(10, 13, 19, 0.92));
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #f1f5f9;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 8px 26px rgba(0, 0, 0, 0.44);
    }

    .xshield-fact-card[data-theme="dim"] {
      background: linear-gradient(180deg, rgba(24, 34, 48, 0.9), rgba(16, 24, 35, 0.94));
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f8fafc;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 8px 24px rgba(0, 0, 0, 0.32);
    }

    .xshield-fact-card[data-theme="light"] {
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.96), rgba(248, 250, 252, 0.96));
      border: 1px solid rgba(15, 23, 42, 0.09);
      color: #0b0c10;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 6px 22px rgba(15, 23, 42, 0.07);
    }

    .xshield-fact-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }

    .xshield-fact-header-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }

    .xshield-verdict-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.015em;
    }

    .xshield-verdict-badge[data-verdict="accurate"] {
      background: rgba(16, 185, 129, 0.14);
      color: #10b981;
      border: 1px solid rgba(16, 185, 129, 0.34);
    }

    .xshield-verdict-badge[data-verdict="misleading"] {
      background: rgba(245, 158, 11, 0.14);
      color: #f59e0b;
      border: 1px solid rgba(245, 158, 11, 0.36);
    }

    .xshield-verdict-badge[data-verdict="outdated"] {
      background: rgba(139, 92, 246, 0.14);
      color: #a78bfa;
      border: 1px solid rgba(139, 92, 246, 0.36);
    }

    .xshield-fact-card[data-theme="light"] .xshield-verdict-badge[data-verdict="outdated"] {
      color: #6d28d9;
    }

    .xshield-verdict-badge[data-verdict="false"] {
      background: rgba(244, 63, 94, 0.14);
      color: #f43f5e;
      border: 1px solid rgba(244, 63, 94, 0.36);
    }

    .xshield-verdict-badge[data-verdict="unverified"] {
      background: rgba(148, 163, 184, 0.14);
      color: #94a3b8;
      border: 1px solid rgba(148, 163, 184, 0.32);
    }

    .xshield-fact-card[data-theme="light"] .xshield-verdict-badge[data-verdict="unverified"] {
      color: #475569;
    }

    .xshield-fact-time {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      letter-spacing: 0.02em;
      opacity: 0.62;
    }

    .xshield-fact-controls {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }

    .xshield-fact-ctrl-btn {
      appearance: none;
      border: 1px solid rgba(127, 136, 145, 0.22);
      outline: none;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      font-family: inherit;
      background: rgba(127, 136, 145, 0.1);
      color: inherit;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }

    .xshield-fact-ctrl-btn:hover {
      background: rgba(56, 189, 248, 0.16);
      border-color: rgba(56, 189, 248, 0.4);
      color: #38bdf8;
    }

    .xshield-fact-card[data-theme="light"] .xshield-fact-ctrl-btn:hover {
      color: #0284c7;
      border-color: rgba(2, 132, 199, 0.35);
      background: rgba(2, 132, 199, 0.08);
    }

    .xshield-fact-summary {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.66;
      letter-spacing: 0.005em;
      word-break: break-word;
      overflow-wrap: anywhere;
    }

    .xshield-fact-citations {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid rgba(127, 136, 145, 0.16);
    }

    .xshield-citation-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      max-width: min(260px, 100%);
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      text-decoration: none;
      background: rgba(56, 189, 248, 0.08);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.22);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.14s ease;
    }

    .xshield-fact-card[data-theme="light"] .xshield-citation-chip {
      background: rgba(37, 99, 235, 0.06);
      color: #2563eb;
      border-color: rgba(37, 99, 235, 0.2);
    }

    .xshield-citation-chip:hover {
      background: rgba(56, 189, 248, 0.18);
      border-color: rgba(56, 189, 248, 0.48);
      transform: translateY(-1px);
      text-decoration: none;
    }

    .xshield-citation-text {
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Animated Loading Skeleton */
    .xshield-fact-loading {
      display: flex;
      flex-direction: column;
      gap: 9px;
    }

    .xshield-fact-loading-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .xshield-fact-loading-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 600;
      color: #38bdf8;
      min-width: 0;
    }

    .xshield-fact-card[data-theme="light"] .xshield-fact-loading-title {
      color: #0284c7;
    }

    .xshield-spinner {
      width: 14px;
      height: 14px;
      border: 2px solid rgba(56, 189, 248, 0.22);
      border-top-color: #38bdf8;
      border-radius: 50%;
      animation: xshield-spin 0.78s linear infinite;
      flex-shrink: 0;
    }

    @keyframes xshield-spin {
      to { transform: rotate(360deg); }
    }

    .xshield-shimmer-line {
      height: 9px;
      border-radius: 999px;
      background: linear-gradient(
        90deg,
        rgba(148, 163, 184, 0.1) 20%,
        rgba(56, 189, 248, 0.24) 50%,
        rgba(148, 163, 184, 0.1) 80%
      );
      background-size: 200% 100%;
      animation: xshield-shimmer 1.4s infinite linear;
    }

    .xshield-shimmer-line.short {
      width: 64%;
    }

    @keyframes xshield-shimmer {
      0% { background-position: 200% 0; }
      100% { background-position: -200% 0; }
    }

    /* Compact Inline Missed-Block RL Teach Bar */
    .xshield-teach-card {
      position: relative;
      margin: 8px 0 4px 0;
      padding: 10px 13px;
      border-radius: 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      backdrop-filter: blur(16px) saturate(150%);
      -webkit-backdrop-filter: blur(16px) saturate(150%);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12px;
      animation: xshield-card-fade 0.2s cubic-bezier(0.22, 1.15, 0.36, 1);
    }

    .xshield-teach-card[data-theme="lights-out"] {
      background: linear-gradient(180deg, rgba(16, 20, 28, 0.9), rgba(10, 13, 19, 0.94));
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #f1f5f9;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 6px 20px rgba(0, 0, 0, 0.42);
    }

    .xshield-teach-card[data-theme="dim"] {
      background: linear-gradient(180deg, rgba(24, 34, 48, 0.92), rgba(16, 24, 35, 0.95));
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f8fafc;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 6px 20px rgba(0, 0, 0, 0.32);
    }

    .xshield-teach-card[data-theme="light"] {
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.96), rgba(248, 250, 252, 0.98));
      border: 1px solid rgba(15, 23, 42, 0.09);
      color: #0b0c10;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 4px 16px rgba(15, 23, 42, 0.07);
    }

    .xshield-teach-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      color: #38bdf8;
      white-space: nowrap;
    }

    .xshield-teach-card[data-theme="light"] .xshield-teach-title {
      color: #0284c7;
    }

    .xshield-teach-actions {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }

    .xshield-teach-pill {
      appearance: none;
      border: 1px solid rgba(244, 63, 94, 0.34);
      background: rgba(244, 63, 94, 0.1);
      color: #fda4af;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.12s ease;
    }

    .xshield-teach-card[data-theme="light"] .xshield-teach-pill {
      color: #e11d48;
      background: rgba(244, 63, 94, 0.08);
    }

    .xshield-teach-pill:hover {
      background: rgba(244, 63, 94, 0.2);
      border-color: rgba(244, 63, 94, 0.56);
      color: #f43f5e;
    }

    .xshield-teach-pill:active {
      transform: scale(0.96);
    }
  `;
    (document.head || document.documentElement).appendChild(style);
  }
  function findMainActionGroup(article) {
    const groups = article.querySelectorAll('div[role="group"]');
    if (groups.length === 0) return null;
    return groups[groups.length - 1];
  }
  function mountCardIntoArticle(article, card, actionGroup) {
    if (actionGroup && actionGroup.parentElement && article.contains(actionGroup.parentElement)) {
      const groupContainer = actionGroup.parentElement;
      if (groupContainer === article) {
        article.insertBefore(card, actionGroup);
        if (card.isConnected) return;
      } else if (groupContainer.parentElement) {
        groupContainer.parentElement.insertBefore(card, groupContainer);
        if (card.isConnected) return;
      }
    }
    const tweetText = article.querySelector('[data-testid="tweetText"]');
    if (tweetText && tweetText.parentElement) {
      tweetText.parentElement.insertAdjacentElement("afterend", card);
      if (card.isConnected) return;
    }
    article.appendChild(card);
  }
  function formatCheckTimestamp(ts) {
    try {
      return new Date(ts).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return "";
    }
  }
  function isSafeHttpUrl(url) {
    return /^https?:\/\//i.test(url.trim());
  }
  function formatLoadingLabel(elapsedSec) {
    const suffix = elapsedSec >= 3 ? ` (${elapsedSec}s)` : "";
    if (elapsedSec >= 25) {
      return tr(`检索链条较长或当前网络较慢，仍在努力核查中...${suffix}`, `Long search chain or slow network, still checking...${suffix}`);
    }
    if (elapsedSec >= 10) {
      return tr(`正在交叉比对多方信源与事件时间线...${suffix}`, `Cross-checking sources and the event timeline...${suffix}`);
    }
    return tr(`正在通过 Google 搜索与多模态图像交叉核查事实...${suffix}`, `Fact-checking with Google Search and image analysis...${suffix}`);
  }
  function getVerdictIcon(verdict) {
    if (verdict === "accurate") return "check";
    if (verdict === "misleading") return "alert";
    if (verdict === "outdated") return "clock";
    if (verdict === "false") return "ban";
    return "info";
  }
  function cleanVerdictLabel(rawLabel) {
    const cleaned = (rawLabel || "").replace(/^(?:✅|⚠️|🕒|❌|❓|🔍)\s*/u, "").trim();
    return cleaned || tr("暂无法核实", "Cannot verify yet");
  }
  function renderLoadingCard(card, onCancel) {
    card.replaceChildren();
    card.removeAttribute("data-verdict");
    card.setAttribute("data-theme", detectXTheme());
    const wrap = document.createElement("div");
    wrap.className = "xshield-fact-loading";
    const header = document.createElement("div");
    header.className = "xshield-fact-loading-header";
    const titleRow = document.createElement("div");
    titleRow.className = "xshield-fact-loading-title";
    const spinner = document.createElement("span");
    spinner.className = "xshield-spinner";
    const label = document.createElement("span");
    label.textContent = formatLoadingLabel(0);
    titleRow.append(spinner, label);
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "xshield-fact-ctrl-btn";
    const cancelTxt = document.createElement("span");
    cancelTxt.textContent = tr("取消", "Cancel");
    cancelBtn.append(createIconElement("close", 11), cancelTxt);
    cancelBtn.title = tr("取消本次事实核查", "Cancel this fact check");
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      onCancel();
    });
    header.append(titleRow, cancelBtn);
    const line1 = document.createElement("div");
    line1.className = "xshield-shimmer-line";
    const line2 = document.createElement("div");
    line2.className = "xshield-shimmer-line short";
    wrap.append(header, line1, line2);
    card.appendChild(wrap);
    const startedAt = Date.now();
    const timerId = setInterval(() => {
      if (!card.isConnected) {
        clearInterval(timerId);
        return;
      }
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1e3);
      label.textContent = formatLoadingLabel(elapsedSec);
    }, 1e3);
    return () => {
      clearInterval(timerId);
    };
  }
  function renderResultCard(article, card, tweet, result, btn, customLabel) {
    card.replaceChildren();
    const verdict = result.verdict || "unverified";
    card.setAttribute("data-theme", detectXTheme());
    card.setAttribute("data-verdict", verdict);
    const header = document.createElement("div");
    header.className = "xshield-fact-header";
    const headerLeft = document.createElement("div");
    headerLeft.className = "xshield-fact-header-left";
    const badge = document.createElement("span");
    badge.className = "xshield-verdict-badge";
    badge.setAttribute("data-verdict", verdict);
    const badgeText = document.createElement("span");
    badgeText.textContent = cleanVerdictLabel(customLabel ?? trVerdict(result.verdict, result.verdictLabel));
    badge.append(createIconElement(customLabel ? "alert" : getVerdictIcon(verdict), 13), badgeText);
    const timeEl = document.createElement("span");
    timeEl.className = "xshield-fact-time";
    timeEl.textContent = formatCheckTimestamp(result.checkedAt);
    headerLeft.append(badge, timeEl);
    const controls = document.createElement("div");
    controls.className = "xshield-fact-controls";
    const recheckBtn = document.createElement("button");
    recheckBtn.type = "button";
    recheckBtn.className = "xshield-fact-ctrl-btn";
    const recheckTxt = document.createElement("span");
    recheckTxt.textContent = tr("重新核查", "Re-check");
    recheckBtn.append(createIconElement("refresh", 12), recheckTxt);
    recheckBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const latestTweet = articleTweetMap.get(article) ?? tweet;
      void triggerFactCheck(article, latestTweet, btn, true);
    });
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "xshield-fact-ctrl-btn";
    closeBtn.appendChild(createIconElement("close", 12));
    closeBtn.title = tr("关闭核查卡片", "Close fact-check card");
    closeBtn.setAttribute("aria-label", tr("关闭核查卡片", "Close fact-check card"));
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      card.remove();
      btn == null ? void 0 : btn.setAttribute("data-active", "false");
    });
    controls.append(recheckBtn, closeBtn);
    header.append(headerLeft, controls);
    const summary = document.createElement("p");
    summary.className = "xshield-fact-summary";
    summary.textContent = result.summary;
    card.append(header, summary);
    const validCitations = (result.citations || []).filter((c) => c && isSafeHttpUrl(c.url));
    if (validCitations.length > 0) {
      const citationsRow = document.createElement("div");
      citationsRow.className = "xshield-fact-citations";
      for (const cit of validCitations) {
        const link = document.createElement("a");
        link.className = "xshield-citation-chip";
        link.href = cit.url.trim();
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const citTxt = document.createElement("span");
        citTxt.className = "xshield-citation-text";
        citTxt.textContent = cit.title || cit.url;
        link.append(createIconElement("external", 11), citTxt);
        link.title = `${cit.title || ""} (${cit.url})`.trim();
        link.addEventListener("click", (e) => {
          e.stopPropagation();
        });
        citationsRow.appendChild(link);
      }
      card.appendChild(citationsRow);
    }
  }
  function renderErrorCard(article, card, tweet, errorMessage, btn) {
    const fallbackResult = {
      tweetId: tweet.tweetId,
      verdict: "unverified",
      verdictLabel: tr("核查请求未完成", "Fact check did not complete"),
      summary: errorMessage,
      citations: [],
      checkedAt: Date.now()
    };
    renderResultCard(article, card, tweet, fallbackResult, btn, tr("核查请求未完成", "Fact check did not complete"));
  }
  async function triggerFactCheck(article, tweet, btn, forceRefresh = false) {
    const actionGroup = findMainActionGroup(article);
    let card = article.querySelector('[data-xshield-ui="fact-card"]');
    const hasCardForCurrentTweet = Boolean(
      card && card.getAttribute("data-for-tweet") === tweet.tweetId
    );
    const existing = activeFactEntries.get(tweet.tweetId);
    if (existing && !forceRefresh) {
      existing.controller.abort();
      existing.cleanupUi();
      if (activeFactEntries.get(tweet.tweetId) === existing) {
        activeFactEntries.delete(tweet.tweetId);
      }
      if (hasCardForCurrentTweet) {
        card == null ? void 0 : card.remove();
        btn == null ? void 0 : btn.setAttribute("data-active", "false");
        return;
      }
    }
    if (hasCardForCurrentTweet && !forceRefresh && !existing) {
      card == null ? void 0 : card.remove();
      btn == null ? void 0 : btn.setAttribute("data-active", "false");
      return;
    }
    if (existing && forceRefresh) {
      existing.controller.abort();
      existing.cleanupUi();
      if (activeFactEntries.get(tweet.tweetId) === existing) {
        activeFactEntries.delete(tweet.tweetId);
      }
    }
    if (!card || !card.isConnected) {
      card = document.createElement("div");
      card.setAttribute("data-xshield-ui", "fact-card");
      card.className = "xshield-fact-card";
      card.addEventListener("click", (e) => {
        e.stopPropagation();
      });
      mountCardIntoArticle(article, card, actionGroup);
    }
    card.setAttribute("data-for-tweet", tweet.tweetId);
    btn == null ? void 0 : btn.setAttribute("data-active", "true");
    if (!forceRefresh) {
      const cached = getCachedFactCheck(tweet.tweetId);
      if (cached) {
        renderResultCard(article, card, tweet, cached, btn);
        return;
      }
    }
    const controller = new AbortController();
    let stopLoadingTimer = () => {
    };
    const activeCard = card;
    const cleanupUi = () => {
      stopLoadingTimer();
      if (activeCard.getAttribute("data-for-tweet") === tweet.tweetId) {
        activeCard.remove();
      }
      const articleTweetId = article.getAttribute("data-xshield-tweet-id");
      if (!articleTweetId || articleTweetId === tweet.tweetId) {
        btn == null ? void 0 : btn.setAttribute("data-active", "false");
      }
    };
    const entry = { controller, cleanupUi };
    activeFactEntries.set(tweet.tweetId, entry);
    stopLoadingTimer = renderLoadingCard(activeCard, () => {
      controller.abort();
      if (activeFactEntries.get(tweet.tweetId) === entry) {
        activeFactEntries.delete(tweet.tweetId);
      }
      cleanupUi();
    });
    try {
      const context = getTweetContext(tweet.tweetId);
      const settings = getSettings();
      const result = await runFactCheck(tweet, context, settings, controller.signal);
      await setCachedFactCheck(result);
      await incrementStats({ factChecked: 1 });
      if (!controller.signal.aborted && article.getAttribute("data-xshield-tweet-id") === tweet.tweetId && activeCard.isConnected) {
        renderResultCard(article, activeCard, tweet, result, btn);
      }
    } catch (err) {
      if (controller.signal.aborted || err instanceof Error && err.name === "AbortError") {
        return;
      }
      const msg = err instanceof Error ? err.message : tr("联网事实核查失败，请检查左侧栏「净化设置」中的 API Key 配置。", 'Fact check failed. Check the API key in the sidebar "Shield Settings".');
      if (article.getAttribute("data-xshield-tweet-id") === tweet.tweetId && activeCard.isConnected) {
        renderErrorCard(article, activeCard, tweet, msg, btn);
      }
    } finally {
      stopLoadingTimer();
      if (activeFactEntries.get(tweet.tweetId) === entry) {
        activeFactEntries.delete(tweet.tweetId);
      }
    }
  }
  function ensureFactCheckButton(article, tweet, settings) {
    ensureFactCheckStyles();
    articleTweetMap.set(article, tweet);
    if (!settings.showFactCheckButton) {
      article.querySelectorAll("[data-xshield-fact-btn-wrap], [data-xshield-fact-btn]").forEach((el) => el.remove());
      return;
    }
    const actionGroup = findMainActionGroup(article);
    if (!actionGroup) return;
    const theme = detectXTheme();
    const existingBtn = actionGroup.querySelector("[data-xshield-fact-btn]");
    if (existingBtn) {
      existingBtn.setAttribute("data-theme", theme);
      const card = article.querySelector('[data-xshield-ui="fact-card"]');
      const isActiveForCurrent = Boolean(card && card.getAttribute("data-for-tweet") === tweet.tweetId);
      existingBtn.setAttribute("data-active", isActiveForCurrent ? "true" : "false");
      if (existingBtn.getAttribute("data-lang") !== getUiLanguage()) {
        existingBtn.setAttribute("data-lang", getUiLanguage());
        existingBtn.title = tr("使用 Google 搜索与多模态识图核查此推文事实", "Fact-check this post with Google Search and image analysis");
        const label = existingBtn.querySelector("span:last-child");
        if (label) label.textContent = tr("核查", "Fact check");
      }
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "xshield-fact-btn-wrap";
    wrap.setAttribute("data-xshield-fact-btn-wrap", "true");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xshield-fact-btn";
    btn.setAttribute("data-xshield-fact-btn", "true");
    btn.setAttribute("data-theme", theme);
    btn.title = tr("使用 Google 搜索与多模态识图核查此推文事实", "Fact-check this post with Google Search and image analysis");
    btn.innerHTML = `${getIconSvg("searchSpark", 15)}<span>${tr("核查", "Fact check")}</span>`;
    btn.setAttribute("data-lang", getUiLanguage());
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      const currentTweet = articleTweetMap.get(article) ?? tweet;
      void triggerFactCheck(article, currentTweet, btn, false);
    });
    wrap.appendChild(btn);
    actionGroup.appendChild(wrap);
  }
  const TEACH_CATEGORY_CHOICES = [
    { key: "direct_abuse", zh: "直球辱骂", en: "Direct abuse" },
    { key: "propaganda_troll", zh: "网评/极端话术", en: "Paid troll" },
    { key: "ai_slop", zh: "AI 生成废话", en: "AI slop" }
  ];
  function toggleMissedTeachCard(article, tweet, btn, onTaughtBlock) {
    const existing = article.querySelector('[data-xshield-ui="teach-card"]');
    if (existing && existing.getAttribute("data-for-tweet") === tweet.tweetId) {
      existing.remove();
      btn.setAttribute("data-active", "false");
      return;
    }
    existing == null ? void 0 : existing.remove();
    const theme = detectXTheme();
    const card = document.createElement("div");
    card.setAttribute("data-xshield-ui", "teach-card");
    card.setAttribute("data-for-tweet", tweet.tweetId);
    card.setAttribute("data-theme", theme);
    card.className = "xshield-teach-card";
    card.addEventListener("click", (e) => e.stopPropagation());
    const title = document.createElement("div");
    title.className = "xshield-teach-title";
    const titleTxt = document.createElement("span");
    titleTxt.textContent = tr(
      "漏拦样本标注 · 请选择违规类别：",
      "Annotate missed reply · select category:"
    );
    title.append(createIconElement("spark", 13), titleTxt);
    const actions = document.createElement("div");
    actions.className = "xshield-teach-actions";
    for (const choice of TEACH_CATEGORY_CHOICES) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "xshield-teach-pill";
      pill.setAttribute("data-rl-category", choice.key);
      const label = tr(choice.zh, choice.en);
      pill.textContent = label;
      pill.addEventListener("click", async (e) => {
        e.stopPropagation();
        e.preventDefault();
        const latestTweet = articleTweetMap.get(article) ?? tweet;
        const ctx = getTweetContext(latestTweet.tweetId);
        const { decision, autoBlacklisted } = await recordFalseNegativeFeedback(
          latestTweet,
          ctx,
          choice.key
        );
        card.remove();
        btn.setAttribute("data-active", "false");
        if (onTaughtBlock) {
          onTaughtBlock(decision);
        } else {
          applyGlassMask(article, latestTweet, decision);
        }
        const suffix = autoBlacklisted ? tr("，该账号因多次违规已自动拉黑", "; repeat offender auto-blacklisted") : "";
        showShieldToast(
          tr(
            `已标注漏拦样本 (${label}) 并立即屏蔽${suffix}`,
            `Flagged missed reply (${label}) & masked${suffix}`
          )
        );
      });
      actions.appendChild(pill);
    }
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "xshield-fact-ctrl-btn";
    closeBtn.appendChild(createIconElement("close", 11));
    closeBtn.title = tr("关闭教学条", "Close teaching bar");
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      card.remove();
      btn.setAttribute("data-active", "false");
    });
    actions.appendChild(closeBtn);
    card.append(title, actions);
    const actionGroup = findMainActionGroup(article);
    mountCardIntoArticle(article, card, actionGroup);
    btn.setAttribute("data-active", "true");
  }
  function ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet = false, onTaughtBlock) {
    ensureFactCheckStyles();
    articleTweetMap.set(article, tweet);
    const shouldShow = settings.enabled && settings.rlEnabled && settings.showMissedTeachButton && !isFocalMainTweet && !article.classList.contains("xshield-blurred");
    if (!shouldShow) {
      article.querySelectorAll('[data-xshield-teach-btn-wrap], [data-xshield-teach-btn], [data-xshield-ui="teach-card"]').forEach((el) => el.remove());
      return;
    }
    const actionGroup = findMainActionGroup(article);
    if (!actionGroup) return;
    const theme = detectXTheme();
    const existingBtn = actionGroup.querySelector("[data-xshield-teach-btn]");
    if (existingBtn) {
      existingBtn.setAttribute("data-theme", theme);
      const card = article.querySelector('[data-xshield-ui="teach-card"]');
      const isActiveForCurrent = Boolean(card && card.getAttribute("data-for-tweet") === tweet.tweetId);
      existingBtn.setAttribute("data-active", isActiveForCurrent ? "true" : "false");
      if (existingBtn.getAttribute("data-lang") !== getUiLanguage()) {
        existingBtn.setAttribute("data-lang", getUiLanguage());
        existingBtn.title = tr(
          "标注漏拦样本：将该内容纳入屏蔽并用于偏好校准",
          "Flag missed reply: mask and calibrate detection preferences"
        );
        const label = existingBtn.querySelector("span:last-child");
        if (label) label.textContent = tr("补拦", "Flag");
      }
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "xshield-fact-btn-wrap";
    wrap.setAttribute("data-xshield-teach-btn-wrap", "true");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xshield-fact-btn";
    btn.setAttribute("data-xshield-teach-btn", "true");
    btn.setAttribute("data-theme", theme);
    btn.setAttribute("data-lang", getUiLanguage());
    btn.title = tr(
      "标注漏拦样本：将该内容纳入屏蔽并用于偏好校准",
      "Flag missed reply: mask and calibrate detection preferences"
    );
    btn.innerHTML = `${getIconSvg("flag", 14)}<span>${tr("补拦", "Flag")}</span>`;
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      const currentTweet = articleTweetMap.get(article) ?? tweet;
      toggleMissedTeachCard(article, currentTweet, btn, onTaughtBlock);
    });
    wrap.appendChild(btn);
    actionGroup.appendChild(wrap);
  }
  const HOST_ID = "xshield-root-host";
  const SIDEBAR_STYLE_ID = "xshield-sidebar-styles";
  let shadowRootRef = null;
  let modalBackdropRef = null;
  let modalShellRef = null;
  let fabRef = null;
  let fabDotRef = null;
  let floatingCountRef = null;
  let headerStatusDotRef = null;
  let headerStatusTextRef = null;
  let activeTab = "api";
  let blacklistSearchQuery = "";
  let panelCallbacks = {};
  let renderCurrentTabFn = null;
  let escListenerBound = false;
  let settingsListenerBound = false;
  const PRESET_SUBSCRIPTION_TEMPLATES = [];
  function ensureSidebarStyles() {
    if (typeof document === "undefined") return;
    if (document.getElementById(SIDEBAR_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = SIDEBAR_STYLE_ID;
    style.textContent = `
    .xshield-sidebar-item {
      appearance: none;
      background: transparent;
      border: none;
      outline: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      width: fit-content;
      max-width: 100%;
      padding: 12px;
      margin: 2px 0;
      border-radius: 9999px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 20px;
      font-weight: 500;
      line-height: 24px;
      text-decoration: none;
      transition: background-color 0.18s ease, color 0.18s ease;
    }

    .xshield-sidebar-item[data-theme="lights-out"],
    .xshield-sidebar-item[data-theme="dim"] {
      color: #e7e9ea;
    }

    .xshield-sidebar-item[data-theme="light"] {
      color: #0f1419;
    }

    .xshield-sidebar-item:hover {
      background-color: rgba(56, 189, 248, 0.13);
      color: #38bdf8;
    }

    .xshield-sidebar-item[data-theme="light"]:hover {
      background-color: rgba(37, 99, 235, 0.08);
      color: #2563eb;
    }

    .xshield-sidebar-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26.25px;
      height: 26.25px;
      flex-shrink: 0;
    }

    .xshield-sidebar-label {
      margin-left: 20px;
      margin-right: 16px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .xshield-sidebar-item[data-compact="true"] .xshield-sidebar-label {
      display: none !important;
    }

    @media (max-width: 1279px) {
      .xshield-sidebar-label {
        display: none !important;
      }
    }
  `;
    (document.head || document.documentElement).appendChild(style);
  }
  function ensureSidebarTrigger() {
    if (typeof document === "undefined") return;
    ensureSidebarStyles();
    const nav = document.querySelector('header nav[role="navigation"]');
    if (!nav) return;
    const theme = detectXTheme();
    const navRect = nav.getBoundingClientRect();
    const isCompact = navRect.width > 0 && navRect.width < 120;
    let existing = nav.querySelector('[data-xshield-nav-item="true"]');
    if (existing) {
      existing.setAttribute("data-theme", theme);
      existing.setAttribute("data-compact", isCompact ? "true" : "false");
      existing.title = tr("净化设置 (X Comment Shield)", "Shield Settings (X Comment Shield)");
      const existingLabel = existing.querySelector(".xshield-sidebar-label");
      if (existingLabel) existingLabel.textContent = tr("净化设置", "Shield Settings");
      return;
    }
    existing = document.createElement("button");
    existing.type = "button";
    existing.className = "xshield-sidebar-item";
    existing.setAttribute("data-xshield-nav-item", "true");
    existing.setAttribute("data-theme", theme);
    existing.setAttribute("data-compact", isCompact ? "true" : "false");
    existing.title = tr("净化设置 (X Comment Shield)", "Shield Settings (X Comment Shield)");
    const icon = document.createElement("span");
    icon.className = "xshield-sidebar-icon";
    icon.appendChild(createIconElement("shield", 22));
    const label = document.createElement("span");
    label.className = "xshield-sidebar-label";
    label.textContent = tr("净化设置", "Shield Settings");
    existing.append(icon, label);
    existing.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openSettingsPanel();
    });
    nav.appendChild(existing);
  }
  function syncPanelThemeAndStatus() {
    const theme = detectXTheme();
    const enabled = getSettings().enabled;
    fabRef == null ? void 0 : fabRef.setAttribute("data-theme", theme);
    modalShellRef == null ? void 0 : modalShellRef.setAttribute("data-theme", theme);
    if (fabDotRef) {
      fabDotRef.setAttribute("data-on", enabled ? "true" : "false");
    }
    if (headerStatusDotRef && headerStatusTextRef) {
      headerStatusDotRef.setAttribute("data-on", enabled ? "true" : "false");
      headerStatusTextRef.textContent = enabled ? tr("守护中", "Active") : tr("已暂停", "Paused");
    }
  }
  function refreshFloatingBadgeStats() {
    syncPanelThemeAndStatus();
    if (!floatingCountRef) return;
    const stats = getStats();
    const totalBlocked = (stats.localBlocked || 0) + (stats.aiBlocked || 0);
    floatingCountRef.textContent = String(totalBlocked);
  }
  function openSettingsPanel(tab) {
    if (tab) {
      activeTab = tab;
    }
    if (!shadowRootRef || !document.getElementById(HOST_ID)) {
      initSettingsPanel(panelCallbacks);
    }
    if (!modalBackdropRef) return;
    syncPanelThemeAndStatus();
    modalBackdropRef.setAttribute("data-open", "true");
    syncTabButtons();
    renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
  }
  function closeSettingsPanel() {
    if (!modalBackdropRef) return;
    modalBackdropRef.setAttribute("data-open", "false");
  }
  function syncTabButtons() {
    if (!shadowRootRef) return;
    shadowRootRef.querySelectorAll(".tab-btn").forEach((btn) => {
      const key = btn.getAttribute("data-tab");
      btn.setAttribute("data-active", key === activeTab ? "true" : "false");
    });
  }
  function getShadowStyles() {
    return `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      --dg-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      --dg-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      --dg-accent: #38bdf8;
      --dg-accent-deep: #2563eb;
      --dg-accent-soft: rgba(56, 189, 248, 0.14);
      --dg-accent-border: rgba(56, 189, 248, 0.34);
      --dg-emerald: #10b981;
      --dg-rose: #f43f5e;
      color: #f1f5f9;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    /* Theme Tokens */
    .modal-shell[data-theme="lights-out"],
    .floating-fab[data-theme="lights-out"] {
      --dg-bg: rgba(9, 11, 16, 0.95);
      --dg-rail: rgba(5, 6, 9, 0.78);
      --dg-surface: rgba(255, 255, 255, 0.032);
      --dg-surface-hover: rgba(255, 255, 255, 0.058);
      --dg-track: rgba(0, 0, 0, 0.44);
      --dg-input-bg: rgba(0, 0, 0, 0.38);
      --dg-glider: linear-gradient(180deg, rgba(56, 189, 248, 0.24) 0%, rgba(37, 99, 235, 0.16) 100%);
      --dg-glider-border: rgba(56, 189, 248, 0.5);
      --dg-glider-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), inset 0 -1px 0 rgba(56, 189, 248, 0.22), 0 4px 14px rgba(2, 132, 199, 0.24);
      --dg-active-pill: rgba(56, 189, 248, 0.12);
      --dg-border: rgba(255, 255, 255, 0.09);
      --dg-border-strong: rgba(255, 255, 255, 0.16);
      --dg-text: #f8fafc;
      --dg-text-sec: #cbd5e1;
      --dg-muted: #8b98a5;
      --dg-fresnel: inset 0 1px 0 rgba(255, 255, 255, 0.14), inset 0 -1px 0 rgba(56, 189, 248, 0.12);
      --dg-shadow: 0 28px 80px rgba(0, 0, 0, 0.72);
      --dg-scroll-thumb: rgba(148, 163, 184, 0.24);
      --dg-scroll-thumb-hover: rgba(56, 189, 248, 0.56);
      --dg-scroll-track: rgba(255, 255, 255, 0.025);
    }

    .modal-shell[data-theme="dim"],
    .floating-fab[data-theme="dim"] {
      --dg-bg: rgba(17, 25, 36, 0.96);
      --dg-rail: rgba(12, 18, 28, 0.72);
      --dg-surface: rgba(255, 255, 255, 0.042);
      --dg-surface-hover: rgba(255, 255, 255, 0.072);
      --dg-track: rgba(8, 13, 21, 0.46);
      --dg-input-bg: rgba(10, 16, 24, 0.44);
      --dg-glider: linear-gradient(180deg, rgba(56, 189, 248, 0.26) 0%, rgba(37, 99, 235, 0.18) 100%);
      --dg-glider-border: rgba(56, 189, 248, 0.52);
      --dg-glider-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.3), inset 0 -1px 0 rgba(56, 189, 248, 0.24), 0 4px 14px rgba(2, 132, 199, 0.24);
      --dg-active-pill: rgba(56, 189, 248, 0.14);
      --dg-border: rgba(255, 255, 255, 0.11);
      --dg-border-strong: rgba(255, 255, 255, 0.19);
      --dg-text: #f8fafc;
      --dg-text-sec: #d8e1eb;
      --dg-muted: #94a3b8;
      --dg-fresnel: inset 0 1px 0 rgba(255, 255, 255, 0.16), inset 0 -1px 0 rgba(56, 189, 248, 0.14);
      --dg-shadow: 0 28px 72px rgba(0, 0, 0, 0.56);
      --dg-scroll-thumb: rgba(148, 163, 184, 0.26);
      --dg-scroll-thumb-hover: rgba(56, 189, 248, 0.56);
      --dg-scroll-track: rgba(255, 255, 255, 0.03);
    }

    .modal-shell[data-theme="light"],
    .floating-fab[data-theme="light"] {
      --dg-accent: #0284c7;
      --dg-accent-soft: rgba(37, 99, 235, 0.09);
      --dg-accent-border: rgba(37, 99, 235, 0.32);
      --dg-bg: rgba(248, 249, 251, 0.97);
      --dg-rail: rgba(241, 244, 249, 0.92);
      --dg-surface: #ffffff;
      --dg-surface-hover: #f8fafc;
      --dg-track: #e6eaf2;
      --dg-input-bg: #f8fafc;
      --dg-glider: linear-gradient(180deg, #ffffff 0%, #eff6ff 100%);
      --dg-glider-border: rgba(37, 99, 235, 0.36);
      --dg-glider-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 3px 10px rgba(37, 99, 235, 0.14);
      --dg-active-pill: #ffffff;
      --dg-border: rgba(15, 23, 42, 0.085);
      --dg-border-strong: rgba(15, 23, 42, 0.15);
      --dg-text: #0b0c10;
      --dg-text-sec: #334155;
      --dg-muted: #64748b;
      --dg-fresnel: inset 0 1px 0 rgba(255, 255, 255, 1), 0 3px 12px rgba(15, 23, 42, 0.07);
      --dg-shadow: 0 24px 68px rgba(15, 23, 42, 0.18);
      --dg-scroll-thumb: rgba(15, 23, 42, 0.18);
      --dg-scroll-thumb-hover: rgba(2, 132, 199, 0.48);
      --dg-scroll-track: rgba(15, 23, 42, 0.035);
    }

    /* Unified Dinggao Optical Scrollbar */
    *::-webkit-scrollbar {
      width: 6px;
      height: 6px;
    }

    *::-webkit-scrollbar-track {
      background: var(--dg-scroll-track);
      border-radius: 999px;
      margin: 4px 0;
    }

    *::-webkit-scrollbar-thumb {
      background: var(--dg-scroll-thumb);
      border-radius: 999px;
      transition: background 0.18s ease;
    }

    *::-webkit-scrollbar-thumb:hover,
    *::-webkit-scrollbar-thumb:active {
      background: var(--dg-scroll-thumb-hover);
    }

    *::-webkit-scrollbar-corner {
      background: transparent;
    }

    @supports not selector(::-webkit-scrollbar) {
      * {
        scrollbar-width: thin;
        scrollbar-color: var(--dg-scroll-thumb) transparent;
      }
    }

    /* Dinggao Dynamic-Island Floating Dock Badge */
    .floating-fab {
      position: fixed;
      right: 18px;
      bottom: 20px;
      z-index: 2147483630;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 12px;
      border-radius: 999px;
      background: var(--dg-bg);
      backdrop-filter: blur(20px) saturate(160%);
      -webkit-backdrop-filter: blur(20px) saturate(160%);
      border: 1px solid var(--dg-border-strong);
      box-shadow: var(--dg-fresnel), 0 10px 28px rgba(0, 0, 0, 0.36);
      color: var(--dg-text);
      font-family: var(--dg-sans);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      user-select: none;
      touch-action: none;
      transition: transform 0.2s cubic-bezier(0.22, 1.15, 0.36, 1), border-color 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
    }

    .floating-fab:hover {
      border-color: var(--dg-accent-border);
      transform: translateY(-1px);
      box-shadow: var(--dg-fresnel), 0 12px 32px rgba(56, 189, 248, 0.22);
    }

    .floating-fab[data-minimized="true"] {
      padding: 7px 10px;
      opacity: 0.78;
    }

    .floating-fab[data-minimized="true"] .fab-text,
    .floating-fab[data-minimized="true"] .fab-count {
      display: none;
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #64748b;
      transition: background 0.2s ease, box-shadow 0.2s ease;
    }

    .status-dot[data-on="true"] {
      background: #38bdf8;
      box-shadow: 0 0 9px rgba(56, 189, 248, 0.85);
    }

    .fab-shield-icon {
      display: inline-flex;
      color: var(--dg-accent);
      flex-shrink: 0;
    }

    .fab-count {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 19px;
      padding: 0 7px;
      border-radius: 999px;
      background: var(--dg-accent-soft);
      border: 1px solid var(--dg-accent-border);
      color: var(--dg-accent);
      font-family: var(--dg-mono);
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      font-weight: 700;
    }

    .fab-min-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--dg-muted);
      width: 18px;
      height: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 50%;
      padding: 0;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }

    .fab-min-btn:hover {
      background: var(--dg-surface-hover);
      color: var(--dg-text);
    }

    /* Modal Backdrop */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483635;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 10px 14px;
      background: rgba(3, 5, 8, 0.64);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }

    .modal-backdrop[data-open="true"] {
      display: flex;
    }

    /* Taller Two-Column Master-Detail Dinggao Glass Shell (ZERO horizontal overflow) */
    .modal-shell {
      position: relative;
      width: min(1020px, calc(100vw - 28px));
      height: min(92vh, 880px);
      max-height: calc(100vh - 20px);
      display: flex;
      flex-direction: column;
      border-radius: 22px;
      background: var(--dg-bg);
      backdrop-filter: blur(26px) saturate(160%);
      -webkit-backdrop-filter: blur(26px) saturate(160%);
      border: 1px solid var(--dg-border-strong);
      box-shadow: var(--dg-fresnel), var(--dg-shadow);
      color: var(--dg-text);
      overflow: hidden;
      overflow-x: hidden;
      animation: modal-pop 0.22s cubic-bezier(0.22, 1.12, 0.36, 1);
    }

    .modal-shell::before {
      content: "";
      position: absolute;
      inset: 0;
      pointer-events: none;
      background: radial-gradient(
        460px circle at var(--ptr-x, 50%) var(--ptr-y, 0%),
        rgba(56, 189, 248, 0.08),
        transparent 68%
      );
      z-index: 0;
    }

    @keyframes modal-pop {
      from { opacity: 0; transform: scale(0.97) translateY(8px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }

    .modal-header {
      position: relative;
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      border-bottom: 1px solid var(--dg-border);
      flex-shrink: 0;
    }

    .brand-title {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-emblem {
      width: 36px;
      height: 36px;
      border-radius: 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: linear-gradient(145deg, rgba(56, 189, 248, 0.2), rgba(37, 99, 235, 0.1));
      border: 1px solid var(--dg-accent-border);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 4px 14px rgba(56, 189, 248, 0.14);
      color: var(--dg-accent);
      flex-shrink: 0;
    }

    .brand-text-wrap {
      min-width: 0;
    }

    .brand-name {
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--dg-text);
      margin: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .brand-eyebrow {
      font-family: var(--dg-mono);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--dg-muted);
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .header-right {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }

    .header-status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--dg-surface);
      border: 1px solid var(--dg-border);
      font-size: 11.5px;
      font-weight: 600;
      color: var(--dg-text-sec);
    }

    .lang-select {
      appearance: none;
      -webkit-appearance: none;
      height: 26px;
      padding: 0 24px 0 10px;
      border-radius: 999px;
      border: 1px solid var(--dg-border);
      background-color: var(--dg-surface);
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 10 10'%3E%3Cpath d='M2 3.5l3 3 3-3' fill='none' stroke='%238b98a5' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
      background-repeat: no-repeat;
      background-position: right 8px center;
      color: var(--dg-text-sec);
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      color-scheme: dark;
      transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
    }

    .lang-select:hover {
      background-color: var(--dg-surface-hover);
      color: var(--dg-text);
    }

    .lang-select:focus-visible {
      outline: 2px solid var(--dg-accent);
      outline-offset: 1px;
    }

    .modal-shell[data-theme="light"] .lang-select {
      color-scheme: light;
    }

    .close-btn {
      appearance: none;
      border: 1px solid var(--dg-border);
      background: var(--dg-surface);
      color: var(--dg-text-sec);
      width: 32px;
      height: 32px;
      border-radius: 50%;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.16s ease, color 0.16s ease, border-color 0.16s ease;
    }

    .close-btn:hover {
      background: rgba(244, 63, 94, 0.15);
      border-color: rgba(244, 63, 94, 0.35);
      color: #f43f5e;
    }

    /* Master-Detail Workspace */
    .modal-workspace {
      position: relative;
      z-index: 1;
      display: flex;
      flex: 1;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
    }

    /* Left Vertical Navigation Rail — ZERO scrollbars */
    .nav-rail {
      width: 184px;
      flex-shrink: 0;
      padding: 14px 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      background: var(--dg-rail);
      border-right: 1px solid var(--dg-border);
      overflow: hidden;
    }

    .rail-section-label {
      font-family: var(--dg-mono);
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--dg-muted);
      padding: 2px 10px 8px;
      opacity: 0.78;
    }

    .tab-btn {
      position: relative;
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: var(--dg-muted);
      padding: 10px 12px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 9px;
      width: 100%;
      min-width: 0;
      text-align: left;
      white-space: nowrap;
      overflow: hidden;
      transition: background 0.18s ease, color 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
    }

    .tab-btn::before {
      content: "";
      position: absolute;
      left: 4px;
      top: 50%;
      width: 3px;
      height: 0;
      border-radius: 999px;
      background: var(--dg-accent);
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.85);
      transform: translateY(-50%);
      opacity: 0;
      transition: height 0.24s cubic-bezier(0.22, 1.15, 0.36, 1), opacity 0.2s ease;
    }

    .tab-btn:hover {
      color: var(--dg-text);
      background: var(--dg-surface-hover);
    }

    .tab-btn[data-active="true"] {
      background: var(--dg-active-pill);
      color: var(--dg-text);
      border-color: var(--dg-accent-border);
      box-shadow: var(--dg-fresnel);
    }

    .tab-btn[data-active="true"]::before {
      height: 16px;
      opacity: 1;
    }

    .tab-btn[data-active="true"] .xshield-icon-wrap {
      color: var(--dg-accent);
    }

    .tab-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Right Content Stage */
    .modal-body {
      flex: 1;
      min-width: 0;
      min-height: 0;
      padding: 16px 20px 18px;
      overflow-y: auto;
      overflow-x: hidden;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    @media (min-width: 681px) and (min-height: 580px) {
      .modal-body[data-active-tab="lists"],
      .modal-body[data-active-tab="rl"] {
        overflow-y: hidden;
      }
    }

    .rl-calib-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }

    .rl-calib-tile {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 8px 11px;
      border-radius: 12px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      min-width: 0;
    }

    .rl-calib-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      color: var(--dg-text);
    }

    .rl-calib-meta {
      font-family: var(--dg-mono);
      font-variant-numeric: tabular-nums;
      font-size: 11px;
      color: var(--dg-muted);
    }

    .rl-rules-textarea {
      flex: 1;
      min-height: 150px;
      resize: none;
      line-height: 1.56;
    }

    .rl-verdict-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .rl-verdict-pill[data-verdict="allow"] {
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.34);
      color: #10b981;
    }

    .rl-verdict-pill[data-verdict="block"] {
      background: rgba(244, 63, 94, 0.14);
      border: 1px solid rgba(244, 63, 94, 0.34);
      color: #f43f5e;
    }

    .section-eyebrow {
      font-family: var(--dg-mono);
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--dg-accent);
      margin-bottom: 2px;
    }

    .card {
      padding: 13px 16px;
      border-radius: 15px;
      background: var(--dg-surface);
      border: 1px solid var(--dg-border);
      box-shadow: var(--dg-fresnel);
      display: flex;
      flex-direction: column;
      gap: 9px;
      min-width: 0;
      overflow-x: hidden;
      flex-shrink: 0;
    }

    .bento-2col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }

    .switch-grid-2col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 12px;
    }

    .switch-tile {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 11px;
      border-radius: 12px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      min-width: 0;
    }

    .switch-tile:last-child:nth-child(odd) {
      grid-column: 1 / -1;
    }

    .lists-split-grid {
      display: grid;
      grid-template-columns: 1.2fr 1fr;
      gap: 12px;
      flex: 1;
      min-height: 0;
    }

    .list-card-stretch {
      display: flex;
      flex-direction: column;
      min-height: 0;
      flex-shrink: 1;
    }

    .sub-input-grid {
      display: grid;
      grid-template-columns: 1fr 1.6fr;
      gap: 8px;
      align-items: center;
    }

    .card-hero {
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.09), rgba(37, 99, 235, 0.04) 60%, var(--dg-surface));
      border-color: var(--dg-accent-border);
    }

    .card-title {
      font-size: 14.5px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--dg-text);
      margin: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }

    .card-title-left {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .card-title-left .xshield-icon-wrap {
      color: var(--dg-accent);
    }

    .card-desc {
      font-size: 12.5px;
      color: var(--dg-muted);
      line-height: 1.58;
      margin: 0;
      overflow-wrap: anywhere;
    }

    .divider {
      height: 1px;
      width: 100%;
      background: var(--dg-border);
    }

    .row-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      min-width: 0;
    }

    .row-stack > .row-between + .row-between {
      padding-top: 12px;
      border-top: 1px solid var(--dg-border);
    }

    .row-label {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }

    .row-label strong {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--dg-text);
    }

    .row-label span {
      font-size: 12px;
      color: var(--dg-muted);
      line-height: 1.48;
      overflow-wrap: anywhere;
    }

    /* Dinggao 09-Fluid-Toggle Switch */
    .switch {
      position: relative;
      display: inline-block;
      width: 46px;
      height: 26px;
      flex-shrink: 0;
    }

    .switch input {
      opacity: 0;
      width: 0;
      height: 0;
      position: absolute;
    }

    .slider-toggle {
      position: absolute;
      cursor: pointer;
      inset: 0;
      background: var(--dg-track);
      border: 1px solid var(--dg-border-strong);
      box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.38);
      transition: background 0.24s ease, border-color 0.24s ease, box-shadow 0.24s ease;
      border-radius: 999px;
    }

    .slider-toggle::before {
      position: absolute;
      content: "";
      height: 20px;
      width: 20px;
      left: 2px;
      top: 2px;
      background: linear-gradient(180deg, #ffffff 0%, #e2e8f0 100%);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 1), 0 2px 6px rgba(0, 0, 0, 0.32);
      transition: transform 0.28s cubic-bezier(0.22, 1.18, 0.36, 1), width 0.16s ease;
      border-radius: 999px;
    }

    .switch:active .slider-toggle::before {
      width: 23px;
    }

    .switch input:checked + .slider-toggle {
      background: linear-gradient(90deg, #2563eb 0%, #3b82f6 55%, #38bdf8 100%);
      border-color: rgba(56, 189, 248, 0.65);
      box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.2), 0 0 14px rgba(56, 189, 248, 0.32);
    }

    .switch input:checked + .slider-toggle::before {
      transform: translateX(20px);
    }

    .switch input:checked:active + .slider-toggle::before {
      transform: translateX(17px);
      width: 23px;
    }

    /* Provider Card Grid (Replaces wide <select>) */
    .provider-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }

    .provider-card {
      appearance: none;
      text-align: left;
      cursor: pointer;
      padding: 11px 12px;
      border-radius: 13px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      color: var(--dg-text);
      font-family: inherit;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease, transform 0.14s ease;
    }

    .provider-card:hover {
      border-color: var(--dg-border-strong);
      background: var(--dg-surface-hover);
    }

    .provider-card[data-selected="true"] {
      background: var(--dg-active-pill);
      border-color: var(--dg-accent-border);
      box-shadow: var(--dg-fresnel), 0 0 16px rgba(56, 189, 248, 0.12);
    }

    .provider-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 13px;
      font-weight: 700;
    }

    .provider-card-sub {
      font-size: 11.5px;
      color: var(--dg-muted);
      line-height: 1.4;
    }

    .provider-rec-pill {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--dg-accent-soft);
      color: var(--dg-accent);
      border: 1px solid var(--dg-accent-border);
      flex-shrink: 0;
    }

    /* Inputs & Textareas */
    .field-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--dg-text-sec);
      margin-bottom: 4px;
      display: block;
    }

    .input-group {
      display: flex;
      gap: 8px;
      align-items: center;
      min-width: 0;
    }

    input[type="text"],
    input[type="password"],
    textarea {
      width: 100%;
      min-width: 0;
      padding: 9px 12px;
      border-radius: 11px;
      border: 1px solid var(--dg-border-strong);
      background: var(--dg-input-bg);
      color: var(--dg-text);
      font-size: 13px;
      font-family: inherit;
      outline: none;
      transition: border-color 0.16s ease, box-shadow 0.16s ease;
    }

    input[type="text"]:focus,
    input[type="password"]:focus,
    textarea:focus {
      border-color: var(--dg-accent);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.14);
    }

    textarea {
      min-height: 64px;
      resize: vertical;
      line-height: 1.5;
      font-family: var(--dg-mono);
      font-size: 12px;
    }

    textarea.compact-textarea {
      height: 64px;
      min-height: 64px;
      resize: none;
    }

    .dual-editor-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }

    /* Buttons */
    .btn {
      appearance: none;
      border: 1px solid var(--dg-border-strong);
      background: var(--dg-surface);
      color: var(--dg-text);
      padding: 8px 14px;
      border-radius: 999px;
      font-size: 12.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      text-decoration: none;
      white-space: nowrap;
      transition: background 0.16s ease, border-color 0.16s ease, transform 0.12s ease, box-shadow 0.16s ease;
    }

    .btn:hover {
      background: var(--dg-surface-hover);
      border-color: var(--dg-accent-border);
    }

    .btn:active {
      transform: scale(0.97);
    }

    .btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .btn-primary {
      background: linear-gradient(135deg, #2563eb, #0284c7);
      border-color: rgba(56, 189, 248, 0.55);
      color: #ffffff;
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25), 0 4px 14px rgba(37, 99, 235, 0.35);
    }

    .btn-primary:hover {
      background: linear-gradient(135deg, #1d4ed8, #0369a1);
      border-color: rgba(125, 211, 252, 0.7);
    }

    .btn-outline-blue {
      background: var(--dg-accent-soft);
      border-color: var(--dg-accent-border);
      color: var(--dg-accent);
    }

    .btn-outline-blue:hover {
      background: rgba(56, 189, 248, 0.22);
    }

    .btn-danger {
      background: rgba(244, 63, 94, 0.12);
      border-color: rgba(244, 63, 94, 0.32);
      color: #f43f5e;
      padding: 4px 10px;
      font-size: 11.5px;
    }

    .btn-danger:hover {
      background: rgba(244, 63, 94, 0.22);
    }

    .btn-sm {
      padding: 6px 12px;
      font-size: 12px;
    }

    /* Dinggao 03-Segmented-Capsule Gliding Slider (Unified Click & Horizontal Drag) */
    .segmented-group {
      position: relative;
      display: grid;
      grid-template-columns: repeat(var(--cap-cols, 3), minmax(0, 1fr));
      gap: 0;
      padding: 4px;
      border-radius: 13px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      overflow: hidden;
      touch-action: pan-y;
      user-select: none;
    }

    .capsule-glider {
      position: absolute;
      top: 4px;
      bottom: 4px;
      left: 4px;
      width: calc((100% - 8px) / var(--cap-cols, 3));
      border-radius: 9px;
      background: var(--dg-glider);
      border: 1px solid var(--dg-glider-border);
      box-shadow: var(--dg-glider-shadow);
      transform: translateX(calc(var(--active-idx, 0) * 100%));
      opacity: var(--cap-visible, 1);
      pointer-events: none;
      transition: transform 0.32s cubic-bezier(0.22, 1.14, 0.36, 1), opacity 0.18s ease, box-shadow 0.2s ease;
      z-index: 0;
    }

    .segmented-group[data-dragging="true"] {
      cursor: ew-resize;
    }

    .segmented-group[data-dragging="true"] .capsule-glider {
      transition: none;
      box-shadow: var(--dg-glider-shadow), 0 6px 20px rgba(56, 189, 248, 0.34);
    }

    .segmented-group[data-gliding="true"] .capsule-glider {
      box-shadow: var(--dg-glider-shadow), 0 6px 18px rgba(56, 189, 248, 0.3);
    }

    .seg-btn {
      position: relative;
      z-index: 1;
      appearance: none;
      border: none;
      background: transparent;
      color: var(--dg-muted);
      padding: 7px 6px;
      border-radius: 9px;
      font-size: 12.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: color 0.18s ease;
    }

    .seg-btn:hover {
      color: var(--dg-text);
    }

    .seg-btn[data-selected="true"] {
      color: #ffffff;
      font-weight: 700;
    }

    .modal-shell[data-theme="light"] .seg-btn[data-selected="true"] {
      color: #0284c7;
    }

    .controls-disabled {
      opacity: 0.42;
      pointer-events: none;
      transition: opacity 0.18s ease;
    }

    /* Status Pill & Banner */
    .status-banner {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 9px 12px;
      border-radius: 11px;
      font-size: 12.5px;
      font-weight: 600;
      line-height: 1.45;
    }

    .status-ok {
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.34);
      color: #10b981;
    }

    .status-err {
      background: rgba(244, 63, 94, 0.14);
      border: 1px solid rgba(244, 63, 94, 0.34);
      color: #f43f5e;
    }

    .status-info {
      background: var(--dg-accent-soft);
      border: 1px solid var(--dg-accent-border);
      color: var(--dg-accent);
    }

    /* Blacklist & Whitelist Scroller Area (Only section intentionally using scrollbars) */
    .list-box {
      flex: 1;
      min-height: 180px;
      overflow-y: auto;
      overflow-x: hidden;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding-right: 4px;
    }

    .sub-list-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }

    .list-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border-radius: 11px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      font-size: 12.5px;
      min-width: 0;
    }

    .list-meta {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }

    .list-primary {
      font-weight: 600;
      color: var(--dg-text);
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }

    .list-secondary {
      font-size: 11.5px;
      color: var(--dg-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--dg-mono);
      font-variant-numeric: tabular-nums;
      background: var(--dg-accent-soft);
      border: 1px solid var(--dg-accent-border);
      color: var(--dg-accent);
      flex-shrink: 0;
    }

    /* Editorial Bento Stats Grid */
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }

    .stat-card {
      padding: 18px;
      border-radius: 16px;
      background: var(--dg-surface);
      border: 1px solid var(--dg-border);
      box-shadow: var(--dg-fresnel);
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
    }

    .stat-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      color: var(--dg-muted);
      font-weight: 600;
    }

    .stat-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--dg-accent);
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.75);
      flex-shrink: 0;
    }

    .stat-dot.green {
      background: #10b981;
      box-shadow: 0 0 8px rgba(16, 185, 129, 0.75);
    }

    .stat-value {
      font-family: var(--dg-mono);
      font-variant-numeric: tabular-nums;
      font-size: 32px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--dg-text);
      line-height: 1.05;
    }

    .stat-value.accent {
      color: var(--dg-accent);
    }

    .stat-value.green {
      color: #10b981;
    }

    .progress-track {
      width: 100%;
      height: 10px;
      border-radius: 999px;
      background: var(--dg-track);
      border: 1px solid var(--dg-border);
      overflow: hidden;
    }

    .progress-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #2563eb, #38bdf8, #10b981);
      box-shadow: 0 0 12px rgba(56, 189, 248, 0.45);
      transition: width 0.35s cubic-bezier(0.22, 1.12, 0.36, 1);
    }

    /* Responsive Collapse to Non-Scrolling 3x2 Navigation Grid */
    @media (max-width: 680px) {
      .modal-shell {
        width: calc(100vw - 20px);
        height: min(90vh, 740px);
        border-radius: 18px;
      }

      .modal-header {
        padding: 13px 16px;
      }

      .brand-eyebrow {
        display: none;
      }

      .modal-workspace {
        flex-direction: column;
      }

      .nav-rail {
        width: 100%;
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 6px;
        padding: 10px 14px;
        border-right: none;
        border-bottom: 1px solid var(--dg-border);
        overflow: hidden;
      }

      .rail-section-label {
        display: none;
      }

      .tab-btn {
        justify-content: center;
        padding: 8px 6px;
        font-size: 12px;
        gap: 5px;
      }

      .tab-btn::before {
        display: none;
      }

      .modal-body {
        padding: 16px;
      }

      .provider-grid,
      .bento-2col,
      .switch-grid-2col,
      .lists-split-grid,
      .sub-input-grid,
      .dual-editor-grid,
      .rl-calib-grid,
      .stats-grid {
        grid-template-columns: 1fr;
      }

      .list-box {
        max-height: 240px;
      }
    }
  `;
  }
  function createSwitch(checked, onChange) {
    const label = document.createElement("label");
    label.className = "switch";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = checked;
    const slider = document.createElement("span");
    slider.className = "slider-toggle";
    input.addEventListener("change", () => onChange(input.checked));
    label.append(input, slider);
    return label;
  }
  function resolveOptionIndex(options, selectedKey) {
    const exactIdx = options.findIndex((o) => o.key === selectedKey);
    if (exactIdx >= 0) return exactIdx;
    if (typeof selectedKey === "number" && Number.isFinite(selectedKey)) {
      let bestIdx = 0;
      let bestDist = Infinity;
      options.forEach((o, idx) => {
        if (typeof o.key === "number") {
          const dist = Math.abs(o.key - selectedKey);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
        }
      });
      return bestIdx;
    }
    return 0;
  }
  function createGlidingCapsule(options, selectedKey, onSelect, capsuleName) {
    const group = document.createElement("div");
    group.className = "segmented-group";
    group.style.setProperty("--cap-cols", String(options.length));
    if (capsuleName) {
      group.setAttribute("data-capsule", capsuleName);
    }
    const glider = document.createElement("div");
    glider.className = "capsule-glider";
    group.appendChild(glider);
    const btns = [];
    let glideTimer = null;
    let currentIdx = resolveOptionIndex(options, selectedKey);
    let isPointerDown = false;
    let didDrag = false;
    let downX = 0;
    let dragContinuousIdx = currentIdx;
    let suppressNextClick = false;
    const highlightIdx = (idx) => {
      btns.forEach((b, i) => {
        b.setAttribute("data-selected", i === idx ? "true" : "false");
      });
    };
    const applySelection = (key, animate) => {
      const idx = resolveOptionIndex(options, key);
      currentIdx = idx;
      dragContinuousIdx = idx;
      group.style.setProperty("--active-idx", String(idx));
      group.style.setProperty("--cap-visible", "1");
      if (animate) {
        group.setAttribute("data-gliding", "true");
        if (glideTimer) clearTimeout(glideTimer);
        glideTimer = setTimeout(() => group.removeAttribute("data-gliding"), 240);
      }
      highlightIdx(idx);
    };
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "seg-btn";
      btn.setAttribute("data-value", String(opt.key));
      btn.textContent = opt.label;
      btn.addEventListener("click", () => {
        if (suppressNextClick) {
          suppressNextClick = false;
          return;
        }
        applySelection(opt.key, true);
        onSelect(opt.key);
      });
      btns.push(btn);
      group.appendChild(btn);
    }
    group.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      isPointerDown = true;
      didDrag = false;
      downX = e.clientX;
      dragContinuousIdx = currentIdx;
    });
    group.addEventListener("pointermove", (e) => {
      var _a;
      if (!isPointerDown) return;
      const dx = e.clientX - downX;
      if (!didDrag && Math.abs(dx) > 6) {
        didDrag = true;
        group.setAttribute("data-dragging", "true");
        try {
          (_a = group.setPointerCapture) == null ? void 0 : _a.call(group, e.pointerId);
        } catch {
        }
      }
      if (!didDrag) return;
      const rect = group.getBoundingClientRect();
      const innerWidth = Math.max(1, rect.width - 8);
      const segW = innerWidth / Math.max(1, options.length);
      const rawIdx = (e.clientX - (rect.left + 4)) / segW - 0.5;
      dragContinuousIdx = Math.max(0, Math.min(options.length - 1, rawIdx));
      group.style.setProperty("--active-idx", String(dragContinuousIdx));
      highlightIdx(Math.round(dragContinuousIdx));
    });
    const endDrag = (e) => {
      var _a, _b;
      if (!isPointerDown) return;
      isPointerDown = false;
      const wasDragging = didDrag;
      didDrag = false;
      group.removeAttribute("data-dragging");
      try {
        if ((_a = group.hasPointerCapture) == null ? void 0 : _a.call(group, e.pointerId)) {
          (_b = group.releasePointerCapture) == null ? void 0 : _b.call(group, e.pointerId);
        }
      } catch {
      }
      if (wasDragging) {
        const snappedIdx = Math.max(0, Math.min(options.length - 1, Math.round(dragContinuousIdx)));
        const picked = options[snappedIdx];
        suppressNextClick = true;
        window.setTimeout(() => {
          suppressNextClick = false;
        }, 60);
        applySelection(picked.key, true);
        onSelect(picked.key);
      }
    };
    group.addEventListener("pointerup", endDrag);
    group.addEventListener("pointercancel", endDrag);
    applySelection(selectedKey, false);
    return {
      element: group,
      setSelected: (key) => applySelection(key, true)
    };
  }
  function createPasswordWithEye(initialValue, placeholder, onInput) {
    const group = document.createElement("div");
    group.className = "input-group";
    const input = document.createElement("input");
    input.type = "password";
    input.value = initialValue;
    input.placeholder = placeholder;
    input.autocomplete = "off";
    input.addEventListener("change", () => onInput(input.value.trim()));
    input.addEventListener("blur", () => onInput(input.value.trim()));
    const eyeBtn = document.createElement("button");
    eyeBtn.type = "button";
    eyeBtn.className = "btn btn-sm";
    const setEyeContent = (visible) => {
      eyeBtn.replaceChildren();
      const txt = document.createElement("span");
      txt.textContent = visible ? tr("隐藏", "Hide") : tr("显示", "Show");
      eyeBtn.append(createIconElement(visible ? "eyeOff" : "eye", 13), txt);
    };
    setEyeContent(false);
    eyeBtn.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      setEyeContent(show);
    });
    group.append(input, eyeBtn);
    return group;
  }
  function createCardHeading(icon, titleText) {
    const wrap = document.createElement("span");
    wrap.className = "card-title-left";
    const txt = document.createElement("span");
    txt.textContent = titleText;
    wrap.append(createIconElement(icon, 15), txt);
    return wrap;
  }
  function renderApiTab(container) {
    const settings = getSettings();
    const masterCard = document.createElement("div");
    masterCard.className = "card card-hero";
    const masterRow = document.createElement("div");
    masterRow.className = "row-between";
    const masterText = document.createElement("div");
    masterText.className = "row-label";
    const mEyebrow = document.createElement("span");
    mEyebrow.className = "section-eyebrow";
    mEyebrow.textContent = "PROTECTION ENGINE";
    const mTitle = document.createElement("strong");
    mTitle.textContent = tr("启用 X Comment Shield 智能评论净化", "Enable X Comment Shield comment filtering");
    const mDesc = document.createElement("span");
    mDesc.textContent = tr("开启后自动对评论区执行多级漏斗过滤与液态毛玻璃防剧透遮罩", "Filters replies through multiple layers and covers flagged ones with a frosted-glass mask");
    masterText.append(mEyebrow, mTitle, mDesc);
    const masterToggle = createSwitch(settings.enabled, async (checked) => {
      await saveSettings({ enabled: checked });
      syncPanelThemeAndStatus();
      showShieldToast(checked ? tr("已开启智能评论净化", "Comment filtering enabled") : tr("已暂停评论净化", "Comment filtering paused"));
    });
    masterRow.append(masterText, masterToggle);
    masterCard.appendChild(masterRow);
    const engineCard = document.createElement("div");
    engineCard.className = "card";
    const eHeader = document.createElement("div");
    eHeader.className = "card-title";
    eHeader.appendChild(createCardHeading("bolt", tr("AI 语义识别与联网核查引擎", "AI filtering & fact-check engine")));
    const providerLabel = document.createElement("span");
    providerLabel.className = "field-label";
    providerLabel.textContent = tr("选择服务模式", "Choose a provider");
    const providerChoices = [
      {
        value: "gemini",
        name: "Google Gemini",
        badge: tr("单 Key 推荐", "Recommended · 1 key"),
        sub: tr("Gemini Decision 1 过滤 + Gemini 4 Hydrogen 联网核查", "Gemini Decision 1 filtering + Gemini 4 Hydrogen fact checks")
      },
      {
        value: "jev",
        name: "TypeSafe Jev",
        sub: tr("极速并行分类 + 可选 Gemini 联网核查", "Fast parallel classification + optional Gemini fact checks")
      },
      {
        value: "openrouter",
        name: "OpenRouter",
        sub: tr("多模型聚合网关 (支持自定义模型)", "Multi-model gateway (custom models supported)")
      }
    ];
    const providerGrid = document.createElement("div");
    providerGrid.className = "provider-grid";
    for (const p of providerChoices) {
      const cardBtn = document.createElement("button");
      cardBtn.type = "button";
      cardBtn.className = "provider-card";
      cardBtn.setAttribute("data-provider", p.value);
      cardBtn.setAttribute("data-selected", settings.provider === p.value ? "true" : "false");
      const head = document.createElement("div");
      head.className = "provider-card-head";
      const nameEl = document.createElement("span");
      nameEl.textContent = p.name;
      head.appendChild(nameEl);
      if (p.badge) {
        const pill = document.createElement("span");
        pill.className = "provider-rec-pill";
        pill.textContent = p.badge;
        head.appendChild(pill);
      }
      const subEl = document.createElement("span");
      subEl.className = "provider-card-sub";
      subEl.textContent = p.sub;
      cardBtn.append(head, subEl);
      cardBtn.addEventListener("click", async () => {
        if (getSettings().provider === p.value) return;
        await saveSettings({ provider: p.value });
        renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      });
      providerGrid.appendChild(cardBtn);
    }
    engineCard.append(eHeader, providerLabel, providerGrid);
    let currentDraft = {};
    if (settings.provider === "gemini") {
      const info = document.createElement("p");
      info.className = "card-desc";
      info.textContent = tr("仅需填写 1 个免费或付费 Gemini API Key，即可同时驱动 gemini-decision-1 与 gemini-4-hydrogen 联网多模态核查。", "One free or paid Gemini API key powers both gemini-decision-1 filtering and gemini-4-hydrogen fact checks.");
      const keyLabel = document.createElement("label");
      keyLabel.className = "field-label";
      keyLabel.textContent = "Google Gemini API Key";
      const pwdField = createPasswordWithEye(
        settings.geminiApiKey,
        tr("粘贴 AIzaSy... 开头的 API Key", "Paste your API key (starts with AIzaSy...)"),
        async (val) => {
          currentDraft.geminiApiKey = val;
          await saveSettings({ geminiApiKey: val });
        }
      );
      engineCard.append(info, keyLabel, pwdField);
    } else if (settings.provider === "jev") {
      const jevLabel = document.createElement("label");
      jevLabel.className = "field-label";
      jevLabel.textContent = tr("TypeSafe Jev API Key (用于评论极速过滤)", "TypeSafe Jev API key (fast comment filtering)");
      const jevField = createPasswordWithEye(
        settings.jevApiKey,
        tr("粘贴 TypeSafe Jev Key", "Paste your TypeSafe Jev key"),
        async (val) => {
          currentDraft.jevApiKey = val;
          await saveSettings({ jevApiKey: val });
        }
      );
      const gemFallbackLabel = document.createElement("label");
      gemFallbackLabel.className = "field-label";
      gemFallbackLabel.textContent = tr("可选：Google Gemini API Key (用于「核查」联网识图事实核查)", "Optional: Google Gemini API key (for fact checks)");
      const gemField = createPasswordWithEye(
        settings.geminiApiKey,
        tr("可选：填入 AIzaSy... 以启用 Gemini 4 Hydrogen 联网核查", "Optional: paste AIzaSy... to enable Gemini 4 Hydrogen fact checks"),
        async (val) => {
          currentDraft.geminiApiKey = val;
          await saveSettings({ geminiApiKey: val });
        }
      );
      engineCard.append(jevLabel, jevField, gemFallbackLabel, gemField);
    } else {
      const orLabel = document.createElement("label");
      orLabel.className = "field-label";
      orLabel.textContent = "OpenRouter API Key";
      const orField = createPasswordWithEye(
        settings.openrouterApiKey,
        tr("粘贴 sk-or-v1-... 开头的 API Key", "Paste your API key (starts with sk-or-v1-...)"),
        async (val) => {
          currentDraft.openrouterApiKey = val;
          await saveSettings({ openrouterApiKey: val });
        }
      );
      const modelGrid = document.createElement("div");
      modelGrid.className = "dual-editor-grid";
      const fmWrap = document.createElement("div");
      const filterModelLabel = document.createElement("label");
      filterModelLabel.className = "field-label";
      filterModelLabel.textContent = tr("评论过滤模型", "Comment filter model");
      const filterModelInput = document.createElement("input");
      filterModelInput.type = "text";
      filterModelInput.value = settings.openrouterFilterModel || "google/gemini-3.5-flash-lite";
      filterModelInput.addEventListener("change", async () => {
        const val = filterModelInput.value.trim() || "google/gemini-3.5-flash-lite";
        currentDraft.openrouterFilterModel = val;
        await saveSettings({ openrouterFilterModel: val });
      });
      fmWrap.append(filterModelLabel, filterModelInput);
      const factWrap = document.createElement("div");
      const factModelLabel = document.createElement("label");
      factModelLabel.className = "field-label";
      factModelLabel.textContent = tr("联网事实核查模型", "Fact-check model");
      const factModelInput = document.createElement("input");
      factModelInput.type = "text";
      factModelInput.value = settings.openrouterFactModel || "google/gemini-4-hydrogen:online";
      factModelInput.addEventListener("change", async () => {
        const val = factModelInput.value.trim() || "google/gemini-4-hydrogen:online";
        currentDraft.openrouterFactModel = val;
        await saveSettings({ openrouterFactModel: val });
      });
      factWrap.append(factModelLabel, factModelInput);
      modelGrid.append(fmWrap, factWrap);
      engineCard.append(orLabel, orField, modelGrid);
    }
    const testRow = document.createElement("div");
    testRow.style.display = "flex";
    testRow.style.alignItems = "center";
    testRow.style.gap = "10px";
    testRow.style.flexWrap = "wrap";
    const testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.className = "btn btn-primary";
    const setTestBtnState = (testing) => {
      testBtn.replaceChildren();
      const txt = document.createElement("span");
      txt.textContent = testing ? tr("正在测试连接...", "Testing...") : tr("一键测试连接", "Test connection");
      testBtn.append(createIconElement(testing ? "refresh" : "bolt", 14), txt);
    };
    setTestBtnState(false);
    const testStatus = document.createElement("div");
    testStatus.style.display = "none";
    testBtn.addEventListener("click", async () => {
      const inputs = engineCard.querySelectorAll("input");
      inputs.forEach((inp) => inp.dispatchEvent(new Event("change")));
      const merged = { ...getSettings(), ...currentDraft };
      testBtn.disabled = true;
      setTestBtnState(true);
      testStatus.style.display = "flex";
      testStatus.className = "status-banner status-info";
      testStatus.textContent = tr("正在连接 AI 接口验证密钥有效性...", "Contacting the AI service to check your key...");
      try {
        const res = await testAiConnection(merged);
        if (res.ok) {
          testStatus.className = "status-banner status-ok";
          testStatus.textContent = tr(`连接成功 · ${res.latencyMs}ms (${res.message || "工作正常"})`, `Connected · ${res.latencyMs}ms (${res.message || "working"})`);
        } else {
          testStatus.className = "status-banner status-err";
          testStatus.textContent = tr(`连接失败 · ${res.message || "请检查 API Key 是否正确"}`, `Connection failed · ${res.message || "check that the API key is correct"}`);
        }
      } catch (err) {
        testStatus.className = "status-banner status-err";
        testStatus.textContent = tr(`测试异常：${err instanceof Error ? err.message : String(err)}`, `Test error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        testBtn.disabled = false;
        setTestBtnState(false);
      }
    });
    testRow.appendChild(testBtn);
    if (settings.provider === "gemini") {
      const getKeyLink = document.createElement("a");
      getKeyLink.className = "btn btn-outline-blue btn-sm";
      getKeyLink.href = "https://aistudio.google.com/apikey";
      getKeyLink.target = "_blank";
      getKeyLink.rel = "noopener noreferrer";
      const lkTxt = document.createElement("span");
      lkTxt.textContent = tr("前往 Google AI Studio 免费获取 Key", "Get a free key from Google AI Studio");
      getKeyLink.append(createIconElement("external", 13), lkTxt);
      testRow.appendChild(getKeyLink);
    }
    engineCard.append(testRow, testStatus);
    container.append(masterCard, engineCard);
  }
  function renderRulesTab(container) {
    const settings = getSettings();
    const topBento = document.createElement("div");
    topBento.className = "bento-2col";
    const strictCard = document.createElement("div");
    strictCard.className = "card";
    const sHeader = document.createElement("div");
    sHeader.className = "card-title";
    sHeader.appendChild(createCardHeading("sliders", tr("判定严格度", "Strictness")));
    const strictLevels = [
      { key: "relaxed", label: tr("宽松", "Relaxed"), desc: tr("仅拦截直球辱骂与高确定性刷屏，最大程度保留辩论自由。", "Only masks direct abuse and obvious spam; keeps debate as open as possible.") },
      { key: "standard", label: tr("标准 · 推荐", "Standard"), desc: tr("结合原帖语境豁免「反讽 / 高级黑 / 引用批评」，精准屏蔽恶意回复。", "Recommended. Uses the original post as context to allow irony and critical quoting, and masks hostile replies.") },
      { key: "strict", label: tr("严格", "Strict"), desc: tr("更积极折叠阴阳怪气、引战煽动与低质灌水，适合清净阅读。", "Masks snark, flame-baiting and low-effort spam more aggressively for a quieter feed.") }
    ];
    const currentStrict = strictLevels.find((l) => l.key === settings.strictness) ?? strictLevels[1];
    const sHint = document.createElement("p");
    sHint.className = "card-desc";
    sHint.textContent = currentStrict.desc;
    const strictCapsule = createGlidingCapsule(
      strictLevels.map((l) => ({ key: l.key, label: l.label })),
      currentStrict.key,
      async (newLevel) => {
        const matched = strictLevels.find((l) => l.key === newLevel) ?? strictLevels[1];
        sHint.textContent = matched.desc;
        await saveSettings({ strictness: newLevel });
      },
      "strictness"
    );
    strictCard.append(sHeader, strictCapsule.element, sHint);
    const safetyCard = document.createElement("div");
    safetyCard.className = "card";
    const sfHeader = document.createElement("div");
    sfHeader.className = "card-title";
    sfHeader.appendChild(createCardHeading("check", tr("防误伤与自动拉黑策略", "False-positive protection & auto-blacklist")));
    const followRow = document.createElement("div");
    followRow.className = "row-between";
    const followLbl = document.createElement("div");
    followLbl.className = "row-label";
    const fSt = document.createElement("strong");
    fSt.textContent = tr("自动豁免我已关注的账号 (推荐)", "Always allow accounts I follow (recommended)");
    const fSp = document.createElement("span");
    fSp.textContent = tr("Following 好友直接放行，零误伤且省额度", "Replies from accounts you follow are never masked and cost no AI quota");
    followLbl.append(fSt, fSp);
    followRow.append(
      followLbl,
      createSwitch(settings.autoWhitelistFollowing, async (v) => {
        await saveSettings({ autoWhitelistFollowing: v });
      })
    );
    const strikeLabel = document.createElement("span");
    strikeLabel.className = "field-label";
    strikeLabel.style.marginBottom = "0";
    strikeLabel.textContent = tr("自动记入永久黑名单阈值", "Auto-blacklist after this many AI flags");
    const strikeCapsule = createGlidingCapsule(
      [
        { key: 1, label: tr("1 次", "1 flag") },
        { key: 2, label: tr("2 次", "2 flags") },
        { key: 3, label: tr("3 次", "3 flags") },
        { key: 0, label: tr("关闭·默认", "Off · default") }
      ],
      settings.autoBlacklistStrikes,
      async (val) => {
        await saveSettings({ autoBlacklistStrikes: val });
      },
      "strikes"
    );
    safetyCard.append(sfHeader, followRow, strikeLabel, strikeCapsule.element);
    topBento.append(strictCard, safetyCard);
    const catCard = document.createElement("div");
    catCard.className = "card";
    const cHeader = document.createElement("div");
    cHeader.className = "card-title";
    cHeader.appendChild(createCardHeading("shield", tr("净化类别与交互按钮开关", "Filter categories & buttons")));
    catCard.appendChild(cHeader);
    const switchGrid = document.createElement("div");
    switchGrid.className = "switch-grid-2col";
    const categoryItems = [
      {
        title: tr("直球辱骂与人身攻击", "Direct abuse & personal attacks"),
        desc: tr("拦截脏话咒骂（自动区分引用批评）", "Masks insults and slurs (quoting to criticize is allowed)"),
        checked: settings.categories.direct_abuse,
        onToggle: async (v) => {
          await saveSettings({ categories: { ...getSettings().categories, direct_abuse: v } });
        }
      },
      {
        title: tr("歪曲事实 / 网评员与极端言论", "Distortion / paid trolls & extremist talk"),
        desc: tr("识别洗地控评话术及水军矩阵回复", "Detects coordinated talking points and troll-farm replies"),
        checked: settings.categories.propaganda_troll,
        onToggle: async (v) => {
          await saveSettings({ categories: { ...getSettings().categories, propaganda_troll: v } });
        }
      },
      {
        title: tr("AI 生成废话 (AI Slop)", "AI-generated slop"),
        desc: tr("折叠复读机总结与骗互动机器人评论", "Masks parroted summaries and engagement-bait bot replies"),
        checked: settings.categories.ai_slop,
        onToggle: async (v) => {
          await saveSettings({ categories: { ...getSettings().categories, ai_slop: v } });
        }
      },
      {
        title: tr("马一龙广告", "Elon Ads"),
        desc: tr("屏蔽带「广告」标记的 Starlink、X Premium、X Money、Tesla、Grok 推广帖（本地 0 延迟，不用 AI）", 'Masks posts marked "Ad" for Starlink, X Premium, X Money, Tesla and Grok (local, instant, no AI)'),
        checked: settings.categories.elon_ads,
        onToggle: async (v) => {
          await saveSettings({ categories: { ...getSettings().categories, elon_ads: v } });
          showShieldToast(v ? tr("已开启：屏蔽马一龙广告", "On: mask Elon Ads") : tr("已关闭：屏蔽马一龙广告", "Off: mask Elon Ads"));
        }
      },
      {
        title: tr("屏蔽 ID / 昵称含中国国旗 🇨🇳", "Mask accounts with 🇨🇳 in name or handle"),
        desc: tr("本地 0 延迟拦截（已关注与白名单除外）", "Local, instant (followed and whitelisted accounts excepted)"),
        checked: settings.blockChinaFlagInId,
        onToggle: async (v) => {
          await saveSettings({ blockChinaFlagInId: v });
          showShieldToast(v ? tr("已开启：屏蔽 ID 含中国国旗 🇨🇳", "On: mask accounts with 🇨🇳 in name") : tr("已关闭：屏蔽 ID 含中国国旗 🇨🇳", "Off: mask accounts with 🇨🇳 in name"));
        }
      },
      {
        title: tr("关键词白名单豁免", "Whitelist keywords"),
        desc: tr("命中「关键词白名单」直接放行 (0 Token)", "Replies matching a whitelist keyword are always allowed (no AI cost)"),
        checked: settings.whitelistKeywordsEnabled,
        onToggle: async (v) => {
          await saveSettings({ whitelistKeywordsEnabled: v });
          showShieldToast(v ? tr("已开启关键词白名单豁免", "Whitelist keywords on") : tr("已暂停关键词白名单豁免", "Whitelist keywords paused"));
        }
      },
      {
        title: tr("自定义屏蔽词", "Custom block words"),
        desc: tr("本地 0 延迟匹配自定义词与正则", "Local, instant matching of your words and regexes"),
        checked: settings.categories.custom_keyword,
        onToggle: async (v) => {
          await saveSettings({ categories: { ...getSettings().categories, custom_keyword: v } });
        }
      },
      {
        title: tr("显示推文行内「核查」按钮", 'Show the "Fact check" button on posts'),
        desc: tr("在每条推文底部操作栏显示「核查」按钮，一键调用 Google 搜索与多模态识图查证真伪", 'Adds a "Fact check" button to each post that verifies it with Google Search and image analysis'),
        checked: settings.showFactCheckButton,
        onToggle: async (v) => {
          await saveSettings({ showFactCheckButton: v });
        }
      }
    ];
    for (const item of categoryItems) {
      const tile = document.createElement("div");
      tile.className = "switch-tile";
      const lbl = document.createElement("div");
      lbl.className = "row-label";
      const st = document.createElement("strong");
      st.textContent = item.title;
      const sp = document.createElement("span");
      sp.textContent = item.desc;
      lbl.append(st, sp);
      tile.append(lbl, createSwitch(item.checked, (v) => void item.onToggle(v)));
      switchGrid.appendChild(tile);
    }
    catCard.appendChild(switchGrid);
    const editorsGrid = document.createElement("div");
    editorsGrid.className = "dual-editor-grid";
    const wlKwCard = document.createElement("div");
    wlKwCard.className = "card";
    const wlKwHeader = document.createElement("div");
    wlKwHeader.className = "card-title";
    const saveWlKwBtn = document.createElement("button");
    saveWlKwBtn.type = "button";
    saveWlKwBtn.className = "btn btn-outline-blue btn-sm";
    const wlSaveTxt = document.createElement("span");
    wlSaveTxt.textContent = tr("保存", "Save");
    saveWlKwBtn.append(createIconElement("check", 12), wlSaveTxt);
    wlKwHeader.append(createCardHeading("check", tr("关键词白名单 / 正则豁免", "Whitelist keywords / regexes")), saveWlKwBtn);
    const wlKwDesc = document.createElement("p");
    wlKwDesc.className = "card-desc";
    wlKwDesc.textContent = tr("每行一条，正文或作者昵称/ID 命中即豁免：", "One per line. A match in the reply text or the author name/handle always allows it:");
    const wlKwTextarea = document.createElement("textarea");
    wlKwTextarea.className = "compact-textarea";
    wlKwTextarea.placeholder = tr("例如：\n求出处\n开源\n/^\\[科普\\]/i", "For example:\nsource?\nopen source\n/^\\[FAQ\\]/i");
    wlKwTextarea.value = (settings.whitelistKeywords || []).join("\n");
    const persistWhitelistKeywords = async (toast = false) => {
      const lines = wlKwTextarea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      await saveSettings({ whitelistKeywords: lines });
      if (toast) {
        showShieldToast(tr(`已保存 ${lines.length} 条关键词白名单规则`, `Saved ${lines.length} whitelist keyword rules`));
      }
    };
    wlKwTextarea.addEventListener("blur", () => void persistWhitelistKeywords(false));
    saveWlKwBtn.addEventListener("click", () => void persistWhitelistKeywords(true));
    wlKwCard.append(wlKwHeader, wlKwDesc, wlKwTextarea);
    const kwCard = document.createElement("div");
    kwCard.className = "card";
    const kwHeader = document.createElement("div");
    kwHeader.className = "card-title";
    const saveKwBtn = document.createElement("button");
    saveKwBtn.type = "button";
    saveKwBtn.className = "btn btn-outline-blue btn-sm";
    const kwSaveTxt = document.createElement("span");
    kwSaveTxt.textContent = tr("保存", "Save");
    saveKwBtn.append(createIconElement("check", 12), kwSaveTxt);
    kwHeader.append(createCardHeading("ban", tr("自定义屏蔽词 / 正则表达式", "Custom block words / regexes")), saveKwBtn);
    const kwDesc = document.createElement("p");
    kwDesc.className = "card-desc";
    kwDesc.textContent = tr("每行一条，支持不区分大小写关键词或 /正则/i：", "One per line. Case-insensitive keywords or /regex/i:");
    const kwTextarea = document.createElement("textarea");
    kwTextarea.className = "compact-textarea";
    kwTextarea.placeholder = tr("例如：\n电报群\n免费领币\n/加微\\s*[a-zA-Z0-9_-]{5,}/i", "For example:\ntelegram group\nfree airdrop\n/dm\\s+me\\s+for\\s+\\w+/i");
    kwTextarea.value = (settings.customKeywords || []).join("\n");
    const persistKeywords = async (toast = false) => {
      const lines = kwTextarea.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      await saveSettings({ customKeywords: lines });
      if (toast) {
        showShieldToast(tr(`已保存 ${lines.length} 条自定义屏蔽规则`, `Saved ${lines.length} custom block rules`));
      }
    };
    kwTextarea.addEventListener("blur", () => void persistKeywords(false));
    saveKwBtn.addEventListener("click", () => void persistKeywords(true));
    kwCard.append(kwHeader, kwDesc, kwTextarea);
    editorsGrid.append(wlKwCard, kwCard);
    container.append(topBento, catCard, editorsGrid);
  }
  function renderRlTab(container) {
    var _a;
    const settings = getSettings();
    const entries = getRlFeedbackEntries();
    const baseThresholdMap = {
      strict: 0.55,
      standard: 0.68,
      relaxed: 0.8
    };
    const baseThresh = baseThresholdMap[settings.strictness] ?? 0.68;
    const ctrlCard = document.createElement("div");
    ctrlCard.className = "card";
    const ctrlHead = document.createElement("div");
    ctrlHead.className = "card-title";
    const countBadge = document.createElement("span");
    countBadge.className = "tag";
    const allowCount = entries.filter((e) => e.verdict === "allow").length;
    const blockCount = entries.filter((e) => e.verdict === "block").length;
    countBadge.textContent = tr(
      `样本 ${entries.length} (纠错放行 ${allowCount} / 补拦 ${blockCount})`,
      `${entries.length} samples (${allowCount} false pos. / ${blockCount} flagged)`
    );
    ctrlHead.append(
      createCardHeading(
        "spark",
        tr("偏好强化学习闭环（低误拦优先）", "Preference learning loop (low false-positive priority)")
      ),
      countBadge
    );
    const switchGrid = document.createElement("div");
    switchGrid.className = "switch-grid-2col";
    const rlSwitches = [
      {
        title: tr("启用相似案例记忆与偏好学习", "Enable few-shot memory & preference learning"),
        checked: settings.rlEnabled,
        onChange: async (v) => {
          await saveSettings({ rlEnabled: v });
          showShieldToast(
            v ? tr("已启用偏好强化学习", "Preference learning enabled") : tr("已暂停偏好强化学习", "Preference learning paused")
          );
        }
      },
      {
        title: tr("自动微调分类防误伤灵敏度门槛", "Auto-calibrate per-category sensitivity thresholds"),
        checked: settings.rlAutoThreshold,
        onChange: async (v) => {
          await saveSettings({ rlAutoThreshold: v });
          showShieldToast(
            v ? tr("已开启动态门槛校准", "Dynamic threshold calibration on") : tr("已固定使用全局严格度门槛", "Using fixed global strictness threshold")
          );
        }
      },
      {
        title: tr("未屏蔽推文底部显示「补拦」标注按钮", 'Show "Flag" feedback button on unmasked posts'),
        checked: settings.showMissedTeachButton,
        onChange: async (v) => {
          await saveSettings({ showMissedTeachButton: v });
          showShieldToast(
            v ? tr("已开启推文底部「补拦」标注按钮", 'Post "Flag" feedback button shown') : tr("已隐藏推文底部「补拦」标注按钮", 'Post "Flag" feedback button hidden')
          );
        }
      }
    ];
    for (const sw of rlSwitches) {
      const tile = document.createElement("div");
      tile.className = "switch-tile";
      const lbl = document.createElement("div");
      lbl.className = "row-label";
      const st = document.createElement("strong");
      st.textContent = sw.title;
      lbl.appendChild(st);
      tile.append(lbl, createSwitch(sw.checked, sw.onChange));
      switchGrid.appendChild(tile);
    }
    const calibGrid = document.createElement("div");
    calibGrid.className = "rl-calib-grid";
    const catLabels = [
      { key: "direct_abuse", name: tr("直球辱骂", "Direct abuse") },
      { key: "propaganda_troll", name: tr("网评/极端话术", "Paid troll") },
      { key: "ai_slop", name: tr("AI 生成废话", "AI slop") }
    ];
    for (const cat of catLabels) {
      const tile = document.createElement("div");
      tile.className = "rl-calib-tile";
      const rawOffset = ((_a = settings.rlCategoryOffsets) == null ? void 0 : _a[cat.key]) ?? 0;
      const effThresh = getEffectiveCategoryThreshold(baseThresh, cat.key, settings);
      const head = document.createElement("div");
      head.className = "rl-calib-head";
      const nm = document.createElement("span");
      nm.textContent = cat.name;
      const offTag = document.createElement("span");
      offTag.className = "tag";
      const offPct = Math.round(rawOffset * 100);
      offTag.textContent = offPct === 0 ? "±0%" : offPct > 0 ? `+${offPct}%` : `${offPct}%`;
      head.append(nm, offTag);
      const meta = document.createElement("div");
      meta.className = "rl-calib-meta";
      meta.textContent = tr(
        `当前触发阈值 ${Math.round(effThresh * 100)}% (基准 ${Math.round(baseThresh * 100)}%)`,
        `Active threshold ${Math.round(effThresh * 100)}% (base ${Math.round(baseThresh * 100)}%)`
      );
      tile.append(head, meta);
      calibGrid.appendChild(tile);
    }
    const calibFooter = document.createElement("div");
    calibFooter.className = "row-between";
    const calibHint = document.createElement("span");
    calibHint.className = "card-desc";
    calibHint.textContent = tr(
      "点击「纠错放行」将上调对应类别触发阈值 (+3%) 以抑制误拦；点击「补拦」将适度下调阈值 (-2.5%) 以提升召回。",
      'Clicking "False positive" raises that category threshold (+3%) to curb over-blocking; "Flag" lowers it (-2.5%) to improve recall.'
    );
    const resetOffsetsBtn = document.createElement("button");
    resetOffsetsBtn.type = "button";
    resetOffsetsBtn.className = "btn btn-sm";
    resetOffsetsBtn.setAttribute("data-rl-action", "reset-offsets");
    const roTxt = document.createElement("span");
    roTxt.textContent = tr("重置门槛微调", "Reset thresholds");
    resetOffsetsBtn.append(createIconElement("refresh", 12), roTxt);
    resetOffsetsBtn.addEventListener("click", async () => {
      await saveSettings({
        rlCategoryOffsets: { direct_abuse: 0, propaganda_troll: 0, ai_slop: 0 }
      });
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      showShieldToast(tr("已将各类别动态门槛重置为基准值", "Category thresholds reset to baseline"));
    });
    calibFooter.append(calibHint, resetOffsetsBtn);
    ctrlCard.append(ctrlHead, switchGrid, calibGrid, calibFooter);
    const splitGrid = document.createElement("div");
    splitGrid.className = "lists-split-grid";
    const ruleCard = document.createElement("div");
    ruleCard.className = "card list-card-stretch";
    const ruleHead = document.createElement("div");
    ruleHead.className = "card-title";
    const ruleActions = document.createElement("div");
    ruleActions.style.display = "inline-flex";
    ruleActions.style.gap = "6px";
    ruleActions.style.flexWrap = "wrap";
    const distillBtn = document.createElement("button");
    distillBtn.type = "button";
    distillBtn.className = "btn btn-primary btn-sm";
    distillBtn.setAttribute("data-rl-action", "distill-rules");
    const setDistillState = (busy) => {
      distillBtn.replaceChildren();
      const t = document.createElement("span");
      t.textContent = busy ? tr("AI 提炼中...", "Distilling...") : tr("AI 提炼个人准则", "Distill personal rules");
      distillBtn.append(createIconElement("spark", 12), t);
    };
    setDistillState(false);
    const saveRuleBtn = document.createElement("button");
    saveRuleBtn.type = "button";
    saveRuleBtn.className = "btn btn-outline-blue btn-sm";
    saveRuleBtn.setAttribute("data-rl-action", "save-rules");
    const srTxt = document.createElement("span");
    srTxt.textContent = tr("保存准则", "Save rules");
    saveRuleBtn.append(createIconElement("check", 12), srTxt);
    ruleActions.append(distillBtn, saveRuleBtn);
    ruleHead.append(createCardHeading("cpu", tr("个人专属判别准则", "Personal policy rules")), ruleActions);
    const ruleTextarea = document.createElement("textarea");
    ruleTextarea.className = "rl-rules-textarea";
    ruleTextarea.setAttribute("data-rl-rules-input", "true");
    ruleTextarea.placeholder = tr(
      "点击上方「AI 提炼个人准则」由大模型自动总结您的容忍边界，或在此直接编辑（每行一条）：\n- 例如：遇到“遥遥领先”配调侃语气的回复一律按反讽放行…",
      'Click "Distill personal rules" to summarize your feedback automatically, or write custom boundary rules here (one per line)...'
    );
    ruleTextarea.value = settings.rlDistilledRules || "";
    const ruleStatus = document.createElement("span");
    ruleStatus.className = "card-desc";
    ruleStatus.textContent = settings.rlLastDistilledAt ? tr(
      `上次提炼: ${new Date(settings.rlLastDistilledAt).toLocaleString("zh-CN")} · 自动注入后续每批 AI 判定`,
      `Last distilled: ${new Date(settings.rlLastDistilledAt).toLocaleString()} · auto-injected into AI batches`
    ) : tr(
      "规则会自动随每批评论请求注入 AI 判定上下文（留空则仅使用相似案例记忆与动态门槛）。",
      "Saved rules are injected into every AI moderation batch alongside similar past corrections."
    );
    saveRuleBtn.addEventListener("click", async () => {
      await saveSettings({ rlDistilledRules: ruleTextarea.value.trim() });
      showShieldToast(tr("已保存个人专属判别准则", "Saved personal policy rules"));
    });
    distillBtn.addEventListener("click", async () => {
      const currentEntries = getRlFeedbackEntries();
      if (currentEntries.length === 0) {
        showShieldToast(
          tr(
            "请先通过「纠错放行」或「补拦」收集至少 1 条反馈样本",
            'Collect at least 1 feedback sample via "False positive" or "Flag" first'
          )
        );
        return;
      }
      distillBtn.disabled = true;
      setDistillState(true);
      try {
        const distilled = await distillPersonalPolicyRules(currentEntries, getSettings());
        ruleTextarea.value = distilled;
        ruleStatus.textContent = tr(
          `刚刚提炼完成 (${(/* @__PURE__ */ new Date()).toLocaleTimeString("zh-CN")}) · 已自动生效`,
          `Just distilled (${(/* @__PURE__ */ new Date()).toLocaleTimeString()}) · active now`
        );
        showShieldToast(tr("已根据历史纠错样本提炼个人专属准则", "Distilled personal rules from your feedback"));
      } catch (err) {
        showShieldToast(
          tr(
            `准则提炼失败：${err instanceof Error ? err.message : String(err)}`,
            `Rule distillation failed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      } finally {
        distillBtn.disabled = false;
        setDistillState(false);
      }
    });
    ruleCard.append(ruleHead, ruleTextarea, ruleStatus);
    const sampleCard = document.createElement("div");
    sampleCard.className = "card list-card-stretch";
    const sampleHead = document.createElement("div");
    sampleHead.className = "card-title";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn btn-danger";
    clearBtn.setAttribute("data-rl-action", "clear-samples");
    clearBtn.textContent = tr("清空样本", "Clear all");
    clearBtn.addEventListener("click", async () => {
      await clearRlFeedbackEntries();
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      showShieldToast(tr("已清空强化学习纠错样本库", "Cleared feedback sample memory"));
    });
    sampleHead.append(createCardHeading("list", tr("反馈校准样本库", "Feedback memory")), clearBtn);
    const sampleBox = document.createElement("div");
    sampleBox.className = "list-box";
    sampleBox.setAttribute("data-rl-sample-list", "true");
    if (entries.length === 0) {
      const empty = document.createElement("p");
      empty.className = "card-desc";
      empty.textContent = tr(
        "暂无反馈样本。遇到误拦时可展开遮罩点击「纠错放行」；遇到漏拦评论时可点击推文底部「补拦」完成标注。",
        'No feedback samples yet. Click "False positive" on an opened mask or "Flag" on any reply to calibrate the shield.'
      );
      sampleBox.appendChild(empty);
    } else {
      const catNameMap = {
        direct_abuse: tr("直球辱骂", "Direct abuse"),
        propaganda_troll: tr("网评话术", "Paid troll"),
        ai_slop: tr("AI 废话", "AI slop"),
        normal_or_irony: tr("正常/反讽", "Normal/irony")
      };
      for (const entry of entries) {
        const row = document.createElement("div");
        row.className = "list-item";
        const meta = document.createElement("div");
        meta.className = "list-meta";
        const primary = document.createElement("div");
        primary.className = "list-primary";
        const pill = document.createElement("span");
        pill.className = "rl-verdict-pill";
        pill.setAttribute("data-verdict", entry.verdict);
        pill.textContent = entry.verdict === "allow" ? tr("误拦校准", "False positive") : tr("漏拦补录", "Missed block");
        const catTag = document.createElement("span");
        catTag.className = "tag";
        catTag.textContent = entry.verdict === "allow" && entry.originalCategory ? tr(
          `原判 ${catNameMap[entry.originalCategory] || entry.originalCategory}`,
          `Was ${catNameMap[entry.originalCategory] || entry.originalCategory}`
        ) : catNameMap[entry.targetCategory] || entry.targetCategory;
        const textPreview = document.createElement("span");
        textPreview.textContent = entry.tweetText.length > 42 ? `${entry.tweetText.slice(0, 42)}…` : entry.tweetText;
        primary.append(pill, catTag, textPreview);
        const sec = document.createElement("div");
        sec.className = "list-secondary";
        const timeStr = new Date(entry.createdAt).toLocaleString();
        const ctxPrefix = tr("上文: ", "Context: ");
        sec.textContent = [entry.authorHandle, entry.contextText ? `${ctxPrefix}${entry.contextText}` : "", timeStr].filter(Boolean).join(" · ");
        meta.append(primary, sec);
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "btn btn-danger";
        rmBtn.textContent = tr("移除", "Remove");
        rmBtn.addEventListener("click", async () => {
          await removeRlFeedbackEntry(entry.id);
          renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
        });
        row.append(meta, rmBtn);
        sampleBox.appendChild(row);
      }
    }
    sampleCard.append(sampleHead, sampleBox);
    splitGrid.append(ruleCard, sampleCard);
    container.append(ctrlCard, splitGrid);
  }
  function renderListsTab(container) {
    const blacklist = getBlacklist();
    const whitelist = getWhitelist();
    const backupCard = document.createElement("div");
    backupCard.className = "card";
    const bkTopRow = document.createElement("div");
    bkTopRow.className = "row-between";
    const bkRow = document.createElement("div");
    bkRow.style.display = "flex";
    bkRow.style.gap = "8px";
    bkRow.style.flexWrap = "wrap";
    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "btn btn-outline-blue btn-sm";
    const exTxt = document.createElement("span");
    exTxt.textContent = tr("导出 JSON 备份", "Export JSON backup");
    exportBtn.append(createIconElement("download", 13), exTxt);
    exportBtn.addEventListener("click", () => {
      const jsonStr = exportBackupJson();
      const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const dateStr = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
      a.href = url;
      a.download = `x-comment-shield-backup-${dateStr}.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      showShieldToast(tr("黑白名单备份已导出下载", "Backup of your lists downloaded"));
    });
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "btn btn-sm";
    const imTxt = document.createElement("span");
    imTxt.textContent = tr("导入 JSON 备份", "Import JSON backup");
    importBtn.append(createIconElement("upload", 13), imTxt);
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.style.display = "none";
    const bkStatus = document.createElement("div");
    bkStatus.style.display = "none";
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      var _a, _b;
      const file = (_a = fileInput.files) == null ? void 0 : _a[0];
      if (!file) return;
      try {
        const text = await file.text();
        const res = await importBackupJson(text);
        bkStatus.style.display = "flex";
        bkStatus.className = "status-banner status-ok";
        bkStatus.textContent = tr(`导入成功：新增黑名单 ${res.blacklistAdded} 条，白名单 ${res.whitelistAdded} 条`, `Imported: ${res.blacklistAdded} blacklist and ${res.whitelistAdded} whitelist entries added`);
        (_b = panelCallbacks.onListsMutated) == null ? void 0 : _b.call(panelCallbacks);
        renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      } catch (err) {
        bkStatus.style.display = "flex";
        bkStatus.className = "status-banner status-err";
        bkStatus.textContent = tr(`导入失败：${err instanceof Error ? err.message : "JSON 格式无效"}`, `Import failed: ${err instanceof Error ? err.message : "invalid JSON"}`);
      } finally {
        fileInput.value = "";
      }
    });
    bkRow.append(exportBtn, importBtn, fileInput);
    const bkTitle = document.createElement("div");
    bkTitle.className = "card-title";
    bkTitle.appendChild(createCardHeading("download", tr("本地备份导出与恢复", "Local backup & restore")));
    bkTopRow.append(bkTitle, bkRow);
    backupCard.append(bkTopRow, bkStatus);
    const splitGrid = document.createElement("div");
    splitGrid.className = "lists-split-grid";
    const blCard = document.createElement("div");
    blCard.className = "card list-card-stretch";
    const blHeader = document.createElement("div");
    blHeader.className = "card-title";
    const blCountTag = document.createElement("span");
    blCountTag.className = "tag";
    blCountTag.textContent = tr(`${blacklist.length} 条`, `${blacklist.length}`);
    blHeader.append(createCardHeading("ban", tr("本地永久黑名单", "Local permanent blacklist")), blCountTag);
    const addBlRow = document.createElement("div");
    addBlRow.className = "input-group";
    const addBlInput = document.createElement("input");
    addBlInput.type = "text";
    addBlInput.placeholder = tr("手动添加 @用户名 或 UserID", "Add @handle or user ID");
    const addBlBtn = document.createElement("button");
    addBlBtn.type = "button";
    addBlBtn.className = "btn btn-primary btn-sm";
    const addBlTxt = document.createElement("span");
    addBlTxt.textContent = tr("拉黑", "Block");
    addBlBtn.append(createIconElement("plus", 13), addBlTxt);
    addBlBtn.addEventListener("click", async () => {
      var _a;
      const raw = addBlInput.value.trim();
      if (!raw) return;
      const isNumeric = /^\d+$/.test(raw);
      const cleanHandle = raw.replace(/^@/, "");
      const entry = {
        userId: isNumeric ? raw : `@${cleanHandle.toLowerCase()}`,
        screenName: isNumeric ? "" : cleanHandle,
        displayName: isNumeric ? `UID:${raw}` : `@${cleanHandle}`,
        reason: "设置面板手动拉黑",
        addedAt: Date.now(),
        source: "manual"
      };
      await addBlacklist(entry);
      addBlInput.value = "";
      (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
    });
    addBlRow.append(addBlInput, addBlBtn);
    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.placeholder = tr("搜索黑名单 (@用户名、昵称、UserID 或原因)...", "Search blacklist (@handle, name, user ID or reason)...");
    searchInput.value = blacklistSearchQuery;
    const blListBox = document.createElement("div");
    blListBox.className = "list-box";
    const renderBlacklistRows = () => {
      blListBox.replaceChildren();
      const q = blacklistSearchQuery.trim().toLowerCase();
      const filtered = blacklist.filter((item) => {
        if (!q) return true;
        return item.userId.toLowerCase().includes(q) || item.screenName.toLowerCase().includes(q) || item.displayName.toLowerCase().includes(q) || item.reason.toLowerCase().includes(q);
      });
      if (filtered.length === 0) {
        const empty = document.createElement("p");
        empty.className = "card-desc";
        empty.textContent = q ? tr("没有匹配的黑名单记录", "No matching blacklist entries") : tr("暂无本地黑名单记录", "No local blacklist entries yet");
        blListBox.appendChild(empty);
        return;
      }
      const sourceLabelMap = {
        auto: tr("自动拉黑", "Auto"),
        manual: tr("手动拉黑", "Manual"),
        cloud: tr("云端同步", "Cloud")
      };
      for (const entry of filtered) {
        const itemEl = document.createElement("div");
        itemEl.className = "list-item";
        const meta = document.createElement("div");
        meta.className = "list-meta";
        const primary = document.createElement("div");
        primary.className = "list-primary";
        const nameSpan = document.createElement("span");
        const handlePart = entry.screenName ? `@${entry.screenName}` : "";
        nameSpan.textContent = [entry.displayName, handlePart].filter(Boolean).join(" ") || entry.userId;
        const srcTag = document.createElement("span");
        srcTag.className = "tag";
        srcTag.textContent = sourceLabelMap[entry.source] || entry.source;
        primary.append(nameSpan, srcTag);
        const secondary = document.createElement("div");
        secondary.className = "list-secondary";
        secondary.textContent = `ID: ${entry.userId} · ${tr("原因", "Reason")}: ${trReason(entry.reason || "违规拦截")}`;
        meta.append(primary, secondary);
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "btn btn-danger";
        rmBtn.textContent = tr("移除", "Remove");
        rmBtn.addEventListener("click", async () => {
          var _a;
          await removeBlacklist(entry.userId);
          (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
          renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
        });
        itemEl.append(meta, rmBtn);
        blListBox.appendChild(itemEl);
      }
    };
    searchInput.addEventListener("input", () => {
      blacklistSearchQuery = searchInput.value;
      renderBlacklistRows();
    });
    renderBlacklistRows();
    blCard.append(blHeader, addBlRow, searchInput, blListBox);
    const wlCard = document.createElement("div");
    wlCard.className = "card list-card-stretch";
    const wlHeader = document.createElement("div");
    wlHeader.className = "card-title";
    const wlCountTag = document.createElement("span");
    wlCountTag.className = "tag";
    wlCountTag.textContent = tr(`${whitelist.length} 条`, `${whitelist.length}`);
    wlHeader.append(createCardHeading("check", tr("信任白名单", "Trusted whitelist")), wlCountTag);
    const addWlRow = document.createElement("div");
    addWlRow.className = "input-group";
    const addWlInput = document.createElement("input");
    addWlInput.type = "text";
    addWlInput.placeholder = tr("手动添加 @用户名 或 UserID", "Add @handle or user ID");
    const addWlBtn = document.createElement("button");
    addWlBtn.type = "button";
    addWlBtn.className = "btn btn-outline-blue btn-sm";
    const addWlTxt = document.createElement("span");
    addWlTxt.textContent = tr("加白名单", "Whitelist");
    addWlBtn.append(createIconElement("plus", 13), addWlTxt);
    addWlBtn.addEventListener("click", async () => {
      var _a;
      const raw = addWlInput.value.trim();
      if (!raw) return;
      const isNumeric = /^\d+$/.test(raw);
      const clean = raw.replace(/^@/, "");
      await addWhitelist(isNumeric ? raw : `@${clean.toLowerCase()}`, isNumeric ? void 0 : clean);
      addWlInput.value = "";
      (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
    });
    addWlRow.append(addWlInput, addWlBtn);
    const wlListBox = document.createElement("div");
    wlListBox.className = "list-box";
    if (whitelist.length === 0) {
      const empty = document.createElement("p");
      empty.className = "card-desc";
      empty.textContent = tr("暂无手动白名单记录（可在被遮罩推文右上角点击「误判放行」一键添加）", 'No whitelist entries yet (click "Not abuse · allow" on a masked reply to add one)');
      wlListBox.appendChild(empty);
    } else {
      for (const id of whitelist) {
        const row = document.createElement("div");
        row.className = "list-item";
        const txt = document.createElement("span");
        txt.textContent = id;
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "btn btn-danger";
        rmBtn.textContent = tr("移除", "Remove");
        rmBtn.addEventListener("click", async () => {
          var _a;
          await removeWhitelist(id);
          (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
          renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
        });
        row.append(txt, rmBtn);
        wlListBox.appendChild(row);
      }
    }
    wlCard.append(wlHeader, addWlRow, wlListBox);
    splitGrid.append(blCard, wlCard);
    container.append(backupCard, splitGrid);
  }
  function renderCloudTab(container) {
    const settings = getSettings();
    const gistCard = document.createElement("div");
    gistCard.className = "card";
    const gHeader = document.createElement("div");
    gHeader.className = "card-title";
    gHeader.appendChild(createCardHeading("cloud", tr("GitHub Gist 多设备双向同步", "Sync across devices with GitHub Gist")));
    const gDesc = document.createElement("p");
    gDesc.className = "card-desc";
    gDesc.textContent = tr("通过私有 GitHub Gist 在多台电脑/浏览器间无损合并您的黑白名单：", "Merge your blacklist and whitelist across computers/browsers through a secret GitHub Gist:");
    const gistFieldsGrid = document.createElement("div");
    gistFieldsGrid.className = "dual-editor-grid";
    const tokenWrap = document.createElement("div");
    const tokenLabel = document.createElement("label");
    tokenLabel.className = "field-label";
    tokenLabel.textContent = tr("GitHub Personal Access Token (gist 权限)", "GitHub Personal Access Token (gist scope)");
    let draftToken = settings.gistToken;
    const tokenField = createPasswordWithEye(
      settings.gistToken,
      tr("ghp_... 或 github_pat_...", "ghp_... or github_pat_..."),
      async (val) => {
        draftToken = val;
        await saveSettings({ gistToken: val });
      }
    );
    tokenWrap.append(tokenLabel, tokenField);
    const gistIdWrap = document.createElement("div");
    const gistIdLabel = document.createElement("label");
    gistIdLabel.className = "field-label";
    gistIdLabel.textContent = tr("Gist ID (可选，首次同步自动回填)", "Gist ID (optional, filled in after the first sync)");
    const gistIdInput = document.createElement("input");
    gistIdInput.type = "text";
    gistIdInput.placeholder = tr("留空则自动创建私有 Gist", "Leave empty to create a secret Gist automatically");
    gistIdInput.value = settings.gistId || "";
    gistIdInput.addEventListener("change", async () => {
      await saveSettings({ gistId: gistIdInput.value.trim() });
    });
    gistIdWrap.append(gistIdLabel, gistIdInput);
    gistFieldsGrid.append(tokenWrap, gistIdWrap);
    const gistActionRow = document.createElement("div");
    gistActionRow.style.display = "flex";
    gistActionRow.style.gap = "10px";
    gistActionRow.style.flexWrap = "wrap";
    const syncGistBtn = document.createElement("button");
    syncGistBtn.type = "button";
    syncGistBtn.className = "btn btn-primary btn-sm";
    const setGistBtnState = (busy) => {
      syncGistBtn.replaceChildren();
      const txt = document.createElement("span");
      txt.textContent = busy ? tr("正在双向同步...", "Syncing...") : tr("立即双向同步", "Sync now");
      syncGistBtn.append(createIconElement("refresh", 13), txt);
    };
    setGistBtnState(false);
    const getTokenLink = document.createElement("a");
    getTokenLink.className = "btn btn-sm";
    getTokenLink.href = "https://github.com/settings/tokens";
    getTokenLink.target = "_blank";
    getTokenLink.rel = "noopener noreferrer";
    const tkTxt = document.createElement("span");
    tkTxt.textContent = tr("创建 GitHub Gist Token", "Create a GitHub Gist token");
    getTokenLink.append(createIconElement("external", 13), tkTxt);
    const gistStatus = document.createElement("div");
    gistStatus.style.display = "none";
    syncGistBtn.addEventListener("click", async () => {
      var _a;
      gistCard.querySelectorAll("input").forEach((inp) => inp.dispatchEvent(new Event("change")));
      const mergedSettings = await saveSettings({
        gistToken: draftToken,
        gistId: gistIdInput.value.trim()
      });
      if (!mergedSettings.gistToken) {
        gistStatus.style.display = "flex";
        gistStatus.className = "status-banner status-err";
        gistStatus.textContent = tr("请先填写具有 gist 权限的 GitHub Token", "Enter a GitHub token with gist scope first");
        return;
      }
      syncGistBtn.disabled = true;
      setGistBtnState(true);
      gistStatus.style.display = "flex";
      gistStatus.className = "status-banner status-info";
      gistStatus.textContent = tr("正在与 GitHub Gist 合并黑白名单...", "Merging your lists with GitHub Gist...");
      try {
        const res = await syncWithGist(mergedSettings);
        if (res.gistId && res.gistId !== mergedSettings.gistId) {
          gistIdInput.value = res.gistId;
          await saveSettings({ gistId: res.gistId });
        }
        gistStatus.className = "status-banner status-ok";
        gistStatus.textContent = tr(`双向同步完成 · Gist ID: ${res.gistId} · 当前合并记录数: ${res.mergedCount}`, `Sync complete · Gist ID: ${res.gistId} · merged entries: ${res.mergedCount}`);
        (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
      } catch (err) {
        gistStatus.className = "status-banner status-err";
        gistStatus.textContent = tr(`Gist 同步失败：${err instanceof Error ? err.message : String(err)}`, `Gist sync failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        syncGistBtn.disabled = false;
        setGistBtnState(false);
      }
    });
    gistActionRow.append(syncGistBtn, getTokenLink);
    gistCard.append(gHeader, gDesc, gistFieldsGrid, gistActionRow, gistStatus);
    const subCard = document.createElement("div");
    subCard.className = "card";
    const subHeader = document.createElement("div");
    subHeader.className = "card-title";
    const presetRow = document.createElement("div");
    presetRow.style.display = "flex";
    presetRow.style.gap = "6px";
    presetRow.style.flexWrap = "wrap";
    const subNameInput = document.createElement("input");
    subNameInput.type = "text";
    subNameInput.placeholder = tr("订阅源备注名称 (例如：社区水军共享黑名单)", "Subscription name (e.g. community troll blacklist)");
    const subUrlRow = document.createElement("div");
    subUrlRow.className = "input-group";
    const subUrlInput = document.createElement("input");
    subUrlInput.type = "text";
    subUrlInput.placeholder = "https://raw.githubusercontent.com/.../blocklist.txt";
    for (const tpl of PRESET_SUBSCRIPTION_TEMPLATES) {
      const presetBtn = document.createElement("button");
      presetBtn.type = "button";
      presetBtn.className = "btn btn-outline-blue btn-sm";
      presetBtn.textContent = tr("填入预设示例模板", "Fill in preset");
      presetBtn.title = tpl.name;
      presetBtn.addEventListener("click", () => {
        subNameInput.value = tpl.name;
        subUrlInput.value = tpl.url;
      });
      presetRow.appendChild(presetBtn);
    }
    subHeader.append(createCardHeading("list", tr("云端共享黑名单订阅 (URL)", "Shared blacklist subscriptions (URL)")), presetRow);
    const subDesc = document.createElement("p");
    subDesc.className = "card-desc";
    subDesc.textContent = tr("支持订阅社区维护的 .txt / .csv (每行一个 UserID 或 @handle) 与 .json Raw 链接：", "Subscribe to raw .txt / .csv (one user ID or @handle per line) or .json links from maintainers you trust:");
    const addSubBtn = document.createElement("button");
    addSubBtn.type = "button";
    addSubBtn.className = "btn btn-outline-blue btn-sm";
    const addSubTxt = document.createElement("span");
    addSubTxt.textContent = tr("添加订阅", "Add subscription");
    addSubBtn.append(createIconElement("plus", 13), addSubTxt);
    addSubBtn.addEventListener("click", async () => {
      const url = subUrlInput.value.trim();
      if (!/^https?:\/\//i.test(url)) {
        showShieldToast(tr("请输入以 http:// 或 https:// 开头的有效订阅链接", "Enter a valid link starting with http:// or https://"));
        return;
      }
      const curr = getSettings().subscriptions || [];
      if (curr.some((s) => s.url === url)) {
        showShieldToast(tr("该订阅 URL 已在列表中", "That subscription URL is already in the list"));
        return;
      }
      const newSub = {
        url,
        name: subNameInput.value.trim() || url.split("/").pop() || tr("共享黑名单订阅", "Shared blacklist subscription"),
        enabled: true
      };
      await saveSettings({ subscriptions: [...curr, newSub] });
      subUrlInput.value = "";
      subNameInput.value = "";
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
    });
    subUrlRow.append(subUrlInput, addSubBtn);
    const subInputGrid = document.createElement("div");
    subInputGrid.className = "sub-input-grid";
    subInputGrid.append(subNameInput, subUrlRow);
    const subListBox = document.createElement("div");
    subListBox.className = "sub-list-box";
    const subs = settings.subscriptions || [];
    if (subs.length === 0) {
      const empty = document.createElement("p");
      empty.className = "card-desc";
      empty.textContent = tr("暂未添加云端订阅源，可点击右上角「填入预设示例模板」或粘贴 GitHub Raw 黑名单链接", "No subscriptions yet. Paste a raw blacklist link from a maintainer you trust.");
      subListBox.appendChild(empty);
    } else {
      subs.forEach((sub, idx) => {
        const row = document.createElement("div");
        row.className = "list-item";
        const meta = document.createElement("div");
        meta.className = "list-meta";
        const primary = document.createElement("div");
        primary.className = "list-primary";
        const nm = document.createElement("span");
        nm.textContent = sub.name;
        const cntTag = document.createElement("span");
        cntTag.className = "tag";
        cntTag.textContent = tr(`已同步 ${sub.count ?? 0} 个 ID`, `${sub.count ?? 0} IDs synced`);
        primary.append(nm, cntTag);
        const sec = document.createElement("div");
        sec.className = "list-secondary";
        const syncTime = sub.lastSyncedAt ? tr(`上次更新: ${new Date(sub.lastSyncedAt).toLocaleString("zh-CN")}`, `Last updated: ${new Date(sub.lastSyncedAt).toLocaleString("en-US")}`) : tr("尚未拉取", "Not fetched yet");
        sec.textContent = `${sub.url} · ${syncTime}`;
        meta.append(primary, sec);
        const rightBox = document.createElement("div");
        rightBox.style.display = "flex";
        rightBox.style.alignItems = "center";
        rightBox.style.gap = "8px";
        rightBox.style.flexShrink = "0";
        const toggle = createSwitch(sub.enabled, async (v) => {
          const list = [...getSettings().subscriptions];
          if (list[idx]) {
            list[idx] = { ...list[idx], enabled: v };
            await saveSettings({ subscriptions: list });
          }
        });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-danger";
        delBtn.textContent = tr("移除", "Remove");
        delBtn.addEventListener("click", async () => {
          const list = getSettings().subscriptions.filter((_, i) => i !== idx);
          await saveSettings({ subscriptions: list });
          renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
        });
        rightBox.append(toggle, delBtn);
        row.append(meta, rightBox);
        subListBox.appendChild(row);
      });
    }
    const syncAllBtn = document.createElement("button");
    syncAllBtn.type = "button";
    syncAllBtn.className = "btn btn-primary btn-sm";
    syncAllBtn.style.alignSelf = "flex-start";
    const setSyncAllState = (busy) => {
      syncAllBtn.replaceChildren();
      const txt = document.createElement("span");
      txt.textContent = busy ? tr("正在拉取订阅源...", "Fetching...") : tr("更新全部订阅源", "Update all subscriptions");
      syncAllBtn.append(createIconElement("refresh", 13), txt);
    };
    setSyncAllState(false);
    const subStatus = document.createElement("div");
    subStatus.style.display = "none";
    syncAllBtn.addEventListener("click", async () => {
      var _a;
      const current = getSettings();
      if (!current.subscriptions.some((s) => s.enabled)) {
        subStatus.style.display = "flex";
        subStatus.className = "status-banner status-err";
        subStatus.textContent = tr("请先添加并启用至少一个订阅源 URL", "Add and enable at least one subscription URL first");
        return;
      }
      syncAllBtn.disabled = true;
      setSyncAllState(true);
      subStatus.style.display = "flex";
      subStatus.className = "status-banner status-info";
      subStatus.textContent = tr("正在同步云端黑名单 ID...", "Syncing cloud blacklist IDs...");
      try {
        const res = await syncAllSubscriptions(current);
        await saveSettings({ subscriptions: res.updatedSources });
        subStatus.className = "status-banner status-ok";
        subStatus.textContent = tr(`更新完成 · 共加载 ${res.totalIds} 个云端黑名单账号 ID`, `Updated · ${res.totalIds} cloud blacklist IDs loaded`);
        (_a = panelCallbacks.onListsMutated) == null ? void 0 : _a.call(panelCallbacks);
        renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      } catch (err) {
        subStatus.className = "status-banner status-err";
        subStatus.textContent = tr(`订阅拉取失败：${err instanceof Error ? err.message : String(err)}`, `Subscription fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        syncAllBtn.disabled = false;
        setSyncAllState(false);
      }
    });
    subCard.append(subHeader, subDesc, subInputGrid, subListBox, syncAllBtn, subStatus);
    container.append(gistCard, subCard);
  }
  function renderAdvancedTab(container) {
    const settings = getSettings();
    const thinkingCard = document.createElement("div");
    thinkingCard.className = "card";
    const thinkingOptions = [
      {
        key: "low",
        label: tr("快速 · 默认", "Fast · default"),
        badge: tr("快速 (默认)", "Fast (default)"),
        desc: tr("最适合日常快速查证：延迟最低、极少超时，同时支持 Google 搜索与多模态识图。", "Best for everyday checks: lowest latency, rarely times out, still uses Google Search and image analysis.")
      },
      {
        key: "medium",
        label: tr("均衡", "Balanced"),
        badge: tr("均衡", "Balanced"),
        desc: tr("适度增加推理深度，适合多条线索或中长文本推文查证，耗时略高于快速模式。", "More reasoning for posts with several claims or longer text; a bit slower than Fast.")
      },
      {
        key: "high",
        label: tr("深度", "Deep"),
        badge: tr("深度", "Deep"),
        desc: tr("完整推理链深度核查，适合复杂争议事件；单次耗时可能达 25~60 秒，建议搭配较长核查时间上限。", "Full reasoning for complex, disputed events; can take 25–60 s, so pair it with a longer time limit.")
      },
      {
        key: "xhigh",
        label: tr("极深", "Maximum"),
        badge: tr("极深", "Maximum"),
        desc: tr("极限多步推理深度，耗时与 Token 消耗最高，建议仅在疑难复杂谣言溯源时临时开启。", "Maximum multi-step reasoning with the highest time and token cost; use it only for hard-to-trace rumors.")
      }
    ];
    const thHeader = document.createElement("div");
    thHeader.className = "card-title";
    const thTag = document.createElement("span");
    thTag.className = "tag";
    const currentThOpt = thinkingOptions.find((o) => o.key === settings.factCheckThinkingLevel) ?? thinkingOptions[0];
    thTag.textContent = currentThOpt.badge;
    thHeader.append(createCardHeading("cpu", tr("事实核查推理强度", "Fact-check reasoning effort")), thTag);
    const thHint = document.createElement("p");
    thHint.className = "card-desc";
    thHint.textContent = currentThOpt.desc;
    const thCapsule = createGlidingCapsule(
      thinkingOptions.map((o) => ({ key: o.key, label: o.label })),
      currentThOpt.key,
      async (nextLevel) => {
        const matched = thinkingOptions.find((o) => o.key === nextLevel) ?? thinkingOptions[0];
        thTag.textContent = matched.badge;
        thHint.textContent = matched.desc;
        await saveSettings({ factCheckThinkingLevel: nextLevel });
        showShieldToast(tr(`推理强度已切换为：${matched.badge}`, `Reasoning effort set to: ${matched.badge}`));
      },
      "thinking"
    );
    thinkingCard.append(thHeader, thCapsule.element, thHint);
    const timeoutCard = document.createElement("div");
    timeoutCard.className = "card";
    const toHeader = document.createElement("div");
    toHeader.className = "card-title";
    const toTag = document.createElement("span");
    toTag.className = "tag";
    toTag.textContent = tr(`${settings.factCheckTimeoutSec} 秒`, `${settings.factCheckTimeoutSec} s`);
    toHeader.append(createCardHeading("clock", tr("核查时间上限与容错", "Time limit & retries")), toTag);
    const toPresets = [
      { key: 30, label: tr("30 秒", "30 s") },
      { key: 45, label: tr("45 秒", "45 s") },
      { key: 60, label: tr("60 秒", "60 s") },
      { key: 90, label: tr("90 秒 · 默认", "90 s · default") },
      { key: 120, label: tr("120 秒", "120 s") },
      { key: 180, label: tr("180 秒", "180 s") }
    ];
    const toCapsule = createGlidingCapsule(
      toPresets,
      settings.factCheckTimeoutSec,
      async (sec) => {
        toTag.textContent = tr(`${sec} 秒`, `${sec} s`);
        await saveSettings({ factCheckTimeoutSec: sec });
        showShieldToast(tr(`核查时间上限已设为 ${sec} 秒`, `Fact-check time limit set to ${sec} s`));
      },
      "timeout"
    );
    const toDesc = document.createElement("p");
    toDesc.className = "card-desc";
    toDesc.textContent = tr("单次核查最长等待时间（可点击或横向拖动胶囊切换）；平时返回很快时不会多等。", "Longest wait for one fact check (click or drag to change). Fast answers never wait longer.");
    const divider = document.createElement("div");
    divider.className = "divider";
    const retryRow = document.createElement("div");
    retryRow.className = "row-between";
    const retryLbl = document.createElement("div");
    retryLbl.className = "row-label";
    const rSt = document.createElement("strong");
    rSt.textContent = tr("瞬时网络波动自动重试 (默认开启)", "Retry once on brief network errors (on by default)");
    const rSp = document.createElement("span");
    rSp.textContent = tr("25 秒内若遇短暂断流或服务繁忙 (502/503/504)，自动间隔 0.6 秒重连 1 次", "If a brief disconnect or busy error (502/503/504) happens within 25 s, retry once after 0.6 s");
    retryLbl.append(rSt, rSp);
    retryRow.append(
      retryLbl,
      createSwitch(settings.factCheckAutoRetry, async (v) => {
        await saveSettings({ factCheckAutoRetry: v });
        showShieldToast(v ? tr("已开启核查自动重试", "Auto-retry on") : tr("已关闭核查自动重试", "Auto-retry off"));
      })
    );
    timeoutCard.append(toHeader, toCapsule.element, toDesc, divider, retryRow);
    const imgCard = document.createElement("div");
    imgCard.className = "card";
    const imgMasterRow = document.createElement("div");
    imgMasterRow.className = "row-between";
    const imgMasterLbl = document.createElement("div");
    imgMasterLbl.className = "row-label";
    const imSt = document.createElement("strong");
    imSt.textContent = tr("启用推文配图多模态核查 (默认开启)", "Include images in fact checks (on by default)");
    const imSp = document.createElement("span");
    imSp.textContent = tr("自动抓取配图送入模型识破旧图新编与 PS 伪造；关闭后仅核查文字，速度极快", "Sends post images to the model to catch recycled or edited photos; turn off for fast text-only checks");
    imgMasterLbl.append(imSt, imSp);
    const imgSubControls = document.createElement("div");
    imgSubControls.style.display = "flex";
    imgSubControls.style.flexDirection = "column";
    imgSubControls.style.gap = "9px";
    imgSubControls.style.paddingTop = "10px";
    imgSubControls.style.borderTop = "1px solid var(--dg-border)";
    if (!settings.factCheckIncludeImages) {
      imgSubControls.classList.add("controls-disabled");
    }
    imgMasterRow.append(
      imgMasterLbl,
      createSwitch(settings.factCheckIncludeImages, async (v) => {
        imgSubControls.classList.toggle("controls-disabled", !v);
        await saveSettings({ factCheckIncludeImages: v });
        showShieldToast(v ? tr("已开启推文配图多模态核查", "Image checks on") : tr("已切换为仅核查推文文字", "Checking text only"));
      })
    );
    const imgQualityOptions = [
      {
        key: "low",
        label: tr("省流极速 (小图)", "Data saver (small)"),
        badge: tr("省流小图", "Small images"),
        desc: tr("拉取 X 小图 (680px) 并以低视觉分辨率识图：传图最快、极难超时，适合看大场景。", "Fetches small X images (680px) at low resolution: fastest, rarely times out, good for overall scenes.")
      },
      {
        key: "medium",
        label: tr("标准均衡 · 默认", "Balanced · default"),
        badge: tr("标准均衡", "Balanced"),
        desc: tr("拉取 X 中图 (1200px) 并以中等分辨率识图：清晰度足以识别水印/日期，速度与准确率最佳平衡。", "Fetches medium X images (1200px) at medium resolution: sharp enough for watermarks and dates, best balance of speed and accuracy.")
      },
      {
        key: "high",
        label: tr("高清大图 (细节)", "High detail (large)"),
        badge: tr("高清大图", "Large images"),
        desc: tr("拉取 X 高清大图 (2048px) 并以高视觉分辨率识图：适合看清密集截图文字，但耗时略高。", "Fetches large X images (2048px) at high resolution: good for dense screenshot text, but slower.")
      }
    ];
    const iqHeader = document.createElement("div");
    iqHeader.className = "row-between";
    const iqLabel = document.createElement("span");
    iqLabel.className = "field-label";
    iqLabel.style.marginBottom = "0";
    iqLabel.textContent = tr("配图拉取与识图质量", "Image quality");
    const currIq = imgQualityOptions.find((o) => o.key === settings.factCheckImageQuality) ?? imgQualityOptions[1];
    const iqTag = document.createElement("span");
    iqTag.className = "tag";
    iqTag.textContent = currIq.badge;
    iqHeader.append(iqLabel, iqTag);
    const iqHint = document.createElement("p");
    iqHint.className = "card-desc";
    iqHint.textContent = currIq.desc;
    const iqCapsule = createGlidingCapsule(
      imgQualityOptions.map((o) => ({ key: o.key, label: o.label })),
      currIq.key,
      async (quality) => {
        const matched = imgQualityOptions.find((o) => o.key === quality) ?? imgQualityOptions[1];
        iqTag.textContent = matched.badge;
        iqHint.textContent = matched.desc;
        await saveSettings({ factCheckImageQuality: quality });
        showShieldToast(tr(`配图质量已设为：${matched.label}`, `Image quality set to: ${matched.label}`));
      },
      "image-quality"
    );
    const imgToHeader = document.createElement("div");
    imgToHeader.className = "row-between";
    imgToHeader.style.paddingTop = "2px";
    const imgToLabel = document.createElement("span");
    imgToLabel.className = "field-label";
    imgToLabel.style.marginBottom = "0";
    imgToLabel.textContent = tr("单张配图拉取时间上限（超时自动跳过图片继续核查文字）", "Time limit per image (on timeout the image is skipped and the text is still checked)");
    const imgToTag = document.createElement("span");
    imgToTag.className = "tag";
    imgToTag.textContent = tr(`${settings.factCheckImageTimeoutSec} 秒`, `${settings.factCheckImageTimeoutSec} s`);
    imgToHeader.append(imgToLabel, imgToTag);
    const imgToPresets = [
      { key: 4, label: tr("4 秒", "4 s") },
      { key: 8, label: tr("8 秒 · 默认", "8 s · default") },
      { key: 12, label: tr("12 秒", "12 s") },
      { key: 20, label: tr("20 秒", "20 s") },
      { key: 30, label: tr("30 秒", "30 s") }
    ];
    const imgToCapsule = createGlidingCapsule(
      imgToPresets,
      settings.factCheckImageTimeoutSec,
      async (sec) => {
        imgToTag.textContent = tr(`${sec} 秒`, `${sec} s`);
        await saveSettings({ factCheckImageTimeoutSec: sec });
        showShieldToast(tr(`配图拉取上限已设为 ${sec} 秒`, `Image time limit set to ${sec} s`));
      },
      "image-timeout"
    );
    imgSubControls.append(iqHeader, iqCapsule.element, iqHint, imgToHeader, imgToCapsule.element);
    imgCard.append(imgMasterRow, imgSubControls);
    const resetCard = document.createElement("div");
    resetCard.className = "card";
    const resetRow = document.createElement("div");
    resetRow.className = "row-between";
    const resetLbl = document.createElement("div");
    resetLbl.className = "row-label";
    const rsTitle = document.createElement("strong");
    rsTitle.textContent = tr("推荐默认参数方案", "Recommended defaults");
    const rsDesc = document.createElement("span");
    rsDesc.textContent = tr("快速推理 (low) · 90 秒总上限 · 开启配图 (标准均衡 / 8 秒上限) · 开启自动重试", "Fast reasoning (low) · 90 s limit · images on (balanced / 8 s limit) · auto-retry on");
    resetLbl.append(rsTitle, rsDesc);
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn-outline-blue btn-sm";
    const rsBtnTxt = document.createElement("span");
    rsBtnTxt.textContent = tr("恢复默认设置", "Restore defaults");
    resetBtn.append(createIconElement("refresh", 13), rsBtnTxt);
    resetBtn.addEventListener("click", async () => {
      await saveSettings({
        factCheckThinkingLevel: "low",
        factCheckTimeoutSec: 90,
        factCheckIncludeImages: true,
        factCheckImageTimeoutSec: 8,
        factCheckImageQuality: "medium",
        factCheckAutoRetry: true
      });
      renderCurrentTabFn == null ? void 0 : renderCurrentTabFn();
      showShieldToast(tr("已恢复高级设置默认推荐配置", "Advanced settings restored to the recommended defaults"));
    });
    resetRow.append(resetLbl, resetBtn);
    resetCard.appendChild(resetRow);
    container.append(thinkingCard, timeoutCard, imgCard, resetCard);
  }
  function renderStatsTab(container) {
    const stats = getStats();
    const localBlocked = stats.localBlocked || 0;
    const aiBlocked = stats.aiBlocked || 0;
    const aiEvaluated = stats.aiEvaluated || 0;
    const factChecked = stats.factChecked || 0;
    const totalProcessed = localBlocked + aiEvaluated;
    const estimatedBatchedCalls = aiEvaluated > 0 ? Math.ceil(aiEvaluated / 6) : 0;
    const savedPct = totalProcessed > 0 ? Math.min(99, Math.max(0, Math.round((totalProcessed - estimatedBatchedCalls) / totalProcessed * 100))) : 0;
    const grid = document.createElement("div");
    grid.className = "stats-grid";
    const metrics = [
      { label: tr("本地漏斗免费拦截 (0 Token)", "Masked locally (no AI cost)"), value: String(localBlocked), tone: "green" },
      { label: tr("AI 语义精准拦截", "Masked by AI"), value: String(aiBlocked), tone: "accent" },
      { label: tr("AI 累计评估评论", "Replies checked by AI"), value: String(aiEvaluated) },
      { label: tr("手动事实核查次数", "Fact checks run"), value: String(factChecked), tone: "accent" }
    ];
    for (const m of metrics) {
      const sc = document.createElement("div");
      sc.className = "stat-card";
      const eyebrow = document.createElement("div");
      eyebrow.className = "stat-eyebrow";
      const dot = document.createElement("span");
      dot.className = m.tone === "green" ? "stat-dot green" : "stat-dot";
      const lbl = document.createElement("span");
      lbl.textContent = m.label;
      eyebrow.append(dot, lbl);
      const val = document.createElement("div");
      val.className = m.tone === "green" ? "stat-value green" : m.tone === "accent" ? "stat-value accent" : "stat-value";
      val.textContent = m.value;
      sc.append(eyebrow, val);
      grid.appendChild(sc);
    }
    const savingCard = document.createElement("div");
    savingCard.className = "card";
    const svHeader = document.createElement("div");
    svHeader.className = "row-between";
    const svTitle = document.createElement("div");
    svTitle.className = "card-title";
    svTitle.appendChild(createCardHeading("chart", tr("多级漏斗与批量合并节流效率", "Filter funnel & batching efficiency")));
    const svPct = document.createElement("span");
    svPct.style.fontFamily = "var(--dg-mono)";
    svPct.style.fontVariantNumeric = "tabular-nums";
    svPct.style.fontSize = "15px";
    svPct.style.fontWeight = "700";
    svPct.style.color = "#10b981";
    svPct.textContent = tr(`已节省约 ${savedPct}% 请求`, `~${savedPct}% of requests saved`);
    svHeader.append(svTitle, svPct);
    const track = document.createElement("div");
    track.className = "progress-track";
    const fill = document.createElement("div");
    fill.className = "progress-fill";
    fill.style.width = `${savedPct}%`;
    track.appendChild(fill);
    const svDesc = document.createElement("p");
    svDesc.className = "card-desc";
    svDesc.textContent = tr("通过「黑白名单 O(1) 缓存 → 本地词库与无害短评秒放 → 视口 IntersectionObserver 懒加载 → Gemini Decision 1 批量 0 输出 Token 评估」五层架构，屏幕外未浏览评论消耗为 0。", "Five layers (list cache → local rules and harmless-reply bypass → viewport lazy loading → batched Gemini Decision 1 with no output tokens) mean replies you never scroll to cost nothing.");
    savingCard.append(svHeader, track, svDesc);
    container.append(grid, savingCard);
  }
  function initSettingsPanel(callbacks = {}) {
    panelCallbacks = callbacks;
    if (typeof document === "undefined" || !document.body) return;
    ensureSidebarTrigger();
    if (document.getElementById(HOST_ID) && shadowRootRef) {
      refreshFloatingBadgeStats();
      return;
    }
    const host = document.createElement("div");
    host.id = HOST_ID;
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "closed" });
    shadowRootRef = shadow;
    const style = document.createElement("style");
    style.textContent = getShadowStyles();
    const fab = document.createElement("div");
    fab.className = "floating-fab";
    fab.setAttribute("data-minimized", "false");
    fab.setAttribute("data-theme", detectXTheme());
    fab.title = tr("打开 X Comment Shield 净化设置 (可拖动位置)", "Open X Comment Shield settings (drag to move)");
    fabRef = fab;
    const fabDot = document.createElement("span");
    fabDot.className = "status-dot";
    fabDotRef = fabDot;
    const fabIcon = createIconElement("shield", 15);
    fabIcon.classList.add("fab-shield-icon");
    const fabText = document.createElement("span");
    fabText.className = "fab-text";
    fabText.textContent = tr("净化", "Shield");
    const fabCount = document.createElement("span");
    fabCount.className = "fab-count";
    floatingCountRef = fabCount;
    const fabMinBtn = document.createElement("button");
    fabMinBtn.type = "button";
    fabMinBtn.className = "fab-min-btn";
    fabMinBtn.title = tr("最小化/展开悬浮徽标", "Minimize / expand the floating badge");
    const setMinBtnIcon = (min) => {
      fabMinBtn.replaceChildren(createIconElement(min ? "plus" : "minus", 11));
    };
    setMinBtnIcon(false);
    fabMinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const isMin = fab.getAttribute("data-minimized") === "true";
      const nextMin = !isMin;
      fab.setAttribute("data-minimized", nextMin ? "true" : "false");
      setMinBtnIcon(nextMin);
    });
    fab.append(fabDot, fabIcon, fabText, fabCount, fabMinBtn);
    let isDragging = false;
    let movedDuringDrag = false;
    let startX = 0;
    let startY = 0;
    let startRight = 18;
    let startBottom = 20;
    fab.addEventListener("pointerdown", (e) => {
      var _a;
      if (e.target === fabMinBtn || fabMinBtn.contains(e.target)) return;
      isDragging = true;
      movedDuringDrag = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = fab.getBoundingClientRect();
      startRight = window.innerWidth - rect.right;
      startBottom = window.innerHeight - rect.bottom;
      (_a = fab.setPointerCapture) == null ? void 0 : _a.call(fab, e.pointerId);
    });
    fab.addEventListener("pointermove", (e) => {
      if (!isDragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        movedDuringDrag = true;
      }
      if (movedDuringDrag) {
        const nextRight = Math.max(8, Math.min(window.innerWidth - 60, startRight - dx));
        const nextBottom = Math.max(8, Math.min(window.innerHeight - 50, startBottom - dy));
        fab.style.right = `${nextRight}px`;
        fab.style.bottom = `${nextBottom}px`;
      }
    });
    fab.addEventListener("pointerup", (e) => {
      var _a;
      if (!isDragging) return;
      isDragging = false;
      (_a = fab.releasePointerCapture) == null ? void 0 : _a.call(fab, e.pointerId);
      if (!movedDuringDrag && e.target !== fabMinBtn && !fabMinBtn.contains(e.target)) {
        openSettingsPanel();
      }
    });
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.setAttribute("data-open", "false");
    modalBackdropRef = backdrop;
    const shell = document.createElement("div");
    shell.className = "modal-shell";
    shell.setAttribute("data-theme", detectXTheme());
    modalShellRef = shell;
    shell.addEventListener("click", (e) => e.stopPropagation());
    shell.addEventListener("pointermove", (e) => {
      if (backdrop.getAttribute("data-open") !== "true") return;
      const rect = shell.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        shell.style.setProperty("--ptr-x", `${Math.round(e.clientX - rect.left)}px`);
        shell.style.setProperty("--ptr-y", `${Math.round(e.clientY - rect.top)}px`);
      }
    });
    backdrop.addEventListener("click", () => closeSettingsPanel());
    if (!escListenerBound) {
      escListenerBound = true;
      window.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && (modalBackdropRef == null ? void 0 : modalBackdropRef.getAttribute("data-open")) === "true") {
          closeSettingsPanel();
        }
      });
    }
    const header = document.createElement("div");
    header.className = "modal-header";
    const brand = document.createElement("div");
    brand.className = "brand-title";
    const emblem = document.createElement("div");
    emblem.className = "brand-emblem";
    emblem.appendChild(createIconElement("shield", 19));
    const brandTextWrap = document.createElement("div");
    brandTextWrap.className = "brand-text-wrap";
    const brandName = document.createElement("h2");
    brandName.className = "brand-name";
    brandName.textContent = "X Comment Shield";
    const brandSub = document.createElement("div");
    brandSub.className = "brand-eyebrow";
    brandSub.textContent = tr("OPTICAL FILTER & FACT ENGINE · 智能评论净化与联网核查", "OPTICAL FILTER & FACT ENGINE · Comment filtering & fact checks");
    brandTextWrap.append(brandName, brandSub);
    brand.append(emblem, brandTextWrap);
    const headerRight = document.createElement("div");
    headerRight.className = "header-right";
    const statusPill = document.createElement("div");
    statusPill.className = "header-status-pill";
    const statusDot = document.createElement("span");
    statusDot.className = "status-dot";
    headerStatusDotRef = statusDot;
    const statusTxt = document.createElement("span");
    headerStatusTextRef = statusTxt;
    statusPill.append(statusDot, statusTxt);
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.appendChild(createIconElement("close", 15));
    closeBtn.title = tr("关闭设置面板", "Close settings");
    closeBtn.setAttribute("aria-label", tr("关闭设置面板", "Close settings"));
    closeBtn.addEventListener("click", () => closeSettingsPanel());
    const langSelect = document.createElement("select");
    langSelect.className = "lang-select";
    langSelect.title = "界面语言 / Language";
    langSelect.setAttribute("aria-label", "界面语言 / Language");
    for (const opt of [
      { value: "zh", label: "中文" },
      { value: "en", label: "English" }
    ]) {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      langSelect.appendChild(o);
    }
    langSelect.value = getSettings().uiLanguage;
    langSelect.addEventListener("change", async () => {
      const val = langSelect.value === "en" ? "en" : "zh";
      if (val === getSettings().uiLanguage) return;
      await saveSettings({ uiLanguage: val });
      setTimeout(() => {
        rebuildSettingsPanel();
        ensureSidebarTrigger();
        showShieldToast(tr("界面语言已切换为中文", "Interface language set to English"));
      }, 0);
    });
    headerRight.append(langSelect, statusPill, closeBtn);
    header.append(brand, headerRight);
    const workspace = document.createElement("div");
    workspace.className = "modal-workspace";
    const navRail = document.createElement("nav");
    navRail.className = "nav-rail";
    navRail.setAttribute("aria-label", tr("设置导航", "Settings navigation"));
    const railLabel = document.createElement("div");
    railLabel.className = "rail-section-label";
    railLabel.textContent = "MODULES";
    navRail.appendChild(railLabel);
    const tabs = [
      { key: "api", icon: "bolt", label: tr("快速配置", "Quick setup") },
      { key: "rules", icon: "sliders", label: tr("过滤规则", "Filter rules") },
      { key: "rl", icon: "spark", label: tr("强化学习", "AI learning") },
      { key: "lists", icon: "list", label: tr("黑白名单", "Lists") },
      { key: "cloud", icon: "cloud", label: tr("云端同步", "Cloud sync") },
      { key: "advanced", icon: "cpu", label: tr("高级设置", "Advanced") },
      { key: "stats", icon: "chart", label: tr("数据看板", "Stats") }
    ];
    const body = document.createElement("div");
    body.className = "modal-body";
    const renderCurrentTab = () => {
      body.replaceChildren();
      body.setAttribute("data-active-tab", activeTab);
      body.scrollTop = 0;
      if (activeTab === "api") renderApiTab(body);
      else if (activeTab === "rules") renderRulesTab(body);
      else if (activeTab === "rl") renderRlTab(body);
      else if (activeTab === "lists") renderListsTab(body);
      else if (activeTab === "cloud") renderCloudTab(body);
      else if (activeTab === "advanced") renderAdvancedTab(body);
      else renderStatsTab(body);
    };
    renderCurrentTabFn = renderCurrentTab;
    for (const t of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab-btn";
      btn.setAttribute("data-tab", t.key);
      btn.setAttribute("data-active", t.key === activeTab ? "true" : "false");
      const lbl = document.createElement("span");
      lbl.className = "tab-label";
      lbl.textContent = t.label;
      btn.append(createIconElement(t.icon, 16), lbl);
      btn.addEventListener("click", () => {
        activeTab = t.key;
        syncTabButtons();
        renderCurrentTab();
      });
      navRail.appendChild(btn);
    }
    workspace.append(navRail, body);
    shell.append(header, workspace);
    backdrop.appendChild(shell);
    shadow.append(style, fab, backdrop);
    refreshFloatingBadgeStats();
    if (!settingsListenerBound) {
      settingsListenerBound = true;
      onSettingsChanged(() => {
        refreshFloatingBadgeStats();
      });
    }
  }
  function rebuildSettingsPanel() {
    var _a;
    if (typeof document === "undefined") return;
    const wasOpen = (modalBackdropRef == null ? void 0 : modalBackdropRef.getAttribute("data-open")) === "true";
    const fabStyle = (fabRef == null ? void 0 : fabRef.style.cssText) ?? "";
    const fabMinimized = (fabRef == null ? void 0 : fabRef.getAttribute("data-minimized")) ?? "false";
    (_a = document.getElementById(HOST_ID)) == null ? void 0 : _a.remove();
    shadowRootRef = null;
    modalBackdropRef = null;
    modalShellRef = null;
    fabRef = null;
    fabDotRef = null;
    floatingCountRef = null;
    headerStatusDotRef = null;
    headerStatusTextRef = null;
    renderCurrentTabFn = null;
    initSettingsPanel(panelCallbacks);
    if (fabRef) {
      fabRef.style.cssText = fabStyle;
      fabRef.setAttribute("data-minimized", fabMinimized);
    }
    if (wasOpen) {
      openSettingsPanel(activeTab);
    }
  }
  installNetworkInterceptor();
  const TWELVE_HOURS_MS = 12 * 60 * 60 * 1e3;
  const MAX_SESSION_SET_SIZE = 6e3;
  const countedLocalBlockIds = /* @__PURE__ */ new Set();
  const countedAiEvalIds = /* @__PURE__ */ new Set();
  const inFlightAiTweetIds = /* @__PURE__ */ new Set();
  let viewportObserver = null;
  function rememberInBoundedSet(set, id) {
    if (set.size >= MAX_SESSION_SET_SIZE) {
      const oldest = set.values().next().value;
      if (oldest !== void 0) {
        set.delete(oldest);
      }
    }
    set.add(id);
  }
  function hasConfiguredApiKey(settings) {
    if (settings.provider === "gemini") {
      return Boolean(settings.geminiApiKey && settings.geminiApiKey.trim());
    }
    if (settings.provider === "jev") {
      return Boolean(settings.jevApiKey && settings.jevApiKey.trim());
    }
    if (settings.provider === "openrouter") {
      return Boolean(settings.openrouterApiKey && settings.openrouterApiKey.trim());
    }
    return false;
  }
  function isOwnShieldNode(node) {
    if (!(node instanceof HTMLElement)) return false;
    return node.id === "xshield-root-host" || node.id === "xshield-page-styles" || node.id === "xshield-factcheck-styles" || node.id === "xshield-sidebar-styles" || node.hasAttribute("data-xshield-ui") || node.hasAttribute("data-xshield-fact-btn") || node.hasAttribute("data-xshield-fact-btn-wrap") || node.hasAttribute("data-xshield-teach-btn") || node.hasAttribute("data-xshield-teach-btn-wrap") || node.hasAttribute("data-xshield-nav-item") || node.classList.contains("xshield-toast-container") || node.classList.contains("xshield-toast") || Boolean(
      node.closest(
        "[data-xshield-ui], [data-xshield-fact-btn-wrap], [data-xshield-teach-btn-wrap], [data-xshield-nav-item], #xshield-root-host, .xshield-toast-container"
      )
    );
  }
  function waitForDomReady() {
    return new Promise((resolve) => {
      if (typeof document === "undefined") {
        resolve();
        return;
      }
      if (document.body && document.readyState !== "loading") {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        if (!document.body) return;
        settled = true;
        document.removeEventListener("DOMContentLoaded", finish);
        obs.disconnect();
        resolve();
      };
      const obs = new MutationObserver(finish);
      if (document.documentElement) {
        obs.observe(document.documentElement, { childList: true, subtree: false });
      }
      document.addEventListener("DOMContentLoaded", finish, { once: true });
      finish();
    });
  }
  function findMountedArticlesForTweet(tweetId) {
    if (typeof document === "undefined") return [];
    const matches = [];
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    articles.forEach((art) => {
      if (art.getAttribute("data-xshield-tweet-id") === tweetId) {
        matches.push(art);
      }
    });
    return matches;
  }
  async function evaluateArticleWithAi(article) {
    const extracted = extractTweetFromArticle(article);
    if (!extracted || extracted.isFocalMainTweet) return;
    const { tweet } = extracted;
    const settings = getSettings();
    if (!settings.enabled || !hasConfiguredApiKey(settings)) {
      setPendingBadge(article, false);
      return;
    }
    const localCheck = runLocalFunnel(tweet, settings, false);
    if (localCheck !== null) {
      setPendingBadge(article, false);
      if (localCheck.blocked) {
        applyGlassMask(article, tweet, localCheck);
        ensureMissedTeachButton(article, tweet, settings, false);
        if (localCheck.source !== "ai" && !countedLocalBlockIds.has(tweet.tweetId) && !countedAiEvalIds.has(tweet.tweetId)) {
          rememberInBoundedSet(countedLocalBlockIds, tweet.tweetId);
          await incrementStats({ localBlocked: 1 });
          refreshFloatingBadgeStats();
        }
      } else {
        clearGlassMask(article);
        ensureMissedTeachButton(article, tweet, settings, false, (taughtDecision) => {
          applyGlassMask(article, tweet, taughtDecision);
          ensureMissedTeachButton(article, tweet, getSettings(), false);
        });
      }
      return;
    }
    if (inFlightAiTweetIds.has(tweet.tweetId)) {
      return;
    }
    inFlightAiTweetIds.add(tweet.tweetId);
    setPendingBadge(article, true);
    try {
      const context = getTweetContext(tweet.tweetId);
      const decision = await enqueueAiEvaluation(tweet, context, settings);
      const isTransientError = !decision.blocked && decision.confidence === 0 && /失败|错误|异常|未返回|error|fail|timeout|未配置/i.test(decision.reasonLabel || "");
      if (!isTransientError) {
        await setCachedDecision(decision);
        if (!countedAiEvalIds.has(tweet.tweetId)) {
          rememberInBoundedSet(countedAiEvalIds, tweet.tweetId);
          await incrementStats({
            aiEvaluated: 1,
            ...decision.blocked ? { aiBlocked: 1 } : {}
          });
          refreshFloatingBadgeStats();
        }
      }
      const liveTargets = findMountedArticlesForTweet(tweet.tweetId);
      if (article.isConnected && article.getAttribute("data-xshield-tweet-id") === tweet.tweetId && !liveTargets.includes(article)) {
        liveTargets.push(article);
      }
      for (const target of liveTargets) {
        setPendingBadge(target, false);
        if (decision.blocked) {
          applyGlassMask(target, tweet, decision);
          ensureMissedTeachButton(target, tweet, settings, false);
        } else {
          clearGlassMask(target);
          ensureMissedTeachButton(target, tweet, settings, false, (taughtDecision) => {
            applyGlassMask(target, tweet, taughtDecision);
            ensureMissedTeachButton(target, tweet, getSettings(), false);
          });
        }
      }
      if (decision.blocked) {
        const newlyBlacklisted = await recordViolationAndMaybeBlacklist(
          tweet.author,
          decision.reasonLabel,
          decision.confidence
        );
        if (newlyBlacklisted) {
          const label = tweet.author.screenName ? `@${tweet.author.screenName}` : tweet.author.userId;
          showShieldToast(tr(`🚫 ${label} 多次高危违规，已自动记入永久黑名单`, `🚫 ${label} repeatedly flagged as high-risk and added to the permanent blacklist`));
          reevaluateVisibleArticles();
        }
      }
    } catch (err) {
      console.warn("[X-Shield] AI semantic evaluation failed cleanly (fail-open):", err);
    } finally {
      inFlightAiTweetIds.delete(tweet.tweetId);
      if (article.getAttribute("data-xshield-tweet-id") === tweet.tweetId) {
        setPendingBadge(article, false);
      }
    }
  }
  function processArticle(article) {
    if (!article.isConnected) return;
    const extracted = extractTweetFromArticle(article);
    if (!extracted) return;
    const { tweet, isFocalMainTweet } = extracted;
    const recycled = syncArticleTweetId(article, tweet.tweetId);
    if (recycled) {
      viewportObserver == null ? void 0 : viewportObserver.unobserve(article);
    }
    const settings = getSettings();
    ensureFactCheckButton(article, tweet, settings);
    if (!settings.enabled) {
      viewportObserver == null ? void 0 : viewportObserver.unobserve(article);
      clearGlassMask(article);
      ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet);
      return;
    }
    const localDecision = runLocalFunnel(tweet, settings, isFocalMainTweet);
    if (localDecision !== null) {
      viewportObserver == null ? void 0 : viewportObserver.unobserve(article);
      setPendingBadge(article, false);
      if (localDecision.blocked) {
        applyGlassMask(article, tweet, localDecision);
        ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet);
        if (localDecision.source !== "ai" && !countedLocalBlockIds.has(tweet.tweetId) && !countedAiEvalIds.has(tweet.tweetId)) {
          rememberInBoundedSet(countedLocalBlockIds, tweet.tweetId);
          void incrementStats({ localBlocked: 1 }).then(() => {
            refreshFloatingBadgeStats();
          });
        }
      } else {
        clearGlassMask(article);
        ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
          applyGlassMask(article, tweet, taughtDecision);
          ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
        });
      }
      return;
    }
    if (!hasConfiguredApiKey(settings)) {
      viewportObserver == null ? void 0 : viewportObserver.unobserve(article);
      setPendingBadge(article, false);
      clearGlassMask(article);
      ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
        applyGlassMask(article, tweet, taughtDecision);
        ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
      });
      return;
    }
    ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
      applyGlassMask(article, tweet, taughtDecision);
      ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
    });
    if (viewportObserver) {
      viewportObserver.observe(article);
    } else {
      void evaluateArticleWithAi(article);
    }
  }
  function reevaluateVisibleArticles() {
    if (typeof document === "undefined") return;
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    articles.forEach((article) => {
      processArticle(article);
    });
  }
  function maybeRefreshSubscriptionsInBackground() {
    const settings = getSettings();
    const enabledSubs = (settings.subscriptions || []).filter((s) => s.enabled);
    if (enabledSubs.length === 0) return;
    const now = Date.now();
    const isStale = enabledSubs.some(
      (s) => !s.lastSyncedAt || now - s.lastSyncedAt > TWELVE_HOURS_MS
    );
    if (!isStale) return;
    void (async () => {
      try {
        const { updatedSources } = await syncAllSubscriptions(settings);
        await saveSettings({ subscriptions: updatedSources });
        reevaluateVisibleArticles();
      } catch (err) {
        console.warn("[X-Shield] Background subscription refresh skipped:", err);
      }
    })();
  }
  async function bootstrap() {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    await waitForDomReady();
    await initStorage();
    if (typeof IntersectionObserver !== "undefined") {
      viewportObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const article = entry.target;
            viewportObserver == null ? void 0 : viewportObserver.unobserve(article);
            void evaluateArticleWithAi(article);
          }
        },
        {
          root: null,
          rootMargin: "320px 0px",
          threshold: 0.01
        }
      );
    }
    setOnAuthorListChanged(() => {
      reevaluateVisibleArticles();
    });
    initSettingsPanel({
      onListsMutated: () => {
        reevaluateVisibleArticles();
      }
    });
    maybeRefreshSubscriptionsInBackground();
    reevaluateVisibleArticles();
    const dirtyArticles = /* @__PURE__ */ new Set();
    let needsSidebarCheck = false;
    let rafScheduled = false;
    const flushDirtyQueue = () => {
      rafScheduled = false;
      if (needsSidebarCheck) {
        needsSidebarCheck = false;
        ensureSidebarTrigger();
      }
      const batch = Array.from(dirtyArticles);
      dirtyArticles.clear();
      for (const art of batch) {
        processArticle(art);
      }
    };
    const scheduleFlush = () => {
      if (rafScheduled) return;
      rafScheduled = true;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(flushDirtyQueue);
      } else {
        setTimeout(flushDirtyQueue, 16);
      }
    };
    const domObserver = new MutationObserver((mutations) => {
      let queued = false;
      for (const mutation of mutations) {
        if (isOwnShieldNode(mutation.target)) continue;
        for (let i = 0; i < mutation.addedNodes.length; i++) {
          const node = mutation.addedNodes[i];
          if (!(node instanceof HTMLElement)) continue;
          if (isOwnShieldNode(node)) continue;
          if (node.matches('article[data-testid="tweet"]')) {
            dirtyArticles.add(node);
            queued = true;
            continue;
          }
          const nestedArticles = node.querySelectorAll('article[data-testid="tweet"]');
          if (nestedArticles.length > 0) {
            nestedArticles.forEach((a) => dirtyArticles.add(a));
            queued = true;
          }
          const parentArticle = node.closest('article[data-testid="tweet"]');
          if (parentArticle) {
            dirtyArticles.add(parentArticle);
            queued = true;
          }
          if (node.matches('header, nav[role="navigation"]') || node.querySelector('nav[role="navigation"]')) {
            needsSidebarCheck = true;
            queued = true;
          }
        }
      }
      if (queued) {
        scheduleFlush();
      }
    });
    domObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
    window.addEventListener(
      "resize",
      () => {
        ensureSidebarTrigger();
      },
      { passive: true }
    );
    onTweetsCaptured((tweets) => {
      if (!tweets || tweets.length === 0) return;
      const capturedIds = new Set(tweets.map((t) => t.tweetId));
      const articles = document.querySelectorAll('article[data-testid="tweet"]');
      articles.forEach((art) => {
        const currentId = art.getAttribute("data-xshield-tweet-id");
        if (!currentId || capturedIds.has(currentId)) {
          dirtyArticles.add(art);
        }
      });
      if (dirtyArticles.size > 0) {
        scheduleFlush();
      }
    });
    onSettingsChanged(() => {
      ensureSidebarTrigger();
      reevaluateVisibleArticles();
    });
  }
  void bootstrap();

})();