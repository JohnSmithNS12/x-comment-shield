import type { CapturedTweet, FilterDecision } from '../types';
import {
  addBlacklist,
  addWhitelist,
  removeBlacklist,
  setCachedDecision,
} from '../storage/db';
import { recordFalsePositiveFeedback } from '../ai/preferenceLearning';
import { getTweetContext } from '../interceptor/graphql';
import { createIconElement } from './icons';
import { tr, trReason } from '../i18n';

export type XTheme = 'lights-out' | 'dim' | 'light';

const STYLE_ELEMENT_ID = 'xshield-page-styles';

let authorListChangedHandler: (() => void) | null = null;

export function setOnAuthorListChanged(cb: () => void): void {
  authorListChangedHandler = cb;
}

function parseRgbLuminance(colorStr: string): number | null {
  if (!colorStr) return null;
  const match = colorStr.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!match) return null;
  const alpha = match[4] !== undefined ? parseFloat(match[4]) : 1;
  if (alpha <= 0.05) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Dynamically detects X's active color theme by inspecting document.body RGB luminance.
 * Supports Lights Out (纯黑), Dim (深蓝灰), and Default (浅色白).
 */
export function detectXTheme(): XTheme {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return 'lights-out';
  }
  const candidates: (HTMLElement | null)[] = [document.body, document.documentElement];
  for (const el of candidates) {
    if (!el) continue;
    try {
      const bg = window.getComputedStyle(el).backgroundColor;
      const lum = parseRgbLuminance(bg);
      if (lum !== null) {
        if (lum > 160) return 'light';
        if (lum > 12) return 'dim';
        return 'lights-out';
      }
    } catch {
      // ignore style errors
    }
  }
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'lights-out';
}

export function ensurePageStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;

  const style = document.createElement('style');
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

/**
 * Strips leading decorative UI symbols while keeping literal flags like 🇨🇳.
 */
function stripLeadingUiSymbol(message: string): string {
  return message.replace(/^(?:✅|⚠️|🚫|🛡️|⏸️|📤|🖼️|📝|🧠|⏱️|✨|🔄|🔍)\s*/u, '');
}

/**
 * Displays a brief, sleek floating toast notification on X.com.
 */
export function showShieldToast(message: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  ensurePageStyles();

  let container = document.querySelector<HTMLElement>('.xshield-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'xshield-toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = 'xshield-toast';
  const dot = document.createElement('span');
  dot.className = 'xshield-toast-dot';
  const txt = document.createElement('span');
  txt.textContent = stripLeadingUiSymbol(message);
  toast.append(dot, txt);
  container.appendChild(toast);

  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.22s ease';
    window.setTimeout(() => {
      toast.remove();
    }, 240);
  }, 2400);
}

/**
 * Handles X virtual scroller DOM node recycling:
 * Tags processed articles with `data-xshield-tweet-id`. If the article's tweetId changed,
 * immediately strips stale blur classes, overlays, reveal bars, and inline fact-check cards.
 */
export function syncArticleTweetId(article: HTMLElement, tweetId: string): boolean {
  const prevId = article.getAttribute('data-xshield-tweet-id');
  if (prevId && prevId !== tweetId) {
    clearGlassMask(article);
    article.querySelectorAll('[data-xshield-ui]').forEach((node) => node.remove());
    article.setAttribute('data-xshield-tweet-id', tweetId);
    return true;
  }
  if (!prevId) {
    article.setAttribute('data-xshield-tweet-id', tweetId);
  }
  return false;
}

/**
 * Shows or hides a non-intrusive pending AI evaluation indicator on an article.
 */
export function setPendingBadge(article: HTMLElement, visible: boolean): void {
  ensurePageStyles();
  const existing = article.querySelector<HTMLElement>('[data-xshield-ui="pending-badge"]');
  if (!visible) {
    existing?.remove();
    return;
  }
  if (existing || article.classList.contains('xshield-blurred')) return;

  article.classList.add('xshield-article-host');
  const badge = document.createElement('div');
  badge.setAttribute('data-xshield-ui', 'pending-badge');
  badge.className = 'xshield-pending-badge';

  const dot = document.createElement('span');
  dot.className = 'xshield-pending-dot';
  const text = document.createElement('span');
  text.textContent = tr('AI 识别中', 'AI checking');

  badge.append(dot, text);
  article.appendChild(badge);
}

/**
 * Removes any Glassmorphism blur mask and floating action bar from an article
 * without touching X's underlying React DOM nodes or virtual-scroller dimensions.
 */
export function clearGlassMask(article: HTMLElement): void {
  article.classList.remove('xshield-blurred');
  article.querySelector('[data-xshield-ui="mask-overlay"]')?.remove();
  article.querySelector('[data-xshield-ui="reveal-bar"]')?.remove();
  article.querySelector('[data-xshield-ui="pending-badge"]')?.remove();
  article.querySelector('[data-xshield-ui="teach-card"]')?.remove();
}

function getConfidenceText(decision: FilterDecision): string | null {
  const showPct =
    decision.confidence > 0 && (decision.source === 'ai' || decision.confidence < 0.999);
  return showPct ? `${Math.round(decision.confidence * 100)}%` : null;
}

