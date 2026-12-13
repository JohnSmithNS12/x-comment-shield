import type {
  AiProvider,
  AiViolationCategory,
  CapturedTweet,
  FilterDecision,
  RlFeedbackEntry,
  ShieldSettings,
  StrictnessLevel,
  TweetContext,
  ViolationCategory,
} from '../types';
import { getRlFeedbackEntries } from '../storage/db';
import {
  getEffectiveCategoryThreshold,
  selectRelevantFeedbackForBatch,
} from './preferenceLearning';
import { httpPostJson } from './http';
import { tr } from '../i18n';

const GEMINI_DECISIONS_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/decisions';
const GEMINI_DECISION_MODEL = 'gemini-decision-1';

const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const OPENROUTER_CHAT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_OPENROUTER_FILTER_MODEL = 'google/gemini-3.5-flash-lite';

const BATCH_WINDOW_MS = 150;
const MAX_BATCH_SIZE = 12;
const MAX_CONCURRENT_BATCHES = 2;

type DecisionClassKey = AiViolationCategory | 'normal_or_irony';

const AI_VIOLATION_CATEGORIES: readonly AiViolationCategory[] = [
  'direct_abuse',
  'propaganda_troll',
  'ai_slop',
];

const STRICTNESS_THRESHOLDS: Record<StrictnessLevel, number> = {
  strict: 0.55,
  standard: 0.68,
  relaxed: 0.8,
};

const VIOLATION_REASON_LABELS: Record<AiViolationCategory, string> = {
  direct_abuse: '直球辱骂/人身攻击',
  propaganda_troll: '疑似网评员/极端话术',
  ai_slop: '疑似 AI 生成废话',
};

const CHOICE_CRITERIA: Record<DecisionClassKey, string> = {
  ai_slop:
    'AI-generated engagement-bait reply: robotic restatement/summary of the main tweet, preachy generic filler, obvious LLM reply-guy bot.',
  direct_abuse:
    'Direct personal insults, slurs, profanity, curses, or malicious harassment targeting someone.',
  normal_or_irony:
    'Normal discussion, opinion, joke, emotional reaction, OR ironic/sarcastic mockery and critical quotation of bad takes.',
  propaganda_troll:
    'Distorting facts without logic, rabid extreme nationalism/jingoism, or coordinated state/paid troll talking points (网评员/洗地控评水军).',
};

interface ChoiceQuestionSpec {
  type: 'choice';
  instructions: string;
  criteria: Record<DecisionClassKey, string>;
}

interface RawChoiceAnswer {
  type?: string;
  choice?: string;
  probabilities?: Partial<Record<DecisionClassKey, number>>;
  scores?: Partial<Record<DecisionClassKey, number>>;
  distribution?: Partial<Record<DecisionClassKey, number>>;
  confidence?: number;
  [key: string]: unknown;
}

interface DecisionsApiResponse {
  answers?: Record<string, RawChoiceAnswer>;
  [key: string]: unknown;
}

interface OpenRouterChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

interface QueuedEvaluationItem {
  tweet: CapturedTweet;
  context: TweetContext;
  settings: ShieldSettings;
  resolve: (decision: FilterDecision) => void;
}

const pendingQueue: QueuedEvaluationItem[] = [];
const inFlightByTweetId = new Map<string, Promise<FilterDecision>>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let activeBatchCount = 0;

function makeQuestionKey(tweetId: string, index: number): string {
  const sanitized = tweetId.replace(/[^a-zA-Z0-9_]/g, '_');
  return sanitized ? `c_${sanitized}` : `c_idx_${index}`;
}

function getActiveApiKey(settings: ShieldSettings): string {
  switch (settings.provider) {
    case 'gemini':
      return (settings.geminiApiKey || '').trim();
    case 'jev':
      return (settings.jevApiKey || '').trim();
    case 'openrouter':
      return (settings.openrouterApiKey || '').trim();
    default:
      return '';
  }
}

function getEnabledAiCategories(settings: ShieldSettings): AiViolationCategory[] {
  return AI_VIOLATION_CATEGORIES.filter((cat) => Boolean(settings.categories?.[cat]));
}

