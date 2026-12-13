import type {
  AiViolationCategory,
  CapturedTweet,
  FactCheckResult,
  FactCheckVerdict,
  FilterDecision,
  ShieldSettings,
} from '../types';
import {
  getCachedFactCheck,
  getSettings,
  incrementStats,
  setCachedFactCheck,
} from '../storage/db';
import { getTweetContext } from '../interceptor/graphql';
import { runFactCheck } from '../ai/factChecker';
import { recordFalseNegativeFeedback } from '../ai/preferenceLearning';
import { applyGlassMask, detectXTheme, showShieldToast } from './glassMask';
import { createIconElement, getIconSvg, type IconName } from './icons';
import { getUiLanguage, tr, trVerdict } from '../i18n';

const FACT_STYLE_ID = 'xshield-factcheck-styles';

/**
 * Keeps the freshest CapturedTweet bound to each live article element,
 * preventing stale closures when X recycles `<article>` nodes or GraphQL enriches mediaUrls.
 */
interface ActiveFactEntry {
  controller: AbortController;
  cleanupUi: () => void;
}

const articleTweetMap = new WeakMap<HTMLElement, CapturedTweet>();
const activeFactEntries = new Map<string, ActiveFactEntry>();

function ensureFactCheckStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(FACT_STYLE_ID)) return;

  const style = document.createElement('style');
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

function findMainActionGroup(article: HTMLElement): HTMLElement | null {
  const groups = article.querySelectorAll<HTMLElement>('div[role="group"]');
  if (groups.length === 0) return null;
  // The tweet's primary action bar (Reply, Repost, Like, Bookmark, Share) is the last role="group"
  return groups[groups.length - 1];
}

function mountCardIntoArticle(article: HTMLElement, card: HTMLElement, actionGroup: HTMLElement | null): void {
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

  const tweetText = article.querySelector<HTMLElement>('[data-testid="tweetText"]');
  if (tweetText && tweetText.parentElement) {
    tweetText.parentElement.insertAdjacentElement('afterend', card);
    if (card.isConnected) return;
  }

  article.appendChild(card);
}

function formatCheckTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function formatLoadingLabel(elapsedSec: number): string {
  const suffix = elapsedSec >= 3 ? ` (${elapsedSec}s)` : '';
  if (elapsedSec >= 25) {
    return tr(`检索链条较长或当前网络较慢，仍在努力核查中...${suffix}`, `Long search chain or slow network, still checking...${suffix}`);
  }
  if (elapsedSec >= 10) {
    return tr(`正在交叉比对多方信源与事件时间线...${suffix}`, `Cross-checking sources and the event timeline...${suffix}`);
  }
  return tr(`正在通过 Google 搜索与多模态图像交叉核查事实...${suffix}`, `Fact-checking with Google Search and image analysis...${suffix}`);
}

function getVerdictIcon(verdict: FactCheckVerdict): IconName {
  if (verdict === 'accurate') return 'check';
  if (verdict === 'misleading') return 'alert';
  if (verdict === 'outdated') return 'clock';
  if (verdict === 'false') return 'ban';
  return 'info';
}

function cleanVerdictLabel(rawLabel?: string): string {
  const cleaned = (rawLabel || '').replace(/^(?:✅|⚠️|🕒|❌|❓|🔍)\s*/u, '').trim();
  return cleaned || tr('暂无法核实', 'Cannot verify yet');
}

