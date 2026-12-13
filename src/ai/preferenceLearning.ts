import {
  addRlFeedbackEntry,
  getSettings,
  recordViolationAndMaybeBlacklist,
  revertStrikeOnFalsePositive,
  saveSettings,
  setCachedDecision,
} from '../storage/db';
import type {
  AiViolationCategory,
  CapturedTweet,
  FilterDecision,
  RlCategoryOffsets,
  RlFeedbackEntry,
  ShieldSettings,
  TweetContext,
} from '../types';
import { httpPostJson } from './http';
import { getUiLanguage, tr } from '../i18n';

export const RL_FP_THRESHOLD_STEP = 0.03;
export const RL_FN_THRESHOLD_STEP = -0.025;
export const MIN_CATEGORY_OFFSET = -0.18;
export const MAX_CATEGORY_OFFSET = 0.22;
export const MIN_EFFECTIVE_THRESHOLD = 0.35;
export const MAX_EFFECTIVE_THRESHOLD = 0.93;

const GEMINI_INTERACTIONS_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_DISTILL_MODEL = 'gemini-4-hydrogen';
const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20';
const OPENROUTER_CHAT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_OPENROUTER_DISTILL_MODEL = 'google/gemini-3.5-flash-lite';

const CATEGORY_REASON_LABELS: Record<AiViolationCategory, string> = {
  direct_abuse: '直球辱骂/人身攻击',
  propaganda_troll: '疑似网评员/极端话术',
  ai_slop: '疑似 AI 生成废话',
};

const IRONY_CUE_REGEX =
  /(?:反讽|高级黑|狗头|乐了|绷不住|笑死|幽默|纯路人|一眼丁真|赢麻了|遥遥领先|太对了哥|\/s\b)/i;

const QUOTE_CUE_REGEX = /[“”「」『』"]/;

export function isAiViolationCategory(cat: unknown): cat is AiViolationCategory {
  return cat === 'direct_abuse' || cat === 'propaganda_troll' || cat === 'ai_slop';
}

export function clampCategoryOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.min(MAX_CATEGORY_OFFSET, Math.max(MIN_CATEGORY_OFFSET, value)).toFixed(4));
}

export function getEffectiveCategoryThreshold(
  baseThreshold: number,
  category: AiViolationCategory,
  settings: ShieldSettings,
): number {
  if (!settings.rlEnabled || !settings.rlAutoThreshold) {
    return baseThreshold;
  }
  const rawOffset = settings.rlCategoryOffsets?.[category] ?? 0;
  const offset = clampCategoryOffset(rawOffset);
  const adjusted = baseThreshold + offset;
  return Number(
    Math.min(MAX_EFFECTIVE_THRESHOLD, Math.max(MIN_EFFECTIVE_THRESHOLD, adjusted)).toFixed(4),
  );
}

/**
 * Extracts normalized similarity tokens from text for local zero-latency few-shot retrieval:
 * - ASCII words (>= 2 chars)
 * - CJK character bigrams (and single CJK chars for short fragments)
 * - Structural tone markers (__quote__, __irony_cue__, __question__)
 */
export function extractSimilarityTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const raw = (text || '').trim();
  if (!raw) return tokens;

  if (QUOTE_CUE_REGEX.test(raw)) {
    tokens.add('__quote__');
  }
  if (IRONY_CUE_REGEX.test(raw)) {
    tokens.add('__irony_cue__');
  }
  if (/[?？]/.test(raw)) {
    tokens.add('__question__');
  }

  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[a-zA-Z0-9_]{1,30}/g, ' ')
    .toLowerCase();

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

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const tok of a) {
    if (b.has(tok)) overlap += 1;
  }
  return (2 * overlap) / (a.size + b.size);
}

/**
 * Retrieves up to `maxTotal` most relevant user-corrected examples for a batch,
 * prioritizing anti-false-positive `'allow'` examples (up to 5 allow + up to 3 block).
 */
