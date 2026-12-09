import type { CapturedTweet, TweetAuthor } from '../types';
import { getCapturedTweet, upsertCapturedTweet } from './graphql';

const ANY_STATUS_ID_RE = /\/status\/(\d+)/;
const USER_STATUS_PATH_RE =
  /(?:^|https?:\/\/(?:www\.)?(?:x|twitter)\.com)\/(?!i\/)([A-Za-z0-9_]{1,20})\/status\/(\d+)/i;
const FOCAL_PATH_RE = /^\/(?:i\/web|[^/]+)\/status\/(\d+)(?:\/|$)/;
const EXACT_HANDLE_RE = /^@([A-Za-z0-9_]{1,20})$/;
const INLINE_HANDLE_RE = /@([A-Za-z0-9_]{1,20})/;

function getActiveLocationPathname(): string {
  try {
    const win = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
    return win?.location?.pathname ?? '';
  } catch {
    return '';
  }
}

function getFocalStatusIdFromPathname(pathname: string): string | null {
  const match = FOCAL_PATH_RE.exec(pathname);
  return match ? match[1] : null;
}

/**
 * Checks whether an element belongs to an embedded quoted-tweet card inside an outer tweet <article>.
 * Note: React Native Web renders normal <a> links with role="link", whereas quoted-tweet cards
 * use a container <div role="link"> (or [data-testid="quoteTweet"]).
 */
function isInsideQuotedCard(el: Element, articleEl: HTMLElement): boolean {
  const container = el.parentElement?.closest('div[role="link"], [data-testid="quoteTweet"]');
  return Boolean(container && container !== articleEl && articleEl.contains(container));
}

function extractRichText(root: Node): string {
  let result = '';
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      result += child.nodeValue ?? '';
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      const tag = el.tagName.toUpperCase();
      if (tag === 'IMG') {
        const alt = el.getAttribute('alt');
        if (alt) {
          result += alt;
        } else {
          const src = el.getAttribute('src') ?? '';
          if (/1f1e8-1f1f3\.(?:svg|png)/i.test(src)) {
            result += '🇨🇳';
          }
        }
      } else if (tag === 'BR') {
        result += '\n';
      } else {
        result += extractRichText(el);
      }
    }
  }
  return result;
}

function extractDomMediaUrls(articleEl: HTMLElement): string[] {
  const urls = new Set<string>();
  const images = articleEl.querySelectorAll('[data-testid="tweetPhoto"] img');
  for (const img of Array.from(images)) {
    if (isInsideQuotedCard(img, articleEl)) continue;
    const src = img.getAttribute('src') || (img as HTMLImageElement).src || '';
    if (src && /^https?:\/\//i.test(src)) {
      urls.add(src);
    }
  }
  return Array.from(urls);
}

function findOuterTweetIdentity(articleEl: HTMLElement): {
  tweetId: string;
  screenNameFromHref?: string;
  createdAt?: string;
} | null {
  let fallbackCreatedAt: string | undefined;

  // 1. Primary lookup: <time>'s parent <a href="/<user>/status/<id>"> outside any quoted card
  const timeElements = articleEl.querySelectorAll('time');
  for (const timeEl of Array.from(timeElements)) {
    if (isInsideQuotedCard(timeEl, articleEl)) continue;
    const dt = timeEl.getAttribute('datetime') || undefined;
    if (!fallbackCreatedAt && dt) {
      fallbackCreatedAt = dt;
    }

    const parentAnchor = timeEl.closest('a[href]');
    if (!parentAnchor || !articleEl.contains(parentAnchor)) continue;
    const href = parentAnchor.getAttribute('href') ?? '';
    const statusMatch = ANY_STATUS_ID_RE.exec(href);
    if (statusMatch) {
      const userMatch = USER_STATUS_PATH_RE.exec(href);
      return {
        tweetId: statusMatch[1],
        screenNameFromHref: userMatch ? userMatch[1] : undefined,
        createdAt: dt ?? fallbackCreatedAt,
      };
    }
  }

  // 2. Fallback lookup: any /status/(\d+) link inside articleEl that is not inside a quoted tweet card
  const anchors = articleEl.querySelectorAll('a[href*="/status/"]');
  for (const anchor of Array.from(anchors)) {
    if (isInsideQuotedCard(anchor, articleEl)) continue;
    const href = anchor.getAttribute('href') ?? '';
    const statusMatch = ANY_STATUS_ID_RE.exec(href);
    if (statusMatch) {
      const userMatch = USER_STATUS_PATH_RE.exec(href);
      return {
        tweetId: statusMatch[1],
        screenNameFromHref: userMatch ? userMatch[1] : undefined,
        createdAt: fallbackCreatedAt,
      };
    }
  }

  return null;
}

