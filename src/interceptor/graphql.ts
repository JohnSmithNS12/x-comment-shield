import type { CapturedTweet, TweetAuthor, TweetContext } from '../types';

const MAX_CAPTURED_TWEETS = 5000;
const MAX_AST_DEPTH = 64;
const X_API_URL_PATTERN = /\/i\/api\/(graphql|2)\//;

/**
 * LRU-bounded map of tweetId -> CapturedTweet.
 * Map iteration order in JS is insertion order; deleting & re-setting refreshes recency.
 */
const tweetStore = new Map<string, CapturedTweet>();
const captureListeners = new Set<(tweets: CapturedTweet[]) => void>();
const hookedWindows = new WeakSet<object>();

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stripLeadingAt(handle: string): string {
  return handle.trim().replace(/^@+/, '');
}

function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function getTargetWindow(): Window & typeof globalThis {
  try {
    if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
      return unsafeWindow;
    }
  } catch {
    // Fallback to standard window when unsafeWindow is unavailable
  }
  return window as Window & typeof globalThis;
}

function mergeAuthors(existing: TweetAuthor, incoming: TweetAuthor): TweetAuthor {
  const incomingHasNumericId = Boolean(incoming.userId && !incoming.userId.startsWith('@'));
  const existingHasNumericId = Boolean(existing.userId && !existing.userId.startsWith('@'));

  let userId = incoming.userId || existing.userId;
  if (incomingHasNumericId) {
    userId = incoming.userId;
  } else if (existingHasNumericId) {
    userId = existing.userId;
  }

  const merged: TweetAuthor = {
    userId,
    screenName: incoming.screenName || existing.screenName,
    displayName: incoming.displayName || existing.displayName,
    bio: incoming.bio || existing.bio,
  };

  const createdAt = incoming.createdAt ?? existing.createdAt;
  if (createdAt !== undefined) merged.createdAt = createdAt;

  const followersCount = incoming.followersCount ?? existing.followersCount;
  if (followersCount !== undefined) merged.followersCount = followersCount;

  const followingCount = incoming.followingCount ?? existing.followingCount;
  if (followingCount !== undefined) merged.followingCount = followingCount;

  const statusesCount = incoming.statusesCount ?? existing.statusesCount;
  if (statusesCount !== undefined) merged.statusesCount = statusesCount;

  const isBlueVerified = incoming.isBlueVerified ?? existing.isBlueVerified;
  if (isBlueVerified !== undefined) merged.isBlueVerified = isBlueVerified;

  const following = incoming.following ?? existing.following;
  if (following !== undefined) merged.following = following;

  const defaultAvatar = incoming.defaultAvatar ?? existing.defaultAvatar;
  if (defaultAvatar !== undefined) merged.defaultAvatar = defaultAvatar;

  return merged;
}

function mergeTweets(existing: CapturedTweet, incoming: CapturedTweet): CapturedTweet {
  const incomingIsAuthoritative = Boolean(
    incoming.author.userId && !incoming.author.userId.startsWith('@'),
  );
  const text =
    incomingIsAuthoritative && incoming.text
      ? incoming.text
      : incoming.text.length >= existing.text.length && incoming.text
        ? incoming.text
        : existing.text || incoming.text;

  const mediaUrls =
    incoming.mediaUrls.length > 0
      ? Array.from(new Set(incoming.mediaUrls))
      : existing.mediaUrls;

  const merged: CapturedTweet = {
    tweetId: incoming.tweetId,
    text,
    mediaUrls,
    author: mergeAuthors(existing.author, incoming.author),
  };

  const createdAt = incoming.createdAt ?? existing.createdAt;
  if (createdAt !== undefined) merged.createdAt = createdAt;

  const conversationId = incoming.conversationId ?? existing.conversationId;
  if (conversationId !== undefined) merged.conversationId = conversationId;

  const inReplyToTweetId = incoming.inReplyToTweetId ?? existing.inReplyToTweetId;
  if (inReplyToTweetId !== undefined) merged.inReplyToTweetId = inReplyToTweetId;

  const quotedText = incoming.quotedText ?? existing.quotedText;
  if (quotedText !== undefined) merged.quotedText = quotedText;

  const communityNote = incoming.communityNote ?? existing.communityNote;
  if (communityNote !== undefined) merged.communityNote = communityNote;

  const linkUrls = Array.from(new Set([...(existing.linkUrls ?? []), ...(incoming.linkUrls ?? [])]));
  if (linkUrls.length > 0) merged.linkUrls = linkUrls;

  // Once X has marked a post as an ad, keep that mark even if it later arrives without it.
  if (existing.isPromoted || incoming.isPromoted) merged.isPromoted = true;

  return merged;
}

