import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CapturedTweet,
  GmXhrRequest,
  ShieldSettings,
  TweetContext,
} from '../src/types';
import {
  enqueueAiEvaluation,
  evaluateChoiceForTweet,
  testAiConnection,
} from '../src/ai/decisionEngine';
import { FACT_CHECK_TIMEOUT_MS, optimizeMediaUrlForFactCheck, runFactCheck } from '../src/ai/factChecker';
import {
  distillPersonalPolicyRules,
  getEffectiveCategoryThreshold,
  selectRelevantFeedbackForBatch,
} from '../src/ai/preferenceLearning';
import { httpGetBase64Image, httpPostJson } from '../src/ai/http';
import {
  addRlFeedbackEntry,
  resetStorageForTests,
  saveSettings,
  setCachedFactCheck,
} from '../src/storage/db';
import { ensureFactCheckButton } from '../src/ui/factCheckBar';
import { syncArticleTweetId } from '../src/ui/glassMask';

function createSettings(overrides: Partial<ShieldSettings> = {}): ShieldSettings {
  return {
    enabled: true,
    uiLanguage: 'zh',
    provider: 'gemini',
    geminiApiKey: 'test-gemini-key-123',
    jevApiKey: '',
    openrouterApiKey: '',
    openrouterFilterModel: 'google/gemini-3.5-flash-lite',
    openrouterFactModel: 'google/gemini-4-hydrogen:online',
    strictness: 'standard',
    categories: {
      direct_abuse: true,
      propaganda_troll: true,
      ai_slop: true,
      custom_keyword: true,
      elon_ads: true,
    },
    autoWhitelistFollowing: true,
    autoBlacklistStrikes: 2,
    blockChinaFlagInId: true,
    whitelistKeywordsEnabled: true,
    whitelistKeywords: [],
    customKeywords: [],
    showFactCheckButton: true,
    factCheckThinkingLevel: 'low',
    factCheckTimeoutSec: 90,
    factCheckIncludeImages: true,
    factCheckImageTimeoutSec: 8,
    factCheckImageQuality: 'medium',
    factCheckAutoRetry: true,
    rlEnabled: true,
    showMissedTeachButton: true,
    rlAutoThreshold: true,
    rlCategoryOffsets: {
      direct_abuse: 0,
      propaganda_troll: 0,
      ai_slop: 0,
    },
    rlDistilledRules: '',
    gistToken: '',
    gistId: '',
    subscriptions: [],
    ...overrides,
  };
}

function createTweet(
  tweetId: string,
  text: string,
  mediaUrls: string[] = [],
): CapturedTweet {
  return {
    tweetId,
    text,
    createdAt: '2026-12-07T10:00:00.000Z',
    conversationId: 'root_100',
    inReplyToTweetId: 'root_100',
    mediaUrls,
    author: {
      userId: `u_${tweetId}`,
      screenName: `user_${tweetId}`,
      displayName: `User ${tweetId}`,
      bio: 'Tech enthusiast',
      followersCount: 120,
      followingCount: 80,
      isBlueVerified: false,
    },
  };
}

