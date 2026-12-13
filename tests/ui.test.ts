// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CapturedTweet, FilterDecision } from '../src/types';
import {
  getRlFeedbackEntries,
  getSettings,
  isWhitelisted,
  resetStorageForTests,
  saveSettings,
} from '../src/storage/db';
import { applyGlassMask, clearGlassMask, detectXTheme } from '../src/ui/glassMask';
import { ensureMissedTeachButton } from '../src/ui/factCheckBar';
import {
  closeSettingsPanel,
  getSettingsShadowRootForTests,
  initSettingsPanel,
  openSettingsPanel,
} from '../src/ui/settingsPanel';

function createSampleTweet(tweetId = 'ui_tweet_1'): CapturedTweet {
  return {
    tweetId,
    text: '这是一条测试推文内容。',
    author: {
      userId: '10001',
      screenName: 'ui_tester',
      displayName: 'UI Tester',
      bio: '',
      following: false,
      isBlueVerified: false,
      followersCount: 120,
      defaultAvatar: false,
    },
    mediaUrls: [],
    createdAt: '2026-12-09T12:00:00Z',
    conversationId: tweetId,
  };
}

describe('Dinggao & Vane UI Redesign', () => {
  beforeEach(async () => {
    document.body.innerHTML = '';
    document.body.style.backgroundColor = 'rgb(0, 0, 0)';
    await resetStorageForTests();
  });

  afterEach(async () => {
    closeSettingsPanel();
    document.body.innerHTML = '';
    await resetStorageForTests();
  });

  it('mounts Shadow DOM master-detail panel with 7 tabs and zero horizontal sliders or scrollbars', () => {
    initSettingsPanel();
    openSettingsPanel('api');

    const host = document.getElementById('xshield-root-host')!;
    expect(host).toBeTruthy();
    expect(host.shadowRoot).toBeNull(); // closed: page scripts cannot reach the panel
    const shadow = getSettingsShadowRootForTests()!;
    expect(shadow).toBeTruthy();

    const styleText = shadow.querySelector('style')?.textContent || '';
    expect(styleText).not.toMatch(/overflow-x:\s*(auto|scroll)/i);
    expect(styleText).not.toContain('strictness-range');
    expect(styleText).not.toContain('.stepper');
    expect(styleText).toContain('::-webkit-scrollbar-thumb');
    expect(styleText).toContain('.modal-body[data-active-tab="lists"]');
    expect(styleText).toContain('.modal-body[data-active-tab="rl"]');
    expect(styleText).toContain('--dg-scroll-thumb');

    const tabBtns = Array.from(shadow.querySelectorAll<HTMLButtonElement>('.tab-btn'));
    expect(tabBtns.map((b) => b.getAttribute('data-tab'))).toEqual([
      'api',
      'rules',
      'rl',
      'lists',
      'cloud',
      'advanced',
      'stats',
    ]);

    const bodyEl = shadow.querySelector<HTMLElement>('.modal-body')!;

    // Check every single tab renders cleanly with zero <input type="range"> and zero .stepper
    for (const btn of tabBtns) {
      btn.click();
      expect(btn.getAttribute('data-active')).toBe('true');
      expect(bodyEl.getAttribute('data-active-tab')).toBe(btn.getAttribute('data-tab'));
      expect(shadow.querySelectorAll('input[type="range"]')).toHaveLength(0);
      expect(shadow.querySelectorAll('.stepper')).toHaveLength(0);
    }

    // Blacklist & Whitelist tab retains internal .list-box scrollers
    shadow.querySelector<HTMLButtonElement>('.tab-btn[data-tab="lists"]')?.click();
    expect(shadow.querySelectorAll('.lists-split-grid .list-box')).toHaveLength(2);

    // Backdrop click closes panel
    const backdrop = shadow.querySelector<HTMLElement>('.modal-backdrop')!;
    expect(backdrop.getAttribute('data-open')).toBe('true');
    backdrop.click();
    expect(backdrop.getAttribute('data-open')).toBe('false');

    // Escape key closes panel
    openSettingsPanel('api');
    expect(backdrop.getAttribute('data-open')).toBe('true');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(backdrop.getAttribute('data-open')).toBe('false');
  });

  it('switches AI provider cards on Quick Config tab and persists choice', async () => {
    initSettingsPanel();
    openSettingsPanel('api');
    const shadow = getSettingsShadowRootForTests()!;

    const orCard = shadow.querySelector<HTMLButtonElement>(
      '.provider-card[data-provider="openrouter"]'
    )!;
    expect(orCard).toBeTruthy();
    orCard.click();

    await Promise.resolve();
    expect(getSettings().provider).toBe('openrouter');
    expect(
      shadow
        .querySelector<HTMLButtonElement>('.provider-card[data-provider="openrouter"]')
        ?.getAttribute('data-selected')
    ).toBe('true');
  });

  it('updates strictness and blacklist threshold via gliding segmented capsules on Rules tab', async () => {
    initSettingsPanel();
    openSettingsPanel('rules');
    const shadow = getSettingsShadowRootForTests()!;

    expect(shadow.querySelectorAll('input[type="range"]')).toHaveLength(0);

    const strictBtn = shadow.querySelector<HTMLButtonElement>('.seg-btn[data-value="strict"]')!;
    expect(strictBtn).toBeTruthy();
    strictBtn.click();
    await Promise.resolve();
    expect(getSettings().strictness).toBe('strict');
    expect(strictBtn.getAttribute('data-selected')).toBe('true');

    const strikeBtn = shadow.querySelector<HTMLButtonElement>('.seg-btn[data-value="3"]')!;
    expect(strikeBtn).toBeTruthy();
    strikeBtn.click();
    await Promise.resolve();
    expect(getSettings().autoBlacklistStrikes).toBe(3);
  });

  it('configures Advanced tab parameters with unified gliding capsules (click, drag-snap, legacy fallback & reset)', async () => {
    // Seed legacy non-preset numeric values (75s / 15s) to verify nearest-option glider fallback
    await saveSettings({
      factCheckThinkingLevel: 'low',
      factCheckTimeoutSec: 75,
      factCheckImageTimeoutSec: 15,
      factCheckImageQuality: 'medium',
      factCheckIncludeImages: true,
      factCheckAutoRetry: true,
    });

    initSettingsPanel();
    openSettingsPanel('advanced');
    const shadow = getSettingsShadowRootForTests()!;

    expect(shadow.querySelectorAll('input[type="range"]')).toHaveLength(0);
    expect(shadow.querySelectorAll('.stepper')).toHaveLength(0);

    const thinkingCap = shadow.querySelector<HTMLElement>('[data-capsule="thinking"]')!;
    const timeoutCap = shadow.querySelector<HTMLElement>('[data-capsule="timeout"]')!;
    const imgQualCap = shadow.querySelector<HTMLElement>('[data-capsule="image-quality"]')!;
    const imgTimeoutCap = shadow.querySelector<HTMLElement>('[data-capsule="image-timeout"]')!;

    expect(thinkingCap).toBeTruthy();
    expect(timeoutCap).toBeTruthy();
    expect(imgQualCap).toBeTruthy();
    expect(imgTimeoutCap).toBeTruthy();

    // Even with legacy 75s / 15s values, glider stays visible at the nearest preset index
    expect(timeoutCap.style.getPropertyValue('--cap-visible')).toBe('1');
    expect(imgTimeoutCap.style.getPropertyValue('--cap-visible')).toBe('1');

    // Thinking level gliding capsule click
    thinkingCap.querySelector<HTMLButtonElement>('.seg-btn[data-value="high"]')?.click();
    await Promise.resolve();
    expect(getSettings().factCheckThinkingLevel).toBe('high');

    // Timeout gliding capsule click (same UI style as image-quality)
    timeoutCap.querySelector<HTMLButtonElement>('.seg-btn[data-value="180"]')?.click();
    await Promise.resolve();
    expect(getSettings().factCheckTimeoutSec).toBe(180);
    expect(
      timeoutCap.querySelector<HTMLButtonElement>('.seg-btn[data-value="180"]')?.getAttribute('data-selected')
    ).toBe('true');

    // Image timeout gliding capsule click
    imgTimeoutCap.querySelector<HTMLButtonElement>('.seg-btn[data-value="20"]')?.click();
    await Promise.resolve();
    expect(getSettings().factCheckImageTimeoutSec).toBe(20);

    // Image quality gliding capsule click
    imgQualCap.querySelector<HTMLButtonElement>('.seg-btn[data-value="low"]')?.click();
    await Promise.resolve();
    expect(getSettings().factCheckImageQuality).toBe('low');

    // Horizontal pointer drag-and-snap across timeoutCap -> snaps to 30s (leftmost)
    timeoutCap.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 608, bottom: 40, width: 608, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    const PointerOrMouse = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
    timeoutCap.dispatchEvent(new PointerOrMouse('pointerdown', { bubbles: true, clientX: 550, button: 0 }));
    timeoutCap.dispatchEvent(new PointerOrMouse('pointermove', { bubbles: true, clientX: 30, button: 0 }));
    expect(timeoutCap.getAttribute('data-dragging')).toBe('true');
    timeoutCap.dispatchEvent(new PointerOrMouse('pointerup', { bubbles: true, clientX: 30, button: 0 }));
    expect(timeoutCap.getAttribute('data-dragging')).toBeNull();
    await Promise.resolve();
    expect(getSettings().factCheckTimeoutSec).toBe(30);

    // Reset button restores recommended defaults
    const resetBtn = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('恢复默认设置')
    )!;
    expect(resetBtn).toBeTruthy();
    resetBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    const reset = getSettings();
    expect(reset.factCheckThinkingLevel).toBe('low');
    expect(reset.factCheckTimeoutSec).toBe(90);
    expect(reset.factCheckIncludeImages).toBe(true);
    expect(reset.factCheckImageTimeoutSec).toBe(8);
    expect(reset.factCheckImageQuality).toBe('medium');
    expect(reset.factCheckAutoRetry).toBe(true);
  });

  it('detects X light/dark themes and preserves virtual-list-safe glass mask interactions', () => {
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    expect(detectXTheme()).toBe('light');

    initSettingsPanel();
    openSettingsPanel('api');
    const shadow = getSettingsShadowRootForTests()!;
    expect(shadow.querySelector('.modal-shell')?.getAttribute('data-theme')).toBe('light');
    expect(shadow.querySelector('.floating-fab')?.getAttribute('data-theme')).toBe('light');

    const article = document.createElement('article');
    document.body.appendChild(article);
    const tweet = createSampleTweet('mask_ui_1');
    const decision: FilterDecision = {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'direct_abuse',
      reasonLabel: '直球辱骂拦截',
      confidence: 0.92,
      source: 'ai',
      evaluatedAt: Date.now(),
    };

    applyGlassMask(article, tweet, decision);
    expect(article.getAttribute('data-xshield-tweet-id')).toBe('mask_ui_1');
    expect(article.classList.contains('xshield-blurred')).toBe(true);

    const overlay = article.querySelector<HTMLElement>('[data-xshield-ui="mask-overlay"]')!;
    const revealBar = article.querySelector<HTMLElement>('[data-xshield-ui="reveal-bar"]')!;
    expect(overlay.getAttribute('data-theme')).toBe('light');
    expect(overlay.textContent).toContain('直球辱骂拦截');
    expect(overlay.textContent).toContain('92%');

    overlay.click();
    expect(article.classList.contains('xshield-blurred')).toBe(false);
    expect(revealBar.style.display).toBe('inline-flex');

    revealBar.querySelector<HTMLButtonElement>('[data-kind="collapse"]')?.click();
    expect(article.classList.contains('xshield-blurred')).toBe(true);

    clearGlassMask(article);
    expect(article.querySelector('[data-xshield-ui="mask-overlay"]')).toBeNull();
  });

  it('supports dual-sided RL teaching buttons (纠错放行 + 补拦) and RL tab management', async () => {
    const article = document.createElement('article');
    const actionGroup = document.createElement('div');
    actionGroup.setAttribute('role', 'group');
    article.appendChild(actionGroup);
    document.body.appendChild(article);

    const tweet = createSampleTweet('rl_ui_tweet_1');
    const decision: FilterDecision = {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'propaganda_troll',
      reasonLabel: '疑似网评员/极端话术',
      confidence: 0.72,
      source: 'ai',
      evaluatedAt: Date.now(),
    };

    applyGlassMask(article, tweet, decision);
    article.querySelector<HTMLElement>('[data-xshield-ui="mask-overlay"]')?.click();
    const fpBtn = article.querySelector<HTMLButtonElement>('[data-kind="rl-false-positive"]')!;
    expect(fpBtn).toBeTruthy();
    expect(fpBtn.textContent).toContain('纠错放行');

    fpBtn.click();
    await new Promise((r) => setTimeout(r, 15));

    expect(article.classList.contains('xshield-blurred')).toBe(false);
    expect(isWhitelisted(tweet.author.userId, tweet.author.screenName)).toBe(false);
    expect(getSettings().rlCategoryOffsets.propaganda_troll).toBe(0.03);
    expect(getRlFeedbackEntries().some((e) => e.verdict === 'allow' && e.tweetText === tweet.text)).toBe(
      true,
    );

    const tweet2 = createSampleTweet('rl_ui_tweet_2');
    ensureMissedTeachButton(article, tweet2, getSettings(), false);
    const teachBtn = article.querySelector<HTMLButtonElement>('[data-xshield-teach-btn]')!;
    expect(teachBtn).toBeTruthy();
    expect(teachBtn.textContent).toContain('补拦');

    teachBtn.click();
    const abusePill = article.querySelector<HTMLButtonElement>(
      '[data-xshield-ui="teach-card"] [data-rl-category="direct_abuse"]',
    )!;
    expect(abusePill).toBeTruthy();
    abusePill.click();
    await new Promise((r) => setTimeout(r, 15));

    expect(article.classList.contains('xshield-blurred')).toBe(true);
    expect(getSettings().rlCategoryOffsets.direct_abuse).toBe(-0.025);
    expect(getRlFeedbackEntries().some((e) => e.verdict === 'block' && e.targetCategory === 'direct_abuse')).toBe(
      true,
    );

    initSettingsPanel();
    openSettingsPanel('rl');
    const shadow = getSettingsShadowRootForTests()!;
    expect(shadow.querySelectorAll('[data-rl-sample-list] .list-item')).toHaveLength(2);

    const textarea = shadow.querySelector<HTMLTextAreaElement>('[data-rl-rules-input="true"]')!;
    textarea.value = '- 用户手动自定义反讽准则';
    shadow.querySelector<HTMLButtonElement>('[data-rl-action="save-rules"]')?.click();
    await Promise.resolve();
    expect(getSettings().rlDistilledRules).toBe('- 用户手动自定义反讽准则');

    shadow.querySelector<HTMLButtonElement>('[data-rl-action="reset-offsets"]')?.click();
    await Promise.resolve();
    expect(getSettings().rlCategoryOffsets).toEqual({
      direct_abuse: 0,
      propaganda_troll: 0,
      ai_slop: 0,
    });

    shadow.querySelector<HTMLButtonElement>('[data-rl-action="clear-samples"]')?.click();
    await Promise.resolve();
    expect(getRlFeedbackEntries()).toHaveLength(0);
  });
});
