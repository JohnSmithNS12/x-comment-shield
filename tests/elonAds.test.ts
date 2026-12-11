import { beforeEach, describe, expect, it } from 'vitest';
import { getSettings, initStorage, resetStorageForTests, saveSettings } from '../src/storage/db';
import { runLocalFunnel } from '../src/rules/localFunnel';
import { detectElonAd, isElonProductUrl } from '../src/rules/elonAds';
import { clearCapturedTweets, extractTweetsFromPayload } from '../src/interceptor/graphql';
import { extractTweetFromArticle, isPromotedArticle } from '../src/interceptor/domExtractor';
import type { CapturedTweet } from '../src/types';

function makeTweet(overrides: Partial<CapturedTweet> = {}): CapturedTweet {
  return {
    tweetId: '777001',
    text: 'Fast internet anywhere. Order today.',
    mediaUrls: [],
    ...overrides,
    author: {
      userId: '5001',
      screenName: 'Starlink',
      displayName: 'Starlink',
      bio: '',
      following: false,
      ...(overrides.author ?? {}),
    },
  };
}

function tweetResult(id: string, screenName: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: { __typename: 'User', rest_id: `u${id}`, legacy: { screen_name: screenName, name: screenName } } } },
    legacy: { full_text: text, entities: { urls: [] } },
    ...extra,
  };
}

describe('Elon Ads (马一龙广告)', () => {
  beforeEach(async () => {
    await resetStorageForTests();
    await initStorage();
    clearCapturedTweets();
    window.history.replaceState({}, '', '/home');
    document.body.innerHTML = '';
  });

  it('is on by default and blocks X-marked ads from Musk company accounts, links or product text', () => {
    const settings = getSettings();
    expect(settings.categories.elon_ads).toBe(true);

    const fromAccount = runLocalFunnel(makeTweet({ isPromoted: true }), settings, false);
    expect(fromAccount?.blocked).toBe(true);
    expect(fromAccount?.category).toBe('elon_ad');
    expect(fromAccount?.reasonLabel).toBe('马一龙广告拦截');

    const byLink = makeTweet({
      isPromoted: true,
      author: { userId: '9', screenName: 'some_reseller', displayName: 'Deals', bio: '' },
      text: 'Upgrade now',
      linkUrls: ['https://x.com/i/premium_sign_up?ref=ad'],
    });
    expect(detectElonAd(byLink)).toBe('link');

    const byText = makeTweet({
      isPromoted: true,
      author: { userId: '9', screenName: 'some_dealer', displayName: 'Dealer', bio: '' },
      text: '特斯拉 Model Y 限时优惠',
    });
    expect(detectElonAd(byText)).toBe('text');
  });

  it('never touches posts without the Ad mark, or ads for other products', () => {
    const settings = getSettings();
    expect(runLocalFunnel(makeTweet({ text: 'Starlink launch tonight!' }), settings, false)?.blocked ?? false).toBe(false);
    expect(detectElonAd(makeTweet({ isPromoted: false }))).toBeNull();
    expect(
      detectElonAd(
        makeTweet({
          isPromoted: true,
          author: { userId: '8', screenName: 'coffeeshop', displayName: 'Coffee', bio: '' },
          text: 'Best espresso in town',
          linkUrls: ['https://coffee.example.com'],
        }),
      ),
    ).toBeNull();
  });

  it('still masks the ad when you follow the advertiser, but respects the toggle', async () => {
    const followed = makeTweet({ isPromoted: true, author: { userId: '5001', screenName: 'Tesla', displayName: 'Tesla', bio: '', following: true } });
    expect(runLocalFunnel(followed, getSettings(), false)?.category).toBe('elon_ad');

    await saveSettings({ categories: { ...getSettings().categories, elon_ads: false } });
    expect(runLocalFunnel(followed, getSettings(), false)?.category).not.toBe('elon_ad');
  });

  it('recognises Elon product URLs and card domains only', () => {
    expect(isElonProductUrl('starlink.com')).toBe(true);
    expect(isElonProductUrl('https://www.tesla.com/modely')).toBe(true);
    expect(isElonProductUrl('https://grok.com')).toBe(true);
    expect(isElonProductUrl('https://x.com/i/money')).toBe(true);
    expect(isElonProductUrl('https://x.com/elonmusk')).toBe(false);
    expect(isElonProductUrl('https://notstarlink.com')).toBe(false);
    expect(isElonProductUrl('https://starlink.com.evil.example')).toBe(false);
  });

  it('reads the ad mark (promotedMetadata) and card domain from X API data', () => {
    const payload = {
      data: {
        home: {
          instructions: [
            {
              entries: [
                {
                  entryId: 'promoted-tweet-777100',
                  content: {
                    itemContent: {
                      promotedMetadata: { advertiser_results: {} },
                      tweet_results: {
                        result: tweetResult('777100', 'cool_brand', 'Get online anywhere', {
                          card: { legacy: { binding_values: [{ key: 'vanity_url', value: { string_value: 'starlink.com' } }] } },
                        }),
                      },
                    },
                  },
                },
                {
                  entryId: 'tweet-777101',
                  content: { itemContent: { tweet_results: { result: tweetResult('777101', 'Starlink', 'Launch day!') } } },
                },
              ],
            },
          ],
        },
      },
    };
    const tweets = extractTweetsFromPayload(payload);
    const ad = tweets.find((t) => t.tweetId === '777100');
    const organic = tweets.find((t) => t.tweetId === '777101');
    expect(ad?.isPromoted).toBe(true);
    expect(ad?.linkUrls).toContain('starlink.com');
    expect(detectElonAd(ad!)).toBe('link');
    expect(organic?.isPromoted).toBeUndefined();
    expect(detectElonAd(organic!)).toBeNull();
  });

  it('detects the "Ad" label in the page, including ads with no status link', () => {
    document.body.innerHTML = `
      <article data-testid="tweet" id="ad">
        <div data-testid="User-Name"><a href="/premium"><span>Premium</span></a><span>@premium</span></div>
        <div><span>Ad</span></div>
        <div data-testid="tweetText"><span>Unlock more with X</span></div>
      </article>
      <article data-testid="tweet" id="organic">
        <div data-testid="User-Name"><a href="/bob"><span>Bob</span></a><span>@bob</span>
          <a href="/bob/status/555"><time datetime="2026-12-01T00:00:00Z">Dec 1</time></a></div>
        <div data-testid="tweetText"><span>Ad</span></div>
      </article>`;
    const ad = document.getElementById('ad') as HTMLElement;
    const organic = document.getElementById('organic') as HTMLElement;

    expect(isPromotedArticle(ad)).toBe(true);
    expect(isPromotedArticle(organic)).toBe(false);

    const extracted = extractTweetFromArticle(ad);
    expect(extracted?.tweet.isPromoted).toBe(true);
    expect(extracted?.tweet.tweetId.startsWith('promoted-premium-')).toBe(true);
    expect(runLocalFunnel(extracted!.tweet, getSettings(), false)?.category).toBe('elon_ad');
  });
});
