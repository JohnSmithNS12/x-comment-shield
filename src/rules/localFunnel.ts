import { getCachedDecision, isBlacklisted, isWhitelisted } from '../storage/db';
import type { CapturedTweet, FilterDecision, ShieldSettings } from '../types';
import { detectElonAd } from './elonAds';

const HARMLESS_SHORT_REACTIONS = new Set([
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '笑死',
  '好',
  '好的',
  '好耶',
  '赞',
  '点赞',
  '牛',
  '牛逼',
  '牛啊',
  '厉害',
  '支持',
  '顶',
  '沙发',
  '插眼',
  '码住',
  '收藏',
  '已收藏',
  '感谢',
  '谢谢',
  '感谢分享',
  '谢谢分享',
  '学习了',
  '受教了',
  '确实',
  '同意',
  '真实',
  '太真实',
  'mark',
  'mk',
  'cy',
  'lol',
  'lmao',
  'rofl',
  'nice',
  'cool',
  'good',
  'great',
  'true',
  'real',
  'based',
  'facts',
  'yes',
  'yep',
  'yup',
  'wow',
  'thx',
  'thanks',
  'ty',
  '+1',
  '6',
  '666',
  '6666',
]);

// Unambiguous severe direct-abuse patterns (Chinese substrings + word-bounded ASCII phrases)
const DIRECT_ABUSE_PATTERNS: RegExp[] = [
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
  /\bfuck\s+your\s+mother\b/i,
];

const BOT_COMMERCIAL_SPAM_REGEX =
  /(?:看我主页|点我头像|私信领|免费领取|同城上门|同城约炮|全国可飞|电报群|飞机群|成人福利|黄推福利|t\.me\/[a-z0-9_]+|wa\.me\/\d+|check\s+my\s+(?:bio|pinned)|dm\s+me\s+for\s+(?:promo|signals)|100x\s*gem\s*airdrop)/i;

const BOT_TROLL_SLOGAN_REGEX =
  /(?:行走的50万|行走的五十万|收了多少美刀|狗粮断了|美狗汉奸|汉奸卖国贼|殖人蛙蛙|留岛不留人|1450收钱)/i;

/**
 * Strips quoted text spans ("...", “...”, 「...」, 『...』, ‘...’) so that comments
 * quoting abusive language to criticize or mock it fall through to AI context analysis
 * instead of triggering a false-positive local keyword block.
 */
export function stripQuotedSpans(text: string): string {
  return text
    .replace(/“[^”]*”/g, ' ')
    .replace(/‘[^’]*’/g, ' ')
    .replace(/「[^」]*」/g, ' ')
    .replace(/『[^』]*』/g, ' ')
    .replace(/"[^"\r\n]*"/g, ' ')
    .replace(/(?:^|[\s，。！？：；、(（])'[^'\r\n]+'(?=$|[\s，。！？：；、)）.,!?;:])/g, ' ');
}

function stripMentionsAndUrls(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[a-zA-Z0-9_]{1,30}/g, ' ')
    .trim();
}

function isPureEmojiOrPunctuation(text: string): boolean {
  if (!text) return true;
  // Remove whitespace, punctuation, symbols, and Unicode emoji characters
  const remaining = text
    .replace(/[\s\p{P}\p{S}\p{Extended_Pictographic}\u200d\ufe0f]/gu, '')
    .trim();
  return remaining.length === 0;
}

function hasBotAccountProfileIndicators(tweet: CapturedTweet): boolean {
  const { author } = tweet;
  const hasLongDigitSuffix = /\d{7,}$/.test(author.screenName || '');
  if (author.defaultAvatar && hasLongDigitSuffix) {
    return true;
  }
  if (
    hasLongDigitSuffix &&
    typeof author.followersCount === 'number' &&
    author.followersCount <= 2 &&
    typeof author.followingCount === 'number' &&
    author.followingCount >= 200
  ) {
    return true;
  }
  const profileBlob = `${author.displayName || ''} ${author.bio || ''}`;
  if (BOT_COMMERCIAL_SPAM_REGEX.test(profileBlob)) {
    return true;
  }
  return false;
}

