import type { CapturedTweet, ShieldSettings } from './types';
import {
  getTweetContext,
  installNetworkInterceptor,
  onTweetsCaptured,
} from './interceptor/graphql';
import { extractTweetFromArticle } from './interceptor/domExtractor';
import {
  getSettings,
  incrementStats,
  initStorage,
  onSettingsChanged,
  recordViolationAndMaybeBlacklist,
  saveSettings,
  setCachedDecision,
} from './storage/db';
import { runLocalFunnel } from './rules/localFunnel';
import { syncAllSubscriptions } from './sync/cloudSync';
import { enqueueAiEvaluation } from './ai/decisionEngine';
import {
  applyGlassMask,
  clearGlassMask,
  setOnAuthorListChanged,
  setPendingBadge,
  showShieldToast,
  syncArticleTweetId,
} from './ui/glassMask';
import { ensureFactCheckButton, ensureMissedTeachButton } from './ui/factCheckBar';
import { tr } from './i18n';
import {
  ensureSidebarTrigger,
  initSettingsPanel,
  refreshFloatingBadgeStats,
} from './ui/settingsPanel';

// CRITICAL (@run-at document-start):
// Install fetch & XHR GraphQL hooks synchronously at top-level before any async await
// so X's earliest Pre-load timeline & TweetDetail payloads are captured seamlessly.
installNetworkInterceptor();

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const MAX_SESSION_SET_SIZE = 6000;

const countedLocalBlockIds = new Set<string>();
const countedAiEvalIds = new Set<string>();
const inFlightAiTweetIds = new Set<string>();

let viewportObserver: IntersectionObserver | null = null;

function rememberInBoundedSet(set: Set<string>, id: string): void {
  if (set.size >= MAX_SESSION_SET_SIZE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(id);
}

function hasConfiguredApiKey(settings: ShieldSettings): boolean {
  if (settings.provider === 'gemini') {
    return Boolean(settings.geminiApiKey && settings.geminiApiKey.trim());
  }
  if (settings.provider === 'jev') {
    return Boolean(settings.jevApiKey && settings.jevApiKey.trim());
  }
  if (settings.provider === 'openrouter') {
    return Boolean(settings.openrouterApiKey && settings.openrouterApiKey.trim());
  }
  return false;
}

function isOwnShieldNode(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return false;
  return (
    node.id === 'xshield-root-host' ||
    node.id === 'xshield-page-styles' ||
    node.id === 'xshield-factcheck-styles' ||
    node.id === 'xshield-sidebar-styles' ||
    node.hasAttribute('data-xshield-ui') ||
    node.hasAttribute('data-xshield-fact-btn') ||
    node.hasAttribute('data-xshield-fact-btn-wrap') ||
    node.hasAttribute('data-xshield-teach-btn') ||
    node.hasAttribute('data-xshield-teach-btn-wrap') ||
    node.hasAttribute('data-xshield-nav-item') ||
    node.classList.contains('xshield-toast-container') ||
    node.classList.contains('xshield-toast') ||
    Boolean(
      node.closest(
        '[data-xshield-ui], [data-xshield-fact-btn-wrap], [data-xshield-teach-btn-wrap], [data-xshield-nav-item], #xshield-root-host, .xshield-toast-container'
      )
    )
  );
}

function waitForDomReady(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve();
      return;
    }
    if (document.body && document.readyState !== 'loading') {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      if (!document.body) return;
      settled = true;
      document.removeEventListener('DOMContentLoaded', finish);
      obs.disconnect();
      resolve();
    };

    const obs = new MutationObserver(finish);
    if (document.documentElement) {
      obs.observe(document.documentElement, { childList: true, subtree: false });
    }
    document.addEventListener('DOMContentLoaded', finish, { once: true });
    finish();
  });
}

function findMountedArticlesForTweet(tweetId: string): HTMLElement[] {
  if (typeof document === 'undefined') return [];
  const matches: HTMLElement[] = [];
  const articles = document.querySelectorAll<HTMLElement>('article[data-testid="tweet"]');
  articles.forEach((art) => {
    if (art.getAttribute('data-xshield-tweet-id') === tweetId) {
      matches.push(art);
    }
  });
  return matches;
}

