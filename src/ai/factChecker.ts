import type {
  CapturedTweet,
  FactCheckCitation,
  FactCheckImageQuality,
  FactCheckResult,
  FactCheckThinkingLevel,
  FactCheckVerdict,
  ShieldSettings,
  TweetContext,
} from '../types';
import { httpGetBase64Image, httpPostJson } from './http';
import { tr } from '../i18n';

const GEMINI_INTERACTIONS_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_FACT_MODEL = 'gemini-4-hydrogen';
const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20';

const OPENROUTER_CHAT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_OPENROUTER_FACT_MODEL = 'google/gemini-4-hydrogen:online';

const MAX_ATTACHED_IMAGES = 2;
const MAX_CITATIONS = 4;
export const FACT_CHECK_TIMEOUT_MS = 90_000;
const FAST_RETRYABLE_MAX_ELAPSED_MS = 25_000;

interface ResolvedFactCheckConfig {
  thinkingLevel: FactCheckThinkingLevel;
  timeoutMs: number;
  includeImages: boolean;
  imageTimeoutMs: number;
  imageQuality: FactCheckImageQuality;
  autoRetry: boolean;
}

function resolveFactCheckConfig(settings: ShieldSettings): ResolvedFactCheckConfig {
  const thinkingLevel: FactCheckThinkingLevel =
    settings.factCheckThinkingLevel === 'low' ||
    settings.factCheckThinkingLevel === 'medium' ||
    settings.factCheckThinkingLevel === 'high' ||
    settings.factCheckThinkingLevel === 'xhigh'
      ? settings.factCheckThinkingLevel
      : 'low';

  const rawTimeoutSec = Number(settings.factCheckTimeoutSec);
  const timeoutSec =
    Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
      ? Math.min(300, Math.max(15, Math.round(rawTimeoutSec)))
      : 90;

  const rawImgTimeoutSec = Number(settings.factCheckImageTimeoutSec);
  const imageTimeoutSec =
    Number.isFinite(rawImgTimeoutSec) && rawImgTimeoutSec > 0
      ? Math.min(60, Math.max(3, Math.round(rawImgTimeoutSec)))
      : 8;

  const imageQuality: FactCheckImageQuality =
    settings.factCheckImageQuality === 'low' ||
    settings.factCheckImageQuality === 'medium' ||
    settings.factCheckImageQuality === 'high'
      ? settings.factCheckImageQuality
      : 'medium';

  return {
    thinkingLevel,
    timeoutMs: timeoutSec * 1000,
    includeImages: settings.factCheckIncludeImages !== false,
    imageTimeoutMs: imageTimeoutSec * 1000,
    imageQuality,
    autoRetry: settings.factCheckAutoRetry !== false,
  };
}