function formatPillTooltip(decision: FilterDecision): string {
  const pct = getConfidenceText(decision);
  const reason = trReason(decision.reasonLabel);
  const cue = tr('点击查看', 'click to view');
  return pct ? `${reason} (${pct}) · ${cue}` : `${reason} · ${cue}`;
}

function populateMaskPill(pill: HTMLElement, decision: FilterDecision): void {
  pill.replaceChildren();
  pill.title = formatPillTooltip(decision);

  const icon = createIconElement('shield', 14);
  icon.classList.add('xshield-mask-pill-icon');

  const reasonEl = document.createElement('span');
  reasonEl.className = 'xshield-mask-pill-reason';
  reasonEl.textContent = trReason(decision.reasonLabel);

  pill.append(icon, reasonEl);

  const conf = getConfidenceText(decision);
  if (conf) {
    const confEl = document.createElement('span');
    confEl.className = 'xshield-mask-pill-conf';
    confEl.textContent = conf;
    pill.appendChild(confEl);
  }

  const viewCue = document.createElement('span');
  viewCue.className = 'xshield-mask-pill-view';
  const viewTxt = document.createElement('span');
  viewTxt.textContent = tr('查看', 'View');
  viewCue.append(viewTxt, createIconElement('chevronRight', 12));
  pill.appendChild(viewCue);
}

/**
 * Applies the virtual-list-safe Glassmorphism overlay to a blocked tweet article.
 * Never deletes `article` or sets `display: none` on `article`.
 */
