import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addBlacklist,
  addWhitelist,
  DEFAULT_SETTINGS,
  exportBackupJson,
  getBlacklist,
  getCachedDecision,
  getCachedFactCheck,
  getRlFeedbackEntries,
  getSettings,
  getStats,
  getWhitelist,
  importBackupJson,
  incrementStats,
  initStorage,
  isBlacklisted,
  isWhitelisted,
  onSettingsChanged,
  recordViolationAndMaybeBlacklist,
  removeBlacklist,
  removeRlFeedbackEntry,
  removeWhitelist,
  resetStorageForTests,
  revertStrikeOnFalsePositive,
  saveSettings,
  setCachedDecision,
  setCachedFactCheck,
  setRemoteBlacklistIds,
} from '../src/storage/db';
import { containsChinaFlagEmoji, runLocalFunnel } from '../src/rules/localFunnel';
import {
  parseSubscriptionContent,
  syncAllSubscriptions,
  syncWithGist,
} from '../src/sync/cloudSync';
import type { CapturedTweet, ShieldSettings, TweetAuthor } from '../src/types';

function makeAuthor(overrides: Partial<TweetAuthor> = {}): TweetAuthor {
  return {
    userId: '10001',
    screenName: 'normal_user',
    displayName: 'Normal User',
    bio: 'Just browsing X',
    followersCount: 120,
    followingCount: 80,
    following: false,
    defaultAvatar: false,
    ...overrides,
  };
}

function makeTweet(overrides: Partial<CapturedTweet> = {}): CapturedTweet {
  return {
    tweetId: '90001',
    text: '我觉得这个产品架构设计有不少值得探讨的细节，你怎么看？',
    mediaUrls: [],
    author: makeAuthor(overrides.author),
    ...overrides,
  };
}