/**
 * Layer 3 & Layer 4: Triggered by IntersectionObserver only when a comment enters
 * (or approaches within 320px of) the viewport, ensuring off-screen tweets cost 0 tokens.
 */
async function evaluateArticleWithAi(article: HTMLElement): Promise<void> {
  const extracted = extractTweetFromArticle(article);
  if (!extracted || extracted.isFocalMainTweet) return;

  const { tweet } = extracted;
  const settings = getSettings();
  if (!settings.enabled || !hasConfiguredApiKey(settings)) {
    setPendingBadge(article, false);
    return;
  }

  // Re-check local funnel (e.g., cache or newly auto-blacklisted author) before spending AI tokens
  const localCheck = runLocalFunnel(tweet, settings, false);
  if (localCheck !== null) {
    setPendingBadge(article, false);
    if (localCheck.blocked) {
      applyGlassMask(article, tweet, localCheck);
      ensureMissedTeachButton(article, tweet, settings, false);
      if (
        localCheck.source !== 'ai' &&
        !countedLocalBlockIds.has(tweet.tweetId) &&
        !countedAiEvalIds.has(tweet.tweetId)
      ) {
        rememberInBoundedSet(countedLocalBlockIds, tweet.tweetId);
        await incrementStats({ localBlocked: 1 });
        refreshFloatingBadgeStats();
      }
    } else {
      clearGlassMask(article);
      ensureMissedTeachButton(article, tweet, settings, false, (taughtDecision) => {
        applyGlassMask(article, tweet, taughtDecision);
        ensureMissedTeachButton(article, tweet, getSettings(), false);
      });
    }
    return;
  }

  if (inFlightAiTweetIds.has(tweet.tweetId)) {
    return;
  }

  inFlightAiTweetIds.add(tweet.tweetId);
  setPendingBadge(article, true);

  try {
    const context = getTweetContext(tweet.tweetId);
    const decision = await enqueueAiEvaluation(tweet, context, settings);

    const isTransientError =
      !decision.blocked &&
      decision.confidence === 0 &&
      /失败|错误|异常|未返回|error|fail|timeout|未配置/i.test(decision.reasonLabel || '');

    if (!isTransientError) {
      await setCachedDecision(decision);
      if (!countedAiEvalIds.has(tweet.tweetId)) {
        rememberInBoundedSet(countedAiEvalIds, tweet.tweetId);
        await incrementStats({
          aiEvaluated: 1,
          ...(decision.blocked ? { aiBlocked: 1 } : {}),
        });
        refreshFloatingBadgeStats();
      }
    }

    const liveTargets = findMountedArticlesForTweet(tweet.tweetId);
    if (
      article.isConnected &&
      article.getAttribute('data-xshield-tweet-id') === tweet.tweetId &&
      !liveTargets.includes(article)
    ) {
      liveTargets.push(article);
    }

    for (const target of liveTargets) {
      setPendingBadge(target, false);
      if (decision.blocked) {
        applyGlassMask(target, tweet, decision);
        ensureMissedTeachButton(target, tweet, settings, false);
      } else {
        clearGlassMask(target);
        ensureMissedTeachButton(target, tweet, settings, false, (taughtDecision) => {
          applyGlassMask(target, tweet, taughtDecision);
          ensureMissedTeachButton(target, tweet, getSettings(), false);
        });
      }
    }

    if (decision.blocked) {
      const newlyBlacklisted = await recordViolationAndMaybeBlacklist(
        tweet.author,
        decision.reasonLabel,
        decision.confidence
      );
      if (newlyBlacklisted) {
        const label = tweet.author.screenName
          ? `@${tweet.author.screenName}`
          : tweet.author.userId;
        showShieldToast(tr(`🚫 ${label} 多次高危违规，已自动记入永久黑名单`, `🚫 ${label} repeatedly flagged as high-risk and added to the permanent blacklist`));
        reevaluateVisibleArticles();
      }
    }
  } catch (err) {
    console.warn('[X-Shield] AI semantic evaluation failed cleanly (fail-open):', err);
  } finally {
    inFlightAiTweetIds.delete(tweet.tweetId);
    if (article.getAttribute('data-xshield-tweet-id') === tweet.tweetId) {
      setPendingBadge(article, false);
    }
  }
}