export function applyGlassMask(
  article: HTMLElement,
  tweet: CapturedTweet,
  decision: FilterDecision
): void {
  ensurePageStyles();
  syncArticleTweetId(article, tweet.tweetId);
  setPendingBadge(article, false);

  const theme = detectXTheme();
  article.classList.add('xshield-article-host');

  // If user already clicked to reveal this exact tweetId on this article, just keep theme fresh
  const existingRevealBar = article.querySelector<HTMLElement>('[data-xshield-ui="reveal-bar"]');
  const existingOverlay = article.querySelector<HTMLElement>('[data-xshield-ui="mask-overlay"]');
  if (
    existingRevealBar &&
    existingOverlay &&
    existingRevealBar.getAttribute('data-for-tweet') === tweet.tweetId &&
    existingRevealBar.style.display !== 'none'
  ) {
    existingRevealBar.setAttribute('data-theme', theme);
    existingOverlay.setAttribute('data-theme', theme);
    return;
  }

  // Clean up any prior overlay/bar before creating fresh elements for this tweet
  existingOverlay?.remove();
  existingRevealBar?.remove();

  article.classList.add('xshield-blurred');
  article.querySelector('[data-xshield-ui="teach-card"]')?.remove();
  article
    .querySelectorAll('[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]')
    .forEach((el) => el.remove());

  // 1. Centered Liquid-Glass Overlay
  const overlay = document.createElement('div');
  overlay.setAttribute('data-xshield-ui', 'mask-overlay');
  overlay.setAttribute('data-for-tweet', tweet.tweetId);
  overlay.setAttribute('data-theme', theme);
  overlay.className = 'xshield-mask-overlay';

  const pill = document.createElement('div');
  pill.className = 'xshield-mask-pill';
  populateMaskPill(pill, decision);
  overlay.appendChild(pill);

  // 2. Top-Right Unified Action Capsule (shown when revealed)
  const revealBar = document.createElement('div');
  revealBar.setAttribute('data-xshield-ui', 'reveal-bar');
  revealBar.setAttribute('data-for-tweet', tweet.tweetId);
  revealBar.setAttribute('data-theme', theme);
  revealBar.className = 'xshield-reveal-bar';
  revealBar.style.display = 'none';

  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'xshield-action-btn';
  collapseBtn.setAttribute('data-kind', 'collapse');
  const collapseTxt = document.createElement('span');
  collapseTxt.textContent = tr('收起', 'Hide');
  collapseBtn.append(createIconElement('eyeOff', 12), collapseTxt);

  const fpTeachBtn = document.createElement('button');
  fpTeachBtn.type = 'button';
  fpTeachBtn.className = 'xshield-action-btn';
  fpTeachBtn.setAttribute('data-kind', 'rl-false-positive');
  fpTeachBtn.title = tr(
    '标记为误拦并放行，用于校准分类阈值与偏好模型（不自动加白作者账号）',
    'Mark as false positive, allow this reply, and calibrate preference model (without whitelisting the author)',
  );
  const fpTxt = document.createElement('span');
  fpTxt.textContent = tr('纠错放行', 'False positive');
  fpTeachBtn.append(createIconElement('spark', 12), fpTxt);

  const whitelistBtn = document.createElement('button');
  whitelistBtn.type = 'button';
  whitelistBtn.className = 'xshield-action-btn';
  whitelistBtn.setAttribute('data-kind', 'whitelist');
  whitelistBtn.title = tr(
    '放行此评论并将该作者加入永久信任白名单',
    'Allow and add this author to your permanent trusted whitelist',
  );
  const wlTxt = document.createElement('span');
  wlTxt.textContent = tr('信任作者', 'Trust author');
  whitelistBtn.append(createIconElement('check', 12), wlTxt);

  const blacklistBtn = document.createElement('button');
  blacklistBtn.type = 'button';
  blacklistBtn.className = 'xshield-action-btn';
  blacklistBtn.setAttribute('data-kind', 'blacklist');
  const blTxt = document.createElement('span');
  blTxt.textContent = tr('永久拉黑', 'Block forever');
  blacklistBtn.append(createIconElement('ban', 12), blTxt);

  revealBar.append(collapseBtn, fpTeachBtn, whitelistBtn, blacklistBtn);

  // Event: Click overlay to reveal original tweet
  overlay.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    const currentTheme = detectXTheme();
    revealBar.setAttribute('data-theme', currentTheme);
    article.classList.remove('xshield-blurred');
    overlay.style.display = 'none';
    revealBar.style.display = 'inline-flex';
  });

  // Event: Re-collapse blur
  collapseBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    const currentTheme = detectXTheme();
    overlay.setAttribute('data-theme', currentTheme);
    revealBar.style.display = 'none';
    overlay.style.display = 'flex';
    article.classList.add('xshield-blurred');
  article.querySelector('[data-xshield-ui="teach-card"]')?.remove();
  article
    .querySelectorAll('[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]')
    .forEach((el) => el.remove());
  });

  // Event: AI判错了 -> Teach RL without permanently whitelisting author
  fpTeachBtn.addEventListener('click', async (event) => {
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
      const stepHint =
        offsetDelta > 0
          ? tr(
              `，同类拦截阈值已上调 +${pctStep}%`,
              `, category threshold raised +${pctStep}%`,
            )
          : '';
      const unblHint = unblacklisted
        ? tr('（已解除自动拉黑）', ' (auto-blacklist lifted)')
        : '';
      showShieldToast(
        tr(
          `已标注为误拦并放行${stepHint}${unblHint}`,
          `Marked as false positive & allowed${stepHint}${unblHint}`,
        ),
      );
      authorListChangedHandler?.();
    } catch (err) {
      console.warn('[X-Shield] Failed to record false-positive feedback:', err);
      showShieldToast(tr('纠错记录失败，请重试', 'Could not record feedback, please try again'));
    }
  });

  // Event: False positive -> Add to whitelist, record RL sample, remove from blacklist, cache unblocked, unblur
  whitelistBtn.addEventListener('click', async (event) => {
    event.stopPropagation();
    event.preventDefault();
    const { author } = tweet;
    const handleDisplay = author.screenName ? `@${author.screenName}` : author.userId;
    try {
      const ctx = getTweetContext(tweet.tweetId);
      await recordFalsePositiveFeedback(tweet, ctx, decision);
      await addWhitelist(author.userId, author.screenName || undefined);
      await removeBlacklist(author.userId);
      if (author.screenName) {
        await removeBlacklist(`@${author.screenName.toLowerCase()}`);
      }
      await setCachedDecision({
        tweetId: tweet.tweetId,
        blocked: false,
        category: 'normal_or_irony',
        reasonLabel: '手动白名单放行',
        confidence: 1,
        source: 'whitelist',
        evaluatedAt: Date.now(),
      });
      clearGlassMask(article);
      showShieldToast(
        tr(
          `已将 ${handleDisplay} 加入白名单并同步误拦校准偏好`,
          `Trusted ${handleDisplay} and updated false-positive preferences`,
        ),
      );
      authorListChangedHandler?.();
    } catch (err) {
      console.warn('[X-Shield] Failed to whitelist user:', err);
      showShieldToast(tr('加入白名单失败，请重试', 'Could not add to whitelist, please try again'));
    }
  });

  // Event: Permanently blacklist author ID
  blacklistBtn.addEventListener('click', async (event) => {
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
        source: 'manual',
      });
      const updatedDecision: FilterDecision = {
        tweetId: tweet.tweetId,
        blocked: true,
        category: 'blacklist',
        reasonLabel: '本地黑名单拦截',
        confidence: 1,
        source: 'blacklist',
        evaluatedAt: Date.now(),
      };
      await setCachedDecision(updatedDecision);
      populateMaskPill(pill, updatedDecision);
      revealBar.style.display = 'none';
      overlay.style.display = 'flex';
      article.classList.add('xshield-blurred');
  article.querySelector('[data-xshield-ui="teach-card"]')?.remove();
  article
    .querySelectorAll('[data-xshield-teach-btn-wrap], [data-xshield-teach-btn]')
    .forEach((el) => el.remove());
      showShieldToast(tr(`已永久拉黑 ${handleDisplay} (ID: ${author.userId})`, `Permanently blocked ${handleDisplay} (ID: ${author.userId})`));
      authorListChangedHandler?.();
    } catch (err) {
      console.warn('[X-Shield] Failed to blacklist user:', err);
      showShieldToast(tr('拉黑操作失败，请重试', 'Could not block, please try again'));
    }
  });

  article.append(overlay, revealBar);
}