function renderLoadingCard(card: HTMLElement, onCancel: () => void): () => void {
  card.replaceChildren();
  card.removeAttribute('data-verdict');
  card.setAttribute('data-theme', detectXTheme());

  const wrap = document.createElement('div');
  wrap.className = 'xshield-fact-loading';

  const header = document.createElement('div');
  header.className = 'xshield-fact-loading-header';

  const titleRow = document.createElement('div');
  titleRow.className = 'xshield-fact-loading-title';

  const spinner = document.createElement('span');
  spinner.className = 'xshield-spinner';

  const label = document.createElement('span');
  label.textContent = formatLoadingLabel(0);

  titleRow.append(spinner, label);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'xshield-fact-ctrl-btn';
  const cancelTxt = document.createElement('span');
  cancelTxt.textContent = tr('取消', 'Cancel');
  cancelBtn.append(createIconElement('close', 11), cancelTxt);
  cancelBtn.title = tr('取消本次事实核查', 'Cancel this fact check');
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    onCancel();
  });

  header.append(titleRow, cancelBtn);

  const line1 = document.createElement('div');
  line1.className = 'xshield-shimmer-line';
  const line2 = document.createElement('div');
  line2.className = 'xshield-shimmer-line short';

  wrap.append(header, line1, line2);
  card.appendChild(wrap);

  const startedAt = Date.now();
  const timerId = setInterval(() => {
    if (!card.isConnected) {
      clearInterval(timerId);
      return;
    }
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    label.textContent = formatLoadingLabel(elapsedSec);
  }, 1000);

  return () => {
    clearInterval(timerId);
  };
}

function renderResultCard(
  article: HTMLElement,
  card: HTMLElement,
  tweet: CapturedTweet,
  result: FactCheckResult,
  btn: HTMLButtonElement | null,
  customLabel?: string
): void {
  card.replaceChildren();
  const verdict: FactCheckVerdict = result.verdict || 'unverified';
  card.setAttribute('data-theme', detectXTheme());
  card.setAttribute('data-verdict', verdict);

  const header = document.createElement('div');
  header.className = 'xshield-fact-header';

  const headerLeft = document.createElement('div');
  headerLeft.className = 'xshield-fact-header-left';

  const badge = document.createElement('span');
  badge.className = 'xshield-verdict-badge';
  badge.setAttribute('data-verdict', verdict);
  const badgeText = document.createElement('span');
  badgeText.textContent = cleanVerdictLabel(customLabel ?? trVerdict(result.verdict, result.verdictLabel));
  badge.append(createIconElement(customLabel ? 'alert' : getVerdictIcon(verdict), 13), badgeText);

  const timeEl = document.createElement('span');
  timeEl.className = 'xshield-fact-time';
  timeEl.textContent = formatCheckTimestamp(result.checkedAt);

  headerLeft.append(badge, timeEl);

  const controls = document.createElement('div');
  controls.className = 'xshield-fact-controls';

  const recheckBtn = document.createElement('button');
  recheckBtn.type = 'button';
  recheckBtn.className = 'xshield-fact-ctrl-btn';
  const recheckTxt = document.createElement('span');
  recheckTxt.textContent = tr('重新核查', 'Re-check');
  recheckBtn.append(createIconElement('refresh', 12), recheckTxt);
  recheckBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const latestTweet = articleTweetMap.get(article) ?? tweet;
    void triggerFactCheck(article, latestTweet, btn, true);
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'xshield-fact-ctrl-btn';
  closeBtn.appendChild(createIconElement('close', 12));
  closeBtn.title = tr('关闭核查卡片', 'Close fact-check card');
  closeBtn.setAttribute('aria-label', tr('关闭核查卡片', 'Close fact-check card'));
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    card.remove();
    btn?.setAttribute('data-active', 'false');
  });

  controls.append(recheckBtn, closeBtn);
  header.append(headerLeft, controls);

  const summary = document.createElement('p');
  summary.className = 'xshield-fact-summary';
  summary.textContent = result.summary;

  card.append(header, summary);

  const validCitations = (result.citations || []).filter((c) => c && isSafeHttpUrl(c.url));
  if (validCitations.length > 0) {
    const citationsRow = document.createElement('div');
    citationsRow.className = 'xshield-fact-citations';

    for (const cit of validCitations) {
      const link = document.createElement('a');
      link.className = 'xshield-citation-chip';
      link.href = cit.url.trim();
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const citTxt = document.createElement('span');
      citTxt.className = 'xshield-citation-text';
      citTxt.textContent = cit.title || cit.url;
      link.append(createIconElement('external', 11), citTxt);
      link.title = `${cit.title || ''} (${cit.url})`.trim();
      link.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      citationsRow.appendChild(link);
    }

    card.appendChild(citationsRow);
  }
}