function clampProb(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(1, Math.max(0, num));
}

interface BatchPreferenceMemory {
  distilledRules: string;
  fewShotExamples: RlFeedbackEntry[];
}

function buildBatchPreferenceMemory(items: QueuedEvaluationItem[]): BatchPreferenceMemory {
  const sampleSettings = items[0]?.settings;
  if (!sampleSettings?.rlEnabled) {
    return { distilledRules: '', fewShotExamples: [] };
  }
  const distilledRules = (sampleSettings.rlDistilledRules || '').trim();
  const entries = getRlFeedbackEntries();
  const fewShotExamples =
    entries.length > 0 ? selectRelevantFeedbackForBatch(items, entries, 8) : [];
  return { distilledRules, fewShotExamples };
}

function buildBatchInputPayload(
  items: QueuedEvaluationItem[],
  memory: BatchPreferenceMemory,
): string {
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
      screenName: tweet.author.screenName
        ? `@${tweet.author.screenName.replace(/^@/, '')}`
        : '',
      bio: tweet.author.bio,
      createdAt: tweet.author.createdAt ?? null,
      followersCount: tweet.author.followersCount ?? null,
      followingCount: tweet.author.followingCount ?? null,
      isBlueVerified: Boolean(tweet.author.isBlueVerified),
      defaultAvatar: Boolean(tweet.author.defaultAvatar),
    },
  }));

  const payload: Record<string, unknown> = {
    task: 'X (Twitter) reply semantic moderation batch with irony/sarcasm protection',
    comments,
  };

  if (memory.distilledRules || memory.fewShotExamples.length > 0) {
    payload.userPreferenceMemory = {
      ...(memory.distilledRules ? { personalRules: memory.distilledRules } : {}),
      ...(memory.fewShotExamples.length > 0
        ? {
            userCorrectedExamples: memory.fewShotExamples.map((ex) => ({
              text: ex.tweetText,
              context: ex.contextText ?? null,
              expectedCategory: ex.targetCategory,
              userVerdict:
                ex.verdict === 'allow'
                  ? 'ALLOW (false positive reported by user)'
                  : `BLOCK (${ex.targetCategory} missed-block reported by user)`,
            })),
          }
        : {}),
    };
  }

  return JSON.stringify(payload, null, 2);
}

function buildQuestionInstructions(tweetId: string, memory: BatchPreferenceMemory): string {
  const base = `Evaluate comment tweetId=${tweetId} in reply to its rootTweetText / parentTweetText. Classify it into one category. CRITICAL RULE: Distinguish irony, sarcasm, counter-mockery, or quoting toxic/propaganda speech to criticize it (反讽/高级黑/引用批评) — those MUST be classified as 'normal_or_irony', NOT blocked.`;
  if (!memory.distilledRules && memory.fewShotExamples.length === 0) {
    return base;
  }
  return `${base} STRICTLY honor input.userPreferenceMemory (personalRules and userCorrectedExamples): if a comment resembles user-corrected ALLOW examples (normal discussions, jokes, memes, or sarcasm), classify it as 'normal_or_irony'.`;
}

function buildChoiceQuestions(
  items: QueuedEvaluationItem[],
  memory: BatchPreferenceMemory,
): { questions: Record<string, ChoiceQuestionSpec>; keyToItem: Map<string, QueuedEvaluationItem> } {
  const questions: Record<string, ChoiceQuestionSpec> = {};
  const keyToItem = new Map<string, QueuedEvaluationItem>();

  items.forEach((item, idx) => {
    let qKey = makeQuestionKey(item.tweet.tweetId, idx);
    if (keyToItem.has(qKey)) {
      qKey = `${qKey}_${idx}`;
    }
    keyToItem.set(qKey, item);
    questions[qKey] = {
      type: 'choice',
      instructions: buildQuestionInstructions(item.tweet.tweetId, memory),
      criteria: { ...CHOICE_CRITERIA },
    };
  });

  return { questions, keyToItem };
}