function extractAuthorFromUserNameDom(
  articleEl: HTMLElement,
  tweetId: string,
  screenNameFromHref?: string,
): TweetAuthor {
  let userNameEl: HTMLElement | null = null;
  const candidates = articleEl.querySelectorAll('[data-testid="User-Name"]');
  for (const el of Array.from(candidates)) {
    if (!isInsideQuotedCard(el, articleEl)) {
      userNameEl = el as HTMLElement;
      break;
    }
  }

  let screenName = '';
  let displayName = '';

  if (userNameEl) {
    // 1. Find @screenName
    const spansAndLinks = userNameEl.querySelectorAll('span, a');
    for (const node of Array.from(spansAndLinks)) {
      const txt = (node.textContent ?? '').trim();
      const exactMatch = EXACT_HANDLE_RE.exec(txt);
      if (exactMatch) {
        screenName = exactMatch[1];
        break;
      }
    }

    const fullUserText = extractRichText(userNameEl);
    if (!screenName) {
      const inlineMatch = INLINE_HANDLE_RE.exec(fullUserText);
      if (inlineMatch) {
        screenName = inlineMatch[1];
      }
    }

    if (!screenName && screenNameFromHref) {
      screenName = screenNameFromHref;
    }

    // 2. Find displayName
    if (screenName) {
      const profileAnchors = userNameEl.querySelectorAll('a[href]');
      for (const anchor of Array.from(profileAnchors)) {
        const href = (anchor.getAttribute('href') ?? '').replace(/^https?:\/\/[^/]+/i, '');
        if (href.toLowerCase() === `/${screenName.toLowerCase()}`) {
          const anchorText = extractRichText(anchor).trim();
          if (anchorText && !anchorText.startsWith('@')) {
            displayName = anchorText;
            break;
          }
        }
      }
    }

    if (!displayName) {
      const atIndex = fullUserText.indexOf('@');
      if (atIndex > 0) {
        displayName = fullUserText
          .slice(0, atIndex)
          .replace(/[·•\s]+$/g, '')
          .trim();
      }
    }

    if (!displayName) {
      for (const node of Array.from(spansAndLinks)) {
        if (node.querySelector('time')) continue;
        const txt = extractRichText(node).trim();
        if (txt && !txt.startsWith('@') && txt !== '·' && txt !== '•') {
          displayName = txt;
          break;
        }
      }
    }
  } else if (screenNameFromHref) {
    screenName = screenNameFromHref;
  }

  if (!displayName) {
    displayName = screenName;
  }

  const isBlueVerified = Boolean(
    userNameEl &&
      userNameEl.querySelector(
        '[data-testid="icon-verified"], svg[aria-label*="Verified"], svg[aria-label*="认证"]',
      ),
  );

  const userId = screenName ? `@${screenName.toLowerCase()}` : `@unknown_${tweetId}`;

  return {
    userId,
    screenName,
    displayName,
    bio: '',
    isBlueVerified,
  };
}

export function extractTweetFromArticle(
  articleEl: HTMLElement,
): { tweet: CapturedTweet; isFocalMainTweet: boolean } | null {
  if (!articleEl || typeof articleEl.querySelectorAll !== 'function') {
    return null;
  }

  const identity = findOuterTweetIdentity(articleEl);
  if (!identity) {
    return null;
  }

  const { tweetId, screenNameFromHref, createdAt } = identity;
  const focalStatusId = getFocalStatusIdFromPathname(getActiveLocationPathname());
  const isFocalMainTweet = Boolean(focalStatusId && focalStatusId === tweetId);

  // 1. Check GraphQL store first
  const existing = getCapturedTweet(tweetId);
  if (existing) {
    let updated = existing;
    let dirty = false;

    if (existing.mediaUrls.length === 0) {
      const domMedia = extractDomMediaUrls(articleEl);
      if (domMedia.length > 0) {
        updated = { ...updated, mediaUrls: domMedia };
        dirty = true;
      }
    }

    if (!updated.conversationId && focalStatusId) {
      updated = { ...updated, conversationId: focalStatusId };
      dirty = true;
    }

    if (!updated.author.displayName) {
      const domAuthor = extractAuthorFromUserNameDom(articleEl, tweetId, screenNameFromHref);
      if (domAuthor.displayName) {
        updated = {
          ...updated,
          author: { ...updated.author, displayName: domAuthor.displayName },
        };
        dirty = true;
      }
    }

    if (dirty) {
      upsertCapturedTweet(updated);
      updated = getCapturedTweet(tweetId) ?? updated;
    }

    return { tweet: updated, isFocalMainTweet };
  }

  // 2. Fallback: SSR / initial DOM extraction when GraphQL store doesn't have tweetId yet
  let outerText = '';
  let quotedText: string | undefined;
  const textElements = articleEl.querySelectorAll('[data-testid="tweetText"]');
  for (const el of Array.from(textElements)) {
    if (isInsideQuotedCard(el, articleEl)) {
      if (quotedText === undefined) {
        const q = extractRichText(el).trim();
        if (q) quotedText = q;
      }
    } else if (!outerText) {
      outerText = extractRichText(el).trim();
    }
  }

  const mediaUrls = extractDomMediaUrls(articleEl);
  const author = extractAuthorFromUserNameDom(articleEl, tweetId, screenNameFromHref);

  const fallbackTweet: CapturedTweet = {
    tweetId,
    text: outerText,
    mediaUrls,
    author,
  };

  if (createdAt) {
    fallbackTweet.createdAt = createdAt;
  }
  if (focalStatusId) {
    fallbackTweet.conversationId = focalStatusId;
  }
  if (quotedText) {
    fallbackTweet.quotedText = quotedText;
  }

  // Store fallback tweet (and populate focal root tweet on /status/<rootId> pages so replies resolve rootTweetText)
  upsertCapturedTweet(fallbackTweet);

  return {
    tweet: getCapturedTweet(tweetId) ?? fallbackTweet,
    isFocalMainTweet,
  };
}