describe('Storage Layer (db.ts)', () => {
  beforeEach(async () => {
    await resetStorageForTests();
    await initStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('provides accurate DEFAULT_SETTINGS and notifies listeners on saveSettings', async () => {
    const initial = getSettings();
    expect(initial.provider).toBe('gemini');
    expect(initial.strictness).toBe('standard');
    expect(initial.autoWhitelistFollowing).toBe(true);
    expect(initial.autoBlacklistStrikes).toBe(0);
    expect(initial.blockChinaFlagInId).toBe(false);
    expect(initial.whitelistKeywordsEnabled).toBe(true);
    expect(initial.whitelistKeywords).toEqual([]);
    expect(initial.showFactCheckButton).toBe(true);
    expect(initial.factCheckThinkingLevel).toBe('low');
    expect(initial.factCheckTimeoutSec).toBe(90);
    expect(initial.factCheckIncludeImages).toBe(true);
    expect(initial.factCheckImageTimeoutSec).toBe(8);
    expect(initial.factCheckImageQuality).toBe('medium');
    expect(initial.factCheckAutoRetry).toBe(true);
    expect(initial.openrouterFilterModel).toBe('google/gemini-3.5-flash-lite');
    expect(initial.openrouterFactModel).toBe('google/gemini-4-hydrogen:online');
    expect(initial.categories).toEqual({
      direct_abuse: true,
      propaganda_troll: true,
      ai_slop: true,
      custom_keyword: true,
      elon_ads: true,
    });

    const received: ShieldSettings[] = [];
    const unsubscribe = onSettingsChanged((s) => received.push(s));

    await saveSettings({
      strictness: 'strict',
      categories: {
        ...initial.categories,
        ai_slop: false,
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0].strictness).toBe('strict');
    expect(received[0].categories.ai_slop).toBe(false);
    expect(received[0].categories.direct_abuse).toBe(true);

    unsubscribe();
    await saveSettings({
      strictness: 'relaxed',
      factCheckTimeoutSec: 5,
      factCheckImageTimeoutSec: 999,
    });
    expect(received).toHaveLength(1);
    expect(getSettings().strictness).toBe('relaxed');
    expect(getSettings().factCheckTimeoutSec).toBe(15);
    expect(getSettings().factCheckImageTimeoutSec).toBe(60);
  });

  it('manages whitelist and blacklist across numeric userId, @screenName, and remote cloud IDs', async () => {
    await addWhitelist('55501', 'TrustedFriend');
    expect(isWhitelisted('55501')).toBe(true);
    expect(isWhitelisted('99999', 'trustedfriend')).toBe(true);
    expect(isWhitelisted('@TrustedFriend')).toBe(true);
    expect(getWhitelist()).toEqual(['55501']);

    await removeWhitelist('55501');
    expect(isWhitelisted('55501', 'TrustedFriend')).toBe(false);

    await addBlacklist({
      userId: '77701',
      screenName: 'ToxicTroll',
      displayName: 'Troll',
      reason: '直球辱骂',
      addedAt: 1000,
      source: 'manual',
    });

    const localHit = isBlacklisted('77701');
    expect(localHit?.source).toBe('manual');
    expect(isBlacklisted('unknown_id', 'toxictroll')?.userId).toBe('77701');

    await setRemoteBlacklistIds(['88801', '@CloudSpamBot']);
    const cloudById = isBlacklisted('88801');
    expect(cloudById?.source).toBe('cloud');
    const cloudByHandle = isBlacklisted('00000', 'cloudspambot');
    expect(cloudByHandle?.source).toBe('cloud');

    await removeBlacklist('77701');
    expect(isBlacklisted('77701')).toBeNull();
  });

  it('auto-blacklists repeat offenders based on autoBlacklistStrikes & confidence thresholds', async () => {
    const offender = makeAuthor({ userId: '44401', screenName: 'repeat_troll' });

    // Default strikes = 0 (disabled): nothing is recorded as a blacklist
    const offDefault = makeAuthor({ userId: '44400', screenName: 'default_off' });
    expect(await recordViolationAndMaybeBlacklist(offDefault, '疑似网评员', 0.99)).toBe(false);
    expect(await recordViolationAndMaybeBlacklist(offDefault, '疑似网评员', 0.99)).toBe(false);
    expect(isBlacklisted('44400')).toBeNull();

    // Opt-in strikes = 2
    await saveSettings({ autoBlacklistStrikes: 2 });
    const first = await recordViolationAndMaybeBlacklist(offender, '疑似网评员', 0.91);
    expect(first).toBe(false);
    expect(isBlacklisted('44401')).toBeNull();

    const second = await recordViolationAndMaybeBlacklist(offender, '疑似网评员', 0.88);
    expect(second).toBe(true);
    expect(isBlacklisted('44401')?.source).toBe('auto');

    // Already blacklisted -> not reported as newly blacklisted again (no duplicate toast)
    expect(await recordViolationAndMaybeBlacklist(offender, '疑似网评员', 0.95)).toBe(false);

    // Immediate single-strike mode requires confidence >= 0.85 on strike 1
    await saveSettings({ autoBlacklistStrikes: 1 });
    const lowConfAuthor = makeAuthor({ userId: '44402', screenName: 'borderline_user' });
    expect(await recordViolationAndMaybeBlacklist(lowConfAuthor, 'AI 废话', 0.72)).toBe(false);

    const highConfAuthor = makeAuthor({ userId: '44403', screenName: 'severe_abuser' });
    expect(await recordViolationAndMaybeBlacklist(highConfAuthor, '直球辱骂', 0.92)).toBe(true);
    expect(isBlacklisted('44403')?.source).toBe('auto');

    // Following & whitelisted accounts are never auto-blacklisted
    const followedAuthor = makeAuthor({ userId: '44404', following: true });
    expect(await recordViolationAndMaybeBlacklist(followedAuthor, '直球辱骂', 0.99)).toBe(false);
  });

  it('caches decisions, fact checks, stats, and exports/imports JSON backups without loss', async () => {
    await setCachedDecision({
      tweetId: 't_1',
      blocked: true,
      category: 'ai_slop',
      reasonLabel: '疑似 AI 生成废话',
      confidence: 0.84,
      source: 'ai',
      evaluatedAt: Date.now(),
    });
    expect(getCachedDecision('t_1')?.category).toBe('ai_slop');

    await setCachedFactCheck({
      tweetId: 't_2',
      verdict: 'outdated',
      verdictLabel: '🕒 旧闻新炒 / 旧图新编',
      summary: '该图片实际拍摄于 2019 年。',
      citations: [{ title: 'Reuters', url: 'https://www.reuters.com/fact-check/1' }],
      checkedAt: Date.now(),
    });
    expect(getCachedFactCheck('t_2')?.verdict).toBe('outdated');

    await incrementStats({ localBlocked: 3, aiEvaluated: 5, aiBlocked: 2, factChecked: 1 });
    expect(getStats()).toEqual({
      localBlocked: 3,
      aiBlocked: 2,
      aiEvaluated: 5,
      factChecked: 1,
    });

    await addBlacklist({
      userId: '111',
      screenName: 'bot1',
      displayName: 'Bot 1',
      reason: 'spam',
      addedAt: 100,
      source: 'manual',
    });
    await addWhitelist('222', 'friend2');
    await saveSettings({ whitelistKeywords: ['开源', '/^\\[科普\\]/i'] });

    const backup = exportBackupJson();

    // Add a new local entry, then re-import backup + an extra remote entry
    const incoming = JSON.stringify({
      version: 1,
      blacklist: [
        ...JSON.parse(backup).blacklist,
        {
          userId: '333',
          screenName: 'bot3',
          displayName: 'Bot 3',
          reason: 'remote',
          addedAt: 200,
          source: 'manual',
        },
      ],
      whitelist: ['222', '@new_friend'],
      whitelistKeywords: ['开源', '求出处'],
    });

    const mergeStats = await importBackupJson(incoming);
    expect(mergeStats).toEqual({ blacklistAdded: 1, whitelistAdded: 1 });
    expect(getBlacklist()).toHaveLength(2);
    expect(isWhitelisted('@new_friend')).toBe(true);
    expect(getSettings().whitelistKeywords).toEqual(['开源', '/^\\[科普\\]/i', '求出处']);
  });
});

describe('Local Multi-Stage Funnel (localFunnel.ts)', () => {
  beforeEach(async () => {
    await resetStorageForTests();
    await initStorage();
  });

  it('always passes the focal main tweet at top of thread', () => {
    const settings = getSettings();
    const rudeMainTweet = makeTweet({ text: '操你妈，这什么破事' });
    const res = runLocalFunnel(rudeMainTweet, settings, true);
    expect(res).not.toBeNull();
    expect(res?.blocked).toBe(false);
    expect(res?.reasonLabel).toBe('主贴放行');
  });

  it('exempts followed accounts when autoWhitelistFollowing is enabled', () => {
    const settings = getSettings();
    const followedTweet = makeTweet({
      text: '草泥马这也太离谱了吧',
      author: makeAuthor({ userId: '20001', following: true }),
    });
    const res = runLocalFunnel(followedTweet, settings, false);
    expect(res?.blocked).toBe(false);
    expect(res?.source).toBe('whitelist');
  });

  it('blocks local and cloud blacklisted accounts immediately at Layer 1', async () => {
    const settings = getSettings();
    await addBlacklist({
      userId: '30001',
      screenName: 'local_bad',
      displayName: 'Bad',
      reason: '手动拉黑',
      addedAt: Date.now(),
      source: 'manual',
    });
    await setRemoteBlacklistIds(['30002', '@cloud_troll']);

    const localRes = runLocalFunnel(
      makeTweet({ author: makeAuthor({ userId: '30001', screenName: 'local_bad' }) }),
      settings,
    );
    expect(localRes?.blocked).toBe(true);
    expect(localRes?.category).toBe('blacklist');
    expect(localRes?.reasonLabel).toBe('本地黑名单拦截');

    const cloudRes = runLocalFunnel(
      makeTweet({ author: makeAuthor({ userId: '99999', screenName: 'Cloud_Troll' }) }),
      settings,
    );
    expect(cloudRes?.blocked).toBe(true);
    expect(cloudRes?.category).toBe('blacklist');
    expect(cloudRes?.reasonLabel).toBe('云端黑名单拦截');
  });

  it('matches both plain case-insensitive custom keywords and /regex/i patterns', async () => {
    const settings = await saveSettings({
      customKeywords: ['免费领币', '/airdrop\\s+claim/gi'],
    });

    const plainHit = runLocalFunnel(
      makeTweet({ tweetId: 'kw_1', text: '大家快来免费领币啦！' }),
      settings,
    );
    expect(plainHit?.blocked).toBe(true);
    expect(plainHit?.category).toBe('custom_keyword');

    const regexHit1 = runLocalFunnel(
      makeTweet({ tweetId: 'kw_2', text: 'Limited time AIRDROP   CLAIM link!' }),
      settings,
    );
    const regexHit2 = runLocalFunnel(
      makeTweet({ tweetId: 'kw_3', text: 'Another Airdrop Claim spam!' }),
      settings,
    );
    expect(regexHit1?.blocked).toBe(true);
    expect(regexHit2?.blocked).toBe(true);
  });

  it('blocks unquoted severe slurs locally, but passes quoted slurs through to AI for irony/criticism analysis', () => {
    const settings = getSettings();

    // Direct unquoted abuse -> blocked locally (0 tokens)
    const directSlur = runLocalFunnel(
      makeTweet({ tweetId: 'ab_1', text: '你真是个傻逼东西，操你妈滚远点' }),
      settings,
    );
    expect(directSlur?.blocked).toBe(true);
    expect(directSlur?.category).toBe('direct_abuse');
    expect(directSlur?.source).toBe('local_rule');

    const directEng = runLocalFunnel(
      makeTweet({ tweetId: 'ab_2', text: 'bro just kys honestly' }),
      settings,
    );
    expect(directEng?.blocked).toBe(true);
    expect(directEng?.category).toBe('direct_abuse');

    // Quoted slurs criticizing toxic behavior -> MUST return null so AI evaluates context/irony!
    const quotedChinese = runLocalFunnel(
      makeTweet({
        tweetId: 'qt_1',
        text: '这人一上来就骂别人“操你妈”和「你妈死了」，评论区戾气也太重了吧',
      }),
      settings,
    );
    expect(quotedChinese).toBeNull();

    const quotedEnglish = runLocalFunnel(
      makeTweet({
        tweetId: 'qt_2',
        text: 'Telling strangers "kill yourself" or "nmsl" over a game review is pathetic.',
      }),
      settings,
    );
    expect(quotedEnglish).toBeNull();

    // Word boundary check: "skyscrapers" contains "kys" letters but must NOT match!
    const wordBoundarySafe = runLocalFunnel(
      makeTweet({
        tweetId: 'wb_1',
        text: 'The skyscrapers in Shanghai and Manhattan look incredible at dusk.',
      }),
      settings,
    );
    expect(wordBoundarySafe).toBeNull();
  });

  it('bypasses AI for ultra-short harmless reactions & emojis, unless account is a high-risk bot', () => {
    const settings = getSettings();

    const shortReaction = runLocalFunnel(
      makeTweet({ tweetId: 'sh_1', text: '@elonmusk 哈哈哈！ https://x.com/test/1' }),
      settings,
    );
    expect(shortReaction?.blocked).toBe(false);
    expect(shortReaction?.source).toBe('local_rule');

    const emojiOnly = runLocalFunnel(
      makeTweet({ tweetId: 'sh_2', text: '😂😂👍👍🔥' }),
      settings,
    );
    expect(emojiOnly?.blocked).toBe(false);
    expect(emojiOnly?.source).toBe('local_rule');

    // High-risk burner bot profile + troll/spam combo -> blocked locally
    const burnerBot = runLocalFunnel(
      makeTweet({
        tweetId: 'bot_1',
        text: '看我主页点我头像免费领取同城福利 t.me/spamgroup123',
        author: makeAuthor({
          userId: '66601',
          screenName: 'lily93847291',
          defaultAvatar: true,
        }),
      }),
      settings,
    );
    expect(burnerBot?.blocked).toBe(true);
    expect(burnerBot?.source).toBe('local_rule');

    // Substantive discussion or subtle irony -> returns null for Layer 4 Gemini Decision 1
    const nuancedReply = runLocalFunnel(
      makeTweet({
        tweetId: 'ai_1',
        text: '赢麻了，这数据统计口径真是让人叹为观止，建议下次直接宣布宇宙第一。',
      }),
      settings,
    );
    expect(nuancedReply).toBeNull();
  });

  it('detects Chinese national flag emoji (🇨🇳) accurately without cross-boundary false positives', () => {
    expect(containsChinaFlagEmoji('爱国青年🇨🇳')).toBe(true);
    expect(containsChinaFlagEmoji('🇨🇳')).toBe(true);
    expect(containsChinaFlagEmoji('🇺🇸🇨🇳')).toBe(true);
    expect(containsChinaFlagEmoji('🇨\uFE0F🇳\uFE0F')).toBe(true);

    // Adjacent flags whose boundary ends in 🇨 and starts with 🇳 must NOT false-match 🇨🇳
    expect(containsChinaFlagEmoji('🇲🇨🇳🇱')).toBe(false);
    expect(containsChinaFlagEmoji('🇪🇨🇳🇴')).toBe(false);
    expect(containsChinaFlagEmoji('Normal User 📡')).toBe(false);
  });

  it('blocks authors with 🇨🇳 in ID/displayName when blockChinaFlagInId is enabled, with toggle & whitelist support', async () => {
    const flagTweet = makeTweet({
      tweetId: 'cn_1',
      text: '发表一下正常观点的讨论文本',
      author: makeAuthor({
        userId: '77101',
        screenName: 'patriot_user',
        displayName: '战狼🇨🇳',
      }),
    });

    // Off by default
    expect(runLocalFunnel(flagTweet, getSettings())).toBeNull();

    await saveSettings({ blockChinaFlagInId: true });
    const blockedRes = runLocalFunnel(flagTweet, getSettings());
    expect(blockedRes?.blocked).toBe(true);
    expect(blockedRes?.category).toBe('china_flag_id');
    expect(blockedRes?.reasonLabel).toBe('ID 含中国国旗拦截');
    expect(blockedRes?.source).toBe('local_rule');

    // Toggle off -> falls through
    const disabledSettings = await saveSettings({ blockChinaFlagInId: false });
    expect(runLocalFunnel(flagTweet, disabledSettings)).toBeNull();

    // Re-enable, but followed / manually whitelisted accounts remain exempt
    const reenabled = await saveSettings({ blockChinaFlagInId: true });
    const followedFlagTweet = makeTweet({
      tweetId: 'cn_2',
      text: '好友评论内容',
      author: makeAuthor({
        userId: '77102',
        screenName: 'friend_cn',
        displayName: '好友🇨🇳',
        following: true,
      }),
    });
    expect(runLocalFunnel(followedFlagTweet, reenabled)?.blocked).toBe(false);
    expect(runLocalFunnel(followedFlagTweet, reenabled)?.source).toBe('whitelist');
  });

  it('exempts tweets or author IDs matching whitelistKeywords (including overriding stale AI cache & customKeywords) unless account is blacklisted', async () => {
    const settings = await saveSettings({
      whitelistKeywordsEnabled: true,
      whitelistKeywords: ['开源', '逃离', '/^\\[科普\\]/i'],
      customKeywords: ['敏感测试词'],
      blockChinaFlagInId: true,
    });

    // Seed stale AI blocked cache on tweet wl_1 to verify keyword whitelist overrides stale AI decisions immediately
    await setCachedDecision({
      tweetId: 'wl_1',
      blocked: true,
      category: 'ai_slop',
      reasonLabel: '疑似 AI 生成废话',
      confidence: 0.9,
      source: 'ai',
      evaluatedAt: Date.now(),
    });

    const commentMatch = runLocalFunnel(
      makeTweet({
        tweetId: 'wl_1',
        text: '这个开源项目虽然有敏感测试词，但非常值得一试。',
      }),
      settings,
    );
    expect(commentMatch?.blocked).toBe(false);
    expect(commentMatch?.source).toBe('whitelist');
    expect(commentMatch?.reasonLabel).toBe('命中关键词白名单放行');

    // Regex whitelist match
    const regexMatch = runLocalFunnel(
      makeTweet({
        tweetId: 'wl_2',
        text: '[科普] 这是一条澄清说明。',
      }),
      settings,
    );
    expect(regexMatch?.blocked).toBe(false);
    expect(regexMatch?.source).toBe('whitelist');

    // Author displayName match exempts from blockChinaFlagInId
    const idKeywordExempt = runLocalFunnel(
      makeTweet({
        tweetId: 'wl_3',
        text: '客观分析一下原因',
        author: makeAuthor({
          userId: '88101',
          screenName: 'observer_x',
          displayName: '逃离🇨🇳',
        }),
      }),
      settings,
    );
    expect(idKeywordExempt?.blocked).toBe(false);
    expect(idKeywordExempt?.source).toBe('whitelist');

    // Toggle off whitelistKeywordsEnabled -> customKeywords / china flag rule takes effect again
    const disabledWl = await saveSettings({ whitelistKeywordsEnabled: false });
    expect(runLocalFunnel(makeTweet({ tweetId: 'wl_3', text: '客观分析一下原因', author: makeAuthor({ userId: '88101', screenName: 'observer_x', displayName: '逃离🇨🇳' }) }), disabledWl)?.blocked).toBe(true);

    // Permanent account blacklist still supersedes keyword whitelist
    const reenabled = await saveSettings({ whitelistKeywordsEnabled: true });
    await addBlacklist({
      userId: '88109',
      screenName: 'spam_wl_abuser',
      displayName: 'Spammer',
      reason: '手动拉黑',
      addedAt: Date.now(),
      source: 'manual',
    });
    const blacklistedMatch = runLocalFunnel(
      makeTweet({
        tweetId: 'wl_4',
        text: '[科普] 开源大甩卖',
        author: makeAuthor({ userId: '88109', screenName: 'spam_wl_abuser' }),
      }),
      reenabled,
    );
    expect(blacklistedMatch?.blocked).toBe(true);
    expect(blacklistedMatch?.category).toBe('blacklist');
  });
});

describe('Cloud Subscriptions & GitHub Gist Sync (cloudSync.ts)', () => {
  beforeEach(async () => {
    await resetStorageForTests();
    await initStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses JSON arrays, backup objects, and .txt/.csv lists with # comments', () => {
    const jsonStrings = parseSubscriptionContent('["12345678", "@SpamBot_1", "Troll_Two"]');
    expect(jsonStrings).toEqual(['12345678', '@spambot_1', '@troll_two']);

    const jsonObjects = parseSubscriptionContent(
      JSON.stringify([
        { rest_id: '99887766', screen_name: 'PaidTroll99' },
        { userId: '55443322' },
      ]),
    );
    expect(jsonObjects).toContain('99887766');
    expect(jsonObjects).toContain('@paidtroll99');
    expect(jsonObjects).toContain('55443322');

    const txtAndCsv = parseSubscriptionContent(`
      # Shared X Troll Blocklist
      user_id,screen_name,reason
      11223344,bot_alpha,网评水军 # inline comment
      @ManualHandleOnly
      77889900
    `);
    expect(txtAndCsv).toEqual(['11223344', '@bot_alpha', '@manualhandleonly', '77889900']);
  });

  it('syncs remote subscription URLs into remoteBlacklist and bidirectional Gist backup', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === 'https://raw.githubusercontent.com/example/list.txt') {
        return new Response('# blocklist\n90909090\n@remote_bad_guy\n', { status: 200 });
      }

      if (url === 'https://api.github.com/gists/gist_abc123' && method === 'GET') {
        return new Response(
          JSON.stringify({
            id: 'gist_abc123',
            files: {
              'x-comment-shield-backup.json': {
                content: JSON.stringify({
                  version: 1,
                  blacklist: [
                    {
                      userId: '50009',
                      screenName: 'gist_troll',
                      displayName: 'Gist Troll',
                      reason: 'synced from cloud',
                      addedAt: 1234,
                      source: 'manual',
                    },
                  ],
                  whitelist: ['@gist_friend'],
                }),
              },
            },
          }),
          { status: 200 },
        );
      }

      if (url === 'https://api.github.com/gists/gist_abc123' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body));
        const mergedContent = JSON.parse(body.files['x-comment-shield-backup.json'].content);
        expect(mergedContent.blacklist).toHaveLength(2);
        expect(mergedContent.whitelist).toHaveLength(2);
        return new Response(JSON.stringify({ id: 'gist_abc123' }), { status: 200 });
      }

      return new Response('Not Found', { status: 404 });
    });

    const settings = await saveSettings({
      gistToken: 'ghp_test_token',
      gistId: 'gist_abc123',
      subscriptions: [
        {
          name: 'Community List',
          url: 'https://raw.githubusercontent.com/example/list.txt',
          enabled: true,
        },
      ],
    });

    const subResult = await syncAllSubscriptions(settings);
    expect(subResult.totalIds).toBe(2);
    expect(subResult.updatedSources[0].count).toBe(2);
    expect(isBlacklisted('90909090')?.source).toBe('cloud');
    expect(isBlacklisted('1', 'remote_bad_guy')?.source).toBe('cloud');

    // Add local entries before bidirectional Gist merge
    await addBlacklist({
      userId: '50001',
      screenName: 'local_only_troll',
      displayName: 'Local Troll',
      reason: 'local',
      addedAt: 2000,
      source: 'manual',
    });
    await addWhitelist('60001', 'local_friend');

    const gistResult = await syncWithGist(getSettings());
    expect(gistResult).toEqual({ gistId: 'gist_abc123', mergedCount: 4 });
    expect(isBlacklisted('50001')).not.toBeNull();
    expect(isBlacklisted('50009')).not.toBeNull();
    expect(isWhitelisted('60001')).toBe(true);
    expect(isWhitelisted('@gist_friend')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('honors user_feedback cache ahead of local rules, reverts auto-blacklist strikes, and round-trips RL data in backup', async () => {
    const author = makeAuthor({ userId: '88001', screenName: 'ironic_pal' });
    const settings = await saveSettings({
      autoBlacklistStrikes: 2,
      customKeywords: ['敏感词测试'],
    });

    await recordViolationAndMaybeBlacklist(author, '疑似网评员/极端话术', 0.9);
    const secondStrikeBlacklisted = await recordViolationAndMaybeBlacklist(
      author,
      '疑似网评员/极端话术',
      0.9,
    );
    expect(secondStrikeBlacklisted).toBe(true);
    expect(isBlacklisted('88001')?.source).toBe('auto');

    const reverted = await revertStrikeOnFalsePositive(author);
    expect(reverted).toBe(true);
    expect(isBlacklisted('88001')).toBeNull();

    await setCachedDecision({
      tweetId: '99111',
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: '已纠错放行',
      confidence: 1,
      source: 'user_feedback',
      evaluatedAt: Date.now(),
    });
    const decision = runLocalFunnel(
      makeTweet({ tweetId: '99111', text: '引用这段“敏感词测试”进行吐槽', author }),
      settings,
      false,
    );
    expect(decision?.blocked).toBe(false);
    expect(decision?.source).toBe('user_feedback');

    await saveSettings({
      rlCategoryOffsets: { direct_abuse: 0.03, propaganda_troll: 0.06, ai_slop: -0.025 },
      rlDistilledRules: '- 反讽句式放行',
    });
    const json = exportBackupJson();
    expect(json).toContain('反讽句式放行');

    await resetStorageForTests();
    await initStorage();
    await importBackupJson(json);
    const restored = getSettings();
    expect(restored.rlDistilledRules).toBe('- 反讽句式放行');
    expect(restored.rlCategoryOffsets.propaganda_troll).toBe(0.06);
    expect(getRlFeedbackEntries()).toHaveLength(0);
    await removeRlFeedbackEntry('nonexistent');
  });
});