function extractProbabilitiesMap(
  raw: RawChoiceAnswer | undefined,
): { probs: Record<DecisionClassKey, number>; hasExplicitProbs: boolean } {
  const empty: Record<DecisionClassKey, number> = {
    ai_slop: 0,
    direct_abuse: 0,
    normal_or_irony: 0,
    propaganda_troll: 0,
  };

  if (!raw || typeof raw !== 'object') {
    return { probs: empty, hasExplicitProbs: false };
  }

  const candidateMap =
    (raw.probabilities && typeof raw.probabilities === 'object'
      ? raw.probabilities
      : null) ??
    (raw.scores && typeof raw.scores === 'object' ? raw.scores : null) ??
    (raw.distribution && typeof raw.distribution === 'object'
      ? raw.distribution
      : null);

  if (candidateMap) {
    return {
      probs: {
        ai_slop: clampProb(candidateMap.ai_slop),
        direct_abuse: clampProb(candidateMap.direct_abuse),
        normal_or_irony: clampProb(candidateMap.normal_or_irony),
        propaganda_troll: clampProb(candidateMap.propaganda_troll),
      },
      hasExplicitProbs: true,
    };
  }

  // Also handle flat probability dictionary if returned directly by a secondary provider
  if (
    typeof raw.normal_or_irony === 'number' ||
    typeof raw.direct_abuse === 'number' ||
    typeof raw.propaganda_troll === 'number' ||
    typeof raw.ai_slop === 'number'
  ) {
    return {
      probs: {
        ai_slop: clampProb(raw.ai_slop),
        direct_abuse: clampProb(raw.direct_abuse),
        normal_or_irony: clampProb(raw.normal_or_irony),
        propaganda_troll: clampProb(raw.propaganda_troll),
      },
      hasExplicitProbs: true,
    };
  }

  const choice = raw.choice as DecisionClassKey | undefined;
  const conf = clampProb(raw.confidence ?? 0.85);
  if (
    choice === 'ai_slop' ||
    choice === 'direct_abuse' ||
    choice === 'normal_or_irony' ||
    choice === 'propaganda_troll'
  ) {
    empty[choice] = conf;
    if (choice !== 'normal_or_irony') {
      empty.normal_or_irony = Math.max(0, 1 - conf);
    }
  }

  return { probs: empty, hasExplicitProbs: false };
}