/**
 * Processes a single discovered or updated `<article data-testid="tweet">`:
 * 1) Extracts tweet data + focal main tweet status
 * 2) Syncs `data-xshield-tweet-id` to guard against X virtual scroller DOM recycling
 * 3) Injects/updates the inline `🔍 核查` button
 * 4) Runs Layer 0/1/2 Local Funnel (0 latency, 0 token)
 * 5) Queues undecided comments into Layer 3 IntersectionObserver lazy viewport queue
 */
function processArticle(article: HTMLElement): void {
  if (!article.isConnected) return;

  const extracted = extractTweetFromArticle(article);
  if (!extracted) return;

  const { tweet, isFocalMainTweet } = extracted;
  const recycled = syncArticleTweetId(article, tweet.tweetId);
  if (recycled) {
    viewportObserver?.unobserve(article);
  }

  const settings = getSettings();
  ensureFactCheckButton(article, tweet, settings);

  if (!settings.enabled) {
    viewportObserver?.unobserve(article);
    clearGlassMask(article);
    ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet);
    return;
  }

  const localDecision = runLocalFunnel(tweet, settings, isFocalMainTweet);
  if (localDecision !== null) {
    viewportObserver?.unobserve(article);
    setPendingBadge(article, false);

    if (localDecision.blocked) {
      applyGlassMask(article, tweet, localDecision);
      ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet);
      if (
        localDecision.source !== 'ai' &&
        !countedLocalBlockIds.has(tweet.tweetId) &&
        !countedAiEvalIds.has(tweet.tweetId)
      ) {
        rememberInBoundedSet(countedLocalBlockIds, tweet.tweetId);
        void incrementStats({ localBlocked: 1 }).then(() => {
          refreshFloatingBadgeStats();
        });
      }
    } else {
      clearGlassMask(article);
      ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
        applyGlassMask(article, tweet, taughtDecision);
        ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
      });
    }
    return;
  }

  // Layer 3: Register with viewport lazy observer only when an active API key is configured
  if (!hasConfiguredApiKey(settings)) {
    viewportObserver?.unobserve(article);
    setPendingBadge(article, false);
    // No local rule matches any more (e.g. a category was just switched off) and AI is unavailable
    clearGlassMask(article);
    ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
      applyGlassMask(article, tweet, taughtDecision);
      ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
    });
    return;
  }

  ensureMissedTeachButton(article, tweet, settings, isFocalMainTweet, (taughtDecision) => {
    applyGlassMask(article, tweet, taughtDecision);
    ensureMissedTeachButton(article, tweet, getSettings(), isFocalMainTweet);
  });

  if (viewportObserver) {
    viewportObserver.observe(article);
  } else {
    void evaluateArticleWithAi(article);
  }
}

function reevaluateVisibleArticles(): void {
  if (typeof document === 'undefined') return;
  const articles = document.querySelectorAll<HTMLElement>('article[data-testid="tweet"]');
  articles.forEach((article) => {
    processArticle(article);
  });
}

function maybeRefreshSubscriptionsInBackground(): void {
  const settings = getSettings();
  const enabledSubs = (settings.subscriptions || []).filter((s) => s.enabled);
  if (enabledSubs.length === 0) return;

  const now = Date.now();
  const isStale = enabledSubs.some(
    (s) => !s.lastSyncedAt || now - s.lastSyncedAt > TWELVE_HOURS_MS
  );
  if (!isStale) return;

  void (async () => {
    try {
      const { updatedSources } = await syncAllSubscriptions(settings);
      await saveSettings({ subscriptions: updatedSources });
      reevaluateVisibleArticles();
    } catch (err: unknown) {
      console.warn('[X-Shield] Background subscription refresh skipped:', err);
    }
  })();
}