export function upsertCapturedTweet(tweet: CapturedTweet): void {
  if (!tweet || !tweet.tweetId) return;

  const existing = tweetStore.get(tweet.tweetId);
  const next = existing ? mergeTweets(existing, tweet) : { ...tweet, mediaUrls: Array.from(new Set(tweet.mediaUrls)) };

  if (existing) {
    tweetStore.delete(tweet.tweetId);
  }
  tweetStore.set(tweet.tweetId, next);

  while (tweetStore.size > MAX_CAPTURED_TWEETS) {
    const oldestKey = tweetStore.keys().next().value;
    if (oldestKey === undefined) break;
    tweetStore.delete(oldestKey);
  }
}

export function getCapturedTweet(tweetId: string): CapturedTweet | undefined {
  if (!tweetId) return undefined;
  const found = tweetStore.get(tweetId);
  if (!found) return undefined;
  // Refresh LRU recency
  tweetStore.delete(tweetId);
  tweetStore.set(tweetId, found);
  return found;
}

export function clearCapturedTweets(): void {
  tweetStore.clear();
}

export function getTweetContext(tweetId: string): TweetContext {
  const tweet = tweetStore.get(tweetId);
  if (!tweet) return {};

  const context: TweetContext = {};

  if (tweet.conversationId && tweet.conversationId !== tweetId) {
    const rootTweet = tweetStore.get(tweet.conversationId);
    if (rootTweet && rootTweet.text) {
      context.rootTweetText = rootTweet.text;
    }
  }

  let parentText: string | undefined;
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

export function onTweetsCaptured(cb: (tweets: CapturedTweet[]) => void): () => void {
  captureListeners.add(cb);
  return () => {
    captureListeners.delete(cb);
  };
}

function notifyListeners(tweets: CapturedTweet[]): void {
  if (tweets.length === 0 || captureListeners.size === 0) return;
  for (const listener of captureListeners) {
    try {
      listener(tweets);
    } catch {
      // Never propagate subscriber errors back into page or interceptor context
    }
  }
}

function unwrapTweetResultNode(rawNode: unknown): {
  tweetNode: UnknownRecord;
  wrapper?: UnknownRecord;
} | null {
  if (!isRecord(rawNode)) return null;

  if (rawNode.__typename === 'TweetWithVisibilityResults' && isRecord(rawNode.tweet)) {
    return { tweetNode: rawNode.tweet, wrapper: rawNode };
  }

  const hasRestId = typeof rawNode.rest_id === 'string' && rawNode.rest_id.length > 0;
  if (!hasRestId) return null;

  if (rawNode.__typename === 'Tweet') {
    if (isRecord(rawNode.legacy) || isRecord(rawNode.note_tweet)) {
      return { tweetNode: rawNode };
    }
    return null;
  }

  // Schema-agnostic fallback: rest_id + legacy.full_text + core.user_results
  if (
    isRecord(rawNode.legacy) &&
    typeof rawNode.legacy.full_text === 'string' &&
    isRecord(rawNode.core) &&
    (isRecord(rawNode.core.user_results) || isRecord(rawNode.core.user_result))
  ) {
    return { tweetNode: rawNode };
  }

  return null;
}

function extractTweetTextFromNode(tweetNode: UnknownRecord): string {
  // Prefer long-form Note Tweet (>280 chars) over truncated legacy.full_text
  if (isRecord(tweetNode.note_tweet) && isRecord(tweetNode.note_tweet.note_tweet_results)) {
    const noteResult = tweetNode.note_tweet.note_tweet_results.result;
    if (isRecord(noteResult)) {
      const noteText = asNonEmptyString(noteResult.text);
      if (noteText !== undefined) {
        return decodeHtmlEntities(noteText);
      }
    }
  }

  if (isRecord(tweetNode.legacy)) {
    const fullText =
      asNonEmptyString(tweetNode.legacy.full_text) ?? asNonEmptyString(tweetNode.legacy.text);
    if (fullText !== undefined) {
      return decodeHtmlEntities(fullText);
    }
  }

  return '';
}

function extractAuthorFromNode(tweetNode: UnknownRecord): TweetAuthor {
  const core = isRecord(tweetNode.core) ? tweetNode.core : undefined;
  const userResults = isRecord(core?.user_results)
    ? core.user_results
    : isRecord(core?.user_result)
      ? core.user_result
      : undefined;

  let user: UnknownRecord | undefined = isRecord(userResults?.result)
    ? userResults.result
    : undefined;
  // Handle optional UserResults visibility wrapper if present
  if (user && !user.rest_id && isRecord(user.user)) {
    user = user.user;
  }

  const userLegacy = isRecord(user?.legacy) ? user.legacy : undefined;
  const userCore = isRecord(user?.core) ? user.core : undefined;
  const profileBio = isRecord(user?.profile_bio) ? user.profile_bio : undefined;
  const relationshipPerspectives = isRecord(user?.relationship_perspectives)
    ? user.relationship_perspectives
    : undefined;
  const tweetLegacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : undefined;

  const rawScreenName =
    asNonEmptyString(userLegacy?.screen_name) ?? asNonEmptyString(userCore?.screen_name) ?? '';
  const screenName = stripLeadingAt(rawScreenName);
  const displayName =
    asNonEmptyString(userLegacy?.name) ?? asNonEmptyString(userCore?.name) ?? '';
  const bio =
    asNonEmptyString(userLegacy?.description) ?? asNonEmptyString(profileBio?.description) ?? '';
  const userId =
    asNonEmptyString(user?.rest_id) ??
    asNonEmptyString(tweetLegacy?.user_id_str) ??
    (screenName ? `@${screenName.toLowerCase()}` : '');

  const author: TweetAuthor = {
    userId,
    screenName,
    displayName,
    bio,
    isBlueVerified: Boolean(user?.is_blue_verified),
    following: Boolean(userLegacy?.following || relationshipPerspectives?.following),
    defaultAvatar: Boolean(userLegacy?.default_profile_image),
  };

  const createdAt =
    asNonEmptyString(userLegacy?.created_at) ?? asNonEmptyString(userCore?.created_at);
  if (createdAt !== undefined) author.createdAt = createdAt;

  const followersCount = asNumber(userLegacy?.followers_count);
  if (followersCount !== undefined) author.followersCount = followersCount;

  const followingCount = asNumber(userLegacy?.friends_count);
  if (followingCount !== undefined) author.followingCount = followingCount;

  const statusesCount = asNumber(userLegacy?.statuses_count);
  if (statusesCount !== undefined) author.statusesCount = statusesCount;

  return author;
}

function extractMediaUrlsFromLegacy(legacy: UnknownRecord | undefined): string[] {
  if (!legacy) return [];
  const urls = new Set<string>();

  const collectFromContainer = (entitiesObj: unknown): void => {
    if (!isRecord(entitiesObj) || !Array.isArray(entitiesObj.media)) return;
    for (const item of entitiesObj.media) {
      if (!isRecord(item)) continue;
      const mediaUrl =
        asNonEmptyString(item.media_url_https) ?? asNonEmptyString(item.media_url);
      if (mediaUrl) {
        urls.add(mediaUrl);
      }
    }
  };

  // Prefer extended_entities first (high-res multi-photo & video/gif thumbnails), then entities
  collectFromContainer(legacy.extended_entities);
  collectFromContainer(legacy.entities);

  return Array.from(urls);
}

function extractCommunityNote(
  tweetNode: UnknownRecord,
  wrapper?: UnknownRecord,
): string | undefined {
  const pivot = isRecord(tweetNode.birdwatch_pivot)
    ? tweetNode.birdwatch_pivot
    : isRecord(wrapper?.birdwatch_pivot)
      ? wrapper.birdwatch_pivot
      : undefined;

  if (!pivot) return undefined;

  const subtitleText = isRecord(pivot.subtitle) ? asNonEmptyString(pivot.subtitle.text) : undefined;
  if (subtitleText) return subtitleText;

  const noteSummaryText =
    isRecord(pivot.note) && isRecord(pivot.note.summary)
      ? asNonEmptyString(pivot.note.summary.text)
      : undefined;
  if (noteSummaryText) return noteSummaryText;

  return asNonEmptyString(pivot.title);
}

function extractQuotedText(tweetNode: UnknownRecord): string | undefined {
  const legacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : undefined;
  const quotedContainer = isRecord(tweetNode.quoted_status_result)
    ? tweetNode.quoted_status_result
    : isRecord(legacy?.quoted_status_result)
      ? legacy.quoted_status_result
      : undefined;

  if (!quotedContainer) return undefined;
  const unwrapped = unwrapTweetResultNode(quotedContainer.result);
  if (!unwrapped) return undefined;

  const text = extractTweetTextFromNode(unwrapped.tweetNode);
  return text.length > 0 ? text : undefined;
}

const CARD_LINK_KEYS = new Set(['vanity_url', 'website_url', 'domain']);

function extractLinkUrls(tweetNode: UnknownRecord, legacy: UnknownRecord | undefined): string[] {
  const urls = new Set<string>();
  const entities = isRecord(legacy?.entities) ? legacy.entities : undefined;
  if (entities && Array.isArray(entities.urls)) {
    for (const item of entities.urls) {
      if (!isRecord(item)) continue;
      const expanded = asNonEmptyString(item.expanded_url);
      if (expanded) urls.add(expanded);
    }
  }
  const card = isRecord(tweetNode.card) ? tweetNode.card : undefined;
  const cardLegacy = isRecord(card?.legacy) ? card.legacy : undefined;
  if (cardLegacy && Array.isArray(cardLegacy.binding_values)) {
    for (const binding of cardLegacy.binding_values) {
      if (!isRecord(binding) || typeof binding.key !== 'string' || !CARD_LINK_KEYS.has(binding.key)) continue;
      const value = isRecord(binding.value) ? asNonEmptyString(binding.value.string_value) : undefined;
      if (value) urls.add(value);
    }
  }
  return Array.from(urls);
}

/** Returns the tweet id of a timeline item that X marked as an ad (it carries promotedMetadata). */
function promotedTweetIdFromItem(node: UnknownRecord): string | undefined {
  if (!isRecord(node.promotedMetadata) || !isRecord(node.tweet_results)) return undefined;
  const unwrapped = unwrapTweetResultNode(node.tweet_results.result);
  return unwrapped ? asNonEmptyString(unwrapped.tweetNode.rest_id) : undefined;
}

function parseGraphqlTweetNode(
  tweetNode: UnknownRecord,
  wrapper?: UnknownRecord,
): CapturedTweet | null {
  const tweetId = asNonEmptyString(tweetNode.rest_id);
  if (!tweetId) return null;

  const legacy = isRecord(tweetNode.legacy) ? tweetNode.legacy : undefined;

  // Skip pure Retweets (outer RT wrapper); the AST walker still visits inner retweeted_status_result & quoted_status_result
  if (legacy && isRecord(legacy.retweeted_status_result)) {
    return null;
  }

  const text = extractTweetTextFromNode(tweetNode);
  const author = extractAuthorFromNode(tweetNode);
  const mediaUrls = extractMediaUrlsFromLegacy(legacy);

  const captured: CapturedTweet = {
    tweetId,
    text,
    mediaUrls,
    author,
  };

  const createdAt = asNonEmptyString(legacy?.created_at);
  if (createdAt !== undefined) captured.createdAt = createdAt;

  const conversationId = asNonEmptyString(legacy?.conversation_id_str);
  if (conversationId !== undefined) captured.conversationId = conversationId;

  const inReplyToTweetId = asNonEmptyString(legacy?.in_reply_to_status_id_str);
  if (inReplyToTweetId !== undefined) captured.inReplyToTweetId = inReplyToTweetId;

  const quotedText = extractQuotedText(tweetNode);
  if (quotedText !== undefined) captured.quotedText = quotedText;

  const communityNote = extractCommunityNote(tweetNode, wrapper);
  if (communityNote !== undefined) captured.communityNote = communityNote;

  const linkUrls = extractLinkUrls(tweetNode, legacy);
  if (linkUrls.length > 0) captured.linkUrls = linkUrls;

  return captured;
}

function extractRestV2GlobalObjects(
  payload: UnknownRecord,
  collected: Map<string, CapturedTweet>,
): void {
  if (!isRecord(payload.globalObjects)) return;
  const tweetsObj = isRecord(payload.globalObjects.tweets)
    ? payload.globalObjects.tweets
    : undefined;
  if (!tweetsObj) return;

  const usersObj = isRecord(payload.globalObjects.users) ? payload.globalObjects.users : {};

  for (const [key, rawTweet] of Object.entries(tweetsObj)) {
    if (!isRecord(rawTweet)) continue;
    // Skip pure retweets in v2 adaptive.json
    if (rawTweet.retweeted_status_id_str) continue;

    const tweetId = asNonEmptyString(rawTweet.id_str) ?? key;
    if (!tweetId) continue;

    const userId = asNonEmptyString(rawTweet.user_id_str) ?? '';
    const rawUser = userId && isRecord(usersObj[userId]) ? (usersObj[userId] as UnknownRecord) : undefined;

    const screenName = stripLeadingAt(asNonEmptyString(rawUser?.screen_name) ?? '');
    const author: TweetAuthor = {
      userId: userId || (screenName ? `@${screenName.toLowerCase()}` : ''),
      screenName,
      displayName: asNonEmptyString(rawUser?.name) ?? '',
      bio: asNonEmptyString(rawUser?.description) ?? '',
      isBlueVerified: Boolean(rawUser?.ext_is_blue_verified || rawUser?.is_blue_verified),
      following: Boolean(rawUser?.following),
      defaultAvatar: Boolean(rawUser?.default_profile_image),
    };

    const userCreatedAt = asNonEmptyString(rawUser?.created_at);
    if (userCreatedAt !== undefined) author.createdAt = userCreatedAt;

    const followersCount = asNumber(rawUser?.followers_count);
    if (followersCount !== undefined) author.followersCount = followersCount;

    const followingCount = asNumber(rawUser?.friends_count);
    if (followingCount !== undefined) author.followingCount = followingCount;

    const statusesCount = asNumber(rawUser?.statuses_count);
    if (statusesCount !== undefined) author.statusesCount = statusesCount;

    const rawText =
      asNonEmptyString(rawTweet.full_text) ?? asNonEmptyString(rawTweet.text) ?? '';
    const captured: CapturedTweet = {
      tweetId,
      text: decodeHtmlEntities(rawText),
      mediaUrls: extractMediaUrlsFromLegacy(rawTweet),
      author,
    };

    const createdAt = asNonEmptyString(rawTweet.created_at);
    if (createdAt !== undefined) captured.createdAt = createdAt;

    const conversationId = asNonEmptyString(rawTweet.conversation_id_str);
    if (conversationId !== undefined) captured.conversationId = conversationId;

    const inReplyToTweetId = asNonEmptyString(rawTweet.in_reply_to_status_id_str);
    if (inReplyToTweetId !== undefined) captured.inReplyToTweetId = inReplyToTweetId;

    const quotedId = asNonEmptyString(rawTweet.quoted_status_id_str);
    if (quotedId && isRecord(tweetsObj[quotedId])) {
      const qObj = tweetsObj[quotedId] as UnknownRecord;
      const qText = asNonEmptyString(qObj.full_text) ?? asNonEmptyString(qObj.text);
      if (qText) captured.quotedText = decodeHtmlEntities(qText);
    }

    const existing = collected.get(tweetId);
    collected.set(tweetId, existing ? mergeTweets(existing, captured) : captured);
  }
}

export function extractTweetsFromPayload(payload: unknown): CapturedTweet[] {
  if (!payload || typeof payload !== 'object') return [];

  const visited = new WeakSet<object>();
  const collected = new Map<string, CapturedTweet>();
  const promotedIds = new Set<string>();

  if (isRecord(payload)) {
    extractRestV2GlobalObjects(payload, collected);
  }

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_AST_DEPTH || !node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], depth + 1);
      }
      return;
    }

    const promotedId = promotedTweetIdFromItem(node as UnknownRecord);
    if (promotedId) promotedIds.add(promotedId);

    const unwrapped = unwrapTweetResultNode(node);
    if (unwrapped) {
      // Mark inner tweet visited when arriving via TweetWithVisibilityResults so we don't parse it twice without wrapper
      if (unwrapped.wrapper && unwrapped.tweetNode !== node) {
        visited.add(unwrapped.tweetNode);
      }

      const parsed = parseGraphqlTweetNode(unwrapped.tweetNode, unwrapped.wrapper);
      if (parsed) {
        const existing = collected.get(parsed.tweetId);
        collected.set(parsed.tweetId, existing ? mergeTweets(existing, parsed) : parsed);
      }

      // Continue walking inner references (e.g. retweeted_status_result, quoted_status_result)
      for (const value of Object.values(unwrapped.tweetNode)) {
        if (value && typeof value === 'object') {
          walk(value, depth + 1);
        }
      }
      if (unwrapped.wrapper) {
        for (const value of Object.values(unwrapped.wrapper)) {
          if (value && typeof value === 'object' && value !== unwrapped.tweetNode) {
            walk(value, depth + 1);
          }
        }
      }
      return;
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        walk(value, depth + 1);
      }
    }
  };

  walk(payload, 0);

  for (const id of promotedIds) {
    const tweet = collected.get(id);
    if (tweet) tweet.isPromoted = true;
  }

  const tweets: CapturedTweet[] = [];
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