export function optimizeMediaUrlForFactCheck(
  rawUrl: string,
  quality: FactCheckImageQuality = 'medium',
): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return trimmed;

  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== 'pbs.twimg.com' || !parsed.pathname.startsWith('/media/')) {
      return trimmed;
    }

    if (quality === 'medium') {
      let changed = false;

      if (/:(orig|large)$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/:(orig|large)$/i, ':medium');
        changed = true;
      }

      const nameParam = parsed.searchParams.get('name');
      if (nameParam && /^(orig|large|4096x4096)$/i.test(nameParam.trim())) {
        parsed.searchParams.set('name', 'medium');
        changed = true;
      }

      return changed ? parsed.toString() : trimmed;
    }

    const targetSize = quality === 'low' ? 'small' : 'large';
    if (/:(orig|large|medium|small)$/i.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/:(orig|large|medium|small)$/i, `:${targetSize}`);
      if (parsed.searchParams.has('name')) {
        parsed.searchParams.set('name', targetSize);
      }
      return parsed.toString();
    }

    parsed.searchParams.set('name', targetSize);
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function formatFactCheckErrorMessage(err: unknown): string {
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const trimmed = rawMessage.trim();
  if (!trimmed) {
    return tr('联网事实核查失败，请检查左侧栏「🛡️ 净化设置」中的 API Key 配置。', 'Fact check failed. Check the API key in the sidebar "🛡️ Shield Settings".');
  }

  const timeoutMatch = /Request timed out after (\d+)ms/i.exec(trimmed);
  if (timeoutMatch) {
    const seconds = Math.max(1, Math.round(Number(timeoutMatch[1]) / 1000));
    return tr(`联网核查请求超时（已等待 ${seconds} 秒）：可能是当前网络/代理连接较慢，或该推文涉及多轮跨语种检索。请点击右上角「🔄 重新核查」重试。`, `Fact check timed out after ${seconds}s: the network/proxy may be slow, or this post needs several rounds of cross-language search. Click "🔄 Re-check" at the top right to try again.`);
  }

  if (/Network error while requesting|Failed to fetch|NetworkError/i.test(trimmed)) {
    return tr('网络连接中断：无法连接至 AI 核查接口，请检查网络或代理设置后点击「🔄 重新核查」重试。', 'Connection lost: could not reach the AI fact-check service. Check your network or proxy, then click "🔄 Re-check".');
  }

  if (/^HTTP 429\b/i.test(trimmed)) {
    return tr(`API 调用频率或额度已达上限（${trimmed}），请稍后再试。`, `API rate limit or quota reached (${trimmed}). Please try again later.`);
  }

  if (/^HTTP (?:500|502|503|504)\b/i.test(trimmed)) {
    return tr(`AI 核查服务暂时繁忙（${trimmed}），请稍后点击「🔄 重新核查」重试。`, `The AI fact-check service is busy (${trimmed}). Click "🔄 Re-check" in a moment.`);
  }

  return trimmed;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isFastRetryableError(err: unknown, elapsedMs: number, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(err) || elapsedMs >= FAST_RETRYABLE_MAX_ELAPSED_MS) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /Network error while requesting|Failed to fetch|NetworkError|HTTP (?:502|503|504)\b/i.test(msg);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const err = new Error('Request aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Request aborted');
      err.name = 'AbortError';
      reject(err);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function executeWithTransientRetry<T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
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

export const VERDICT_LABELS: Record<FactCheckVerdict, string> = {
  accurate: '✅ 基本属实',
  misleading: '⚠️ 夸大或断章取义',
  outdated: '🕒 旧闻新炒 / 旧图新编',
  false: '❌ 查无实据或虚假',
  unverified: '❓ 暂无法核实',
};

interface InteractionAnnotation {
  type?: string;
  url?: string;
  title?: string;
  url_citation?: {
    url?: string;
    title?: string;
  };
}

interface InteractionContentBlock {
  type?: string;
  text?: string;
  annotations?: InteractionAnnotation[];
  url?: string;
  title?: string;
}

interface InteractionSearchResultItem {
  url?: string;
  link?: string;
  title?: string;
}

interface InteractionStep {
  type?: string;
  text?: string;
  content?: InteractionContentBlock[];
  results?: InteractionSearchResultItem[];
}

interface GeminiInteractionsResponse {
  steps?: InteractionStep[];
  output_text?: string;
  annotations?: InteractionAnnotation[];
}

interface OpenRouterFactResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      annotations?: InteractionAnnotation[];
    };
  }>;
}

interface ParsedFactJson {
  verdict?: string;
  summary?: string;
  sources?: Array<{ title?: string; url?: string }>;
}

function normalizeVerdict(raw: unknown): FactCheckVerdict {
  if (typeof raw !== 'string') return 'unverified';
  const v = raw.trim().toLowerCase();
  if (
    v === 'accurate' ||
    v === 'misleading' ||
    v === 'outdated' ||
    v === 'false' ||
    v === 'unverified'
  ) {
    return v;
  }
  return 'unverified';
}

function extractDomainTitle(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname.replace(/^www\./i, '') || urlStr;
  } catch {
    return urlStr;
  }
}

function normalizeHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function deduplicateCitations(candidates: Array<{ title?: string; url?: string }>): FactCheckCitation[] {
  const byUrl = new Map<string, FactCheckCitation>();

  for (const item of candidates) {
    const validUrl = normalizeHttpUrl(item?.url);
    if (!validUrl) continue;

    const cleanTitle = (item?.title || '').trim() || extractDomainTitle(validUrl);
    const existing = byUrl.get(validUrl);
    if (!existing) {
      byUrl.set(validUrl, { title: cleanTitle, url: validUrl });
    } else if (
      existing.title === extractDomainTitle(validUrl) &&
      cleanTitle !== existing.title
    ) {
      byUrl.set(validUrl, { title: cleanTitle, url: validUrl });
    }

    if (byUrl.size >= MAX_CITATIONS) {
      // Keep scanning only to upgrade domain-only titles on already collected top 4 URLs
      continue;
    }
  }

  return Array.from(byUrl.values()).slice(0, MAX_CITATIONS);
}