export function evaluateChoiceForTweet(
  tweetId: string,
  rawAnswer: RawChoiceAnswer | undefined,
  settings: ShieldSettings,
): FilterDecision {
  const now = Date.now();
  const enabledCats = getEnabledAiCategories(settings);

  if (enabledCats.length === 0 || !rawAnswer) {
    return {
      tweetId,
      blocked: false,
      category: 'normal_or_irony',
      reasonLabel: enabledCats.length === 0 ? 'AI 过滤类别均已关闭' : 'AI 未返回分类(已放行)',
      confidence: 0,
      source: 'ai',
      evaluatedAt: now,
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
  const effectiveViolationScore = allThreeEnabled
    ? Math.max(enabledViolationSum, nonNormalProb)
    : enabledViolationSum;

  const rawConfidence = clampProb(rawAnswer.confidence ?? 0);

  let winningCat: AiViolationCategory | null = null;
  let winningProb = -1;

  for (const cat of enabledCats) {
    const p = probs[cat] ?? 0;
    const catThreshold = getEffectiveCategoryThreshold(baseThreshold, cat, settings);

    const hitByProbabilities =
      hasExplicitProbs &&
      effectiveViolationScore >= catThreshold &&
      p >= catThreshold * 0.75;
    const hitByDirectChoice =
      rawAnswer.choice === cat &&
      rawConfidence >= catThreshold &&
      (!hasExplicitProbs || p >= catThreshold * 0.75);

    if ((hitByProbabilities || hitByDirectChoice) && p > winningProb) {
      winningProb = p;
      winningCat = cat;
    }
  }

  if (winningCat) {
    const finalConfidence = Number(
      (hasExplicitProbs ? probs[winningCat] : rawConfidence).toFixed(4),
    );
    return {
      tweetId,
      blocked: true,
      category: winningCat as ViolationCategory,
      reasonLabel: VIOLATION_REASON_LABELS[winningCat],
      confidence: finalConfidence,
      source: 'ai',
      evaluatedAt: now,
    };
  }

  const fallbackConf = clampProb(
    rawAnswer.confidence ?? probs[enabledCats[0]] ?? 0,
  );
  return {
    tweetId,
    blocked: false,
    category: 'normal_or_irony',
    reasonLabel: '正常讨论/反讽豁免',
    confidence: Number(
      (hasExplicitProbs
        ? probs.normal_or_irony
        : rawAnswer.choice === 'normal_or_irony'
          ? fallbackConf
          : Math.max(0, 1 - fallbackConf)
      ).toFixed(4),
    ),
    source: 'ai',
    evaluatedAt: now,
  };
}

function makeFailOpenDecision(tweetId: string, reasonLabel: string): FilterDecision {
  return {
    tweetId,
    blocked: false,
    category: 'normal_or_irony',
    reasonLabel,
    confidence: 0,
    source: 'ai',
    evaluatedAt: Date.now(),
  };
}

function parseJsonObjectLenient(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sub = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (sub && typeof sub === 'object') {
          return sub as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function runGeminiDecisionsBatch(
  items: QueuedEvaluationItem[],
  apiKey: string,
): Promise<Map<string, FilterDecision>> {
  const memory = buildBatchPreferenceMemory(items);
  const input = buildBatchInputPayload(items, memory);
  const { questions, keyToItem } = buildChoiceQuestions(items, memory);

  const response = await httpPostJson<DecisionsApiResponse>(
    GEMINI_DECISIONS_ENDPOINT,
    {
      model: GEMINI_DECISION_MODEL,
      input,
      questions,
    },
    {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    18_000,
  );

  const answers = response?.answers ?? {};
  const results = new Map<string, FilterDecision>();

  for (const [qKey, item] of keyToItem.entries()) {
    const rawAns = answers[qKey];
    results.set(
      item.tweet.tweetId,
      evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings),
    );
  }

  return results;
}

async function runJevDecisionsBatch(
  items: QueuedEvaluationItem[],
  apiKey: string,
): Promise<Map<string, FilterDecision>> {
  const memory = buildBatchPreferenceMemory(items);
  const input = buildBatchInputPayload(items, memory);
  const { questions, keyToItem } = buildChoiceQuestions(items, memory);

  const response = await httpPostJson<DecisionsApiResponse>(
    JEV_ENDPOINT,
    {
      input,
      questions,
    },
    {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    18_000,
  );

  const answersContainer =
    response?.answers && typeof response.answers === 'object'
      ? response.answers
      : (response as Record<string, RawChoiceAnswer>);

  const results = new Map<string, FilterDecision>();
  for (const [qKey, item] of keyToItem.entries()) {
    const rawAns = answersContainer?.[qKey];
    results.set(
      item.tweet.tweetId,
      evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings),
    );
  }

  return results;
}

async function runOpenRouterBatch(
  items: QueuedEvaluationItem[],
  apiKey: string,
  filterModel: string,
): Promise<Map<string, FilterDecision>> {
  const memory = buildBatchPreferenceMemory(items);
  const input = buildBatchInputPayload(items, memory);
  const { keyToItem } = buildChoiceQuestions(items, memory);
  const expectedKeys = Array.from(keyToItem.keys());

  const systemLines = [
    'You are a high-precision semantic comment moderator for X (Twitter).',
    'Classify each candidate comment into EXACTLY ONE category: "normal_or_irony", "direct_abuse", "propaganda_troll", or "ai_slop".',
    'CRITICAL RULE: Distinguish irony, sarcasm, counter-mockery, or quoting toxic/propaganda speech to criticize it (反讽/高级黑/引用批评) — those MUST be classified as "normal_or_irony", NOT blocked.',
    'Category definitions:',
    `- ai_slop: ${CHOICE_CRITERIA.ai_slop}`,
    `- direct_abuse: ${CHOICE_CRITERIA.direct_abuse}`,
    `- normal_or_irony: ${CHOICE_CRITERIA.normal_or_irony}`,
    `- propaganda_troll: ${CHOICE_CRITERIA.propaganda_troll}`,
  ];
  if (memory.distilledRules) {
    systemLines.push(
      'USER PERSONAL POLICY RULES (highest priority for this user):',
      memory.distilledRules,
    );
  }
  if (memory.fewShotExamples.length > 0) {
    systemLines.push(
      'Follow the user-corrected examples inside input.userPreferenceMemory.userCorrectedExamples carefully, especially ALLOW examples to avoid false positives.',
    );
  }
  systemLines.push(
    `Return strict JSON with structure: { "answers": { "<questionKey>": { "choice": "<category>", "confidence": 0.0-1.0, "probabilities": { "ai_slop": 0.0, "direct_abuse": 0.0, "normal_or_irony": 0.0, "propaganda_troll": 0.0 } } } } for keys: ${expectedKeys.join(', ')}.`,
  );
  const systemPrompt = systemLines.join('\n');

  const response = await httpPostJson<OpenRouterChatResponse>(
    OPENROUTER_CHAT_ENDPOINT,
    {
      model: filterModel || DEFAULT_OPENROUTER_FILTER_MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input },
      ],
    },
    {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://x.com',
      'X-Title': 'X Comment Shield',
    },
    22_000,
  );

  const content = response?.choices?.[0]?.message?.content ?? '';
  const parsed = parseJsonObjectLenient(content) ?? {};
  const answersObj =
    (parsed.answers && typeof parsed.answers === 'object'
      ? (parsed.answers as Record<string, RawChoiceAnswer>)
      : null) ??
    (parsed.results && typeof parsed.results === 'object'
      ? (parsed.results as Record<string, RawChoiceAnswer>)
      : (parsed as Record<string, RawChoiceAnswer>));

  const results = new Map<string, FilterDecision>();
  for (const [qKey, item] of keyToItem.entries()) {
    const rawAns = answersObj?.[qKey] ?? answersObj?.[item.tweet.tweetId];
    results.set(
      item.tweet.tweetId,
      evaluateChoiceForTweet(item.tweet.tweetId, rawAns, item.settings),
    );
  }

  return results;
}

function popNextProviderBatch(): QueuedEvaluationItem[] {
  if (pendingQueue.length === 0) return [];
  const targetProvider: AiProvider = pendingQueue[0].settings.provider;
  const batch: QueuedEvaluationItem[] = [];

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

async function executeBatch(batch: QueuedEvaluationItem[]): Promise<void> {
  if (batch.length === 0) return;
  const sampleSettings = batch[0].settings;
  const provider = sampleSettings.provider;
  const apiKey = getActiveApiKey(sampleSettings);

  if (!apiKey) {
    for (const item of batch) {
      item.resolve(makeFailOpenDecision(item.tweet.tweetId, '未配置 API Key'));
    }
    return;
  }

  try {
    let resultMap: Map<string, FilterDecision>;
    if (provider === 'jev') {
      resultMap = await runJevDecisionsBatch(batch, apiKey);
    } else if (provider === 'openrouter') {
      resultMap = await runOpenRouterBatch(
        batch,
        apiKey,
        (sampleSettings.openrouterFilterModel || '').trim() ||
          DEFAULT_OPENROUTER_FILTER_MODEL,
      );
    } else {
      resultMap = await runGeminiDecisionsBatch(batch, apiKey);
    }

    for (const item of batch) {
      const decision =
        resultMap.get(item.tweet.tweetId) ??
        makeFailOpenDecision(item.tweet.tweetId, 'AI 未返回结果(已放行)');
      item.resolve(decision);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[X-Shield] AI 批量语义评估失败 (${provider})，已自动放行:`, msg);
    for (const item of batch) {
      item.resolve(makeFailOpenDecision(item.tweet.tweetId, 'AI 网络异常(已放行)'));
    }
  }
}

function flushQueue(): void {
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

export function enqueueAiEvaluation(
  tweet: CapturedTweet,
  context: TweetContext,
  settings: ShieldSettings,
): Promise<FilterDecision> {
  if (!settings.enabled) {
    return Promise.resolve(makeFailOpenDecision(tweet.tweetId, '插件已暂停'));
  }

  const enabledCats = getEnabledAiCategories(settings);
  if (enabledCats.length === 0) {
    return Promise.resolve(
      makeFailOpenDecision(tweet.tweetId, 'AI 过滤类别均已关闭'),
    );
  }

  const apiKey = getActiveApiKey(settings);
  if (!apiKey) {
    return Promise.resolve(makeFailOpenDecision(tweet.tweetId, '未配置 API Key'));
  }

  const existing = inFlightByTweetId.get(tweet.tweetId);
  if (existing) {
    return existing;
  }

  const promise = new Promise<FilterDecision>((resolve) => {
    pendingQueue.push({
      tweet,
      context,
      settings,
      resolve,
    });

    if (
      pendingQueue.length >= MAX_BATCH_SIZE &&
      activeBatchCount < MAX_CONCURRENT_BATCHES
    ) {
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

export async function testAiConnection(
  settings: ShieldSettings,
): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const start = Date.now();
  const provider = settings.provider;
  const apiKey = getActiveApiKey(settings);

  if (!apiKey) {
    const label =
      provider === 'jev'
        ? 'TypeSafe Jev'
        : provider === 'openrouter'
          ? 'OpenRouter'
          : 'Google Gemini';
    return {
      ok: false,
      latencyMs: 0,
      message: tr(`请先填写 ${label} API Key`, `Enter your ${label} API key first`),
    };
  }

  try {
    if (provider === 'jev') {
      await httpPostJson<DecisionsApiResponse>(
        JEV_ENDPOINT,
        {
          input: 'Ping test comment: 感谢分享有价值的技术内容！',
          questions: {
            c_ping: {
              type: 'choice',
              instructions: 'Classify this test comment.',
              criteria: { ...CHOICE_CRITERIA },
            },
          },
        },
        {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        12_000,
      );
      const latencyMs = Math.max(1, Date.now() - start);
      return {
        ok: true,
        latencyMs,
        message: tr(`TypeSafe Jev 连接成功 · ${latencyMs}ms`, `TypeSafe Jev connected · ${latencyMs}ms`),
      };
    }

    if (provider === 'openrouter') {
      const model =
        (settings.openrouterFilterModel || '').trim() ||
        DEFAULT_OPENROUTER_FILTER_MODEL;
      await httpPostJson<OpenRouterChatResponse>(
        OPENROUTER_CHAT_ENDPOINT,
        {
          model,
          max_tokens: 16,
          temperature: 0,
          messages: [{ role: 'user', content: 'Reply with JSON: {"ok":true}' }],
        },
        {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://x.com',
          'X-Title': 'X Comment Shield',
        },
        12_000,
      );
      const latencyMs = Math.max(1, Date.now() - start);
      return {
        ok: true,
        latencyMs,
        message: tr(`OpenRouter (${model}) 连接成功 · ${latencyMs}ms`, `OpenRouter (${model}) connected · ${latencyMs}ms`),
      };
    }

    const resp = await httpPostJson<DecisionsApiResponse>(
      GEMINI_DECISIONS_ENDPOINT,
      {
        model: GEMINI_DECISION_MODEL,
        input: 'Ping test comment: 感谢博主分享，学到了！',
        questions: {
          c_ping: {
            type: 'choice',
            instructions: 'Classify this test comment.',
            criteria: { ...CHOICE_CRITERIA },
          },
        },
      },
      {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      12_000,
    );

    if (!resp || typeof resp !== 'object') {
      throw new Error(tr('响应格式异常', 'Unexpected response format'));
    }

    const latencyMs = Math.max(1, Date.now() - start);
    return {
      ok: true,
      latencyMs,
      message: tr(`Gemini Decision 1 连接成功 · ${latencyMs}ms`, `Gemini Decision 1 connected · ${latencyMs}ms`),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - start);
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      latencyMs,
      message: tr(`连接失败: ${errMsg}`, `Connection failed: ${errMsg}`),
    };
  }
}