function matchCustomKeyword(text: string, patterns: string[]): string | null {
  if (!text || patterns.length === 0) return null;
  const lowerText = text.toLowerCase();

  for (const raw of patterns) {
    const keyword = raw.trim();
    if (!keyword) continue;

    // Support /pattern/flags regex syntax
    if (keyword.length > 2 && keyword.startsWith('/')) {
      const lastSlash = keyword.lastIndexOf('/');
      if (lastSlash > 1) {
        const body = keyword.slice(1, lastSlash);
        const rawFlags = keyword.slice(lastSlash + 1);
        if (/^[gimsuyv]*$/.test(rawFlags)) {
          try {
            // Strip stateful 'g' and 'y' flags for deterministic .test()
            const safeFlags = rawFlags.replace(/[gy]/g, '');
            const regex = new RegExp(body, safeFlags || 'i');
            if (regex.test(text)) {
              return keyword;
            }
            continue;
          } catch {
            // Invalid regex falls back to literal substring check below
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

const RI_START = 0x1f1e6;
const RI_END = 0x1f1ff;
const RI_C = 0x1f1e8;
const RI_N = 0x1f1f3;
const VARIATION_SELECTOR_16 = 0xfe0f;

/**
 * Detects the Chinese national flag emoji (🇨🇳) using contiguous Regional Indicator pairs,
 * preventing false positives across adjacent flag boundaries (e.g., 🇲🇨🇳🇱 or 🇪🇨🇳🇴).
 */
export function containsChinaFlagEmoji(text: string): boolean {
  if (!text) return false;
  let currentRun: number[] = [];

  const hasChinaPair = (run: number[]): boolean => {
    for (let i = 0; i + 1 < run.length; i += 2) {
      if (run[i] === RI_C && run[i + 1] === RI_N) {
        return true;
      }
    }
    return false;
  };

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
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

function matchKeywordWhitelist(tweet: CapturedTweet, patterns: string[]): string | null {
  if (patterns.length === 0) return null;
  const byText = matchCustomKeyword(tweet.text, patterns);
  if (byText) return byText;
  const byDisplay = matchCustomKeyword(tweet.author.displayName, patterns);
  if (byDisplay) return byDisplay;
  if (tweet.author.screenName) {
    const handleWithAt = `@${tweet.author.screenName.replace(/^@+/, '')}`;
    return matchCustomKeyword(handleWithAt, patterns);
  }
  return null;
}

function matchDirectAbuseOutsideQuotes(text: string): boolean {
  if (!text) return false;
  const unquoted = stripQuotedSpans(text);
  if (!unquoted.trim()) return false;
  return DIRECT_ABUSE_PATTERNS.some((pattern) => pattern.test(unquoted));
}

export function runLocalFunnel(
  tweet: CapturedTweet,
  settings: ShieldSettings,
  isMainFocalTweet?: boolean,
): FilterDecision | null {
  const now = Date.now();

  if (!settings.enabled || isMainFocalTweet) {
    return {
      tweetId: tweet.tweetId,
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: '主贴放行',
      confidence: 1,
      source: 'whitelist',
      evaluatedAt: now,
    };
  }

  const { author } = tweet;

  // Check manual whitelist & following auto-whitelist first
  const manuallyWhitelisted = isWhitelisted(author.userId, author.screenName);
  const followingWhitelisted = Boolean(settings.autoWhitelistFollowing && author.following);
  const blacklistEntry =
    !manuallyWhitelisted && !followingWhitelisted
      ? isBlacklisted(author.userId, author.screenName)
      : null;

  if (manuallyWhitelisted) {
    return {
      tweetId: tweet.tweetId,
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: '白名单放行',
      confidence: 1,
      source: 'whitelist',
      evaluatedAt: now,
    };
  }

  // Layer 0a: Explicit user RL correction override (honored ahead of ads/keywords/old AI cache unless account is blacklisted)
  if (!blacklistEntry) {
    const earlyCached = getCachedDecision(tweet.tweetId);
    if (earlyCached && earlyCached.source === 'user_feedback') {
      const aiCatDisabled =
        earlyCached.blocked &&
        (earlyCached.category === 'direct_abuse' ||
          earlyCached.category === 'propaganda_troll' ||
          earlyCached.category === 'ai_slop') &&
        !settings.categories[earlyCached.category];
      if (!aiCatDisabled) {
        return {
          ...earlyCached,
        };
      }
    }
  }

  // Layer 0b: Elon Ads (X-marked ads for Starlink / X Premium / X Money / Tesla / Grok).
  // Checked before the "followed account" pass: an ad is still an ad when you follow the advertiser.
  if (settings.categories.elon_ads && detectElonAd(tweet)) {
    return {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'elon_ad',
      reasonLabel: '马一龙广告拦截',
      confidence: 1,
      source: 'local_rule',
      evaluatedAt: now,
    };
  }

  if (followingWhitelisted) {
    return {
      tweetId: tweet.tweetId,
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: '已关注账号放行',
      confidence: 1,
      source: 'whitelist',
      evaluatedAt: now,
    };
  }

  // Layer 1: Local & Cloud Blacklist O(1) check
  if (blacklistEntry) {
    return {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'blacklist',
      reasonLabel: blacklistEntry.source === 'cloud' ? '云端黑名单拦截' : '本地黑名单拦截',
      confidence: 1,
      source: 'blacklist',
      evaluatedAt: now,
    };
  }

  // Layer 1b: Keyword Whitelist (exempts matching comments or author names/handles before local block rules & AI cache)
  if (settings.whitelistKeywordsEnabled && settings.whitelistKeywords.length > 0) {
    const matchedWl = matchKeywordWhitelist(tweet, settings.whitelistKeywords);
    if (matchedWl) {
      return {
        tweetId: tweet.tweetId,
        blocked: false,
        category: 'normal_or_irony',
        reasonLabel: '命中关键词白名单放行',
        confidence: 1,
        source: 'whitelist',
        evaluatedAt: now,
      };
    }
  }

  // Layer 2a: China flag emoji (🇨🇳) in author displayName or screenName
  if (
    settings.blockChinaFlagInId &&
    (containsChinaFlagEmoji(author.displayName) || containsChinaFlagEmoji(author.screenName))
  ) {
    return {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'china_flag_id',
      reasonLabel: 'ID 含中国国旗拦截',
      confidence: 1,
      source: 'local_rule',
      evaluatedAt: now,
    };
  }

  // Layer 2b: Custom user keywords & regex rules
  if (settings.categories.custom_keyword && settings.customKeywords.length > 0) {
    const matchedKw = matchCustomKeyword(tweet.text, settings.customKeywords);
    if (matchedKw) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: 'custom_keyword',
        reasonLabel: '命中自定义屏蔽词',
        confidence: 1,
        source: 'local_rule',
        evaluatedAt: now,
      };
    }
  }

  // Layer 2c: High-precision direct abuse lexicon (only outside quotation marks!)
  if (settings.categories.direct_abuse && matchDirectAbuseOutsideQuotes(tweet.text)) {
    return {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'direct_abuse',
      reasonLabel: '直球辱骂/人身攻击',
      confidence: 0.98,
      source: 'local_rule',
      evaluatedAt: now,
    };
  }

  // Layer 2d: High-risk troll / bot combo heuristic
  const isSuspiciousBurnerProfile =
    Boolean(author.defaultAvatar) && /\d{7,}$/.test(author.screenName || '');

  if (isSuspiciousBurnerProfile) {
    if (
      settings.categories.propaganda_troll &&
      BOT_TROLL_SLOGAN_REGEX.test(stripQuotedSpans(tweet.text))
    ) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: 'propaganda_troll',
        reasonLabel: '高危网评/水军号拦截',
        confidence: 0.93,
        source: 'local_rule',
        evaluatedAt: now,
      };
    }

    if (
      (settings.categories.ai_slop || settings.categories.propaganda_troll) &&
      BOT_COMMERCIAL_SPAM_REGEX.test(`${tweet.text} ${author.bio || ''}`)
    ) {
      return {
        tweetId: tweet.tweetId,
        blocked: true,
        category: settings.categories.ai_slop ? 'ai_slop' : 'propaganda_troll',
        reasonLabel: '高危垃圾引流机器人',
        confidence: 0.95,
        source: 'local_rule',
        evaluatedAt: now,
      };
    }
  }

  // Layer 2e: Ultra-short harmless reaction bypass (saves AI quota!)
  const strippedText = stripMentionsAndUrls(tweet.text);
  const normalizedShort = strippedText
    .replace(/[。.!！~～?？,，、]+$/g, '')
    .trim()
    .toLowerCase();

  const isHarmlessShort =
    strippedText.length === 0 ||
    isPureEmojiOrPunctuation(strippedText) ||
    (normalizedShort.length <= 6 && HARMLESS_SHORT_REACTIONS.has(normalizedShort));

  if (isHarmlessShort && !hasBotAccountProfileIndicators(tweet)) {
    return {
      tweetId: tweet.tweetId,
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: '短评无害放行',
      confidence: 0.95,
      source: 'local_rule',
      evaluatedAt: now,
    };
  }

  // Layer 2f: Cached AI decision (placed after deterministic local rules so toggle/rule edits take effect immediately)
  const cached = getCachedDecision(tweet.tweetId);
  if (cached && cached.source === 'ai') {
    const aiCatDisabled =
      cached.blocked &&
      (cached.category === 'direct_abuse' ||
        cached.category === 'propaganda_troll' ||
        cached.category === 'ai_slop') &&
      !settings.categories[cached.category];
    if (!aiCatDisabled) {
      return {
        ...cached,
        source: 'cache',
      };
    }
  }

  // Needs Layer 3 (Viewport Lazy Queue) + Layer 4 (AI Semantic Evaluation)
  return null;
}
