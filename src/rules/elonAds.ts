import type { CapturedTweet } from '../types';

/**
 * "Elon Ads": paid posts for Musk-owned products (Starlink, X Premium, X Money, Tesla, Grok/xAI)
 * that X inserts into timelines and reply threads looking like ordinary posts.
 *
 * Only posts X itself marks as an ad are considered (`isPromoted`), so normal posts and
 * discussion about these products are never touched. No AI call is needed.
 */

// Official accounts whose ads count as Elon ads (lower-case handles, without @).
const ELON_AD_ACCOUNTS = new Set([
  'starlink',
  'spacex',
  'tesla',
  'tesla_ai',
  'teslacharging',
  'teslasolar',
  'premium',
  'verified',
  'x',
  'xmoney',
  'xbusiness',
  'grok',
  'xai',
]);

// Destination domains (exact host or any subdomain).
const ELON_AD_DOMAINS = ['starlink.com', 'spacex.com', 'tesla.com', 'tesla.cn', 'grok.com', 'x.ai'];

// x.com / twitter.com paths that sell X subscriptions, X Money or Grok.
const X_PRODUCT_PATH_RE = /^\/i\/(?:premium|premium_sign_up|verified|verified-choose|money|grok)(?:[/?#]|$)/i;

// Product names in the ad text itself.
const ELON_PRODUCT_TEXT_RE =
  /\bstarlink\b|\bx\s*premium\b|\bpremium\s*\+|\bx\s*money\b|\btesla\b|\bcybertruck\b|\bcybercab\b|\bmodel\s*[3syx]\b|\bfull\s*self[-\s]?driving\b|\bsuper\s*grok\b|\bgrok\b|\bxai\b|星链|特斯拉|赛博皮卡|X\s*(?:会员|會員)|高级会员/i;

function hostMatches(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return ELON_AD_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

/** True when a link (full URL, or a bare card domain such as "starlink.com") points at an Elon product. */
export function isElonProductUrl(raw: string): boolean {
  const value = (raw || '').trim();
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (hostMatches(host)) return true;
  if (host === 'money.x.com') return true;
  if (host === 'x.com' || host === 'twitter.com' || host === 'mobile.x.com' || host === 'mobile.twitter.com') {
    return X_PRODUCT_PATH_RE.test(url.pathname);
  }
  return false;
}

/**
 * Returns a short reason when the post is an X-marked ad for an Elon product, otherwise null.
 */
export function detectElonAd(tweet: CapturedTweet): 'account' | 'link' | 'text' | null {
  if (!tweet.isPromoted) return null;

  const handle = (tweet.author.screenName || '').replace(/^@+/, '').toLowerCase();
  if (handle && ELON_AD_ACCOUNTS.has(handle)) return 'account';

  if ((tweet.linkUrls || []).some(isElonProductUrl)) return 'link';

  if (ELON_PRODUCT_TEXT_RE.test(`${tweet.text || ''}\n${tweet.author.displayName || ''}`)) {
    return 'text';
  }
  return null;
}