async function bootstrap(): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  await waitForDomReady();
  await initStorage();

  // Initialize Layer 3 Viewport Lazy Queue (rootMargin: '320px 0px')
  if (typeof IntersectionObserver !== 'undefined') {
    viewportObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const article = entry.target as HTMLElement;
          viewportObserver?.unobserve(article);
          void evaluateArticleWithAi(article);
        }
      },
      {
        root: null,
        rootMargin: '320px 0px',
        threshold: 0.01,
      }
    );
  }

  // Wire UI callbacks and mount Shadow DOM Control Center
  setOnAuthorListChanged(() => {
    reevaluateVisibleArticles();
  });

  initSettingsPanel({
    onListsMutated: () => {
      reevaluateVisibleArticles();
    },
  });

  maybeRefreshSubscriptionsInBackground();

  // Initial scan of any SSR / already-mounted tweet articles
  reevaluateVisibleArticles();

  // Batched MutationObserver for smooth 60fps virtual scrolling
  const dirtyArticles = new Set<HTMLElement>();
  let needsSidebarCheck = false;
  let rafScheduled = false;

  const flushDirtyQueue = () => {
    rafScheduled = false;
    if (needsSidebarCheck) {
      needsSidebarCheck = false;
      ensureSidebarTrigger();
    }
    const batch = Array.from(dirtyArticles);
    dirtyArticles.clear();
    for (const art of batch) {
      processArticle(art);
    }
  };

  const scheduleFlush = () => {
    if (rafScheduled) return;
    rafScheduled = true;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flushDirtyQueue);
    } else {
      setTimeout(flushDirtyQueue, 16);
    }
  };

  const domObserver = new MutationObserver((mutations) => {
    let queued = false;

    for (const mutation of mutations) {
      if (isOwnShieldNode(mutation.target)) continue;

      for (let i = 0; i < mutation.addedNodes.length; i++) {
        const node = mutation.addedNodes[i];
        if (!(node instanceof HTMLElement)) continue;
        if (isOwnShieldNode(node)) continue;

        if (node.matches('article[data-testid="tweet"]')) {
          dirtyArticles.add(node);
          queued = true;
          continue;
        }

        const nestedArticles = node.querySelectorAll<HTMLElement>('article[data-testid="tweet"]');
        if (nestedArticles.length > 0) {
          nestedArticles.forEach((a) => dirtyArticles.add(a));
          queued = true;
        }

        const parentArticle = node.closest<HTMLElement>('article[data-testid="tweet"]');
        if (parentArticle) {
          dirtyArticles.add(parentArticle);
          queued = true;
        }

        if (
          node.matches('header, nav[role="navigation"]') ||
          node.querySelector('nav[role="navigation"]')
        ) {
          needsSidebarCheck = true;
          queued = true;
        }
      }
    }

    if (queued) {
      scheduleFlush();
    }
  });

  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
  });

  // Keep sidebar responsive to viewport width toggles
  window.addEventListener(
    'resize',
    () => {
      ensureSidebarTrigger();
    },
    { passive: true }
  );

  // Re-evaluate visible articles when GraphQL payloads enrich SSR articles asynchronously
  onTweetsCaptured((tweets: CapturedTweet[]) => {
    if (!tweets || tweets.length === 0) return;
    const capturedIds = new Set(tweets.map((t) => t.tweetId));
    const articles = document.querySelectorAll<HTMLElement>('article[data-testid="tweet"]');
    articles.forEach((art) => {
      const currentId = art.getAttribute('data-xshield-tweet-id');
      if (!currentId || capturedIds.has(currentId)) {
        dirtyArticles.add(art);
      }
    });
    if (dirtyArticles.size > 0) {
      scheduleFlush();
    }
  });

  // Re-evaluate visible tweets immediately when user modifies settings
  onSettingsChanged(() => {
    ensureSidebarTrigger();
    reevaluateVisibleArticles();
  });
}

void bootstrap();