function buildFactCheckPrompt(
  tweet: CapturedTweet,
  context: TweetContext,
  attachedImageCount: number,
): string {
  const nowIso = new Date().toISOString();
  const handle = tweet.author.screenName
    ? `@${tweet.author.screenName.replace(/^@/, '')}`
    : tweet.author.userId;

  const lines: string[] = [
    'You are an objective, rigorous multimodal fact-checking analyst with live Google Search access.',
    `Current UTC Date/Time: ${nowIso}`,
    `Tweet CreatedAt Timestamp: ${tweet.createdAt || 'unknown'}`,
    `Tweet Author: ${tweet.author.displayName || handle} (${handle})`,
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
      `Attached Images: ${attachedImageCount} image(s) from this tweet are provided inline. Inspect visual details, watermarks, dates, scenes, and reverse-check whether any image comes from an older unrelated event.`,
    );
  }

  lines.push(`Target Tweet Text to Fact-Check:\n"""\n${tweet.text || '(Image-only tweet)'}\n"""`);
  lines.push(
    [
      'Instructions:',
      '1. Cross-check the factual claims in the target tweet text and any attached images using focused Google Search queries (aim for 1-2 targeted searches; avoid redundant search loops once authoritative evidence is found or confirmed absent).',
      '2. Pay special attention to temporal accuracy: compare when the real-world event/photo actually occurred against the Tweet CreatedAt timestamp and Current Date to detect old news/old photos recycled as breaking news (旧闻新炒 / 旧图新编 -> verdict "outdated").',
      '3. Classify into one verdict:',
      '   - "accurate": Core factual claims (and images) match authoritative sources.',
      '   - "misleading": Exaggerated, cherry-picked, missing key context, or distorted framing.',
      '   - "outdated": Old news, archival photo, or past incident presented as a new/current event (旧闻新炒/旧图新编).',
      '   - "false": Fabricated, debunked rumor, doctored/AI-faked image claim, or contradicted by solid evidence.',
      '   - "unverified": Pure personal opinion/emotion with no verifiable factual claim, or insufficient public evidence.',
      '4. Return STRICT JSON ONLY (no markdown fences) matching this exact schema:',
      `{ "verdict": "accurate"|"misleading"|"outdated"|"false"|"unverified", "summary": "2-3 concise sentences in ${tr('Simplified Chinese', 'English')} summarizing the verification facts and timeline", "sources": [{"title": "Source Title", "url": "https://..."}] }`,
    ].join('\n'),
  );

  return lines.join('\n\n');
}

function parseModelFactJson(rawText: string): ParsedFactJson | null {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;

  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const direct = JSON.parse(stripped);
    if (direct && typeof direct === 'object') {
      return direct as ParsedFactJson;
    }
  } catch {
    // Try extracting the outermost JSON object from mixed prose + JSON output
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const extracted = JSON.parse(stripped.slice(start, end + 1));
        if (extracted && typeof extracted === 'object') {
          return extracted as ParsedFactJson;
        }
      } catch {
        return null;
      }
    }
  }

  return null;
}

function collectAnnotationCitations(
  annotations: InteractionAnnotation[] | undefined,
  target: Array<{ title?: string; url?: string }>,
): void {
  if (!Array.isArray(annotations)) return;
  for (const ann of annotations) {
    if (!ann || typeof ann !== 'object') continue;
    const url = ann.url ?? ann.url_citation?.url;
    const title = ann.title ?? ann.url_citation?.title;
    if (ann.type === 'url_citation' || typeof url === 'string') {
      target.push({ title, url });
    }
  }
}