function renderErrorCard(
  article: HTMLElement,
  card: HTMLElement,
  tweet: CapturedTweet,
  errorMessage: string,
  btn: HTMLButtonElement | null
): void {
  const fallbackResult: FactCheckResult = {
    tweetId: tweet.tweetId,
    verdict: 'unverified',
    verdictLabel: tr('核查请求未完成', 'Fact check did not complete'),
    summary: errorMessage,
    citations: [],
    checkedAt: Date.now(),
  };
  renderResultCard(article, card, tweet, fallbackResult, btn, tr('核查请求未完成', 'Fact check did not complete'));
}

async function triggerFactCheck(
  article: HTMLElement,
  tweet: CapturedTweet,
  btn: HTMLButtonElement | null,
  forceRefresh = false
): Promise<void> {
  const actionGroup = findMainActionGroup(article);
  let card = article.querySelector<HTMLElement>('[data-xshield-ui="fact-card"]');
  const hasCardForCurrentTweet = Boolean(
    card && card.getAttribute('data-for-tweet') === tweet.tweetId,
  );

  const existing = activeFactEntries.get(tweet.tweetId);

  // Toggle closed & abort if already loading on this article for this tweet and not forcing refresh
  if (existing && !forceRefresh) {
    existing.controller.abort();
    existing.cleanupUi();
    if (activeFactEntries.get(tweet.tweetId) === existing) {
      activeFactEntries.delete(tweet.tweetId);
    }
    if (hasCardForCurrentTweet) {
      card?.remove();
      btn?.setAttribute('data-active', 'false');
      return;
    }
    // Otherwise (e.g. X unmounted the old article and mounted a new article for the same tweet),
    // fall through immediately to start a fresh fact-check request on this article.
  }

  // Toggle closed if already open with a finished result and not forcing refresh
  if (hasCardForCurrentTweet && !forceRefresh && !existing) {
    card?.remove();
    btn?.setAttribute('data-active', 'false');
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
    card = document.createElement('div');
    card.setAttribute('data-xshield-ui', 'fact-card');
    card.className = 'xshield-fact-card';
    card.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    mountCardIntoArticle(article, card, actionGroup);
  }

  card.setAttribute('data-for-tweet', tweet.tweetId);
  btn?.setAttribute('data-active', 'true');

  if (!forceRefresh) {
    const cached = getCachedFactCheck(tweet.tweetId);
    if (cached) {
      renderResultCard(article, card, tweet, cached, btn);
      return;
    }
  }

  const controller = new AbortController();
  let stopLoadingTimer: () => void = () => {};
  const activeCard = card;
  const cleanupUi = () => {
    stopLoadingTimer();
    if (activeCard.getAttribute('data-for-tweet') === tweet.tweetId) {
      activeCard.remove();
    }
    const articleTweetId = article.getAttribute('data-xshield-tweet-id');
    if (!articleTweetId || articleTweetId === tweet.tweetId) {
      btn?.setAttribute('data-active', 'false');
    }
  };
  const entry: ActiveFactEntry = { controller, cleanupUi };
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

    // Confirm virtual scroller has not recycled this article to another tweetId
    if (
      !controller.signal.aborted &&
      article.getAttribute('data-xshield-tweet-id') === tweet.tweetId &&
      activeCard.isConnected
    ) {
      renderResultCard(article, activeCard, tweet, result, btn);
    }
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return;
    }
    const msg =
      err instanceof Error
        ? err.message
        : tr('联网事实核查失败，请检查左侧栏「净化设置」中的 API Key 配置。', 'Fact check failed. Check the API key in the sidebar "Shield Settings".');
    if (article.getAttribute('data-xshield-tweet-id') === tweet.tweetId && activeCard.isConnected) {
      renderErrorCard(article, activeCard, tweet, msg, btn);
    }
  } finally {
    stopLoadingTimer();
    if (activeFactEntries.get(tweet.tweetId) === entry) {
      activeFactEntries.delete(tweet.tweetId);
    }
  }
}

/**
 * Ensures the inline `核查` button is injected into the tweet's bottom action bar
 * when `settings.showFactCheckButton` is enabled, avoiding duplicates and keeping
 * the bound tweet reference updated across DOM updates.
 */
