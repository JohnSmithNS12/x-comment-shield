import type {
  AiProvider,
  AiViolationCategory,
  BlacklistEntry,
  FactCheckImageQuality,
  FactCheckThinkingLevel,
  ShieldSettings,
  StrictnessLevel,
  SubscriptionSource,
  UiLanguage,
} from '../types';
import {
  addBlacklist,
  addWhitelist,
  clearRlFeedbackEntries,
  exportBackupJson,
  getBlacklist,
  getRlFeedbackEntries,
  getSettings,
  getStats,
  getWhitelist,
  importBackupJson,
  onSettingsChanged,
  removeBlacklist,
  removeRlFeedbackEntry,
  removeWhitelist,
  saveSettings,
} from '../storage/db';
import { syncAllSubscriptions, syncWithGist } from '../sync/cloudSync';
import { testAiConnection } from '../ai/decisionEngine';
import {
  distillPersonalPolicyRules,
  getEffectiveCategoryThreshold,
} from '../ai/preferenceLearning';
import { detectXTheme, showShieldToast } from './glassMask';
import { createIconElement, type IconName } from './icons';
import { tr, trReason } from '../i18n';

const HOST_ID = 'xshield-root-host';
const SIDEBAR_STYLE_ID = 'xshield-sidebar-styles';

export type TabKey = 'api' | 'rules' | 'rl' | 'lists' | 'cloud' | 'advanced' | 'stats';

export interface SettingsPanelCallbacks {
  onListsMutated?: () => void;
}

let shadowRootRef: ShadowRoot | null = null;
let modalBackdropRef: HTMLElement | null = null;
let modalShellRef: HTMLElement | null = null;
let fabRef: HTMLElement | null = null;
let fabDotRef: HTMLElement | null = null;
let floatingCountRef: HTMLElement | null = null;
let headerStatusDotRef: HTMLElement | null = null;
let headerStatusTextRef: HTMLElement | null = null;
let activeTab: TabKey = 'api';
let blacklistSearchQuery = '';
let panelCallbacks: SettingsPanelCallbacks = {};
let renderCurrentTabFn: (() => void) | null = null;
let escListenerBound = false;
let settingsListenerBound = false;

// NOTE: The original preset pointed at github.com/x-comment-shield, an account that does not
// exist. Anyone could register it and push a blocklist to every user who clicked the preset,
// so no preset is shipped. Only subscribe to lists from maintainers you trust.
const PRESET_SUBSCRIPTION_TEMPLATES: Array<{ name: string; url: string }> = [];

function ensureSidebarStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(SIDEBAR_STYLE_ID)) return;

  const style = document.createElement('style');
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

/**
 * Injects or refreshes the native `净化设置` nav trigger in X's left sidebar.
 * Adapts automatically between wide labeled sidebar and narrow icon-only sidebar.
 */
export function ensureSidebarTrigger(): void {
  if (typeof document === 'undefined') return;
  ensureSidebarStyles();

  const nav = document.querySelector<HTMLElement>('header nav[role="navigation"]');
  if (!nav) return;

  const theme = detectXTheme();
  const navRect = nav.getBoundingClientRect();
  const isCompact = navRect.width > 0 && navRect.width < 120;

  let existing = nav.querySelector<HTMLButtonElement>('[data-xshield-nav-item="true"]');
  if (existing) {
    existing.setAttribute('data-theme', theme);
    existing.setAttribute('data-compact', isCompact ? 'true' : 'false');
    existing.title = tr('净化设置 (X Comment Shield)', 'Shield Settings (X Comment Shield)');
    const existingLabel = existing.querySelector<HTMLElement>('.xshield-sidebar-label');
    if (existingLabel) existingLabel.textContent = tr('净化设置', 'Shield Settings');
    return;
  }

  existing = document.createElement('button');
  existing.type = 'button';
  existing.className = 'xshield-sidebar-item';
  existing.setAttribute('data-xshield-nav-item', 'true');
  existing.setAttribute('data-theme', theme);
  existing.setAttribute('data-compact', isCompact ? 'true' : 'false');
  existing.title = tr('净化设置 (X Comment Shield)', 'Shield Settings (X Comment Shield)');

  const icon = document.createElement('span');
  icon.className = 'xshield-sidebar-icon';
  icon.appendChild(createIconElement('shield', 22));

  const label = document.createElement('span');
  label.className = 'xshield-sidebar-label';
  label.textContent = tr('净化设置', 'Shield Settings');

  existing.append(icon, label);
  existing.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSettingsPanel();
  });

  nav.appendChild(existing);
}

function syncPanelThemeAndStatus(): void {
  const theme = detectXTheme();
  const enabled = getSettings().enabled;

  fabRef?.setAttribute('data-theme', theme);
  modalShellRef?.setAttribute('data-theme', theme);

  if (fabDotRef) {
    fabDotRef.setAttribute('data-on', enabled ? 'true' : 'false');
  }
  if (headerStatusDotRef && headerStatusTextRef) {
    headerStatusDotRef.setAttribute('data-on', enabled ? 'true' : 'false');
    headerStatusTextRef.textContent = enabled ? tr('守护中', 'Active') : tr('已暂停', 'Paused');
  }
}

/**
 * Updates the live blocked count badge on the floating bottom-right shield button.
 */
export function refreshFloatingBadgeStats(): void {
  syncPanelThemeAndStatus();
  if (!floatingCountRef) return;
  const stats = getStats();
  const totalBlocked = (stats.localBlocked || 0) + (stats.aiBlocked || 0);
  floatingCountRef.textContent = String(totalBlocked);
}

export function openSettingsPanel(tab?: TabKey): void {
  if (tab) {
    activeTab = tab;
  }
  if (!shadowRootRef || !document.getElementById(HOST_ID)) {
    initSettingsPanel(panelCallbacks);
  }
  if (!modalBackdropRef) return;
  syncPanelThemeAndStatus();
  modalBackdropRef.setAttribute('data-open', 'true');
  syncTabButtons();
  renderCurrentTabFn?.();
}

export function closeSettingsPanel(): void {
  if (!modalBackdropRef) return;
  modalBackdropRef.setAttribute('data-open', 'false');
}

function syncTabButtons(): void {
  if (!shadowRootRef) return;
  shadowRootRef.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    const key = btn.getAttribute('data-tab') as TabKey;
    btn.setAttribute('data-active', key === activeTab ? 'true' : 'false');
  });
}

function getShadowStyles(): string {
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

function createSwitch(checked: boolean, onChange: (val: boolean) => void): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  const slider = document.createElement('span');
  slider.className = 'slider-toggle';
  input.addEventListener('change', () => onChange(input.checked));
  label.append(input, slider);
  return label;
}

interface CapsuleController<T> {
  element: HTMLElement;
  setSelected: (key: T | null) => void;
}