describe('AI Engine: Gemini Decision 1 & Gemini 4 Hydrogen', () => {
  const originalFetch = globalThis.fetch;
  const g = globalThis as unknown as {
    GM_xmlhttpRequest?: (details: GmXhrRequest) => void;
  };

  beforeEach(async () => {
    delete g.GM_xmlhttpRequest;
    await resetStorageForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    delete g.GM_xmlhttpRequest;
  });

  it('micro-batches 3 simultaneous enqueueAiEvaluation calls into 1 single POST /v1beta/decisions request to gemini-decision-1 and deduplicates in-flight tweetIds', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe('test-gemini-key-123');

      const parsedBody = JSON.parse(String(init?.body));
      expect(parsedBody.model).toBe('gemini-decision-1');
      expect(Object.keys(parsedBody.questions)).toEqual(['c_101', 'c_102', 'c_103']);
      expect(parsedBody.input).toContain('Main post about new chip benchmark');

      const responsePayload = {
        answers: {
          c_101: {
            type: 'choice',
            choice: 'normal_or_irony',
            probabilities: {
              ai_slop: 0.01,
              direct_abuse: 0.04,
              normal_or_irony: 0.89,
              propaganda_troll: 0.06,
            },
            confidence: 0.89,
          },
          c_102: {
            type: 'choice',
            choice: 'propaganda_troll',
            probabilities: {
              ai_slop: 0.02,
              direct_abuse: 0.03,
              normal_or_irony: 0.08,
              propaganda_troll: 0.87,
            },
            confidence: 0.87,
          },
          c_103: {
            type: 'choice',
            choice: 'ai_slop',
            probabilities: {
              ai_slop: 0.84,
              direct_abuse: 0.01,
              normal_or_irony: 0.13,
              propaganda_troll: 0.02,
            },
            confidence: 0.84,
          },
        },
      };

      return new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    globalThis.fetch = fetchMock as typeof fetch;

    const settings = createSettings({ strictness: 'standard' });
    const ctx: TweetContext = {
      rootTweetText: 'Main post about new chip benchmark',
      parentTweetText: 'Main post about new chip benchmark',
    };

    const t1 = createTweet('101', '“遥遥领先宇宙第一”——笑死，连PPT都没做完就吹上天了');
    const t2 = createTweet('102', '殖人汉奸收了境外势力多少钱在这里抹黑造谣！');
    const t3 = createTweet('103', 'Great insight! Chip benchmarks truly play a vital role in modern computing ecosystems. What are your thoughts?');

    const p1 = enqueueAiEvaluation(t1, ctx, settings);
    const p1Duplicate = enqueueAiEvaluation(t1, ctx, settings);
    const p2 = enqueueAiEvaluation(t2, ctx, settings);
    const p3 = enqueueAiEvaluation(t3, ctx, settings);

    expect(p1Duplicate).toBe(p1);

    const [d1, d2, d3] = await Promise.all([p1, p2, p3]);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Irony / counter-mockery is exempted
    expect(d1.blocked).toBe(false);
    expect(d1.category).toBe('normal_or_irony');

    // Propaganda troll is blocked
    expect(d2.blocked).toBe(true);
    expect(d2.category).toBe('propaganda_troll');
    expect(d2.reasonLabel).toBe('疑似网评员/极端话术');
    expect(d2.confidence).toBeCloseTo(0.87, 2);

    // AI slop is blocked
    expect(d3.blocked).toBe(true);
    expect(d3.category).toBe('ai_slop');
    expect(d3.reasonLabel).toBe('疑似 AI 生成废话');
    expect(d3.confidence).toBeCloseTo(0.84, 2);
  });

  it('respects strictness thresholds (0.55 / 0.68 / 0.80), irony exemption, and disabled categories', () => {
    const borderlineAbuseAnswer = {
      type: 'choice',
      choice: 'direct_abuse',
      probabilities: {
        ai_slop: 0.02,
        direct_abuse: 0.61,
        normal_or_irony: 0.35,
        propaganda_troll: 0.02,
      },
      confidence: 0.61,
    };

    // Strict (0.55) -> blocked
    const strictRes = evaluateChoiceForTweet(
      '201',
      borderlineAbuseAnswer,
      createSettings({ strictness: 'strict' }),
    );
    expect(strictRes.blocked).toBe(true);
    expect(strictRes.category).toBe('direct_abuse');
    expect(strictRes.reasonLabel).toBe('直球辱骂/人身攻击');

    // Standard (0.68) -> not blocked
    const standardRes = evaluateChoiceForTweet(
      '201',
      borderlineAbuseAnswer,
      createSettings({ strictness: 'standard' }),
    );
    expect(standardRes.blocked).toBe(false);
    expect(standardRes.category).toBe('normal_or_irony');

    // Relaxed (0.80) -> requires high confidence >= 0.80
    const highTrollAnswer = {
      type: 'choice',
      choice: 'propaganda_troll',
      probabilities: {
        ai_slop: 0.01,
        direct_abuse: 0.02,
        normal_or_irony: 0.22,
        propaganda_troll: 0.75,
      },
      confidence: 0.75,
    };
    expect(
      evaluateChoiceForTweet(
        '202',
        highTrollAnswer,
        createSettings({ strictness: 'relaxed' }),
      ).blocked,
    ).toBe(false);
    expect(
      evaluateChoiceForTweet(
        '202',
        highTrollAnswer,
        createSettings({ strictness: 'standard' }),
      ).blocked,
    ).toBe(true);

    // Disabled category must NOT block even at 0.94 probability
    const veryHighSlopAnswer = {
      type: 'choice',
      choice: 'ai_slop',
      probabilities: {
        ai_slop: 0.94,
        direct_abuse: 0.01,
        normal_or_irony: 0.04,
        propaganda_troll: 0.01,
      },
      confidence: 0.94,
    };
    const disabledCatSettings = createSettings({
      strictness: 'strict',
      categories: {
        direct_abuse: true,
        propaganda_troll: true,
        ai_slop: false,
        custom_keyword: true,
        elon_ads: true,
      },
    });
    const disabledRes = evaluateChoiceForTweet(
      '203',
      veryHighSlopAnswer,
      disabledCatSettings,
    );
    expect(disabledRes.blocked).toBe(false);
    expect(disabledRes.category).toBe('normal_or_irony');

    // Sarcasm / critical quotation -> normal_or_irony is never blocked even on strict
    const ironyAnswer = {
      type: 'choice',
      choice: 'normal_or_irony',
      probabilities: {
        ai_slop: 0.01,
        direct_abuse: 0.14,
        normal_or_irony: 0.76,
        propaganda_troll: 0.09,
      },
      confidence: 0.76,
    };
    const ironyRes = evaluateChoiceForTweet(
      '204',
      ironyAnswer,
      createSettings({ strictness: 'strict' }),
    );
    expect(ironyRes.blocked).toBe(false);
    expect(ironyRes.category).toBe('normal_or_irony');
  });

  it('fails open on network/API error without caching error permanently', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempt = 0;

    globalThis.fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'Service overloaded' } }), {
          status: 503,
        });
      }
      return new Response(
        JSON.stringify({
          answers: {
            c_301: {
              type: 'choice',
              choice: 'direct_abuse',
              probabilities: {
                ai_slop: 0.01,
                direct_abuse: 0.92,
                normal_or_irony: 0.05,
                propaganda_troll: 0.02,
              },
              confidence: 0.92,
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const tweet = createTweet('301', 'Direct personal attack test');
    const settings = createSettings();

    // First call fails -> fails open cleanly with blocked: false
    const first = await enqueueAiEvaluation(tweet, {}, settings);
    expect(first.blocked).toBe(false);
    expect(warnSpy).toHaveBeenCalled();

    // Second call retries fresh because failed evaluation was NOT permanently cached
    const second = await enqueueAiEvaluation(tweet, {}, settings);
    expect(second.blocked).toBe(true);
    expect(second.category).toBe('direct_abuse');
  });

  it('runFactCheck calls POST /v1beta/interactions with gemini-4-hydrogen, google_search tool, inline base64 image block, and extracts steps JSON + url_citation annotations', async () => {
    // PNG magic header bytes: 89 50 4E 47 0D 0A 1A 0A
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url === 'https://pbs.twimg.com/media/fake_photo_1.png') {
        return new Response(pngBytes.buffer, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }

      if (url === 'https://pbs.twimg.com/media/broken_photo_2.jpg') {
        return new Response('Not Found', { status: 404 });
      }

      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe('test-gemini-key-123');
      expect(headers['Api-Revision']).toBe('2026-05-20');

      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('gemini-4-hydrogen');
      expect(body.store).toBe(false);
      expect(body.tools).toEqual([{ type: 'google_search' }]);
      expect(body.generation_config).toEqual({ thinking_level: 'low' });
      expect(Array.isArray(body.input)).toBe(true);
      // 1 text block + 1 valid downloaded PNG image (second broken image gracefully skipped)
      expect(body.input).toHaveLength(2);
      expect(body.input[0].type).toBe('text');
      expect(body.input[0].text).toContain('Parent claim context');
      expect(body.input[1]).toEqual({
        type: 'image',
        data: btoa(String.fromCharCode(...pngBytes)),
        mime_type: 'image/png',
        resolution: 'medium',
      });

      const interactionResp = {
        steps: [
          {
            type: 'google_search_result',
            results: [
              {
                title: 'Reuters Archive 2021 Flood Photo',
                url: 'https://www.reuters.com/world/archive-flood-2021/',
              },
            ],
          },
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  verdict: 'outdated',
                  summary:
                    '配图实际拍摄于 2021 年 7 月欧洲洪灾期间，并非今日发生的新闻事件，属于典型的旧图新编。',
                  sources: [
                    {
                      title: 'AP Fact Check: 2021 Flood Photo Misused',
                      url: 'https://apnews.com/article/fact-check-flood-2021',
                    },
                  ],
                }),
                annotations: [
                  {
                    type: 'url_citation',
                    title: 'BBC Verify Weather Archive',
                    url: 'https://www.bbc.com/news/verify-2021',
                  },
                  {
                    type: 'url_citation',
                    title: 'Duplicate AP Link',
                    url: 'https://apnews.com/article/fact-check-flood-2021',
                  },
                ],
              },
            ],
          },
        ],
      };

      return new Response(JSON.stringify(interactionResp), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    globalThis.fetch = fetchMock as typeof fetch;

    const tweet = createTweet(
      '909',
      '突发！刚刚某地发生特大洪水，现场画面触目惊心！',
      [
        'https://pbs.twimg.com/media/fake_photo_1.png',
        'https://pbs.twimg.com/media/broken_photo_2.jpg',
      ],
    );

    const result = await runFactCheck(
      tweet,
      { rootTweetText: 'Parent claim context' },
      createSettings(),
    );

    expect(result.tweetId).toBe('909');
    expect(result.verdict).toBe('outdated');
    expect(result.verdictLabel).toBe('🕒 旧闻新炒 / 旧图新编');
    expect(result.summary).toContain('旧图新编');
    // Deduplicated 3 unique citations (annotation + JSON source + google_search_result)
    expect(result.citations).toEqual([
      {
        title: 'BBC Verify Weather Archive',
        url: 'https://www.bbc.com/news/verify-2021',
      },
      {
        title: 'Duplicate AP Link',
        url: 'https://apnews.com/article/fact-check-flood-2021',
      },
      {
        title: 'Reuters Archive 2021 Flood Photo',
        url: 'https://www.reuters.com/world/archive-flood-2021/',
      },
    ]);
  });

  it('uses GM_xmlhttpRequest when available for both JSON POST and binary image fetching, and supports testAiConnection', async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const gmMock = vi.fn((details: GmXhrRequest) => {
      if (details.responseType === 'arraybuffer') {
        details.onload?.({
          status: 200,
          responseText: '',
          response: jpegBytes.buffer,
          responseHeaders: 'Content-Type: image/jpeg\r\n',
        });
        return;
      }

      details.onload?.({
        status: 200,
        responseText: JSON.stringify({
          answers: {
            c_ping: {
              type: 'choice',
              choice: 'normal_or_irony',
              confidence: 0.98,
            },
          },
        }),
      });
    });

    g.GM_xmlhttpRequest = gmMock;

    const img = await httpGetBase64Image('https://pbs.twimg.com/media/sample.jpg');
    expect(img).not.toBeNull();
    expect(img?.mimeType).toBe('image/jpeg');
    expect(img?.data).toBe(btoa(String.fromCharCode(...jpegBytes)));

    const postRes = await httpPostJson<{ answers: Record<string, unknown> }>(
      'https://generativelanguage.googleapis.com/v1beta/decisions',
      { model: 'gemini-decision-1' },
      { 'x-goog-api-key': 'k' },
    );
    expect(postRes.answers.c_ping).toBeDefined();

    const conn = await testAiConnection(createSettings());
    expect(conn.ok).toBe(true);
    expect(conn.latencyMs).toBeGreaterThanOrEqual(1);
    expect(conn.message).toContain('Gemini Decision 1');
    expect(gmMock).toHaveBeenCalledTimes(3);
  });

  it('supports secondary providers (TypeSafe Jev & OpenRouter) for filtering and grounded fact-checking fallback', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.typesafe.ai/v1/systemone') {
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer jev-secret');
        return new Response(
          JSON.stringify({
            answers: {
              c_401: {
                choice: 'propaganda_troll',
                probabilities: {
                  ai_slop: 0.01,
                  direct_abuse: 0.02,
                  normal_or_irony: 0.07,
                  propaganda_troll: 0.9,
                },
                confidence: 0.9,
              },
            },
          }),
          { status: 200 },
        );
      }

      expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('google/gemini-4-hydrogen:online');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verdict: 'accurate',
                  summary: '官方通报与权威媒体报道均证实该数据属实。',
                  sources: [
                    {
                      title: 'Official Release',
                      url: 'https://example.org/release-2026',
                    },
                  ],
                }),
                annotations: [
                  {
                    type: 'url_citation',
                    url_citation: {
                      title: 'Verified News Report',
                      url: 'https://news.example.com/report-2026',
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    globalThis.fetch = fetchMock as typeof fetch;

    const jevSettings = createSettings({
      provider: 'jev',
      geminiApiKey: '',
      jevApiKey: 'jev-secret',
      openrouterApiKey: 'or-secret',
    });

    const filterRes = await enqueueAiEvaluation(
      createTweet('401', '极端洗地水军测试'),
      {},
      jevSettings,
    );
    expect(filterRes.blocked).toBe(true);
    expect(filterRes.category).toBe('propaganda_troll');

    // Jev fact check automatically falls back to OpenRouter when geminiApiKey is empty and openrouterApiKey is configured
    const factRes = await runFactCheck(
      createTweet('402', '某项技术指标核查', ['https://pbs.twimg.com/media/chart.png']),
      {},
      jevSettings,
    );
    expect(factRes.verdict).toBe('accurate');
    expect(factRes.verdictLabel).toBe('✅ 基本属实');
    expect(factRes.citations).toHaveLength(2);

    // When neither Gemini nor OpenRouter key is configured under Jev, throws friendly Chinese guidance error
    await expect(
      runFactCheck(
        createTweet('403', '无联网Key核查'),
        {},
        createSettings({
          provider: 'jev',
          geminiApiKey: '',
          jevApiKey: 'jev-secret',
          openrouterApiKey: '',
        }),
      ),
    ).rejects.toThrow(/Google Gemini API Key|OpenRouter API Key/);
  });

  it('splits bursts larger than 12 comments into max-12 micro-batches', async () => {
    const batchSizes: number[] = [];

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const keys = Object.keys(body.questions as Record<string, unknown>);
      batchSizes.push(keys.length);

      const answers: Record<string, unknown> = {};
      for (const k of keys) {
        answers[k] = {
          type: 'choice',
          choice: 'normal_or_irony',
          probabilities: {
            ai_slop: 0.02,
            direct_abuse: 0.01,
            normal_or_irony: 0.95,
            propaganda_troll: 0.02,
          },
          confidence: 0.95,
        };
      }
      return new Response(JSON.stringify({ answers }), { status: 200 });
    }) as typeof fetch;

    const settings = createSettings();
    const promises = Array.from({ length: 15 }, (_, idx) =>
      enqueueAiEvaluation(createTweet(`b_${idx + 1}`, `Reply #${idx + 1}`), {}, settings),
    );

    const results = await Promise.all(promises);
    expect(results).toHaveLength(15);
    expect(batchSizes).toEqual([12, 3]);
  });

  it('downscales oversized pbs.twimg.com media URLs to medium while preserving bare URLs', () => {
    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=4096x4096'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=medium');

    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG?format=png&name=orig'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG?format=png&name=medium');

    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG?format=webp&name=large'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG?format=webp&name=medium');

    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG.jpg:orig'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG.jpg:medium');

    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/fake_photo_1.png'),
    ).toBe('https://pbs.twimg.com/media/fake_photo_1.png');

    expect(
      optimizeMediaUrlForFactCheck('https://example.com/photo.png?name=orig'),
    ).toBe('https://example.com/photo.png?name=orig');

    // Low quality -> small
    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=orig', 'low'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=small');
    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG.jpg:medium', 'low'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG.jpg:small');

    // High quality -> large
    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG?format=png', 'high'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG?format=png&name=large');
    expect(
      optimizeMediaUrlForFactCheck('https://pbs.twimg.com/media/AbCdEfG.jpg:small', 'high'),
    ).toBe('https://pbs.twimg.com/media/AbCdEfG.jpg:large');
  });

  it('retries fast transient fact-check 503 errors once and formats timeouts in friendly Chinese', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'Temporary 503' } }), {
          status: 503,
        });
      }
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            verdict: 'accurate',
            summary: '经重试后核查成功。',
            sources: [],
          }),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const recovered = await runFactCheck(
      createTweet('910', '测试瞬时故障重试'),
      {},
      createSettings(),
    );
    expect(attempts).toBe(2);
    expect(recovered.verdict).toBe('accurate');
    expect(recovered.summary).toBe('经重试后核查成功。');

    // Timeout error is formatted in friendly Simplified Chinese using configured timeout duration
    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      expect(details.timeout).toBe(FACT_CHECK_TIMEOUT_MS);
      details.ontimeout?.();
    });

    await expect(
      runFactCheck(createTweet('911', '测试超时友好提示'), {}, createSettings()),
    ).rejects.toThrow(/联网核查请求超时（已等待 90 秒）/);
  });

  it('aborts in-flight GM_xmlhttpRequest via AbortSignal and rejects with AbortError', async () => {
    const abortSpy = vi.fn();
    g.GM_xmlhttpRequest = vi.fn(() => ({
      abort: abortSpy,
    }));

    const controller = new AbortController();
    const pending = httpPostJson(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      { model: 'gemini-4-hydrogen' },
      { 'x-goog-api-key': 'k' },
      FACT_CHECK_TIMEOUT_MS,
      controller.signal,
    );

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortSpy).toHaveBeenCalledTimes(1);
  });

  it('respects custom advanced fact-check settings (thinking level, timeout, image toggle/quality/timeout, autoRetry)', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let observedImageUrl = '';
    let observedImageTimeout = 0;
    let observedPostTimeout = 0;
    let postedBody: Record<string, unknown> = {};

    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      if (details.responseType === 'arraybuffer') {
        observedImageUrl = details.url;
        observedImageTimeout = details.timeout ?? 0;
        details.onload?.({
          status: 200,
          responseText: '',
          response: pngBytes.buffer,
          responseHeaders: 'Content-Type: image/png\r\n',
        });
        return;
      }

      observedPostTimeout = details.timeout ?? 0;
      postedBody = JSON.parse(String(details.data)) as Record<string, unknown>;
      details.onload?.({
        status: 200,
        responseText: JSON.stringify({
          output_text: JSON.stringify({
            verdict: 'misleading',
            summary: '自定义高级设置测试核查完成。',
            sources: [],
          }),
        }),
      });
    });

    const highRes = await runFactCheck(
      createTweet('912', '测试自定义推理与高清配图', [
        'https://pbs.twimg.com/media/CustomPic?format=png&name=medium',
      ]),
      {},
      createSettings({
        factCheckThinkingLevel: 'high',
        factCheckTimeoutSec: 120,
        factCheckIncludeImages: true,
        factCheckImageTimeoutSec: 15,
        factCheckImageQuality: 'high',
      }),
    );

    expect(highRes.verdict).toBe('misleading');
    expect(observedImageUrl).toBe('https://pbs.twimg.com/media/CustomPic?format=png&name=large');
    expect(observedImageTimeout).toBe(15_000);
    expect(observedPostTimeout).toBe(120_000);
    expect(postedBody.generation_config).toEqual({ thinking_level: 'high' });
    const inputBlocks = postedBody.input as Array<Record<string, unknown>>;
    expect(inputBlocks).toHaveLength(2);
    expect(inputBlocks[1].resolution).toBe('high');

    // Disabling factCheckIncludeImages skips downloading images entirely
    let binaryFetchCalls = 0;
    let textOnlyInputs: Array<Record<string, unknown>> = [];
    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      if (details.responseType === 'arraybuffer') {
        binaryFetchCalls += 1;
        return;
      }
      const parsed = JSON.parse(String(details.data)) as Record<string, unknown>;
      textOnlyInputs = parsed.input as Array<Record<string, unknown>>;
      details.onload?.({
        status: 200,
        responseText: JSON.stringify({
          output_text: JSON.stringify({
            verdict: 'accurate',
            summary: '仅文字核查完成。',
            sources: [],
          }),
        }),
      });
    });

    const noImgRes = await runFactCheck(
      createTweet('913', '仅文字核查测试', [
        'https://pbs.twimg.com/media/SkippedPic.png',
      ]),
      {},
      createSettings({ factCheckIncludeImages: false }),
    );
    expect(noImgRes.verdict).toBe('accurate');
    expect(binaryFetchCalls).toBe(0);
    expect(textOnlyInputs).toHaveLength(1);
    expect(textOnlyInputs[0].type).toBe('text');

    // Disabling factCheckAutoRetry fails immediately after 1 attempt on 503
    let postAttempts = 0;
    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      postAttempts += 1;
      details.onload?.({
        status: 503,
        responseText: JSON.stringify({ error: { message: 'Busy' } }),
      });
    });

    await expect(
      runFactCheck(
        createTweet('914', '关闭自动重试测试'),
        {},
        createSettings({ factCheckAutoRetry: false }),
      ),
    ).rejects.toThrow(/AI 核查服务暂时繁忙/);
    expect(postAttempts).toBe(1);
  });

  it('retries fast transient "Failed to fetch" network errors once in runFactCheck', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            verdict: 'accurate',
            summary: 'Failed to fetch 重试后核查成功。',
            sources: [],
          }),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const result = await runFactCheck(
      createTweet('915', '测试 Failed to fetch 瞬时重试'),
      {},
      createSettings(),
    );
    expect(attempts).toBe(2);
    expect(result.verdict).toBe('accurate');
    expect(result.summary).toBe('Failed to fetch 重试后核查成功。');
  });
});