async function runGeminiInteractionsFactCheck(
  tweet: CapturedTweet,
  context: TweetContext,
  apiKey: string,
  config: ResolvedFactCheckConfig,
  signal?: AbortSignal,
): Promise<FactCheckResult> {
  const candidateImageUrls = config.includeImages
    ? (tweet.mediaUrls ?? [])
        .map((u) =>
          optimizeMediaUrlForFactCheck(typeof u === 'string' ? u : '', config.imageQuality),
        )
        .filter(Boolean)
        .slice(0, MAX_ATTACHED_IMAGES)
    : [];

  const fetchedImages = await Promise.all(
    candidateImageUrls.map((url) =>
      httpGetBase64Image(url, config.imageTimeoutMs, signal),
    ),
  );
  const validImages = fetchedImages.filter(
    (img): img is { data: string; mimeType: string } => img !== null,
  );

  const promptText = buildFactCheckPrompt(tweet, context, validImages.length);

  const input: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mime_type: string; resolution: FactCheckImageQuality }
  > = [
    {
      type: 'text',
      text: promptText,
    },
    ...validImages.map((img) => ({
      type: 'image' as const,
      data: img.data,
      mime_type: img.mimeType,
      resolution: config.imageQuality,
    })),
  ];

  const resp = await httpPostJson<GeminiInteractionsResponse>(
    GEMINI_INTERACTIONS_ENDPOINT,
    {
      model: GEMINI_FACT_MODEL,
      store: false,
      tools: [{ type: 'google_search' }],
      generation_config: {
        thinking_level: config.thinkingLevel,
      },
      input,
    },
    {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
      'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
    },
    config.timeoutMs,
    signal,
  );

  const textChunks: string[] = [];
  const annotationCitations: Array<{ title?: string; url?: string }> = [];
  const searchStepCitations: Array<{ title?: string; url?: string }> = [];

  if (Array.isArray(resp?.steps)) {
    for (const step of resp.steps) {
      if (!step || typeof step !== 'object') continue;

      if (step.type === 'model_output') {
        if (Array.isArray(step.content)) {
          for (const block of step.content) {
            if (!block || typeof block !== 'object') continue;
            if (
              (block.type === 'text' || block.type === undefined) &&
              typeof block.text === 'string'
            ) {
              textChunks.push(block.text);
            }
            collectAnnotationCitations(block.annotations, annotationCitations);
          }
        } else if (typeof step.text === 'string') {
          textChunks.push(step.text);
        }
      } else if (
        step.type === 'google_search_result' ||
        Array.isArray(step.results)
      ) {
        if (Array.isArray(step.results)) {
          for (const r of step.results) {
            if (r && typeof r === 'object') {
              searchStepCitations.push({
                title: r.title,
                url: r.url ?? r.link,
              });
            }
          }
        }
        if (Array.isArray(step.content)) {
          for (const c of step.content) {
            if (c && typeof c === 'object' && typeof c.url === 'string') {
              searchStepCitations.push({ title: c.title, url: c.url });
            }
          }
        }
      }
    }
  }

  if (textChunks.length === 0 && typeof resp?.output_text === 'string') {
    textChunks.push(resp.output_text);
  }
  collectAnnotationCitations(resp?.annotations, annotationCitations);

  const combinedText = textChunks.join('\n').trim();
  const parsed = parseModelFactJson(combinedText);

  const verdict: FactCheckVerdict = normalizeVerdict(parsed?.verdict);
  const summary =
    (typeof parsed?.summary === 'string' && parsed.summary.trim()) ||
    combinedText.slice(0, 360) ||
    tr('已完成联网检索，但暂未提取到明确的核查摘要。', 'Search finished, but no clear fact-check summary could be extracted.');

  const jsonSources = Array.isArray(parsed?.sources) ? parsed.sources : [];
  const citations = deduplicateCitations([
    ...annotationCitations,
    ...jsonSources,
    ...searchStepCitations,
  ]);

  return {
    tweetId: tweet.tweetId,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    summary,
    citations,
    checkedAt: Date.now(),
  };
}

