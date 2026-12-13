// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturedTweet, FilterDecision } from '../src/types';
import { getSettings, initStorage, resetStorageForTests, saveSettings } from '../src/storage/db';
import { getUiLanguage, tr, trReason, trVerdict } from '../src/i18n';
import { runLocalFunnel } from '../src/rules/localFunnel';
import { applyGlassMask } from '../src/ui/glassMask';
import {
  closeSettingsPanel,
  getSettingsShadowRootForTests,
  initSettingsPanel,
  openSettingsPanel,
} from '../src/ui/settingsPanel';
import { runFactCheck } from '../src/ai/factChecker';

function makeTweet(tweetId: string, text: string): CapturedTweet {
  return {
    tweetId,
    text,
    mediaUrls: [],
    createdAt: '2026-12-09T12:00:00Z',
    conversationId: 'root_1',
    author: {
      userId: '20001',
      screenName: 'lang_tester',
      displayName: 'Lang Tester',
      bio: '',
      following: false,
    },
  };
}

function tabLabels(): string[] {
  const shadow = getSettingsShadowRootForTests()!;
  return Array.from(shadow.querySelectorAll('.tab-btn .tab-label')).map((el) => el.textContent || '');
}

describe('Interface language (中文 / English)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await resetStorageForTests();
    await initStorage();
  });

  afterEach(async () => {
    closeSettingsPanel();
    document.body.innerHTML = '';
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    await resetStorageForTests();
  });

  it('defaults to Chinese and switches with the uiLanguage setting', async () => {
    expect(getSettings().uiLanguage).toBe('zh');
    expect(getUiLanguage()).toBe('zh');
    expect(tr('核查', 'Fact check')).toBe('核查');

    await saveSettings({ uiLanguage: 'en' });
    expect(getUiLanguage()).toBe('en');
    expect(tr('核查', 'Fact check')).toBe('Fact check');
    expect(trVerdict('outdated', '🕒 旧闻新炒 / 旧图新编')).toBe('🕒 Old news / recycled image');

    await resetStorageForTests();
    expect(getUiLanguage()).toBe('zh');
  });

  it('keeps stored reason labels in Chinese for internal logic and translates them only for display', async () => {
    await saveSettings({ uiLanguage: 'en' });
    const decision = runLocalFunnel(makeTweet('lang_1', '操你妈'), getSettings());
    expect(decision?.blocked).toBe(true);
    expect(decision?.reasonLabel).toBe('直球辱骂/人身攻击');
    expect(trReason(decision!.reasonLabel)).toBe('Direct abuse / personal attack');
    expect(trReason('some unknown label')).toBe('some unknown label');
  });

  it('renders comment masks in English', async () => {
    await saveSettings({ uiLanguage: 'en' });
    const article = document.createElement('article');
    document.body.appendChild(article);
    const tweet = makeTweet('lang_2', 'hostile reply');
    const decision: FilterDecision = {
      tweetId: tweet.tweetId,
      blocked: true,
      category: 'direct_abuse',
      reasonLabel: '直球辱骂/人身攻击',
      confidence: 0.91,
      source: 'ai',
      evaluatedAt: Date.now(),
    };
    applyGlassMask(article, tweet, decision);
    const text = article.textContent || '';
    expect(text).toContain('Direct abuse / personal attack');
    expect(text).toContain('View');
    expect(text).toContain('False positive');
    expect(text).not.toContain('直球辱骂');
    expect(text).not.toContain('纠错放行');
  });

  it('switches the open settings panel between languages from the header dropdown', async () => {
    initSettingsPanel();
    openSettingsPanel('api');
    expect(tabLabels()).toContain('快速配置');

    const select = getSettingsShadowRootForTests()!.querySelector<HTMLSelectElement>('.lang-select')!;
    expect(select).toBeTruthy();
    expect(select.value).toBe('zh');
    expect(getSettingsShadowRootForTests()!.querySelector('[data-capsule="language"]')).toBeNull();
    select.value = 'en';
    select.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 50));

    expect(getSettings().uiLanguage).toBe('en');
    expect(tabLabels()).toEqual([
      'Quick setup',
      'Filter rules',
      'AI learning',
      'Lists',
      'Cloud sync',
      'Advanced',
      'Stats',
    ]);
    const shadow = getSettingsShadowRootForTests()!;
    expect(shadow.querySelector('.modal-backdrop')?.getAttribute('data-open')).toBe('true');
    expect(document.querySelectorAll('#xshield-root-host')).toHaveLength(1);

    const enSelect = shadow.querySelector<HTMLSelectElement>('.lang-select')!;
    expect(enSelect.value).toBe('en');
    enSelect.value = 'zh';
    enSelect.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 50));
    expect(getSettings().uiLanguage).toBe('zh');
    expect(tabLabels()).toContain('快速配置');
  });

  it('asks the fact-check model for an English summary when English is selected', async () => {
    await saveSettings({ uiLanguage: 'en', geminiApiKey: 'test-gemini-key-123', factCheckIncludeImages: false });
    let promptText = '';
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      promptText = body.input[0].text;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({ verdict: 'outdated', summary: 'This photo is from 2019.', sources: [] }),
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const result = await runFactCheck(makeTweet('lang_3', 'Breaking: photo from today'), {}, getSettings());
    expect(promptText).toContain('2-3 concise sentences in English');
    expect(promptText).not.toContain('Simplified Chinese');
    expect(result.verdict).toBe('outdated');
  });
});