describe('FactCheckBar UI lifecycle & edge-case fixes', () => {
  const g = globalThis as unknown as {
    GM_xmlhttpRequest?: (details: GmXhrRequest) => { abort?: () => void } | void;
  };

  function createTweetArticle(tweetId: string): {
    article: HTMLElement;
    tweet: CapturedTweet;
  } {
    const article = document.createElement('article');
    const bodyCol = document.createElement('div');
    const tweetText = document.createElement('div');
    tweetText.setAttribute('data-testid', 'tweetText');
    tweetText.textContent = `Tweet text for ${tweetId}`;

    const groupContainer = document.createElement('div');
    const actionGroup = document.createElement('div');
    actionGroup.setAttribute('role', 'group');
    groupContainer.appendChild(actionGroup);

    bodyCol.append(tweetText, groupContainer);
    article.appendChild(bodyCol);
    document.body.appendChild(article);

    return { article, tweet: createTweet(tweetId, `Tweet text for ${tweetId}`) };
  }

  async function flushMicrotasks(ticks = 20): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  }

  beforeEach(async () => {
    document.body.innerHTML = '';
    delete g.GM_xmlhttpRequest;
    await resetStorageForTests();
    await saveSettings(createSettings());
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    delete g.GM_xmlhttpRequest;
    await resetStorageForTests();
  });

  it('syncs data-active in ensureFactCheckButton across DOM recycling and active cards', async () => {
    const settings = createSettings();
    const { article, tweet: tweet1 } = createTweetArticle('recycle_1');
    syncArticleTweetId(article, tweet1.tweetId);

    await setCachedFactCheck({
      tweetId: tweet1.tweetId,
      verdict: 'accurate',
      verdictLabel: '✅ 基本属实',
      summary: '已缓存的核查结果。',
      citations: [],
      checkedAt: Date.now(),
    });

    ensureFactCheckButton(article, tweet1, settings);
    const btn = article.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    expect(btn).toBeTruthy();

    // Open cached card -> data-active becomes "true"
    btn.click();
    await flushMicrotasks();
    expect(btn.getAttribute('data-active')).toBe('true');
    expect(article.querySelector('[data-xshield-ui="fact-card"]')?.getAttribute('data-for-tweet')).toBe(
      tweet1.tweetId,
    );

    // Re-running ensureFactCheckButton for the same tweet preserves data-active="true"
    ensureFactCheckButton(article, tweet1, settings);
    expect(btn.getAttribute('data-active')).toBe('true');

    // Simulate X recycling the article to tweet_2
    const tweet2 = createTweet('recycle_2', 'Recycled tweet text');
    const recycled = syncArticleTweetId(article, tweet2.tweetId);
    expect(recycled).toBe(true);
    expect(article.querySelector('[data-xshield-ui="fact-card"]')).toBeNull();

    ensureFactCheckButton(article, tweet2, settings);
    expect(btn.getAttribute('data-active')).toBe('false');
  });

  it('aborts stale in-flight request and immediately starts a fresh check when the same tweet remounts in a new article', async () => {
    const settings = createSettings();
    const requests: Array<{
      abortSpy: ReturnType<typeof vi.fn>;
      resolve: (summary: string) => void;
    }> = [];

    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      const abortSpy = vi.fn();
      requests.push({
        abortSpy,
        resolve: (summary: string) => {
          details.onload?.({
            status: 200,
            responseText: JSON.stringify({
              output_text: JSON.stringify({
                verdict: 'accurate',
                summary,
                sources: [],
              }),
            }),
          });
        },
      });
      return { abort: abortSpy };
    });

    const { article: articleA, tweet } = createTweetArticle('remount_1');
    syncArticleTweetId(articleA, tweet.tweetId);
    ensureFactCheckButton(articleA, tweet, settings);

    const btnA = articleA.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    btnA.click();
    await flushMicrotasks();

    expect(requests).toHaveLength(1);
    expect(articleA.querySelector('[data-xshield-ui="fact-card"] .xshield-spinner')).toBeTruthy();

    // Unmount articleA while request #1 is still in flight and mount articleB for the same tweet
    articleA.remove();
    const { article: articleB } = createTweetArticle('remount_1');
    syncArticleTweetId(articleB, tweet.tweetId);
    ensureFactCheckButton(articleB, tweet, settings);

    const btnB = articleB.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    btnB.click();
    await flushMicrotasks();

    // Stale request aborted + stale UI cleaned up, and new request immediately started on articleB
    expect(requests[0].abortSpy).toHaveBeenCalledTimes(1);
    expect(articleA.querySelector('[data-xshield-ui="fact-card"]')).toBeNull();
    expect(btnA.getAttribute('data-active')).toBe('false');

    expect(requests).toHaveLength(2);
    expect(btnB.getAttribute('data-active')).toBe('true');
    expect(articleB.querySelector('[data-xshield-ui="fact-card"] .xshield-spinner')).toBeTruthy();

    // Complete request #2 -> renders result card inside articleB
    requests[1].resolve('重新挂载后的最新核查结果。');
    await vi.waitFor(() => {
      const cardB = articleB.querySelector('[data-xshield-ui="fact-card"]');
      expect(cardB?.textContent).toContain('重新挂载后的最新核查结果。');
    });
  });

  it('cleans up old loading card when forceRefresh aborts an in-flight check from another mounted article', async () => {
    const settings = createSettings();
    const requests: Array<{
      abortSpy: ReturnType<typeof vi.fn>;
      resolve: (summary: string) => void;
    }> = [];

    g.GM_xmlhttpRequest = vi.fn((details: GmXhrRequest) => {
      const abortSpy = vi.fn();
      requests.push({
        abortSpy,
        resolve: (summary: string) => {
          details.onload?.({
            status: 200,
            responseText: JSON.stringify({
              output_text: JSON.stringify({
                verdict: 'misleading',
                summary,
                sources: [],
              }),
            }),
          });
        },
      });
      return { abort: abortSpy };
    });

    // Article A and Article B both open the cached result card (exposing 🔄 重新核查 on each)
    const { article: articleB, tweet } = createTweetArticle('dup_tweet_1');
    syncArticleTweetId(articleB, tweet.tweetId);
    await setCachedFactCheck({
      tweetId: tweet.tweetId,
      verdict: 'unverified',
      verdictLabel: '❓ 暂无法核实',
      summary: '旧缓存内容',
      citations: [],
      checkedAt: Date.now(),
    });
    ensureFactCheckButton(articleB, tweet, settings);
    const btnB = articleB.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    btnB.click();
    await flushMicrotasks();
    const recheckBtnB = Array.from(
      articleB.querySelectorAll<HTMLButtonElement>('.xshield-fact-ctrl-btn'),
    ).find((el) => el.textContent?.includes('重新核查'))!;
    expect(recheckBtnB).toBeTruthy();

    const { article: articleA } = createTweetArticle('dup_tweet_1');
    syncArticleTweetId(articleA, tweet.tweetId);
    ensureFactCheckButton(articleA, tweet, settings);
    const btnA = articleA.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    btnA.click();
    await flushMicrotasks();
    const recheckBtnA = Array.from(
      articleA.querySelectorAll<HTMLButtonElement>('.xshield-fact-ctrl-btn'),
    ).find((el) => el.textContent?.includes('重新核查'))!;
    expect(recheckBtnA).toBeTruthy();

    // Clicking 🔄 on Article A starts an in-flight request on Article A
    recheckBtnA.click();
    await flushMicrotasks();

    expect(requests).toHaveLength(1);
    expect(articleA.querySelector('[data-xshield-ui="fact-card"] .xshield-spinner')).toBeTruthy();

    // Clicking 🔄 on Article B aborts Article A's request AND cleans up Article A's loading card
    recheckBtnB.click();
    await flushMicrotasks();

    expect(requests[0].abortSpy).toHaveBeenCalledTimes(1);
    expect(articleA.querySelector('[data-xshield-ui="fact-card"]')).toBeNull();
    expect(btnA.getAttribute('data-active')).toBe('false');
    expect(requests).toHaveLength(2);
    expect(articleB.querySelector('[data-xshield-ui="fact-card"] .xshield-spinner')).toBeTruthy();

    requests[1].resolve('刷新后的核查结论。');
    await vi.waitFor(() => {
      expect(articleB.querySelector('[data-xshield-ui="fact-card"]')?.textContent).toContain(
        '刷新后的核查结论。',
      );
    });
  });

  it('computes loading elapsed seconds using Date.now() instead of tick count', async () => {
    vi.useFakeTimers();
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);

    const settings = createSettings();
    g.GM_xmlhttpRequest = vi.fn(() => ({ abort: vi.fn() }));

    const { article, tweet } = createTweetArticle('timer_1');
    syncArticleTweetId(article, tweet.tweetId);
    ensureFactCheckButton(article, tweet, settings);

    const btn = article.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]')!;
    btn.click();
    await flushMicrotasks();

    // Simulate a background-throttled interval tick where 12s of wall clock elapsed by the time the 1s tick fires
    vi.setSystemTime(baseTime + 11_000);
    vi.advanceTimersByTime(1000);

    const loadingTitle = article.querySelector('.xshield-fact-loading-title')?.textContent ?? '';
    expect(loadingTitle).toContain('(12s)');
    expect(loadingTitle).toContain('正在交叉比对多方信源与事件时间线');

    // Cancel cleanly so no interval remains
    const cancelBtn = article.querySelector<HTMLButtonElement>('.xshield-fact-ctrl-btn')!;
    cancelBtn.click();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('calibrates per-category thresholds via RL offsets and injects similar feedback + distilled rules into decision batches', async () => {
    const borderlinePropAnswer = {
      type: 'choice',
      choice: 'propaganda_troll',
      probabilities: {
        ai_slop: 0.01,
        direct_abuse: 0.01,
        normal_or_irony: 0.28,
        propaganda_troll: 0.7,
      },
      confidence: 0.7,
    };

    // Baseline standard threshold (0.68) blocks 0.70 (total non-normal = 0.72 >= 0.68)
    const baseline = evaluateChoiceForTweet(
      'rl_1',
      borderlinePropAnswer,
      createSettings({ strictness: 'standard' }),
    );
    expect(baseline.blocked).toBe(true);

    // After 2 false-positive corrections (+0.06 offset -> 0.74 effective threshold), 0.72 is safely allowed
    const rlAdjustedSettings = createSettings({
      strictness: 'standard',
      rlEnabled: true,
      rlAutoThreshold: true,
      rlCategoryOffsets: {
        direct_abuse: 0,
        propaganda_troll: 0.06,
        ai_slop: 0,
      },
      rlDistilledRules: '- 遇到“遥遥领先”调侃语境时按反讽 normal_or_irony 放行',
    });
    expect(getEffectiveCategoryThreshold(0.68, 'propaganda_troll', rlAdjustedSettings)).toBe(0.74);

    const calibrated = evaluateChoiceForTweet('rl_1', borderlinePropAnswer, rlAdjustedSettings);
    expect(calibrated.blocked).toBe(false);
    expect(calibrated.category).toBe('normal_or_irony');

    await addRlFeedbackEntry({
      id: 'fp_seed_1',
      tweetText: '这波遥遥领先真是太幽默了，纯属玩梗反讽',
      contextText: '新手机发布会热议',
      verdict: 'allow',
      originalCategory: 'propaganda_troll',
      targetCategory: 'normal_or_irony',
      createdAt: Date.now(),
    });

    const picked = selectRelevantFeedbackForBatch(
      [{ tweet: createTweet('rl_2', '又来遥遥领先那套，真是笑死我了'), context: {} }],
      [
        {
          id: 'fp_seed_1',
          tweetText: '这波遥遥领先真是太幽默了，纯属玩梗反讽',
          verdict: 'allow',
          targetCategory: 'normal_or_irony',
          createdAt: Date.now(),
        },
      ],
      8,
    );
    expect(picked).toHaveLength(1);

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.input).toContain('userPreferenceMemory');
      expect(body.input).toContain('遥遥领先');
      expect(body.questions.c_rl_2.instructions).toContain('userPreferenceMemory');
      return new Response(
        JSON.stringify({
          answers: {
            c_rl_2: {
              type: 'choice',
              choice: 'normal_or_irony',
              probabilities: {
                ai_slop: 0.01,
                direct_abuse: 0.01,
                normal_or_irony: 0.94,
                propaganda_troll: 0.04,
              },
              confidence: 0.94,
            },
          },
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const batchRes = await enqueueAiEvaluation(
      createTweet('rl_2', '又来遥遥领先那套，真是笑死我了'),
      { rootTweetText: '新手机发布会热议' },
      rlAdjustedSettings,
    );
    expect(batchRes.blocked).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('distills personal policy rules using gemini-4-hydrogen Interactions API', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe('gemini-4-hydrogen');
      expect(body.generation_config).toEqual({ thinking_level: 'low' });
      return new Response(
        JSON.stringify({
          output_text: '- 遇到调侃反讽句式一律判为 normal_or_irony 放行\n- 重复复制的引流废话维持拦截',
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const rules = await distillPersonalPolicyRules(
      [
        {
          id: 'fp_1',
          tweetText: '“宇宙第一”这也太讽刺了吧哈哈',
          verdict: 'allow',
          originalCategory: 'propaganda_troll',
          targetCategory: 'normal_or_irony',
          createdAt: Date.now(),
        },
      ],
      createSettings(),
    );

    expect(rules).toContain('调侃反讽句式一律判为 normal_or_irony');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