async function runOpenRouterFactCheck(
  tweet: CapturedTweet,
  context: TweetContext,
  apiKey: string,
  factModel: string,
  config: ResolvedFactCheckConfig,
  signal?: AbortSignal,
): Promise<FactCheckResult> {
  const candidateImageUrls = config.includeImages
    ? (tweet.mediaUrls ?? [])
        .map((u) =>
          optimizeMediaUrlForFactCheck(typeof u === 'string' ? u : '', config.imageQuality),
        )
        .filter((u) => /^https?:\/\//i.test(u))
        .slice(0, MAX_ATTACHED_IMAGES)
    : [];

  const promptText = buildFactCheckPrompt(
    tweet,
    context,
    candidateImageUrls.length,
  );

  const contentParts: Array<
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } }
  > = [
    { type: 'text', text: promptText },
    ...candidateImageUrls.map((url) => ({
      type: 'image_url' as const,
      image_url: { url },
    })),
  ];

  const resp = await httpPostJson<OpenRouterFactResponse>(
    OPENROUTER_CHAT_ENDPOINT,
    {
      model: factModel || DEFAULT_OPENROUTER_FACT_MODEL,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: contentParts,
        },
      ],
    },
    {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://x.com',
      'X-Title': 'X Comment Shield',
    },
    config.timeoutMs,
    signal,
  );

  const message = resp?.choices?.[0]?.message;
  const rawText = (message?.content || '').trim();
  const parsed = parseModelFactJson(rawText);

  const annotationCitations: Array<{ title?: string; url?: string }> = [];
  collectAnnotationCitations(message?.annotations, annotationCitations);

  const verdict: FactCheckVerdict = normalizeVerdict(parsed?.verdict);
  const summary =
    (typeof parsed?.summary === 'string' && parsed.summary.trim()) ||
    rawText.slice(0, 360) ||
    tr('已完成联网检索，但暂未提取到明确的核查摘要。', 'Search finished, but no clear fact-check summary could be extracted.');

  const jsonSources = Array.isArray(parsed?.sources) ? parsed.sources : [];
  const citations = deduplicateCitations([...annotationCitations, ...jsonSources]);

  return {
    tweetId: tweet.tweetId,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    summary,
    citations,
    checkedAt: Date.now(),
  };
}

export async function runFactCheck(
  tweet: CapturedTweet,
  context: TweetContext,
  settings: ShieldSettings,
  signal?: AbortSignal,
): Promise<FactCheckResult> {
  const geminiKey = (settings.geminiApiKey || '').trim();
  const openrouterKey = (settings.openrouterApiKey || '').trim();
  const openrouterFactModel =
    (settings.openrouterFactModel || '').trim() || DEFAULT_OPENROUTER_FACT_MODEL;
  const config = resolveFactCheckConfig(settings);

  let task: () => Promise<FactCheckResult>;

  if (settings.provider === 'gemini') {
    if (!geminiKey) {
      throw new Error(
        tr('请先在左侧栏「🛡️ 净化设置」中填写 Google Gemini API Key，即可启用 Gemini 4 Hydrogen 联网与识图事实核查。', 'Add a Google Gemini API key in the sidebar "🛡️ Shield Settings" to enable Gemini 4 Hydrogen fact checking with web search and image analysis.'),
      );
    }
    task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
  } else if (settings.provider === 'jev') {
    if (geminiKey) {
      task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
    } else if (openrouterKey) {
      task = () =>
        runOpenRouterFactCheck(
          tweet,
          context,
          openrouterKey,
          openrouterFactModel,
          config,
          signal,
        );
    } else {
      throw new Error(
        tr('TypeSafe Jev 仅用于高速评论过滤；请在「🛡️ 净化设置」中补充填写 Google Gemini API Key 或 OpenRouter API Key 以启用联网事实核查。', 'TypeSafe Jev is only used for fast comment filtering. Add a Google Gemini or OpenRouter API key in "🛡️ Shield Settings" to enable fact checking.'),
      );
    }
  } else if (!openrouterKey) {
    if (geminiKey) {
      task = () => runGeminiInteractionsFactCheck(tweet, context, geminiKey, config, signal);
    } else {
      throw new Error(
        tr('请先在左侧栏「🛡️ 净化设置」中填写 OpenRouter API Key（或 Google Gemini API Key）以启用联网事实核查。', 'Add an OpenRouter API key (or a Google Gemini API key) in the sidebar "🛡️ Shield Settings" to enable fact checking.'),
      );
    }
  } else {
    task = () =>
      runOpenRouterFactCheck(
        tweet,
        context,
        openrouterKey,
        openrouterFactModel,
        config,
        signal,
      );
  }

  try {
    return config.autoRetry
      ? await executeWithTransientRetry(task, signal)
      : await task();
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    throw new Error(formatFactCheckErrorMessage(err));
  }
}