function resolveFetchUrl(input: RequestInfo | URL): string {
  try {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input === 'object' && 'url' in input && typeof input.url === 'string') {
      return input.url;
    }
  } catch {
    // Ignore malformed input
  }
  return '';
}

export function installNetworkInterceptor(): void {
  const win = getTargetWindow();
  if (!win || typeof win !== 'object') return;
  if (hookedWindows.has(win)) return;
  hookedWindows.add(win);

  // 1. Non-blocking pre-load fetch wrapper
  if (typeof win.fetch === 'function') {
    const originalFetch = win.fetch;
    const wrappedFetch: typeof fetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const url = resolveFetchUrl(input);
      const responsePromise = Reflect.apply(originalFetch, this ?? win, [
        input,
        init,
      ]) as Promise<Response>;

      if (url && X_API_URL_PATTERN.test(url)) {
        Promise.resolve(responsePromise)
          .then((res) => {
            try {
              if (!res || typeof res.clone !== 'function') return;
              const cloned = res.clone();
              cloned
                .json()
                .then((jsonPayload: unknown) => {
                  try {
                    extractTweetsFromPayload(jsonPayload);
                  } catch {
                    // Never surface errors into page context
                  }
                })
                .catch(() => {
                  // Ignore non-JSON or aborted responses
                });
            } catch {
              // Ignore clone failures
            }
          })
          .catch(() => {
            // Prevent unhandled rejection in background tap when original fetch rejects
          });
      }

      return responsePromise;
    };

    try {
      win.fetch = wrappedFetch;
    } catch {
      // Ignore read-only fetch property in restricted environments
    }
  }

  // 2. Non-blocking XMLHttpRequest open/send wrapper
  try {
    const XhrCtor = win.XMLHttpRequest;
    if (XhrCtor && XhrCtor.prototype) {
      const proto = XhrCtor.prototype;
      const originalOpen = proto.open;
      const originalSend = proto.send;
      const trackedUrls = new WeakMap<XMLHttpRequest, string>();
      const listenerAttached = new WeakSet<XMLHttpRequest>();

      proto.open = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ): void {
        try {
          const urlStr = typeof url === 'string' ? url : url ? String(url) : '';
          if (urlStr && X_API_URL_PATTERN.test(urlStr)) {
            trackedUrls.set(this, urlStr);
          } else {
            trackedUrls.delete(this);
          }
        } catch {
          // Never throw into page context
        }
        return Reflect.apply(originalOpen, this, [method, url, ...rest]) as void;
      } as typeof proto.open;

      proto.send = function (
        this: XMLHttpRequest,
        body?: Document | XMLHttpRequestBodyInit | null,
      ): void {
        try {
          if (trackedUrls.has(this) && !listenerAttached.has(this)) {
            listenerAttached.add(this);
            this.addEventListener('load', () => {
              try {
                const respType = this.responseType;
                let parsed: unknown = undefined;
                if (respType === '' || respType === 'text') {
                  const text = this.responseText;
                  if (text && text.length > 0) {
                    parsed = JSON.parse(text);
                  }
                } else if (this.response && typeof this.response === 'object') {
                  parsed = this.response;
                }
                if (parsed !== undefined) {
                  extractTweetsFromPayload(parsed);
                }
              } catch {
                // Swallow JSON parse or responseText access errors cleanly
              }
            });
          }
        } catch {
          // Never throw into page context
        }
        return Reflect.apply(originalSend, this, [body]) as void;
      };
    }
  } catch {
    // Ignore XHR prototype lock in restricted environments
  }
}