export function ensureFactCheckButton(
  article: HTMLElement,
  tweet: CapturedTweet,
  settings: ShieldSettings
): void {
  ensureFactCheckStyles();
  articleTweetMap.set(article, tweet);

  if (!settings.showFactCheckButton) {
    article.querySelectorAll('[data-xshield-fact-btn-wrap], [data-xshield-fact-btn]').forEach((el) => el.remove());
    return;
  }

  const actionGroup = findMainActionGroup(article);
  if (!actionGroup) return;

  const theme = detectXTheme();
  const existingBtn = actionGroup.querySelector<HTMLButtonElement>('[data-xshield-fact-btn]');
  if (existingBtn) {
    existingBtn.setAttribute('data-theme', theme);
    const card = article.querySelector<HTMLElement>('[data-xshield-ui="fact-card"]');
    const isActiveForCurrent = Boolean(card && card.getAttribute('data-for-tweet') === tweet.tweetId);
    existingBtn.setAttribute('data-active', isActiveForCurrent ? 'true' : 'false');
    if (existingBtn.getAttribute('data-lang') !== getUiLanguage()) {
      existingBtn.setAttribute('data-lang', getUiLanguage());
      existingBtn.title = tr('使用 Google 搜索与多模态识图核查此推文事实', 'Fact-check this post with Google Search and image analysis');
      const label = existingBtn.querySelector('span:last-child');
      if (label) label.textContent = tr('核查', 'Fact check');
    }
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'xshield-fact-btn-wrap';
  wrap.setAttribute('data-xshield-fact-btn-wrap', 'true');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'xshield-fact-btn';
  btn.setAttribute('data-xshield-fact-btn', 'true');
  btn.setAttribute('data-theme', theme);
  btn.title = tr('使用 Google 搜索与多模态识图核查此推文事实', 'Fact-check this post with Google Search and image analysis');
  btn.innerHTML = `${getIconSvg('searchSpark', 15)}<span>${tr('核查', 'Fact check')}</span>`;
  btn.setAttribute('data-lang', getUiLanguage());

  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    const currentTweet = articleTweetMap.get(article) ?? tweet;
    void triggerFactCheck(article, currentTweet, btn, false);
  });

  wrap.appendChild(btn);
  actionGroup.appendChild(wrap);
}

const TEACH_CATEGORY_CHOICES: Array<{ key: AiViolationCategory; zh: string; en: string }> = [
  { key: 'direct_abuse', zh: '直球辱骂', en: 'Direct abuse' },
  { key: 'propaganda_troll', zh: '网评/极端话术', en: 'Paid troll' },
  { key: 'ai_slop', zh: 'AI 生成废话', en: 'AI slop' },
];

function toggleMissedTeachCard(
  article: HTMLElement,
  tweet: CapturedTweet,
  btn: HTMLButtonElement,
  onTaughtBlock?: (decision: FilterDecision) => void,
): void {
  const existing = article.querySelector<HTMLElement>('[data-xshield-ui="teach-card"]');
  if (existing && existing.getAttribute('data-for-tweet') === tweet.tweetId) {
    existing.remove();
    btn.setAttribute('data-active', 'false');
    return;
  }
  existing?.remove();

  const theme = detectXTheme();
  const card = document.createElement('div');
  card.setAttribute('data-xshield-ui', 'teach-card');
  card.setAttribute('data-for-tweet', tweet.tweetId);
  card.setAttribute('data-theme', theme);
  card.className = 'xshield-teach-card';
  card.addEventListener('click', (e) => e.stopPropagation());

  const title = document.createElement('div');
  title.className = 'xshield-teach-title';
  const titleTxt = document.createElement('span');
  titleTxt.textContent = tr(
    '漏拦样本标注 · 请选择违规类别：',
    'Annotate missed reply · select category:',
  );
  title.append(createIconElement('spark', 13), titleTxt);

  const actions = document.createElement('div');
  actions.className = 'xshield-teach-actions';

  for (const choice of TEACH_CATEGORY_CHOICES) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'xshield-teach-pill';
    pill.setAttribute('data-rl-category', choice.key);
    const label = tr(choice.zh, choice.en);
    pill.textContent = label;
    pill.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const latestTweet = articleTweetMap.get(article) ?? tweet;
      const ctx = getTweetContext(latestTweet.tweetId);
      const { decision, autoBlacklisted } = await recordFalseNegativeFeedback(
        latestTweet,
        ctx,
        choice.key,
      );
      card.remove();
      btn.setAttribute('data-active', 'false');
      if (onTaughtBlock) {
        onTaughtBlock(decision);
      } else {
        applyGlassMask(article, latestTweet, decision);
      }
      const suffix = autoBlacklisted
        ? tr('，该账号因多次违规已自动拉黑', '; repeat offender auto-blacklisted')
        : '';
      showShieldToast(
        tr(
          `已标注漏拦样本 (${label}) 并立即屏蔽${suffix}`,
          `Flagged missed reply (${label}) & masked${suffix}`,
        ),
      );
    });
    actions.appendChild(pill);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'xshield-fact-ctrl-btn';
  closeBtn.appendChild(createIconElement('close', 11));
  closeBtn.title = tr('关闭教学条', 'Close teaching bar');
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    card.remove();
    btn.setAttribute('data-active', 'false');
  });
  actions.appendChild(closeBtn);

  card.append(title, actions);
  const actionGroup = findMainActionGroup(article);
  mountCardIntoArticle(article, card, actionGroup);
  btn.setAttribute('data-active', 'true');
}