export function selectRelevantFeedbackForBatch(
  items: Array<{ tweet: CapturedTweet; context: TweetContext }>,
  entries: RlFeedbackEntry[],
  maxTotal = 8,
): RlFeedbackEntry[] {
  if (!entries || entries.length === 0 || !items || items.length === 0 || maxTotal <= 0) {
    return [];
  }

  const queryTokenSets = items.map(({ tweet, context }) =>
    extractSimilarityTokens(
      `${tweet.text} ${tweet.quotedText || ''} ${context.rootTweetText || ''} ${context.parentTweetText || ''}`,
    ),
  );

  const now = Date.now();
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  const scored = entries.map((entry) => {
    const entryTokens = extractSimilarityTokens(
      `${entry.tweetText} ${entry.contextText || ''}`,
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

  const allowCap = Math.min(5, Math.ceil((maxTotal * 5) / 8));
  const blockCap = Math.max(1, maxTotal - allowCap);

  const pickedAllow: RlFeedbackEntry[] = [];
  const pickedBlock: RlFeedbackEntry[] = [];
  const remainder: RlFeedbackEntry[] = [];

  for (const { entry } of scored) {
    if (entry.verdict === 'allow') {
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

function buildContextSummary(tweet: CapturedTweet, context: TweetContext): string | undefined {
  const raw = (context.parentTweetText || context.rootTweetText || tweet.quotedText || '').trim();
  return raw ? raw.slice(0, 180) : undefined;
}

export async function recordFalsePositiveFeedback(
  tweet: CapturedTweet,
  context: TweetContext,
  decision: FilterDecision,
): Promise<{ offsetDelta: number; unblacklisted: boolean; nextOffsets: RlCategoryOffsets }> {
  const settings = getSettings();
  const contextText = buildContextSummary(tweet, context);

  await addRlFeedbackEntry({
    id: `fp_${tweet.tweetId}`,
    tweetText: tweet.text,
    ...(contextText ? { contextText } : {}),
    ...(tweet.author.screenName
      ? { authorHandle: `@${tweet.author.screenName.replace(/^@+/, '')}` }
      : {}),
    verdict: 'allow',
    originalCategory: decision.category,
    targetCategory: 'normal_or_irony',
    createdAt: Date.now(),
  });

  let offsetDelta = 0;
  let nextOffsets: RlCategoryOffsets = { ...settings.rlCategoryOffsets };

  if (
    settings.rlEnabled &&
    settings.rlAutoThreshold &&
    isAiViolationCategory(decision.category)
  ) {
    const prev = nextOffsets[decision.category] ?? 0;
    const updated = clampCategoryOffset(prev + RL_FP_THRESHOLD_STEP);
    offsetDelta = Number((updated - prev).toFixed(4));
    nextOffsets = {
      ...nextOffsets,
      [decision.category]: updated,
    };
    await saveSettings({ rlCategoryOffsets: nextOffsets });
  }

  const unblacklisted = await revertStrikeOnFalsePositive(tweet.author);

  await setCachedDecision({
    tweetId: tweet.tweetId,
    blocked: false,
    category: 'normal_or_irony',
    reasonLabel: '已纠错放行',
    confidence: 1,
    source: 'user_feedback',
    evaluatedAt: Date.now(),
  });

  return { offsetDelta, unblacklisted, nextOffsets };
}

export async function recordFalseNegativeFeedback(
  tweet: CapturedTweet,
  context: TweetContext,
  targetCategory: AiViolationCategory,
): Promise<{
  decision: FilterDecision;
  autoBlacklisted: boolean;
  offsetDelta: number;
  nextOffsets: RlCategoryOffsets;
}> {
  const settings = getSettings();
  const contextText = buildContextSummary(tweet, context);
  const reasonLabel = `${CATEGORY_REASON_LABELS[targetCategory]} (人工标注)`;

  await addRlFeedbackEntry({
    id: `fn_${tweet.tweetId}`,
    tweetText: tweet.text,
    ...(contextText ? { contextText } : {}),
    ...(tweet.author.screenName
      ? { authorHandle: `@${tweet.author.screenName.replace(/^@+/, '')}` }
      : {}),
    verdict: 'block',
    targetCategory,
    createdAt: Date.now(),
  });

  let offsetDelta = 0;
  let nextOffsets: RlCategoryOffsets = { ...settings.rlCategoryOffsets };

  if (settings.rlEnabled && settings.rlAutoThreshold) {
    const prev = nextOffsets[targetCategory] ?? 0;
    const updated = clampCategoryOffset(prev + RL_FN_THRESHOLD_STEP);
    offsetDelta = Number((updated - prev).toFixed(4));
    nextOffsets = {
      ...nextOffsets,
      [targetCategory]: updated,
    };
    await saveSettings({ rlCategoryOffsets: nextOffsets });
  }

  const decision: FilterDecision = {
    tweetId: tweet.tweetId,
    blocked: true,
    category: targetCategory,
    reasonLabel,
    confidence: 1,
    source: 'user_feedback',
    evaluatedAt: Date.now(),
  };

  await setCachedDecision(decision);
  const autoBlacklisted = await recordViolationAndMaybeBlacklist(tweet.author, reasonLabel, 0.95);

  return { decision, autoBlacklisted, offsetDelta, nextOffsets };
}

interface InteractionsResponseShape {
  output_text?: string;
  outputs?: Array<{ type?: string; text?: string }>;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
}

interface OpenRouterChatResponseShape {
  choices?: Array<{
    message?: { content?: string | null };
  }>;
}

function extractInteractionPlainText(resp: InteractionsResponseShape): string {
  if (typeof resp.output_text === 'string' && resp.output_text.trim()) {
    return resp.output_text.trim();
  }
  if (Array.isArray(resp.outputs)) {
    for (let i = resp.outputs.length - 1; i >= 0; i--) {
      const text = resp.outputs[i]?.text;
      if (typeof text === 'string' && text.trim()) {
        return text.trim();
      }
    }
  }
  if (Array.isArray(resp.steps)) {
    for (let i = resp.steps.length - 1; i >= 0; i--) {
      const step = resp.steps[i];
      if (Array.isArray(step?.content)) {
        for (let j = step.content.length - 1; j >= 0; j--) {
          const text = step.content[j]?.text;
          if (typeof text === 'string' && text.trim()) {
            return text.trim();
          }
        }
      }
    }
  }
  const candText = resp.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof candText === 'string' ? candText.trim() : '';
}

function normalizeDistilledRules(raw: string): string {
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith('-') || line.startsWith('•') ? `- ${line.replace(/^[-•]\s*/, '')}` : `- ${line.replace(/^\d+[.)]\s*/, '')}`))
    .slice(0, 6);

  const joined = lines.join('\n');
  return joined.length > 420 ? `${joined.slice(0, 417)}...` : joined;
}

function synthesizeLocalFallbackRules(entries: RlFeedbackEntry[]): string {
  const allows = entries.filter((e) => e.verdict === 'allow');
  const blocks = entries.filter((e) => e.verdict === 'block');
  const lines: string[] = [];

  if (allows.length > 0) {
    const sampleQuotes = allows
      .slice(0, 3)
      .map((e) => `「${e.tweetText.slice(0, 22)}${e.tweetText.length > 22 ? '…' : ''}」`)
      .join(tr('、', ', '));
    lines.push(
      tr(
        `- 【降低误拦优先】用户已标记 ${allows.length} 条误拦放行样本（如 ${sampleQuotes}）。遇到类似反讽、玩梗、引用批驳或正常吐槽，请判定为 normal_or_irony。`,
        `- [Minimize false positives] User marked ${allows.length} false-positive allow examples (${sampleQuotes}). Classify similar irony, memes, critical quotes, or casual remarks as normal_or_irony.`,
      ),
    );
  }

  const fpByCat = new Map<string, number>();
  for (const e of allows) {
    if (isAiViolationCategory(e.originalCategory)) {
      fpByCat.set(e.originalCategory, (fpByCat.get(e.originalCategory) ?? 0) + 1);
    }
  }
  const catEnMap: Record<AiViolationCategory, string> = {
    direct_abuse: 'Direct abuse / personal attack',
    propaganda_troll: 'Paid troll / extremist talking points',
    ai_slop: 'AI-generated slop',
  };
  for (const [cat, count] of fpByCat.entries()) {
    const label = CATEGORY_REASON_LABELS[cat as AiViolationCategory];
    const enLabel = catEnMap[cat as AiViolationCategory];
    lines.push(
      tr(
        `- 谨慎判定「${label}」（已有 ${count} 次误伤反馈），语境存疑时一律放行。`,
        `- Be conservative before flagging "${enLabel}" (${count} false-positive corrections); allow when context is ambiguous.`,
      ),
    );
  }

  if (blocks.length > 0) {
    const sampleBlocks = blocks
      .slice(0, 3)
      .map((e) => `「${e.tweetText.slice(0, 22)}${e.tweetText.length > 22 ? '…' : ''}」`)
      .join(tr('、', ', '));
    lines.push(
      tr(
        `- 【补足漏拦召回】用户已标注 ${blocks.length} 条应拦未拦样本（如 ${sampleBlocks}）。再次识别到同类表达或话术特征时应予以拦截。`,
        `- [Recall on missed posts] User flagged ${blocks.length} missed replies (${sampleBlocks}); block posts sharing those patterns.`,
      ),
    );
  }

  return normalizeDistilledRules(lines.join('\n'));
}

export async function distillPersonalPolicyRules(
  entries: RlFeedbackEntry[],
  settings: ShieldSettings,
): Promise<string> {
  if (!entries || entries.length === 0) {
    throw new Error(
      tr(
        '请先通过「纠错放行」或「补拦」收集至少 1 条反馈样本',
        'Collect at least 1 feedback sample via "False positive" or "Flag" first',
      ),
    );
  }

  const recent = [...entries]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 30)
    .map((e, idx) => ({
      idx: idx + 1,
      userDecision: e.verdict === 'allow' ? 'SHOULD_ALLOW (误判放行)' : `SHOULD_BLOCK:${e.targetCategory} (漏判拦截)`,
      originalAiCategory: e.originalCategory ?? null,
      text: e.tweetText,
      context: e.contextText ?? null,
    }));

  const isEn = getUiLanguage() === 'en';
  const prompt = isEn
    ? [
        'You are a preference policy distiller for X Comment Shield.',
        'Summarize the user corrections below (SHOULD_ALLOW = false positive on normal discussion/irony/memes; SHOULD_BLOCK = missed violation) into 3-6 concise bullet rules in English to guide future AI moderation (prioritize preventing false positives).',
        'Requirements:',
        '1. Output ONLY plain bullet lines starting with "- " (no titles or code fences).',
        '2. Stay under 400 characters.',
        '3. Clearly capture tolerance boundaries (irony, critical quoting, jokes) and block criteria.',
        '',
        JSON.stringify(recent, null, 2),
      ].join('\n')
    : [
        '你是 X (Twitter) 评论净化助手的偏好强化学习策略提炼器。',
        '请根据以下用户的纠错教学样本（SHOULD_ALLOW 表示此前误伤了用户不想屏蔽的正常讨论/反讽/玩梗；SHOULD_BLOCK 表示漏判），总结出 3～6 条简明扼要的中文「个人专属判别边界准则」，用于指导后续 AI 审核分类模型（重点防止误伤）。',
        '要求：',
        '1. 只输出 `- ` 开头的纯文本列表项，不要输出标题、解释或 Markdown 代码块；',
        '2. 总字数严格控制在 400 字以内；',
        '3. 准确描述用户的容忍边界（例如反讽、引用批评、吐槽、梗句）与禁止边界。',
        '',
        JSON.stringify(recent, null, 2),
      ].join('\n');

  let distilledText = '';

  if (settings.provider === 'gemini' && settings.geminiApiKey?.trim()) {
    const resp = await httpPostJson<InteractionsResponseShape>(
      GEMINI_INTERACTIONS_ENDPOINT,
      {
        model: GEMINI_DISTILL_MODEL,
        store: false,
        generation_config: {
          thinking_level: 'low',
        },
        input: [
          {
            type: 'text',
            text: prompt,
          },
        ],
      },
      {
        'x-goog-api-key': settings.geminiApiKey.trim(),
        'Content-Type': 'application/json',
        'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
      },
      30_000,
    );
    distilledText = extractInteractionPlainText(resp);
  } else if (settings.provider === 'openrouter' && settings.openrouterApiKey?.trim()) {
    const model =
      (settings.openrouterFilterModel || '').trim() || DEFAULT_OPENROUTER_DISTILL_MODEL;
    const resp = await httpPostJson<OpenRouterChatResponseShape>(
      OPENROUTER_CHAT_ENDPOINT,
      {
        model,
        temperature: 0.1,
        max_tokens: 512,
        messages: [{ role: 'user', content: prompt }],
      },
      {
        Authorization: `Bearer ${settings.openrouterApiKey.trim()}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://x.com',
        'X-Title': 'X Comment Shield',
      },
      25_000,
    );
    distilledText = (resp?.choices?.[0]?.message?.content || '').trim();
  } else {
    distilledText = synthesizeLocalFallbackRules(entries);
  }

  const normalized = normalizeDistilledRules(distilledText) || synthesizeLocalFallbackRules(entries);
  await saveSettings({
    rlDistilledRules: normalized,
    rlLastDistilledAt: Date.now(),
  });
  return normalized;
}