function resolveOptionIndex<T extends string | number>(
  options: Array<{ key: T }>,
  selectedKey: T | null
): number {
  const exactIdx = options.findIndex((o) => o.key === selectedKey);
  if (exactIdx >= 0) return exactIdx;
  if (typeof selectedKey === 'number' && Number.isFinite(selectedKey)) {
    let bestIdx = 0;
    let bestDist = Infinity;
    options.forEach((o, idx) => {
      if (typeof o.key === 'number') {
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

function createGlidingCapsule<T extends string | number>(
  options: Array<{ key: T; label: string }>,
  selectedKey: T | null,
  onSelect: (key: T) => void,
  capsuleName?: string
): CapsuleController<T> {
  const group = document.createElement('div');
  group.className = 'segmented-group';
  group.style.setProperty('--cap-cols', String(options.length));
  if (capsuleName) {
    group.setAttribute('data-capsule', capsuleName);
  }

  const glider = document.createElement('div');
  glider.className = 'capsule-glider';
  group.appendChild(glider);

  const btns: HTMLButtonElement[] = [];
  let glideTimer: ReturnType<typeof setTimeout> | null = null;
  let currentIdx = resolveOptionIndex(options, selectedKey);
  let isPointerDown = false;
  let didDrag = false;
  let downX = 0;
  let dragContinuousIdx = currentIdx;
  let suppressNextClick = false;

  const highlightIdx = (idx: number) => {
    btns.forEach((b, i) => {
      b.setAttribute('data-selected', i === idx ? 'true' : 'false');
    });
  };

  const applySelection = (key: T | null, animate: boolean) => {
    const idx = resolveOptionIndex(options, key);
    currentIdx = idx;
    dragContinuousIdx = idx;
    group.style.setProperty('--active-idx', String(idx));
    group.style.setProperty('--cap-visible', '1');
    if (animate) {
      group.setAttribute('data-gliding', 'true');
      if (glideTimer) clearTimeout(glideTimer);
      glideTimer = setTimeout(() => group.removeAttribute('data-gliding'), 240);
    }
    highlightIdx(idx);
  };

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg-btn';
    btn.setAttribute('data-value', String(opt.key));
    btn.textContent = opt.label;
    btn.addEventListener('click', () => {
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

  // Horizontal drag-to-slide support (coexists cleanly with native click)
  group.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    isPointerDown = true;
    didDrag = false;
    downX = e.clientX;
    dragContinuousIdx = currentIdx;
  });

  group.addEventListener('pointermove', (e) => {
    if (!isPointerDown) return;
    const dx = e.clientX - downX;
    if (!didDrag && Math.abs(dx) > 6) {
      didDrag = true;
      group.setAttribute('data-dragging', 'true');
      try {
        group.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore pointer capture failures in synthetic environments
      }
    }
    if (!didDrag) return;
    const rect = group.getBoundingClientRect();
    const innerWidth = Math.max(1, rect.width - 8);
    const segW = innerWidth / Math.max(1, options.length);
    const rawIdx = (e.clientX - (rect.left + 4)) / segW - 0.5;
    dragContinuousIdx = Math.max(0, Math.min(options.length - 1, rawIdx));
    group.style.setProperty('--active-idx', String(dragContinuousIdx));
    highlightIdx(Math.round(dragContinuousIdx));
  });

  const endDrag = (e: PointerEvent) => {
    if (!isPointerDown) return;
    isPointerDown = false;
    const wasDragging = didDrag;
    didDrag = false;
    group.removeAttribute('data-dragging');
    try {
      if (group.hasPointerCapture?.(e.pointerId)) {
        group.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // ignore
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

  group.addEventListener('pointerup', endDrag);
  group.addEventListener('pointercancel', endDrag);

  applySelection(selectedKey, false);

  return {
    element: group,
    setSelected: (key: T | null) => applySelection(key, true),
  };
}

function createPasswordWithEye(
  initialValue: string,
  placeholder: string,
  onInput: (val: string) => void
): HTMLElement {
  const group = document.createElement('div');
  group.className = 'input-group';

  const input = document.createElement('input');
  input.type = 'password';
  input.value = initialValue;
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.addEventListener('change', () => onInput(input.value.trim()));
  input.addEventListener('blur', () => onInput(input.value.trim()));

  const eyeBtn = document.createElement('button');
  eyeBtn.type = 'button';
  eyeBtn.className = 'btn btn-sm';
  const setEyeContent = (visible: boolean) => {
    eyeBtn.replaceChildren();
    const txt = document.createElement('span');
    txt.textContent = visible ? tr('隐藏', 'Hide') : tr('显示', 'Show');
    eyeBtn.append(createIconElement(visible ? 'eyeOff' : 'eye', 13), txt);
  };
  setEyeContent(false);

  eyeBtn.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    setEyeContent(show);
  });

  group.append(input, eyeBtn);
  return group;
}

function createCardHeading(icon: IconName, titleText: string): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'card-title-left';
  const txt = document.createElement('span');
  txt.textContent = titleText;
  wrap.append(createIconElement(icon, 15), txt);
  return wrap;
}

/* ---------------- TAB 1: 快速配置 (API 与引擎) ---------------- */
function renderApiTab(container: HTMLElement): void {
  const settings = getSettings();

  // Master Enable Switch Card
  const masterCard = document.createElement('div');
  masterCard.className = 'card card-hero';
  const masterRow = document.createElement('div');
  masterRow.className = 'row-between';

  const masterText = document.createElement('div');
  masterText.className = 'row-label';
  const mEyebrow = document.createElement('span');
  mEyebrow.className = 'section-eyebrow';
  mEyebrow.textContent = 'PROTECTION ENGINE';
  const mTitle = document.createElement('strong');
  mTitle.textContent = tr('启用 X Comment Shield 智能评论净化', 'Enable X Comment Shield comment filtering');
  const mDesc = document.createElement('span');
  mDesc.textContent = tr('开启后自动对评论区执行多级漏斗过滤与液态毛玻璃防剧透遮罩', 'Filters replies through multiple layers and covers flagged ones with a frosted-glass mask');
  masterText.append(mEyebrow, mTitle, mDesc);

  const masterToggle = createSwitch(settings.enabled, async (checked) => {
    await saveSettings({ enabled: checked });
    syncPanelThemeAndStatus();
    showShieldToast(checked ? tr('已开启智能评论净化', 'Comment filtering enabled') : tr('已暂停评论净化', 'Comment filtering paused'));
  });

  masterRow.append(masterText, masterToggle);
  masterCard.appendChild(masterRow);

  // Provider & API Key Card
  const engineCard = document.createElement('div');
  engineCard.className = 'card';

  const eHeader = document.createElement('div');
  eHeader.className = 'card-title';
  eHeader.appendChild(createCardHeading('bolt', tr('AI 语义识别与联网核查引擎', 'AI filtering & fact-check engine')));

  const providerLabel = document.createElement('span');
  providerLabel.className = 'field-label';
  providerLabel.textContent = tr('选择服务模式', 'Choose a provider');

  const providerChoices: Array<{
    value: AiProvider;
    name: string;
    badge?: string;
    sub: string;
  }> = [
    {
      value: 'gemini',
      name: 'Google Gemini',
      badge: tr('单 Key 推荐', 'Recommended · 1 key'),
      sub: tr('Gemini Decision 1 过滤 + Gemini 4 Hydrogen 联网核查', 'Gemini Decision 1 filtering + Gemini 4 Hydrogen fact checks'),
    },
    {
      value: 'jev',
      name: 'TypeSafe Jev',
      sub: tr('极速并行分类 + 可选 Gemini 联网核查', 'Fast parallel classification + optional Gemini fact checks'),
    },
    {
      value: 'openrouter',
      name: 'OpenRouter',
      sub: tr('多模型聚合网关 (支持自定义模型)', 'Multi-model gateway (custom models supported)'),
    },
  ];

  const providerGrid = document.createElement('div');
  providerGrid.className = 'provider-grid';

  for (const p of providerChoices) {
    const cardBtn = document.createElement('button');
    cardBtn.type = 'button';
    cardBtn.className = 'provider-card';
    cardBtn.setAttribute('data-provider', p.value);
    cardBtn.setAttribute('data-selected', settings.provider === p.value ? 'true' : 'false');

    const head = document.createElement('div');
    head.className = 'provider-card-head';
    const nameEl = document.createElement('span');
    nameEl.textContent = p.name;
    head.appendChild(nameEl);
    if (p.badge) {
      const pill = document.createElement('span');
      pill.className = 'provider-rec-pill';
      pill.textContent = p.badge;
      head.appendChild(pill);
    }

    const subEl = document.createElement('span');
    subEl.className = 'provider-card-sub';
    subEl.textContent = p.sub;

    cardBtn.append(head, subEl);
    cardBtn.addEventListener('click', async () => {
      if (getSettings().provider === p.value) return;
      await saveSettings({ provider: p.value });
      renderCurrentTabFn?.();
    });
    providerGrid.appendChild(cardBtn);
  }

  engineCard.append(eHeader, providerLabel, providerGrid);

  // Dynamic Key Fields
  let currentDraft: Partial<ShieldSettings> = {};

  if (settings.provider === 'gemini') {
    const info = document.createElement('p');
    info.className = 'card-desc';
    info.textContent =
      tr('仅需填写 1 个免费或付费 Gemini API Key，即可同时驱动 gemini-decision-1 与 gemini-4-hydrogen 联网多模态核查。', 'One free or paid Gemini API key powers both gemini-decision-1 filtering and gemini-4-hydrogen fact checks.');

    const keyLabel = document.createElement('label');
    keyLabel.className = 'field-label';
    keyLabel.textContent = 'Google Gemini API Key';

    const pwdField = createPasswordWithEye(
      settings.geminiApiKey,
      tr('粘贴 AIzaSy... 开头的 API Key', 'Paste your API key (starts with AIzaSy...)'),
      async (val) => {
        currentDraft.geminiApiKey = val;
        await saveSettings({ geminiApiKey: val });
      }
    );

    engineCard.append(info, keyLabel, pwdField);
  } else if (settings.provider === 'jev') {
    const jevLabel = document.createElement('label');
    jevLabel.className = 'field-label';
    jevLabel.textContent = tr('TypeSafe Jev API Key (用于评论极速过滤)', 'TypeSafe Jev API key (fast comment filtering)');
    const jevField = createPasswordWithEye(
      settings.jevApiKey,
      tr('粘贴 TypeSafe Jev Key', 'Paste your TypeSafe Jev key'),
      async (val) => {
        currentDraft.jevApiKey = val;
        await saveSettings({ jevApiKey: val });
      }
    );

    const gemFallbackLabel = document.createElement('label');
    gemFallbackLabel.className = 'field-label';
    gemFallbackLabel.textContent = tr('可选：Google Gemini API Key (用于「核查」联网识图事实核查)', 'Optional: Google Gemini API key (for fact checks)');
    const gemField = createPasswordWithEye(
      settings.geminiApiKey,
      tr('可选：填入 AIzaSy... 以启用 Gemini 4 Hydrogen 联网核查', 'Optional: paste AIzaSy... to enable Gemini 4 Hydrogen fact checks'),
      async (val) => {
        currentDraft.geminiApiKey = val;
        await saveSettings({ geminiApiKey: val });
      }
    );

    engineCard.append(jevLabel, jevField, gemFallbackLabel, gemField);
  } else {
    const orLabel = document.createElement('label');
    orLabel.className = 'field-label';
    orLabel.textContent = 'OpenRouter API Key';
    const orField = createPasswordWithEye(
      settings.openrouterApiKey,
      tr('粘贴 sk-or-v1-... 开头的 API Key', 'Paste your API key (starts with sk-or-v1-...)'),
      async (val) => {
        currentDraft.openrouterApiKey = val;
        await saveSettings({ openrouterApiKey: val });
      }
    );

    const modelGrid = document.createElement('div');
    modelGrid.className = 'dual-editor-grid';

    const fmWrap = document.createElement('div');
    const filterModelLabel = document.createElement('label');
    filterModelLabel.className = 'field-label';
    filterModelLabel.textContent = tr('评论过滤模型', 'Comment filter model');
    const filterModelInput = document.createElement('input');
    filterModelInput.type = 'text';
    filterModelInput.value = settings.openrouterFilterModel || 'google/gemini-3.5-flash-lite';
    filterModelInput.addEventListener('change', async () => {
      const val = filterModelInput.value.trim() || 'google/gemini-3.5-flash-lite';
      currentDraft.openrouterFilterModel = val;
      await saveSettings({ openrouterFilterModel: val });
    });
    fmWrap.append(filterModelLabel, filterModelInput);

    const factWrap = document.createElement('div');
    const factModelLabel = document.createElement('label');
    factModelLabel.className = 'field-label';
    factModelLabel.textContent = tr('联网事实核查模型', 'Fact-check model');
    const factModelInput = document.createElement('input');
    factModelInput.type = 'text';
    factModelInput.value = settings.openrouterFactModel || 'google/gemini-4-hydrogen:online';
    factModelInput.addEventListener('change', async () => {
      const val = factModelInput.value.trim() || 'google/gemini-4-hydrogen:online';
      currentDraft.openrouterFactModel = val;
      await saveSettings({ openrouterFactModel: val });
    });
    factWrap.append(factModelLabel, factModelInput);

    modelGrid.append(fmWrap, factWrap);
    engineCard.append(orLabel, orField, modelGrid);
  }

  // One-click Connection Test
  const testRow = document.createElement('div');
  testRow.style.display = 'flex';
  testRow.style.alignItems = 'center';
  testRow.style.gap = '10px';
  testRow.style.flexWrap = 'wrap';

  const testBtn = document.createElement('button');
  testBtn.type = 'button';
  testBtn.className = 'btn btn-primary';
  const setTestBtnState = (testing: boolean) => {
    testBtn.replaceChildren();
    const txt = document.createElement('span');
    txt.textContent = testing ? tr('正在测试连接...', 'Testing...') : tr('一键测试连接', 'Test connection');
    testBtn.append(createIconElement(testing ? 'refresh' : 'bolt', 14), txt);
  };
  setTestBtnState(false);

  const testStatus = document.createElement('div');
  testStatus.style.display = 'none';

  testBtn.addEventListener('click', async () => {
    const inputs = engineCard.querySelectorAll('input');
    inputs.forEach((inp) => inp.dispatchEvent(new Event('change')));

    const merged = { ...getSettings(), ...currentDraft };
    testBtn.disabled = true;
    setTestBtnState(true);
    testStatus.style.display = 'flex';
    testStatus.className = 'status-banner status-info';
    testStatus.textContent = tr('正在连接 AI 接口验证密钥有效性...', 'Contacting the AI service to check your key...');

    try {
      const res = await testAiConnection(merged);
      if (res.ok) {
        testStatus.className = 'status-banner status-ok';
        testStatus.textContent = tr(`连接成功 · ${res.latencyMs}ms (${res.message || '工作正常'})`, `Connected · ${res.latencyMs}ms (${res.message || 'working'})`);
      } else {
        testStatus.className = 'status-banner status-err';
        testStatus.textContent = tr(`连接失败 · ${res.message || '请检查 API Key 是否正确'}`, `Connection failed · ${res.message || 'check that the API key is correct'}`);
      }
    } catch (err) {
      testStatus.className = 'status-banner status-err';
      testStatus.textContent = tr(`测试异常：${err instanceof Error ? err.message : String(err)}`, `Test error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      testBtn.disabled = false;
      setTestBtnState(false);
    }
  });

  testRow.appendChild(testBtn);
  if (settings.provider === 'gemini') {
    const getKeyLink = document.createElement('a');
    getKeyLink.className = 'btn btn-outline-blue btn-sm';
    getKeyLink.href = 'https://aistudio.google.com/apikey';
    getKeyLink.target = '_blank';
    getKeyLink.rel = 'noopener noreferrer';
    const lkTxt = document.createElement('span');
    lkTxt.textContent = tr('前往 Google AI Studio 免费获取 Key', 'Get a free key from Google AI Studio');
    getKeyLink.append(createIconElement('external', 13), lkTxt);
    testRow.appendChild(getKeyLink);
  }
  engineCard.append(testRow, testStatus);

  container.append(masterCard, engineCard);
}

/* ---------------- TAB 2: 过滤规则与防误伤 ---------------- */
function renderRulesTab(container: HTMLElement): void {
  const settings = getSettings();

  // Top 2-Column Bento Row: Strictness + Auto-Blacklist / Following Exemption
  const topBento = document.createElement('div');
  topBento.className = 'bento-2col';

  const strictCard = document.createElement('div');
  strictCard.className = 'card';

  const sHeader = document.createElement('div');
  sHeader.className = 'card-title';
  sHeader.appendChild(createCardHeading('sliders', tr('判定严格度', 'Strictness')));

  const strictLevels: Array<{ key: StrictnessLevel; label: string; desc: string }> = [
    { key: 'relaxed', label: tr('宽松', 'Relaxed'), desc: tr('仅拦截直球辱骂与高确定性刷屏，最大程度保留辩论自由。', 'Only masks direct abuse and obvious spam; keeps debate as open as possible.') },
    { key: 'standard', label: tr('标准 · 推荐', 'Standard'), desc: tr('结合原帖语境豁免「反讽 / 高级黑 / 引用批评」，精准屏蔽恶意回复。', 'Recommended. Uses the original post as context to allow irony and critical quoting, and masks hostile replies.') },
    { key: 'strict', label: tr('严格', 'Strict'), desc: tr('更积极折叠阴阳怪气、引战煽动与低质灌水，适合清净阅读。', 'Masks snark, flame-baiting and low-effort spam more aggressively for a quieter feed.') },
  ];

  const currentStrict = strictLevels.find((l) => l.key === settings.strictness) ?? strictLevels[1];
  const sHint = document.createElement('p');
  sHint.className = 'card-desc';
  sHint.textContent = currentStrict.desc;

  const strictCapsule = createGlidingCapsule<StrictnessLevel>(
    strictLevels.map((l) => ({ key: l.key, label: l.label })),
    currentStrict.key,
    async (newLevel) => {
      const matched = strictLevels.find((l) => l.key === newLevel) ?? strictLevels[1];
      sHint.textContent = matched.desc;
      await saveSettings({ strictness: newLevel });
    },
    'strictness'
  );

  strictCard.append(sHeader, strictCapsule.element, sHint);

  const safetyCard = document.createElement('div');
  safetyCard.className = 'card';
  const sfHeader = document.createElement('div');
  sfHeader.className = 'card-title';
  sfHeader.appendChild(createCardHeading('check', tr('防误伤与自动拉黑策略', 'False-positive protection & auto-blacklist')));

  const followRow = document.createElement('div');
  followRow.className = 'row-between';
  const followLbl = document.createElement('div');
  followLbl.className = 'row-label';
  const fSt = document.createElement('strong');
  fSt.textContent = tr('自动豁免我已关注的账号 (推荐)', 'Always allow accounts I follow (recommended)');
  const fSp = document.createElement('span');
  fSp.textContent = tr('Following 好友直接放行，零误伤且省额度', 'Replies from accounts you follow are never masked and cost no AI quota');
  followLbl.append(fSt, fSp);
  followRow.append(
    followLbl,
    createSwitch(settings.autoWhitelistFollowing, async (v) => {
      await saveSettings({ autoWhitelistFollowing: v });
    })
  );

  const strikeLabel = document.createElement('span');
  strikeLabel.className = 'field-label';
  strikeLabel.style.marginBottom = '0';
  strikeLabel.textContent = tr('自动记入永久黑名单阈值', 'Auto-blacklist after this many AI flags');

  const strikeCapsule = createGlidingCapsule<number>(
    [
      { key: 1, label: tr('1 次', '1 flag') },
      { key: 2, label: tr('2 次', '2 flags') },
      { key: 3, label: tr('3 次', '3 flags') },
      { key: 0, label: tr('关闭·默认', 'Off · default') },
    ],
    settings.autoBlacklistStrikes,
    async (val) => {
      await saveSettings({ autoBlacklistStrikes: val });
    },
    'strikes'
  );

  safetyCard.append(sfHeader, followRow, strikeLabel, strikeCapsule.element);
  topBento.append(strictCard, safetyCard);

  // Middle Card: Compact 2-Column Switch Tiles
  const catCard = document.createElement('div');
  catCard.className = 'card';
  const cHeader = document.createElement('div');
  cHeader.className = 'card-title';
  cHeader.appendChild(createCardHeading('shield', tr('净化类别与交互按钮开关', 'Filter categories & buttons')));
  catCard.appendChild(cHeader);

  const switchGrid = document.createElement('div');
  switchGrid.className = 'switch-grid-2col';

  const categoryItems: Array<{
    title: string;
    desc: string;
    checked: boolean;
    onToggle: (v: boolean) => Promise<void>;
  }> = [
    {
      title: tr('直球辱骂与人身攻击', 'Direct abuse & personal attacks'),
      desc: tr('拦截脏话咒骂（自动区分引用批评）', 'Masks insults and slurs (quoting to criticize is allowed)'),
      checked: settings.categories.direct_abuse,
      onToggle: async (v) => {
        await saveSettings({ categories: { ...getSettings().categories, direct_abuse: v } });
      },
    },
    {
      title: tr('歪曲事实 / 网评员与极端言论', 'Distortion / paid trolls & extremist talk'),
      desc: tr('识别洗地控评话术及水军矩阵回复', 'Detects coordinated talking points and troll-farm replies'),
      checked: settings.categories.propaganda_troll,
      onToggle: async (v) => {
        await saveSettings({ categories: { ...getSettings().categories, propaganda_troll: v } });
      },
    },
    {
      title: tr('AI 生成废话 (AI Slop)', 'AI-generated slop'),
      desc: tr('折叠复读机总结与骗互动机器人评论', 'Masks parroted summaries and engagement-bait bot replies'),
      checked: settings.categories.ai_slop,
      onToggle: async (v) => {
        await saveSettings({ categories: { ...getSettings().categories, ai_slop: v } });
      },
    },
    {
      title: tr('马一龙广告', 'Elon Ads'),
      desc: tr('屏蔽带「广告」标记的 Starlink、X Premium、X Money、Tesla、Grok 推广帖（本地 0 延迟，不用 AI）', 'Masks posts marked "Ad" for Starlink, X Premium, X Money, Tesla and Grok (local, instant, no AI)'),
      checked: settings.categories.elon_ads,
      onToggle: async (v) => {
        await saveSettings({ categories: { ...getSettings().categories, elon_ads: v } });
        showShieldToast(v ? tr('已开启：屏蔽马一龙广告', 'On: mask Elon Ads') : tr('已关闭：屏蔽马一龙广告', 'Off: mask Elon Ads'));
      },
    },
    {
      title: tr('屏蔽 ID / 昵称含中国国旗 🇨🇳', 'Mask accounts with 🇨🇳 in name or handle'),
      desc: tr('本地 0 延迟拦截（已关注与白名单除外）', 'Local, instant (followed and whitelisted accounts excepted)'),
      checked: settings.blockChinaFlagInId,
      onToggle: async (v) => {
        await saveSettings({ blockChinaFlagInId: v });
        showShieldToast(v ? tr('已开启：屏蔽 ID 含中国国旗 🇨🇳', 'On: mask accounts with 🇨🇳 in name') : tr('已关闭：屏蔽 ID 含中国国旗 🇨🇳', 'Off: mask accounts with 🇨🇳 in name'));
      },
    },
    {
      title: tr('关键词白名单豁免', 'Whitelist keywords'),
      desc: tr('命中「关键词白名单」直接放行 (0 Token)', 'Replies matching a whitelist keyword are always allowed (no AI cost)'),
      checked: settings.whitelistKeywordsEnabled,
      onToggle: async (v) => {
        await saveSettings({ whitelistKeywordsEnabled: v });
        showShieldToast(v ? tr('已开启关键词白名单豁免', 'Whitelist keywords on') : tr('已暂停关键词白名单豁免', 'Whitelist keywords paused'));
      },
    },
    {
      title: tr('自定义屏蔽词', 'Custom block words'),
      desc: tr('本地 0 延迟匹配自定义词与正则', 'Local, instant matching of your words and regexes'),
      checked: settings.categories.custom_keyword,
      onToggle: async (v) => {
        await saveSettings({ categories: { ...getSettings().categories, custom_keyword: v } });
      },
    },
    {
      title: tr('显示推文行内「核查」按钮', 'Show the "Fact check" button on posts'),
      desc: tr('在每条推文底部操作栏显示「核查」按钮，一键调用 Google 搜索与多模态识图查证真伪', 'Adds a "Fact check" button to each post that verifies it with Google Search and image analysis'),
      checked: settings.showFactCheckButton,
      onToggle: async (v) => {
        await saveSettings({ showFactCheckButton: v });
      },
    },
  ];

  for (const item of categoryItems) {
    const tile = document.createElement('div');
    tile.className = 'switch-tile';
    const lbl = document.createElement('div');
    lbl.className = 'row-label';
    const st = document.createElement('strong');
    st.textContent = item.title;
    const sp = document.createElement('span');
    sp.textContent = item.desc;
    lbl.append(st, sp);
    tile.append(lbl, createSwitch(item.checked, (v) => void item.onToggle(v)));
    switchGrid.appendChild(tile);
  }
  catCard.appendChild(switchGrid);

  // Bottom Dual Keyword Editors Grid (Whitelist + Custom Block)
  const editorsGrid = document.createElement('div');
  editorsGrid.className = 'dual-editor-grid';

  const wlKwCard = document.createElement('div');
  wlKwCard.className = 'card';
  const wlKwHeader = document.createElement('div');
  wlKwHeader.className = 'card-title';
  const saveWlKwBtn = document.createElement('button');
  saveWlKwBtn.type = 'button';
  saveWlKwBtn.className = 'btn btn-outline-blue btn-sm';
  const wlSaveTxt = document.createElement('span');
  wlSaveTxt.textContent = tr('保存', 'Save');
  saveWlKwBtn.append(createIconElement('check', 12), wlSaveTxt);
  wlKwHeader.append(createCardHeading('check', tr('关键词白名单 / 正则豁免', 'Whitelist keywords / regexes')), saveWlKwBtn);

  const wlKwDesc = document.createElement('p');
  wlKwDesc.className = 'card-desc';
  wlKwDesc.textContent = tr('每行一条，正文或作者昵称/ID 命中即豁免：', 'One per line. A match in the reply text or the author name/handle always allows it:');

  const wlKwTextarea = document.createElement('textarea');
  wlKwTextarea.className = 'compact-textarea';
  wlKwTextarea.placeholder = tr('例如：\n求出处\n开源\n/^\\[科普\\]/i', 'For example:\nsource?\nopen source\n/^\\[FAQ\\]/i');
  wlKwTextarea.value = (settings.whitelistKeywords || []).join('\n');

  const persistWhitelistKeywords = async (toast = false) => {
    const lines = wlKwTextarea.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    await saveSettings({ whitelistKeywords: lines });
    if (toast) {
      showShieldToast(tr(`已保存 ${lines.length} 条关键词白名单规则`, `Saved ${lines.length} whitelist keyword rules`));
    }
  };

  wlKwTextarea.addEventListener('blur', () => void persistWhitelistKeywords(false));
  saveWlKwBtn.addEventListener('click', () => void persistWhitelistKeywords(true));
  wlKwCard.append(wlKwHeader, wlKwDesc, wlKwTextarea);

  const kwCard = document.createElement('div');
  kwCard.className = 'card';
  const kwHeader = document.createElement('div');
  kwHeader.className = 'card-title';
  const saveKwBtn = document.createElement('button');
  saveKwBtn.type = 'button';
  saveKwBtn.className = 'btn btn-outline-blue btn-sm';
  const kwSaveTxt = document.createElement('span');
  kwSaveTxt.textContent = tr('保存', 'Save');
  saveKwBtn.append(createIconElement('check', 12), kwSaveTxt);
  kwHeader.append(createCardHeading('ban', tr('自定义屏蔽词 / 正则表达式', 'Custom block words / regexes')), saveKwBtn);

  const kwDesc = document.createElement('p');
  kwDesc.className = 'card-desc';
  kwDesc.textContent = tr('每行一条，支持不区分大小写关键词或 /正则/i：', 'One per line. Case-insensitive keywords or /regex/i:');

  const kwTextarea = document.createElement('textarea');
  kwTextarea.className = 'compact-textarea';
  kwTextarea.placeholder = tr('例如：\n电报群\n免费领币\n/加微\\s*[a-zA-Z0-9_-]{5,}/i', 'For example:\ntelegram group\nfree airdrop\n/dm\\s+me\\s+for\\s+\\w+/i');
  kwTextarea.value = (settings.customKeywords || []).join('\n');

  const persistKeywords = async (toast = false) => {
    const lines = kwTextarea.value
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    await saveSettings({ customKeywords: lines });
    if (toast) {
      showShieldToast(tr(`已保存 ${lines.length} 条自定义屏蔽规则`, `Saved ${lines.length} custom block rules`));
    }
  };

  kwTextarea.addEventListener('blur', () => void persistKeywords(false));
  saveKwBtn.addEventListener('click', () => void persistKeywords(true));
  kwCard.append(kwHeader, kwDesc, kwTextarea);

  editorsGrid.append(wlKwCard, kwCard);
  container.append(topBento, catCard, editorsGrid);
}

/* ---------------- TAB 3b: 偏好强化学习 (RL 闭环教学、防误伤门槛校准与个人准则) ---------------- */
function renderRlTab(container: HTMLElement): void {
  const settings = getSettings();
  const entries = getRlFeedbackEntries();
  const baseThresholdMap: Record<StrictnessLevel, number> = {
    strict: 0.55,
    standard: 0.68,
    relaxed: 0.8,
  };
  const baseThresh = baseThresholdMap[settings.strictness] ?? 0.68;

  // Card 1: RL Switches & Dynamic Category Threshold Calibration
  const ctrlCard = document.createElement('div');
  ctrlCard.className = 'card';

  const ctrlHead = document.createElement('div');
  ctrlHead.className = 'card-title';
  const countBadge = document.createElement('span');
  countBadge.className = 'tag';
  const allowCount = entries.filter((e) => e.verdict === 'allow').length;
  const blockCount = entries.filter((e) => e.verdict === 'block').length;
  countBadge.textContent = tr(
    `样本 ${entries.length} (纠错放行 ${allowCount} / 补拦 ${blockCount})`,
    `${entries.length} samples (${allowCount} false pos. / ${blockCount} flagged)`,
  );
  ctrlHead.append(
    createCardHeading(
      'spark',
      tr('偏好强化学习闭环（低误拦优先）', 'Preference learning loop (low false-positive priority)'),
    ),
    countBadge,
  );

  const switchGrid = document.createElement('div');
  switchGrid.className = 'switch-grid-2col';

  const rlSwitches: Array<{
    title: string;
    checked: boolean;
    onChange: (val: boolean) => Promise<void>;
  }> = [
    {
      title: tr('启用相似案例记忆与偏好学习', 'Enable few-shot memory & preference learning'),
      checked: settings.rlEnabled,
      onChange: async (v) => {
        await saveSettings({ rlEnabled: v });
        showShieldToast(
          v
            ? tr('已启用偏好强化学习', 'Preference learning enabled')
            : tr('已暂停偏好强化学习', 'Preference learning paused'),
        );
      },
    },
    {
      title: tr('自动微调分类防误伤灵敏度门槛', 'Auto-calibrate per-category sensitivity thresholds'),
      checked: settings.rlAutoThreshold,
      onChange: async (v) => {
        await saveSettings({ rlAutoThreshold: v });
        showShieldToast(
          v
            ? tr('已开启动态门槛校准', 'Dynamic threshold calibration on')
            : tr('已固定使用全局严格度门槛', 'Using fixed global strictness threshold'),
        );
      },
    },
    {
      title: tr('未屏蔽推文底部显示「补拦」标注按钮', 'Show "Flag" feedback button on unmasked posts'),
      checked: settings.showMissedTeachButton,
      onChange: async (v) => {
        await saveSettings({ showMissedTeachButton: v });
        showShieldToast(
          v
            ? tr('已开启推文底部「补拦」标注按钮', 'Post "Flag" feedback button shown')
            : tr('已隐藏推文底部「补拦」标注按钮', 'Post "Flag" feedback button hidden'),
        );
      },
    },
  ];

  for (const sw of rlSwitches) {
    const tile = document.createElement('div');
    tile.className = 'switch-tile';
    const lbl = document.createElement('div');
    lbl.className = 'row-label';
    const st = document.createElement('strong');
    st.textContent = sw.title;
    lbl.appendChild(st);
    tile.append(lbl, createSwitch(sw.checked, sw.onChange));
    switchGrid.appendChild(tile);
  }

  const calibGrid = document.createElement('div');
  calibGrid.className = 'rl-calib-grid';

  const catLabels: Array<{ key: AiViolationCategory; name: string }> = [
    { key: 'direct_abuse', name: tr('直球辱骂', 'Direct abuse') },
    { key: 'propaganda_troll', name: tr('网评/极端话术', 'Paid troll') },
    { key: 'ai_slop', name: tr('AI 生成废话', 'AI slop') },
  ];

  for (const cat of catLabels) {
    const tile = document.createElement('div');
    tile.className = 'rl-calib-tile';
    const rawOffset = settings.rlCategoryOffsets?.[cat.key] ?? 0;
    const effThresh = getEffectiveCategoryThreshold(baseThresh, cat.key, settings);

    const head = document.createElement('div');
    head.className = 'rl-calib-head';
    const nm = document.createElement('span');
    nm.textContent = cat.name;
    const offTag = document.createElement('span');
    offTag.className = 'tag';
    const offPct = Math.round(rawOffset * 100);
    offTag.textContent = offPct === 0 ? '±0%' : offPct > 0 ? `+${offPct}%` : `${offPct}%`;
    head.append(nm, offTag);

    const meta = document.createElement('div');
    meta.className = 'rl-calib-meta';
    meta.textContent = tr(
      `当前触发阈值 ${Math.round(effThresh * 100)}% (基准 ${Math.round(baseThresh * 100)}%)`,
      `Active threshold ${Math.round(effThresh * 100)}% (base ${Math.round(baseThresh * 100)}%)`,
    );
    tile.append(head, meta);
    calibGrid.appendChild(tile);
  }

  const calibFooter = document.createElement('div');
  calibFooter.className = 'row-between';
  const calibHint = document.createElement('span');
  calibHint.className = 'card-desc';
  calibHint.textContent = tr(
    '点击「纠错放行」将上调对应类别触发阈值 (+3%) 以抑制误拦；点击「补拦」将适度下调阈值 (-2.5%) 以提升召回。',
    'Clicking "False positive" raises that category threshold (+3%) to curb over-blocking; "Flag" lowers it (-2.5%) to improve recall.',
  );

  const resetOffsetsBtn = document.createElement('button');
  resetOffsetsBtn.type = 'button';
  resetOffsetsBtn.className = 'btn btn-sm';
  resetOffsetsBtn.setAttribute('data-rl-action', 'reset-offsets');
  const roTxt = document.createElement('span');
  roTxt.textContent = tr('重置门槛微调', 'Reset thresholds');
  resetOffsetsBtn.append(createIconElement('refresh', 12), roTxt);
  resetOffsetsBtn.addEventListener('click', async () => {
    await saveSettings({
      rlCategoryOffsets: { direct_abuse: 0, propaganda_troll: 0, ai_slop: 0 },
    });
    renderCurrentTabFn?.();
    showShieldToast(tr('已将各类别动态门槛重置为基准值', 'Category thresholds reset to baseline'));
  });

  calibFooter.append(calibHint, resetOffsetsBtn);
  ctrlCard.append(ctrlHead, switchGrid, calibGrid, calibFooter);

  // Split Grid: Left = AI-Distilled Personal Policy Rules | Right = Feedback Sample Pool
  const splitGrid = document.createElement('div');
  splitGrid.className = 'lists-split-grid';

  const ruleCard = document.createElement('div');
  ruleCard.className = 'card list-card-stretch';

  const ruleHead = document.createElement('div');
  ruleHead.className = 'card-title';
  const ruleActions = document.createElement('div');
  ruleActions.style.display = 'inline-flex';
  ruleActions.style.gap = '6px';
  ruleActions.style.flexWrap = 'wrap';

  const distillBtn = document.createElement('button');
  distillBtn.type = 'button';
  distillBtn.className = 'btn btn-primary btn-sm';
  distillBtn.setAttribute('data-rl-action', 'distill-rules');
  const setDistillState = (busy: boolean) => {
    distillBtn.replaceChildren();
    const t = document.createElement('span');
    t.textContent = busy
      ? tr('AI 提炼中...', 'Distilling...')
      : tr('AI 提炼个人准则', 'Distill personal rules');
    distillBtn.append(createIconElement('spark', 12), t);
  };
  setDistillState(false);

  const saveRuleBtn = document.createElement('button');
  saveRuleBtn.type = 'button';
  saveRuleBtn.className = 'btn btn-outline-blue btn-sm';
  saveRuleBtn.setAttribute('data-rl-action', 'save-rules');
  const srTxt = document.createElement('span');
  srTxt.textContent = tr('保存准则', 'Save rules');
  saveRuleBtn.append(createIconElement('check', 12), srTxt);

  ruleActions.append(distillBtn, saveRuleBtn);
  ruleHead.append(createCardHeading('cpu', tr('个人专属判别准则', 'Personal policy rules')), ruleActions);

  const ruleTextarea = document.createElement('textarea');
  ruleTextarea.className = 'rl-rules-textarea';
  ruleTextarea.setAttribute('data-rl-rules-input', 'true');
  ruleTextarea.placeholder = tr(
    '点击上方「AI 提炼个人准则」由大模型自动总结您的容忍边界，或在此直接编辑（每行一条）：\n- 例如：遇到“遥遥领先”配调侃语气的回复一律按反讽放行…',
    'Click "Distill personal rules" to summarize your feedback automatically, or write custom boundary rules here (one per line)...',
  );
  ruleTextarea.value = settings.rlDistilledRules || '';

  const ruleStatus = document.createElement('span');
  ruleStatus.className = 'card-desc';
  ruleStatus.textContent = settings.rlLastDistilledAt
    ? tr(
        `上次提炼: ${new Date(settings.rlLastDistilledAt).toLocaleString('zh-CN')} · 自动注入后续每批 AI 判定`,
        `Last distilled: ${new Date(settings.rlLastDistilledAt).toLocaleString()} · auto-injected into AI batches`,
      )
    : tr(
        '规则会自动随每批评论请求注入 AI 判定上下文（留空则仅使用相似案例记忆与动态门槛）。',
        'Saved rules are injected into every AI moderation batch alongside similar past corrections.',
      );

  saveRuleBtn.addEventListener('click', async () => {
    await saveSettings({ rlDistilledRules: ruleTextarea.value.trim() });
    showShieldToast(tr('已保存个人专属判别准则', 'Saved personal policy rules'));
  });

  distillBtn.addEventListener('click', async () => {
    const currentEntries = getRlFeedbackEntries();
    if (currentEntries.length === 0) {
      showShieldToast(
        tr(
          '请先通过「纠错放行」或「补拦」收集至少 1 条反馈样本',
          'Collect at least 1 feedback sample via "False positive" or "Flag" first',
        ),
      );
      return;
    }
    distillBtn.disabled = true;
    setDistillState(true);
    try {
      const distilled = await distillPersonalPolicyRules(currentEntries, getSettings());
      ruleTextarea.value = distilled;
      ruleStatus.textContent = tr(
        `刚刚提炼完成 (${new Date().toLocaleTimeString('zh-CN')}) · 已自动生效`,
        `Just distilled (${new Date().toLocaleTimeString()}) · active now`,
      );
      showShieldToast(tr('已根据历史纠错样本提炼个人专属准则', 'Distilled personal rules from your feedback'));
    } catch (err) {
      showShieldToast(
        tr(
          `准则提炼失败：${err instanceof Error ? err.message : String(err)}`,
          `Rule distillation failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    } finally {
      distillBtn.disabled = false;
      setDistillState(false);
    }
  });

  ruleCard.append(ruleHead, ruleTextarea, ruleStatus);

  // Right Card: Feedback Memory Pool
  const sampleCard = document.createElement('div');
  sampleCard.className = 'card list-card-stretch';

  const sampleHead = document.createElement('div');
  sampleHead.className = 'card-title';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn btn-danger';
  clearBtn.setAttribute('data-rl-action', 'clear-samples');
  clearBtn.textContent = tr('清空样本', 'Clear all');
  clearBtn.addEventListener('click', async () => {
    await clearRlFeedbackEntries();
    renderCurrentTabFn?.();
    showShieldToast(tr('已清空强化学习纠错样本库', 'Cleared feedback sample memory'));
  });
  sampleHead.append(createCardHeading('list', tr('反馈校准样本库', 'Feedback memory')), clearBtn);

  const sampleBox = document.createElement('div');
  sampleBox.className = 'list-box';
  sampleBox.setAttribute('data-rl-sample-list', 'true');

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'card-desc';
    empty.textContent = tr(
      '暂无反馈样本。遇到误拦时可展开遮罩点击「纠错放行」；遇到漏拦评论时可点击推文底部「补拦」完成标注。',
      'No feedback samples yet. Click "False positive" on an opened mask or "Flag" on any reply to calibrate the shield.',
    );
    sampleBox.appendChild(empty);
  } else {
    const catNameMap: Record<string, string> = {
      direct_abuse: tr('直球辱骂', 'Direct abuse'),
      propaganda_troll: tr('网评话术', 'Paid troll'),
      ai_slop: tr('AI 废话', 'AI slop'),
      normal_or_irony: tr('正常/反讽', 'Normal/irony'),
    };
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'list-item';

      const meta = document.createElement('div');
      meta.className = 'list-meta';

      const primary = document.createElement('div');
      primary.className = 'list-primary';

      const pill = document.createElement('span');
      pill.className = 'rl-verdict-pill';
      pill.setAttribute('data-verdict', entry.verdict);
      pill.textContent =
        entry.verdict === 'allow'
          ? tr('误拦校准', 'False positive')
          : tr('漏拦补录', 'Missed block');

      const catTag = document.createElement('span');
      catTag.className = 'tag';
      catTag.textContent =
        entry.verdict === 'allow' && entry.originalCategory
          ? tr(
              `原判 ${catNameMap[entry.originalCategory] || entry.originalCategory}`,
              `Was ${catNameMap[entry.originalCategory] || entry.originalCategory}`,
            )
          : catNameMap[entry.targetCategory] || entry.targetCategory;

      const textPreview = document.createElement('span');
      textPreview.textContent =
        entry.tweetText.length > 42 ? `${entry.tweetText.slice(0, 42)}…` : entry.tweetText;

      primary.append(pill, catTag, textPreview);

      const sec = document.createElement('div');
      sec.className = 'list-secondary';
      const timeStr = new Date(entry.createdAt).toLocaleString();
      const ctxPrefix = tr('上文: ', 'Context: ');
      sec.textContent = [entry.authorHandle, entry.contextText ? `${ctxPrefix}${entry.contextText}` : '', timeStr]
        .filter(Boolean)
        .join(' · ');

      meta.append(primary, sec);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-danger';
      rmBtn.textContent = tr('移除', 'Remove');
      rmBtn.addEventListener('click', async () => {
        await removeRlFeedbackEntry(entry.id);
        renderCurrentTabFn?.();
      });

      row.append(meta, rmBtn);
      sampleBox.appendChild(row);
    }
  }

  sampleCard.append(sampleHead, sampleBox);
  splitGrid.append(ruleCard, sampleCard);
  container.append(ctrlCard, splitGrid);
}

/* ---------------- TAB 3: 黑白名单管理 (仅列表容器内部滚动) ---------------- */
function renderListsTab(container: HTMLElement): void {
  const blacklist = getBlacklist();
  const whitelist = getWhitelist();

  // Compact Backup Export / Import Row
  const backupCard = document.createElement('div');
  backupCard.className = 'card';
  const bkTopRow = document.createElement('div');
  bkTopRow.className = 'row-between';

  const bkRow = document.createElement('div');
  bkRow.style.display = 'flex';
  bkRow.style.gap = '8px';
  bkRow.style.flexWrap = 'wrap';

  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'btn btn-outline-blue btn-sm';
  const exTxt = document.createElement('span');
  exTxt.textContent = tr('导出 JSON 备份', 'Export JSON backup');
  exportBtn.append(createIconElement('download', 13), exTxt);
  exportBtn.addEventListener('click', () => {
    const jsonStr = exportBackupJson();
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStr = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `x-comment-shield-backup-${dateStr}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    showShieldToast(tr('黑白名单备份已导出下载', 'Backup of your lists downloaded'));
  });

  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.className = 'btn btn-sm';
  const imTxt = document.createElement('span');
  imTxt.textContent = tr('导入 JSON 备份', 'Import JSON backup');
  importBtn.append(createIconElement('upload', 13), imTxt);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.style.display = 'none';

  const bkStatus = document.createElement('div');
  bkStatus.style.display = 'none';

  importBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await importBackupJson(text);
      bkStatus.style.display = 'flex';
      bkStatus.className = 'status-banner status-ok';
      bkStatus.textContent = tr(`导入成功：新增黑名单 ${res.blacklistAdded} 条，白名单 ${res.whitelistAdded} 条`, `Imported: ${res.blacklistAdded} blacklist and ${res.whitelistAdded} whitelist entries added`);
      panelCallbacks.onListsMutated?.();
      renderCurrentTabFn?.();
    } catch (err) {
      bkStatus.style.display = 'flex';
      bkStatus.className = 'status-banner status-err';
      bkStatus.textContent = tr(`导入失败：${err instanceof Error ? err.message : 'JSON 格式无效'}`, `Import failed: ${err instanceof Error ? err.message : 'invalid JSON'}`);
    } finally {
      fileInput.value = '';
    }
  });

  bkRow.append(exportBtn, importBtn, fileInput);
  const bkTitle = document.createElement('div');
  bkTitle.className = 'card-title';
  bkTitle.appendChild(createCardHeading('download', tr('本地备份导出与恢复', 'Local backup & restore')));
  bkTopRow.append(bkTitle, bkRow);
  backupCard.append(bkTopRow, bkStatus);

  // Split 2-Column Blacklist / Whitelist Area (Stretch + Internal Scroll Only)
  const splitGrid = document.createElement('div');
  splitGrid.className = 'lists-split-grid';

  // Blacklist Management Card
  const blCard = document.createElement('div');
  blCard.className = 'card list-card-stretch';
  const blHeader = document.createElement('div');
  blHeader.className = 'card-title';
  const blCountTag = document.createElement('span');
  blCountTag.className = 'tag';
  blCountTag.textContent = tr(`${blacklist.length} 条`, `${blacklist.length}`);
  blHeader.append(createCardHeading('ban', tr('本地永久黑名单', 'Local permanent blacklist')), blCountTag);

  const addBlRow = document.createElement('div');
  addBlRow.className = 'input-group';
  const addBlInput = document.createElement('input');
  addBlInput.type = 'text';
  addBlInput.placeholder = tr('手动添加 @用户名 或 UserID', 'Add @handle or user ID');
  const addBlBtn = document.createElement('button');
  addBlBtn.type = 'button';
  addBlBtn.className = 'btn btn-primary btn-sm';
  const addBlTxt = document.createElement('span');
  addBlTxt.textContent = tr('拉黑', 'Block');
  addBlBtn.append(createIconElement('plus', 13), addBlTxt);

  addBlBtn.addEventListener('click', async () => {
    const raw = addBlInput.value.trim();
    if (!raw) return;
    const isNumeric = /^\d+$/.test(raw);
    const cleanHandle = raw.replace(/^@/, '');
    const entry: BlacklistEntry = {
      userId: isNumeric ? raw : `@${cleanHandle.toLowerCase()}`,
      screenName: isNumeric ? '' : cleanHandle,
      displayName: isNumeric ? `UID:${raw}` : `@${cleanHandle}`,
      reason: '设置面板手动拉黑',
      addedAt: Date.now(),
      source: 'manual',
    };
    await addBlacklist(entry);
    addBlInput.value = '';
    panelCallbacks.onListsMutated?.();
    renderCurrentTabFn?.();
  });
  addBlRow.append(addBlInput, addBlBtn);

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.placeholder = tr('搜索黑名单 (@用户名、昵称、UserID 或原因)...', 'Search blacklist (@handle, name, user ID or reason)...');
  searchInput.value = blacklistSearchQuery;

  const blListBox = document.createElement('div');
  blListBox.className = 'list-box';

  const renderBlacklistRows = () => {
    blListBox.replaceChildren();
    const q = blacklistSearchQuery.trim().toLowerCase();
    const filtered = blacklist.filter((item) => {
      if (!q) return true;
      return (
        item.userId.toLowerCase().includes(q) ||
        item.screenName.toLowerCase().includes(q) ||
        item.displayName.toLowerCase().includes(q) ||
        item.reason.toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'card-desc';
      empty.textContent = q ? tr('没有匹配的黑名单记录', 'No matching blacklist entries') : tr('暂无本地黑名单记录', 'No local blacklist entries yet');
      blListBox.appendChild(empty);
      return;
    }

    const sourceLabelMap: Record<BlacklistEntry['source'], string> = {
      auto: tr('自动拉黑', 'Auto'),
      manual: tr('手动拉黑', 'Manual'),
      cloud: tr('云端同步', 'Cloud'),
    };

    for (const entry of filtered) {
      const itemEl = document.createElement('div');
      itemEl.className = 'list-item';

      const meta = document.createElement('div');
      meta.className = 'list-meta';

      const primary = document.createElement('div');
      primary.className = 'list-primary';

      const nameSpan = document.createElement('span');
      const handlePart = entry.screenName ? `@${entry.screenName}` : '';
      nameSpan.textContent = [entry.displayName, handlePart].filter(Boolean).join(' ') || entry.userId;

      const srcTag = document.createElement('span');
      srcTag.className = 'tag';
      srcTag.textContent = sourceLabelMap[entry.source] || entry.source;

      primary.append(nameSpan, srcTag);

      const secondary = document.createElement('div');
      secondary.className = 'list-secondary';
      secondary.textContent = `ID: ${entry.userId} · ${tr('原因', 'Reason')}: ${trReason(entry.reason || '违规拦截')}`;

      meta.append(primary, secondary);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-danger';
      rmBtn.textContent = tr('移除', 'Remove');
      rmBtn.addEventListener('click', async () => {
        await removeBlacklist(entry.userId);
        panelCallbacks.onListsMutated?.();
        renderCurrentTabFn?.();
      });

      itemEl.append(meta, rmBtn);
      blListBox.appendChild(itemEl);
    }
  };

  searchInput.addEventListener('input', () => {
    blacklistSearchQuery = searchInput.value;
    renderBlacklistRows();
  });

  renderBlacklistRows();
  blCard.append(blHeader, addBlRow, searchInput, blListBox);

  // Whitelist Management Card
  const wlCard = document.createElement('div');
  wlCard.className = 'card list-card-stretch';
  const wlHeader = document.createElement('div');
  wlHeader.className = 'card-title';
  const wlCountTag = document.createElement('span');
  wlCountTag.className = 'tag';
  wlCountTag.textContent = tr(`${whitelist.length} 条`, `${whitelist.length}`);
  wlHeader.append(createCardHeading('check', tr('信任白名单', 'Trusted whitelist')), wlCountTag);

  const addWlRow = document.createElement('div');
  addWlRow.className = 'input-group';
  const addWlInput = document.createElement('input');
  addWlInput.type = 'text';
  addWlInput.placeholder = tr('手动添加 @用户名 或 UserID', 'Add @handle or user ID');
  const addWlBtn = document.createElement('button');
  addWlBtn.type = 'button';
  addWlBtn.className = 'btn btn-outline-blue btn-sm';
  const addWlTxt = document.createElement('span');
  addWlTxt.textContent = tr('加白名单', 'Whitelist');
  addWlBtn.append(createIconElement('plus', 13), addWlTxt);
  addWlBtn.addEventListener('click', async () => {
    const raw = addWlInput.value.trim();
    if (!raw) return;
    const isNumeric = /^\d+$/.test(raw);
    const clean = raw.replace(/^@/, '');
    await addWhitelist(isNumeric ? raw : `@${clean.toLowerCase()}`, isNumeric ? undefined : clean);
    addWlInput.value = '';
    panelCallbacks.onListsMutated?.();
    renderCurrentTabFn?.();
  });
  addWlRow.append(addWlInput, addWlBtn);

  const wlListBox = document.createElement('div');
  wlListBox.className = 'list-box';

  if (whitelist.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'card-desc';
    empty.textContent = tr('暂无手动白名单记录（可在被遮罩推文右上角点击「误判放行」一键添加）', 'No whitelist entries yet (click "Not abuse · allow" on a masked reply to add one)');
    wlListBox.appendChild(empty);
  } else {
    for (const id of whitelist) {
      const row = document.createElement('div');
      row.className = 'list-item';
      const txt = document.createElement('span');
      txt.textContent = id;
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-danger';
      rmBtn.textContent = tr('移除', 'Remove');
      rmBtn.addEventListener('click', async () => {
        await removeWhitelist(id);
        panelCallbacks.onListsMutated?.();
        renderCurrentTabFn?.();
      });
      row.append(txt, rmBtn);
      wlListBox.appendChild(row);
    }
  }

  wlCard.append(wlHeader, addWlRow, wlListBox);
  splitGrid.append(blCard, wlCard);
  container.append(backupCard, splitGrid);
}

/* ---------------- TAB 4: 云端同步与共享订阅 ---------------- */
function renderCloudTab(container: HTMLElement): void {
  const settings = getSettings();

  // GitHub Gist Two-Way Sync Card
  const gistCard = document.createElement('div');
  gistCard.className = 'card';
  const gHeader = document.createElement('div');
  gHeader.className = 'card-title';
  gHeader.appendChild(createCardHeading('cloud', tr('GitHub Gist 多设备双向同步', 'Sync across devices with GitHub Gist')));
  const gDesc = document.createElement('p');
  gDesc.className = 'card-desc';
  gDesc.textContent = tr('通过私有 GitHub Gist 在多台电脑/浏览器间无损合并您的黑白名单：', 'Merge your blacklist and whitelist across computers/browsers through a secret GitHub Gist:');

  const gistFieldsGrid = document.createElement('div');
  gistFieldsGrid.className = 'dual-editor-grid';

  const tokenWrap = document.createElement('div');
  const tokenLabel = document.createElement('label');
  tokenLabel.className = 'field-label';
  tokenLabel.textContent = tr('GitHub Personal Access Token (gist 权限)', 'GitHub Personal Access Token (gist scope)');

  let draftToken = settings.gistToken;
  const tokenField = createPasswordWithEye(
    settings.gistToken,
    tr('ghp_... 或 github_pat_...', 'ghp_... or github_pat_...'),
    async (val) => {
      draftToken = val;
      await saveSettings({ gistToken: val });
    }
  );
  tokenWrap.append(tokenLabel, tokenField);

  const gistIdWrap = document.createElement('div');
  const gistIdLabel = document.createElement('label');
  gistIdLabel.className = 'field-label';
  gistIdLabel.textContent = tr('Gist ID (可选，首次同步自动回填)', 'Gist ID (optional, filled in after the first sync)');
  const gistIdInput = document.createElement('input');
  gistIdInput.type = 'text';
  gistIdInput.placeholder = tr('留空则自动创建私有 Gist', 'Leave empty to create a secret Gist automatically');
  gistIdInput.value = settings.gistId || '';
  gistIdInput.addEventListener('change', async () => {
    await saveSettings({ gistId: gistIdInput.value.trim() });
  });
  gistIdWrap.append(gistIdLabel, gistIdInput);

  gistFieldsGrid.append(tokenWrap, gistIdWrap);

  const gistActionRow = document.createElement('div');
  gistActionRow.style.display = 'flex';
  gistActionRow.style.gap = '10px';
  gistActionRow.style.flexWrap = 'wrap';

  const syncGistBtn = document.createElement('button');
  syncGistBtn.type = 'button';
  syncGistBtn.className = 'btn btn-primary btn-sm';
  const setGistBtnState = (busy: boolean) => {
    syncGistBtn.replaceChildren();
    const txt = document.createElement('span');
    txt.textContent = busy ? tr('正在双向同步...', 'Syncing...') : tr('立即双向同步', 'Sync now');
    syncGistBtn.append(createIconElement('refresh', 13), txt);
  };
  setGistBtnState(false);

  const getTokenLink = document.createElement('a');
  getTokenLink.className = 'btn btn-sm';
  getTokenLink.href = 'https://github.com/settings/tokens';
  getTokenLink.target = '_blank';
  getTokenLink.rel = 'noopener noreferrer';
  const tkTxt = document.createElement('span');
  tkTxt.textContent = tr('创建 GitHub Gist Token', 'Create a GitHub Gist token');
  getTokenLink.append(createIconElement('external', 13), tkTxt);

  const gistStatus = document.createElement('div');
  gistStatus.style.display = 'none';

  syncGistBtn.addEventListener('click', async () => {
    gistCard.querySelectorAll('input').forEach((inp) => inp.dispatchEvent(new Event('change')));
    const mergedSettings = await saveSettings({
      gistToken: draftToken,
      gistId: gistIdInput.value.trim(),
    });

    if (!mergedSettings.gistToken) {
      gistStatus.style.display = 'flex';
      gistStatus.className = 'status-banner status-err';
      gistStatus.textContent = tr('请先填写具有 gist 权限的 GitHub Token', 'Enter a GitHub token with gist scope first');
      return;
    }

    syncGistBtn.disabled = true;
    setGistBtnState(true);
    gistStatus.style.display = 'flex';
    gistStatus.className = 'status-banner status-info';
    gistStatus.textContent = tr('正在与 GitHub Gist 合并黑白名单...', 'Merging your lists with GitHub Gist...');

    try {
      const res = await syncWithGist(mergedSettings);
      if (res.gistId && res.gistId !== mergedSettings.gistId) {
        gistIdInput.value = res.gistId;
        await saveSettings({ gistId: res.gistId });
      }
      gistStatus.className = 'status-banner status-ok';
      gistStatus.textContent = tr(`双向同步完成 · Gist ID: ${res.gistId} · 当前合并记录数: ${res.mergedCount}`, `Sync complete · Gist ID: ${res.gistId} · merged entries: ${res.mergedCount}`);
      panelCallbacks.onListsMutated?.();
    } catch (err) {
      gistStatus.className = 'status-banner status-err';
      gistStatus.textContent = tr(`Gist 同步失败：${err instanceof Error ? err.message : String(err)}`, `Gist sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      syncGistBtn.disabled = false;
      setGistBtnState(false);
    }
  });

  gistActionRow.append(syncGistBtn, getTokenLink);
  gistCard.append(gHeader, gDesc, gistFieldsGrid, gistActionRow, gistStatus);

  // Cloud Shared Blacklist Subscriptions Card
  const subCard = document.createElement('div');
  subCard.className = 'card';
  const subHeader = document.createElement('div');
  subHeader.className = 'card-title';

  const presetRow = document.createElement('div');
  presetRow.style.display = 'flex';
  presetRow.style.gap = '6px';
  presetRow.style.flexWrap = 'wrap';

  const subNameInput = document.createElement('input');
  subNameInput.type = 'text';
  subNameInput.placeholder = tr('订阅源备注名称 (例如：社区水军共享黑名单)', 'Subscription name (e.g. community troll blacklist)');

  const subUrlRow = document.createElement('div');
  subUrlRow.className = 'input-group';
  const subUrlInput = document.createElement('input');
  subUrlInput.type = 'text';
  subUrlInput.placeholder = 'https://raw.githubusercontent.com/.../blocklist.txt';

  for (const tpl of PRESET_SUBSCRIPTION_TEMPLATES) {
    const presetBtn = document.createElement('button');
    presetBtn.type = 'button';
    presetBtn.className = 'btn btn-outline-blue btn-sm';
    presetBtn.textContent = tr('填入预设示例模板', 'Fill in preset');
    presetBtn.title = tpl.name;
    presetBtn.addEventListener('click', () => {
      subNameInput.value = tpl.name;
      subUrlInput.value = tpl.url;
    });
    presetRow.appendChild(presetBtn);
  }

  subHeader.append(createCardHeading('list', tr('云端共享黑名单订阅 (URL)', 'Shared blacklist subscriptions (URL)')), presetRow);
  const subDesc = document.createElement('p');
  subDesc.className = 'card-desc';
  subDesc.textContent = tr('支持订阅社区维护的 .txt / .csv (每行一个 UserID 或 @handle) 与 .json Raw 链接：', 'Subscribe to raw .txt / .csv (one user ID or @handle per line) or .json links from maintainers you trust:');

  const addSubBtn = document.createElement('button');
  addSubBtn.type = 'button';
  addSubBtn.className = 'btn btn-outline-blue btn-sm';
  const addSubTxt = document.createElement('span');
  addSubTxt.textContent = tr('添加订阅', 'Add subscription');
  addSubBtn.append(createIconElement('plus', 13), addSubTxt);

  addSubBtn.addEventListener('click', async () => {
    const url = subUrlInput.value.trim();
    if (!/^https?:\/\//i.test(url)) {
      showShieldToast(tr('请输入以 http:// 或 https:// 开头的有效订阅链接', 'Enter a valid link starting with http:// or https://'));
      return;
    }
    const curr = getSettings().subscriptions || [];
    if (curr.some((s) => s.url === url)) {
      showShieldToast(tr('该订阅 URL 已在列表中', 'That subscription URL is already in the list'));
      return;
    }
    const newSub: SubscriptionSource = {
      url,
      name: subNameInput.value.trim() || url.split('/').pop() || tr('共享黑名单订阅', 'Shared blacklist subscription'),
      enabled: true,
    };
    await saveSettings({ subscriptions: [...curr, newSub] });
    subUrlInput.value = '';
    subNameInput.value = '';
    renderCurrentTabFn?.();
  });
  subUrlRow.append(subUrlInput, addSubBtn);

  const subInputGrid = document.createElement('div');
  subInputGrid.className = 'sub-input-grid';
  subInputGrid.append(subNameInput, subUrlRow);

  const subListBox = document.createElement('div');
  subListBox.className = 'sub-list-box';
  const subs = settings.subscriptions || [];

  if (subs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'card-desc';
    empty.textContent = tr('暂未添加云端订阅源，可点击右上角「填入预设示例模板」或粘贴 GitHub Raw 黑名单链接', 'No subscriptions yet. Paste a raw blacklist link from a maintainer you trust.');
    subListBox.appendChild(empty);
  } else {
    subs.forEach((sub, idx) => {
      const row = document.createElement('div');
      row.className = 'list-item';

      const meta = document.createElement('div');
      meta.className = 'list-meta';
      const primary = document.createElement('div');
      primary.className = 'list-primary';
      const nm = document.createElement('span');
      nm.textContent = sub.name;
      const cntTag = document.createElement('span');
      cntTag.className = 'tag';
      cntTag.textContent = tr(`已同步 ${sub.count ?? 0} 个 ID`, `${sub.count ?? 0} IDs synced`);
      primary.append(nm, cntTag);

      const sec = document.createElement('div');
      sec.className = 'list-secondary';
      const syncTime = sub.lastSyncedAt
        ? tr(`上次更新: ${new Date(sub.lastSyncedAt).toLocaleString('zh-CN')}`, `Last updated: ${new Date(sub.lastSyncedAt).toLocaleString('en-US')}`)
        : tr('尚未拉取', 'Not fetched yet');
      sec.textContent = `${sub.url} · ${syncTime}`;
      meta.append(primary, sec);

      const rightBox = document.createElement('div');
      rightBox.style.display = 'flex';
      rightBox.style.alignItems = 'center';
      rightBox.style.gap = '8px';
      rightBox.style.flexShrink = '0';

      const toggle = createSwitch(sub.enabled, async (v) => {
        const list = [...getSettings().subscriptions];
        if (list[idx]) {
          list[idx] = { ...list[idx], enabled: v };
          await saveSettings({ subscriptions: list });
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = tr('移除', 'Remove');
      delBtn.addEventListener('click', async () => {
        const list = getSettings().subscriptions.filter((_, i) => i !== idx);
        await saveSettings({ subscriptions: list });
        renderCurrentTabFn?.();
      });

      rightBox.append(toggle, delBtn);
      row.append(meta, rightBox);
      subListBox.appendChild(row);
    });
  }

  const syncAllBtn = document.createElement('button');
  syncAllBtn.type = 'button';
  syncAllBtn.className = 'btn btn-primary btn-sm';
  syncAllBtn.style.alignSelf = 'flex-start';
  const setSyncAllState = (busy: boolean) => {
    syncAllBtn.replaceChildren();
    const txt = document.createElement('span');
    txt.textContent = busy ? tr('正在拉取订阅源...', 'Fetching...') : tr('更新全部订阅源', 'Update all subscriptions');
    syncAllBtn.append(createIconElement('refresh', 13), txt);
  };
  setSyncAllState(false);

  const subStatus = document.createElement('div');
  subStatus.style.display = 'none';

  syncAllBtn.addEventListener('click', async () => {
    const current = getSettings();
    if (!current.subscriptions.some((s) => s.enabled)) {
      subStatus.style.display = 'flex';
      subStatus.className = 'status-banner status-err';
      subStatus.textContent = tr('请先添加并启用至少一个订阅源 URL', 'Add and enable at least one subscription URL first');
      return;
    }

    syncAllBtn.disabled = true;
    setSyncAllState(true);
    subStatus.style.display = 'flex';
    subStatus.className = 'status-banner status-info';
    subStatus.textContent = tr('正在同步云端黑名单 ID...', 'Syncing cloud blacklist IDs...');

    try {
      const res = await syncAllSubscriptions(current);
      await saveSettings({ subscriptions: res.updatedSources });
      subStatus.className = 'status-banner status-ok';
      subStatus.textContent = tr(`更新完成 · 共加载 ${res.totalIds} 个云端黑名单账号 ID`, `Updated · ${res.totalIds} cloud blacklist IDs loaded`);
      panelCallbacks.onListsMutated?.();
      renderCurrentTabFn?.();
    } catch (err) {
      subStatus.className = 'status-banner status-err';
      subStatus.textContent = tr(`订阅拉取失败：${err instanceof Error ? err.message : String(err)}`, `Subscription fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      syncAllBtn.disabled = false;
      setSyncAllState(false);
    }
  });

  subCard.append(subHeader, subDesc, subInputGrid, subListBox, syncAllBtn, subStatus);
  container.append(gistCard, subCard);
}

/* ---------------- TAB 5: 高级设置 (统一液态胶囊滑动条样式，无独立步进器/原生滑块) ---------------- */
function renderAdvancedTab(container: HTMLElement): void {
  const settings = getSettings();

  // Card 1: 推理强度
  const thinkingCard = document.createElement('div');
  thinkingCard.className = 'card';

  const thinkingOptions: Array<{
    key: FactCheckThinkingLevel;
    label: string;
    badge: string;
    desc: string;
  }> = [
    {
      key: 'low',
      label: tr('快速 · 默认', 'Fast · default'),
      badge: tr('快速 (默认)', 'Fast (default)'),
      desc: tr('最适合日常快速查证：延迟最低、极少超时，同时支持 Google 搜索与多模态识图。', 'Best for everyday checks: lowest latency, rarely times out, still uses Google Search and image analysis.'),
    },
    {
      key: 'medium',
      label: tr('均衡', 'Balanced'),
      badge: tr('均衡', 'Balanced'),
      desc: tr('适度增加推理深度，适合多条线索或中长文本推文查证，耗时略高于快速模式。', 'More reasoning for posts with several claims or longer text; a bit slower than Fast.'),
    },
    {
      key: 'high',
      label: tr('深度', 'Deep'),
      badge: tr('深度', 'Deep'),
      desc: tr('完整推理链深度核查，适合复杂争议事件；单次耗时可能达 25~60 秒，建议搭配较长核查时间上限。', 'Full reasoning for complex, disputed events; can take 25–60 s, so pair it with a longer time limit.'),
    },
    {
      key: 'xhigh',
      label: tr('极深', 'Maximum'),
      badge: tr('极深', 'Maximum'),
      desc: tr('极限多步推理深度，耗时与 Token 消耗最高，建议仅在疑难复杂谣言溯源时临时开启。', 'Maximum multi-step reasoning with the highest time and token cost; use it only for hard-to-trace rumors.'),
    },
  ];

  const thHeader = document.createElement('div');
  thHeader.className = 'card-title';
  const thTag = document.createElement('span');
  thTag.className = 'tag';
  const currentThOpt =
    thinkingOptions.find((o) => o.key === settings.factCheckThinkingLevel) ?? thinkingOptions[0];
  thTag.textContent = currentThOpt.badge;
  thHeader.append(createCardHeading('cpu', tr('事实核查推理强度', 'Fact-check reasoning effort')), thTag);

  const thHint = document.createElement('p');
  thHint.className = 'card-desc';
  thHint.textContent = currentThOpt.desc;

  const thCapsule = createGlidingCapsule<FactCheckThinkingLevel>(
    thinkingOptions.map((o) => ({ key: o.key, label: o.label })),
    currentThOpt.key,
    async (nextLevel) => {
      const matched = thinkingOptions.find((o) => o.key === nextLevel) ?? thinkingOptions[0];
      thTag.textContent = matched.badge;
      thHint.textContent = matched.desc;
      await saveSettings({ factCheckThinkingLevel: nextLevel });
      showShieldToast(tr(`推理强度已切换为：${matched.badge}`, `Reasoning effort set to: ${matched.badge}`));
    },
    'thinking'
  );

  thinkingCard.append(thHeader, thCapsule.element, thHint);

  // Card 2: 核查时间上限与自动重试 (同款液态胶囊滑动条)
  const timeoutCard = document.createElement('div');
  timeoutCard.className = 'card';

  const toHeader = document.createElement('div');
  toHeader.className = 'card-title';
  const toTag = document.createElement('span');
  toTag.className = 'tag';
  toTag.textContent = tr(`${settings.factCheckTimeoutSec} 秒`, `${settings.factCheckTimeoutSec} s`);
  toHeader.append(createCardHeading('clock', tr('核查时间上限与容错', 'Time limit & retries')), toTag);

  const toPresets: Array<{ key: number; label: string }> = [
    { key: 30, label: tr('30 秒', '30 s') },
    { key: 45, label: tr('45 秒', '45 s') },
    { key: 60, label: tr('60 秒', '60 s') },
    { key: 90, label: tr('90 秒 · 默认', '90 s · default') },
    { key: 120, label: tr('120 秒', '120 s') },
    { key: 180, label: tr('180 秒', '180 s') },
  ];

  const toCapsule = createGlidingCapsule<number>(
    toPresets,
    settings.factCheckTimeoutSec,
    async (sec) => {
      toTag.textContent = tr(`${sec} 秒`, `${sec} s`);
      await saveSettings({ factCheckTimeoutSec: sec });
      showShieldToast(tr(`核查时间上限已设为 ${sec} 秒`, `Fact-check time limit set to ${sec} s`));
    },
    'timeout'
  );

  const toDesc = document.createElement('p');
  toDesc.className = 'card-desc';
  toDesc.textContent = tr('单次核查最长等待时间（可点击或横向拖动胶囊切换）；平时返回很快时不会多等。', 'Longest wait for one fact check (click or drag to change). Fast answers never wait longer.');

  const divider = document.createElement('div');
  divider.className = 'divider';

  const retryRow = document.createElement('div');
  retryRow.className = 'row-between';
  const retryLbl = document.createElement('div');
  retryLbl.className = 'row-label';
  const rSt = document.createElement('strong');
  rSt.textContent = tr('瞬时网络波动自动重试 (默认开启)', 'Retry once on brief network errors (on by default)');
  const rSp = document.createElement('span');
  rSp.textContent = tr('25 秒内若遇短暂断流或服务繁忙 (502/503/504)，自动间隔 0.6 秒重连 1 次', 'If a brief disconnect or busy error (502/503/504) happens within 25 s, retry once after 0.6 s');
  retryLbl.append(rSt, rSp);
  retryRow.append(
    retryLbl,
    createSwitch(settings.factCheckAutoRetry, async (v) => {
      await saveSettings({ factCheckAutoRetry: v });
      showShieldToast(v ? tr('已开启核查自动重试', 'Auto-retry on') : tr('已关闭核查自动重试', 'Auto-retry off'));
    })
  );

  timeoutCard.append(toHeader, toCapsule.element, toDesc, divider, retryRow);

  // Card 3: 配图拉取时间和质量 (统一胶囊滑动条样式)
  const imgCard = document.createElement('div');
  imgCard.className = 'card';

  const imgMasterRow = document.createElement('div');
  imgMasterRow.className = 'row-between';
  const imgMasterLbl = document.createElement('div');
  imgMasterLbl.className = 'row-label';
  const imSt = document.createElement('strong');
  imSt.textContent = tr('启用推文配图多模态核查 (默认开启)', 'Include images in fact checks (on by default)');
  const imSp = document.createElement('span');
  imSp.textContent = tr('自动抓取配图送入模型识破旧图新编与 PS 伪造；关闭后仅核查文字，速度极快', 'Sends post images to the model to catch recycled or edited photos; turn off for fast text-only checks');
  imgMasterLbl.append(imSt, imSp);

  const imgSubControls = document.createElement('div');
  imgSubControls.style.display = 'flex';
  imgSubControls.style.flexDirection = 'column';
  imgSubControls.style.gap = '9px';
  imgSubControls.style.paddingTop = '10px';
  imgSubControls.style.borderTop = '1px solid var(--dg-border)';
  if (!settings.factCheckIncludeImages) {
    imgSubControls.classList.add('controls-disabled');
  }

  imgMasterRow.append(
    imgMasterLbl,
    createSwitch(settings.factCheckIncludeImages, async (v) => {
      imgSubControls.classList.toggle('controls-disabled', !v);
      await saveSettings({ factCheckIncludeImages: v });
      showShieldToast(v ? tr('已开启推文配图多模态核查', 'Image checks on') : tr('已切换为仅核查推文文字', 'Checking text only'));
    })
  );

  const imgQualityOptions: Array<{
    key: FactCheckImageQuality;
    label: string;
    badge: string;
    desc: string;
  }> = [
    {
      key: 'low',
      label: tr('省流极速 (小图)', 'Data saver (small)'),
      badge: tr('省流小图', 'Small images'),
      desc: tr('拉取 X 小图 (680px) 并以低视觉分辨率识图：传图最快、极难超时，适合看大场景。', 'Fetches small X images (680px) at low resolution: fastest, rarely times out, good for overall scenes.'),
    },
    {
      key: 'medium',
      label: tr('标准均衡 · 默认', 'Balanced · default'),
      badge: tr('标准均衡', 'Balanced'),
      desc: tr('拉取 X 中图 (1200px) 并以中等分辨率识图：清晰度足以识别水印/日期，速度与准确率最佳平衡。', 'Fetches medium X images (1200px) at medium resolution: sharp enough for watermarks and dates, best balance of speed and accuracy.'),
    },
    {
      key: 'high',
      label: tr('高清大图 (细节)', 'High detail (large)'),
      badge: tr('高清大图', 'Large images'),
      desc: tr('拉取 X 高清大图 (2048px) 并以高视觉分辨率识图：适合看清密集截图文字，但耗时略高。', 'Fetches large X images (2048px) at high resolution: good for dense screenshot text, but slower.'),
    },
  ];

  const iqHeader = document.createElement('div');
  iqHeader.className = 'row-between';
  const iqLabel = document.createElement('span');
  iqLabel.className = 'field-label';
  iqLabel.style.marginBottom = '0';
  iqLabel.textContent = tr('配图拉取与识图质量', 'Image quality');

  const currIq =
    imgQualityOptions.find((o) => o.key === settings.factCheckImageQuality) ?? imgQualityOptions[1];
  const iqTag = document.createElement('span');
  iqTag.className = 'tag';
  iqTag.textContent = currIq.badge;
  iqHeader.append(iqLabel, iqTag);

  const iqHint = document.createElement('p');
  iqHint.className = 'card-desc';
  iqHint.textContent = currIq.desc;

  const iqCapsule = createGlidingCapsule<FactCheckImageQuality>(
    imgQualityOptions.map((o) => ({ key: o.key, label: o.label })),
    currIq.key,
    async (quality) => {
      const matched = imgQualityOptions.find((o) => o.key === quality) ?? imgQualityOptions[1];
      iqTag.textContent = matched.badge;
      iqHint.textContent = matched.desc;
      await saveSettings({ factCheckImageQuality: quality });
      showShieldToast(tr(`配图质量已设为：${matched.label}`, `Image quality set to: ${matched.label}`));
    },
    'image-quality'
  );

  const imgToHeader = document.createElement('div');
  imgToHeader.className = 'row-between';
  imgToHeader.style.paddingTop = '2px';
  const imgToLabel = document.createElement('span');
  imgToLabel.className = 'field-label';
  imgToLabel.style.marginBottom = '0';
  imgToLabel.textContent = tr('单张配图拉取时间上限（超时自动跳过图片继续核查文字）', 'Time limit per image (on timeout the image is skipped and the text is still checked)');

  const imgToTag = document.createElement('span');
  imgToTag.className = 'tag';
  imgToTag.textContent = tr(`${settings.factCheckImageTimeoutSec} 秒`, `${settings.factCheckImageTimeoutSec} s`);
  imgToHeader.append(imgToLabel, imgToTag);

  const imgToPresets: Array<{ key: number; label: string }> = [
    { key: 4, label: tr('4 秒', '4 s') },
    { key: 8, label: tr('8 秒 · 默认', '8 s · default') },
    { key: 12, label: tr('12 秒', '12 s') },
    { key: 20, label: tr('20 秒', '20 s') },
    { key: 30, label: tr('30 秒', '30 s') },
  ];

  const imgToCapsule = createGlidingCapsule<number>(
    imgToPresets,
    settings.factCheckImageTimeoutSec,
    async (sec) => {
      imgToTag.textContent = tr(`${sec} 秒`, `${sec} s`);
      await saveSettings({ factCheckImageTimeoutSec: sec });
      showShieldToast(tr(`配图拉取上限已设为 ${sec} 秒`, `Image time limit set to ${sec} s`));
    },
    'image-timeout'
  );

  imgSubControls.append(iqHeader, iqCapsule.element, iqHint, imgToHeader, imgToCapsule.element);
  imgCard.append(imgMasterRow, imgSubControls);

  // Card 4: 一键恢复推荐默认设置
  const resetCard = document.createElement('div');
  resetCard.className = 'card';
  const resetRow = document.createElement('div');
  resetRow.className = 'row-between';
  const resetLbl = document.createElement('div');
  resetLbl.className = 'row-label';
  const rsTitle = document.createElement('strong');
  rsTitle.textContent = tr('推荐默认参数方案', 'Recommended defaults');
  const rsDesc = document.createElement('span');
  rsDesc.textContent = tr('快速推理 (low) · 90 秒总上限 · 开启配图 (标准均衡 / 8 秒上限) · 开启自动重试', 'Fast reasoning (low) · 90 s limit · images on (balanced / 8 s limit) · auto-retry on');
  resetLbl.append(rsTitle, rsDesc);

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'btn btn-outline-blue btn-sm';
  const rsBtnTxt = document.createElement('span');
  rsBtnTxt.textContent = tr('恢复默认设置', 'Restore defaults');
  resetBtn.append(createIconElement('refresh', 13), rsBtnTxt);
  resetBtn.addEventListener('click', async () => {
    await saveSettings({
      factCheckThinkingLevel: 'low',
      factCheckTimeoutSec: 90,
      factCheckIncludeImages: true,
      factCheckImageTimeoutSec: 8,
      factCheckImageQuality: 'medium',
      factCheckAutoRetry: true,
    });
    renderCurrentTabFn?.();
    showShieldToast(tr('已恢复高级设置默认推荐配置', 'Advanced settings restored to the recommended defaults'));
  });

  resetRow.append(resetLbl, resetBtn);
  resetCard.appendChild(resetRow);

  container.append(thinkingCard, timeoutCard, imgCard, resetCard);
}

/* ---------------- TAB 6: 数据统计看板 (Bento Typography) ---------------- */
function renderStatsTab(container: HTMLElement): void {
  const stats = getStats();
  const localBlocked = stats.localBlocked || 0;
  const aiBlocked = stats.aiBlocked || 0;
  const aiEvaluated = stats.aiEvaluated || 0;
  const factChecked = stats.factChecked || 0;

  const totalProcessed = localBlocked + aiEvaluated;
  const estimatedBatchedCalls = aiEvaluated > 0 ? Math.ceil(aiEvaluated / 6) : 0;
  const savedPct =
    totalProcessed > 0
      ? Math.min(99, Math.max(0, Math.round(((totalProcessed - estimatedBatchedCalls) / totalProcessed) * 100)))
      : 0;

  const grid = document.createElement('div');
  grid.className = 'stats-grid';

  const metrics: Array<{ label: string; value: string; tone?: 'green' | 'accent' }> = [
    { label: tr('本地漏斗免费拦截 (0 Token)', 'Masked locally (no AI cost)'), value: String(localBlocked), tone: 'green' },
    { label: tr('AI 语义精准拦截', 'Masked by AI'), value: String(aiBlocked), tone: 'accent' },
    { label: tr('AI 累计评估评论', 'Replies checked by AI'), value: String(aiEvaluated) },
    { label: tr('手动事实核查次数', 'Fact checks run'), value: String(factChecked), tone: 'accent' },
  ];

  for (const m of metrics) {
    const sc = document.createElement('div');
    sc.className = 'stat-card';

    const eyebrow = document.createElement('div');
    eyebrow.className = 'stat-eyebrow';
    const dot = document.createElement('span');
    dot.className = m.tone === 'green' ? 'stat-dot green' : 'stat-dot';
    const lbl = document.createElement('span');
    lbl.textContent = m.label;
    eyebrow.append(dot, lbl);

    const val = document.createElement('div');
    val.className =
      m.tone === 'green'
        ? 'stat-value green'
        : m.tone === 'accent'
        ? 'stat-value accent'
        : 'stat-value';
    val.textContent = m.value;

    sc.append(eyebrow, val);
    grid.appendChild(sc);
  }

  const savingCard = document.createElement('div');
  savingCard.className = 'card';
  const svHeader = document.createElement('div');
  svHeader.className = 'row-between';
  const svTitle = document.createElement('div');
  svTitle.className = 'card-title';
  svTitle.appendChild(createCardHeading('chart', tr('多级漏斗与批量合并节流效率', 'Filter funnel & batching efficiency')));
  const svPct = document.createElement('span');
  svPct.style.fontFamily = 'var(--dg-mono)';
  svPct.style.fontVariantNumeric = 'tabular-nums';
  svPct.style.fontSize = '15px';
  svPct.style.fontWeight = '700';
  svPct.style.color = '#10b981';
  svPct.textContent = tr(`已节省约 ${savedPct}% 请求`, `~${savedPct}% of requests saved`);
  svHeader.append(svTitle, svPct);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = 'progress-fill';
  fill.style.width = `${savedPct}%`;
  track.appendChild(fill);

  const svDesc = document.createElement('p');
  svDesc.className = 'card-desc';
  svDesc.textContent =
    tr('通过「黑白名单 O(1) 缓存 → 本地词库与无害短评秒放 → 视口 IntersectionObserver 懒加载 → Gemini Decision 1 批量 0 输出 Token 评估」五层架构，屏幕外未浏览评论消耗为 0。', 'Five layers (list cache → local rules and harmless-reply bypass → viewport lazy loading → batched Gemini Decision 1 with no output tokens) mean replies you never scroll to cost nothing.');

  savingCard.append(svHeader, track, svDesc);
  container.append(grid, savingCard);
}

/**
 * Mounts the Shadow DOM Settings Control Panel and floating badge into the page.
 */
/** Test-only accessor: the panel's shadow root is closed, so host.shadowRoot is null. */
export function getSettingsShadowRootForTests(): ShadowRoot | null {
  return shadowRootRef;
}

export function initSettingsPanel(callbacks: SettingsPanelCallbacks = {}): void {
  panelCallbacks = callbacks;
  if (typeof document === 'undefined' || !document.body) return;

  ensureSidebarTrigger();

  if (document.getElementById(HOST_ID) && shadowRootRef) {
    refreshFloatingBadgeStats();
    return;
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  document.body.appendChild(host);

  // Closed so x.com's own scripts cannot reach into the panel (API key / token inputs).
  const shadow = host.attachShadow({ mode: 'closed' });
  shadowRootRef = shadow;

  const style = document.createElement('style');
  style.textContent = getShadowStyles();

  // Floating Bottom-Right Shield Badge (draggable + minimizable)
  const fab = document.createElement('div');
  fab.className = 'floating-fab';
  fab.setAttribute('data-minimized', 'false');
  fab.setAttribute('data-theme', detectXTheme());
  fab.title = tr('打开 X Comment Shield 净化设置 (可拖动位置)', 'Open X Comment Shield settings (drag to move)');
  fabRef = fab;

  const fabDot = document.createElement('span');
  fabDot.className = 'status-dot';
  fabDotRef = fabDot;

  const fabIcon = createIconElement('shield', 15);
  fabIcon.classList.add('fab-shield-icon');

  const fabText = document.createElement('span');
  fabText.className = 'fab-text';
  fabText.textContent = tr('净化', 'Shield');

  const fabCount = document.createElement('span');
  fabCount.className = 'fab-count';
  floatingCountRef = fabCount;

  const fabMinBtn = document.createElement('button');
  fabMinBtn.type = 'button';
  fabMinBtn.className = 'fab-min-btn';
  fabMinBtn.title = tr('最小化/展开悬浮徽标', 'Minimize / expand the floating badge');
  const setMinBtnIcon = (min: boolean) => {
    fabMinBtn.replaceChildren(createIconElement(min ? 'plus' : 'minus', 11));
  };
  setMinBtnIcon(false);

  fabMinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isMin = fab.getAttribute('data-minimized') === 'true';
    const nextMin = !isMin;
    fab.setAttribute('data-minimized', nextMin ? 'true' : 'false');
    setMinBtnIcon(nextMin);
  });

  fab.append(fabDot, fabIcon, fabText, fabCount, fabMinBtn);

  // Dragging logic with click-threshold discrimination
  let isDragging = false;
  let movedDuringDrag = false;
  let startX = 0;
  let startY = 0;
  let startRight = 18;
  let startBottom = 20;

  fab.addEventListener('pointerdown', (e) => {
    if (e.target === fabMinBtn || fabMinBtn.contains(e.target as Node)) return;
    isDragging = true;
    movedDuringDrag = false;
    startX = e.clientX;
    startY = e.clientY;
    const rect = fab.getBoundingClientRect();
    startRight = window.innerWidth - rect.right;
    startBottom = window.innerHeight - rect.bottom;
    fab.setPointerCapture?.(e.pointerId);
  });

  fab.addEventListener('pointermove', (e) => {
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

  fab.addEventListener('pointerup', (e) => {
    if (!isDragging) return;
    isDragging = false;
    fab.releasePointerCapture?.(e.pointerId);
    if (!movedDuringDrag && e.target !== fabMinBtn && !fabMinBtn.contains(e.target as Node)) {
      openSettingsPanel();
    }
  });

  // Modal Structure
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.setAttribute('data-open', 'false');
  modalBackdropRef = backdrop;

  const shell = document.createElement('div');
  shell.className = 'modal-shell';
  shell.setAttribute('data-theme', detectXTheme());
  modalShellRef = shell;
  shell.addEventListener('click', (e) => e.stopPropagation());

  shell.addEventListener('pointermove', (e) => {
    if (backdrop.getAttribute('data-open') !== 'true') return;
    const rect = shell.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      shell.style.setProperty('--ptr-x', `${Math.round(e.clientX - rect.left)}px`);
      shell.style.setProperty('--ptr-y', `${Math.round(e.clientY - rect.top)}px`);
    }
  });

  backdrop.addEventListener('click', () => closeSettingsPanel());

  if (!escListenerBound) {
    escListenerBound = true;
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalBackdropRef?.getAttribute('data-open') === 'true') {
        closeSettingsPanel();
      }
    });
  }

  const header = document.createElement('div');
  header.className = 'modal-header';

  const brand = document.createElement('div');
  brand.className = 'brand-title';

  const emblem = document.createElement('div');
  emblem.className = 'brand-emblem';
  emblem.appendChild(createIconElement('shield', 19));

  const brandTextWrap = document.createElement('div');
  brandTextWrap.className = 'brand-text-wrap';
  const brandName = document.createElement('h2');
  brandName.className = 'brand-name';
  brandName.textContent = 'X Comment Shield';
  const brandSub = document.createElement('div');
  brandSub.className = 'brand-eyebrow';
  brandSub.textContent = tr('OPTICAL FILTER & FACT ENGINE · 智能评论净化与联网核查', 'OPTICAL FILTER & FACT ENGINE · Comment filtering & fact checks');
  brandTextWrap.append(brandName, brandSub);
  brand.append(emblem, brandTextWrap);

  const headerRight = document.createElement('div');
  headerRight.className = 'header-right';

  const statusPill = document.createElement('div');
  statusPill.className = 'header-status-pill';
  const statusDot = document.createElement('span');
  statusDot.className = 'status-dot';
  headerStatusDotRef = statusDot;
  const statusTxt = document.createElement('span');
  headerStatusTextRef = statusTxt;
  statusPill.append(statusDot, statusTxt);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'close-btn';
  closeBtn.appendChild(createIconElement('close', 15));
  closeBtn.title = tr('关闭设置面板', 'Close settings');
  closeBtn.setAttribute('aria-label', tr('关闭设置面板', 'Close settings'));
  closeBtn.addEventListener('click', () => closeSettingsPanel());

  const langSelect = document.createElement('select');
  langSelect.className = 'lang-select';
  langSelect.title = '界面语言 / Language';
  langSelect.setAttribute('aria-label', '界面语言 / Language');
  for (const opt of [
    { value: 'zh', label: '中文' },
    { value: 'en', label: 'English' },
  ] as Array<{ value: UiLanguage; label: string }>) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    langSelect.appendChild(o);
  }
  langSelect.value = getSettings().uiLanguage;
  langSelect.addEventListener('change', async () => {
    const val: UiLanguage = langSelect.value === 'en' ? 'en' : 'zh';
    if (val === getSettings().uiLanguage) return;
    await saveSettings({ uiLanguage: val });
    // Rebuild after the change event finishes, since it replaces this <select>.
    setTimeout(() => {
      rebuildSettingsPanel();
      ensureSidebarTrigger();
      showShieldToast(tr('界面语言已切换为中文', 'Interface language set to English'));
    }, 0);
  });

  headerRight.append(langSelect, statusPill, closeBtn);
  header.append(brand, headerRight);

  // Two-Column Master-Detail Workspace (Vertical Navigation Rail + Content Stage)
  const workspace = document.createElement('div');
  workspace.className = 'modal-workspace';

  const navRail = document.createElement('nav');
  navRail.className = 'nav-rail';
  navRail.setAttribute('aria-label', tr('设置导航', 'Settings navigation'));

  const railLabel = document.createElement('div');
  railLabel.className = 'rail-section-label';
  railLabel.textContent = 'MODULES';
  navRail.appendChild(railLabel);

  const tabs: Array<{ key: TabKey; icon: IconName; label: string }> = [
    { key: 'api', icon: 'bolt', label: tr('快速配置', 'Quick setup') },
    { key: 'rules', icon: 'sliders', label: tr('过滤规则', 'Filter rules') },
    { key: 'rl', icon: 'spark', label: tr('强化学习', 'AI learning') },
    { key: 'lists', icon: 'list', label: tr('黑白名单', 'Lists') },
    { key: 'cloud', icon: 'cloud', label: tr('云端同步', 'Cloud sync') },
    { key: 'advanced', icon: 'cpu', label: tr('高级设置', 'Advanced') },
    { key: 'stats', icon: 'chart', label: tr('数据看板', 'Stats') },
  ];

  const body = document.createElement('div');
  body.className = 'modal-body';

  const renderCurrentTab = () => {
    body.replaceChildren();
    body.setAttribute('data-active-tab', activeTab);
    body.scrollTop = 0;
    if (activeTab === 'api') renderApiTab(body);
    else if (activeTab === 'rules') renderRulesTab(body);
    else if (activeTab === 'rl') renderRlTab(body);
    else if (activeTab === 'lists') renderListsTab(body);
    else if (activeTab === 'cloud') renderCloudTab(body);
    else if (activeTab === 'advanced') renderAdvancedTab(body);
    else renderStatsTab(body);
  };
  renderCurrentTabFn = renderCurrentTab;

  for (const t of tabs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab-btn';
    btn.setAttribute('data-tab', t.key);
    btn.setAttribute('data-active', t.key === activeTab ? 'true' : 'false');
    const lbl = document.createElement('span');
    lbl.className = 'tab-label';
    lbl.textContent = t.label;
    btn.append(createIconElement(t.icon, 16), lbl);
    btn.addEventListener('click', () => {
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

/**
 * Re-creates the panel so every label picks up the current interface language.
 * Keeps the floating badge position/minimized state and the open tab.
 */
function rebuildSettingsPanel(): void {
  if (typeof document === 'undefined') return;
  const wasOpen = modalBackdropRef?.getAttribute('data-open') === 'true';
  const fabStyle = fabRef?.style.cssText ?? '';
  const fabMinimized = fabRef?.getAttribute('data-minimized') ?? 'false';

  document.getElementById(HOST_ID)?.remove();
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
    (fabRef as HTMLElement).style.cssText = fabStyle;
    (fabRef as HTMLElement).setAttribute('data-minimized', fabMinimized);
  }
  if (wasOpen) {
    openSettingsPanel(activeTab);
  }
}