/**
 * Ensures a lightweight `漏判` / `Missed` teaching button is injected next to `核查` on unblocked
 * non-focal tweets so users can train RL with one click.
 */
export function ensureMissedTeachButton(
  article: HTMLElement,
  tweet: CapturedTweet,
  settings: ShieldSettings,
  isFocalMainTweet = false,
  onTaughtBlock?: (decision: FilterDecision) => void,
): void {
  ensureFactCheckStyles();
  articleTweetMap.set(article, tweet);

  const shouldShow =
    settings.enabled &&
    settings.rlEnabled &&
    settings.showMissedTeachButton &&
    !isFocalMainTweet &&
    !article.classList.contains('xshield-blurred');

  if (!shouldShow) {
    article
      .querySelectorAll('[data-xshield-teach-btn-wrap], [data-xshield-teach-btn], [data-xshield-ui="teach-card"]')
      .forEach((el) => el.remove());
    return;
  }

  const actionGroup = findMainActionGroup(article);
  if (!actionGroup) return;

  const theme = detectXTheme();
  const existingBtn = actionGroup.querySelector<HTMLButtonElement>('[data-xshield-teach-btn]');
  if (existingBtn) {
    existingBtn.setAttribute('data-theme', theme);
    const card = article.querySelector<HTMLElement>('[data-xshield-ui="teach-card"]');
    const isActiveForCurrent = Boolean(card && card.getAttribute('data-for-tweet') === tweet.tweetId);
    existingBtn.setAttribute('data-active', isActiveForCurrent ? 'true' : 'false');
    if (existingBtn.getAttribute('data-lang') !== getUiLanguage()) {
      existingBtn.setAttribute('data-lang', getUiLanguage());
      existingBtn.title = tr(
        '标注漏拦样本：将该内容纳入屏蔽并用于偏好校准',
        'Flag missed reply: mask and calibrate detection preferences',
      );
      const label = existingBtn.querySelector('span:last-child');
      if (label) label.textContent = tr('补拦', 'Flag');
    }
    return;
  }

  const wrap = document.createElement('div');
  wrap.className = 'xshield-fact-btn-wrap';
  wrap.setAttribute('data-xshield-teach-btn-wrap', 'true');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'xshield-fact-btn';
  btn.setAttribute('data-xshield-teach-btn', 'true');
  btn.setAttribute('data-theme', theme);
  btn.setAttribute('data-lang', getUiLanguage());
  btn.title = tr(
    '标注漏拦样本：将该内容纳入屏蔽并用于偏好校准',
    'Flag missed reply: mask and calibrate detection preferences',
  );
  btn.innerHTML = `${getIconSvg('flag', 14)}<span>${tr('补拦', 'Flag')}</span>`;

  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    const currentTweet = articleTweetMap.get(article) ?? tweet;
    toggleMissedTeachCard(article, currentTweet, btn, onTaughtBlock);
  });

  wrap.appendChild(btn);
  actionGroup.appendChild(wrap);
}
