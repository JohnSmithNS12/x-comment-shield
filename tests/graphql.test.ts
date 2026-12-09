import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCapturedTweets,
  extractTweetsFromPayload,
  getCapturedTweet,
  getTweetContext,
  installNetworkInterceptor,
  onTweetsCaptured,
  upsertCapturedTweet,
} from '../src/interceptor/graphql';
import { extractTweetFromArticle } from '../src/interceptor/domExtractor';
import type { CapturedTweet } from '../src/types';

describe('X GraphQL Interceptor & AST Walker', () => {
  beforeEach(() => {
    clearCapturedTweets();
    window.history.replaceState({}, '', '/home');
  });

  it('extracts standard Tweet, TweetWithVisibilityResults, Note Tweet (>280 chars), Community Notes, and media URLs from TweetDetail fixture', () => {
    const longNoteText =
      '这是一条超过 280 字符限制的 X 长推文（Note Tweet）。' +
      '它包含完整的上下文论证、数据来源以及详细背景说明，不会被 legacy.full_text 截断。'.repeat(6);

    const tweetDetailFixture = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-1890001000',
                  content: {
                    entryType: 'TimelineTimelineItem',
                    itemContent: {
                      itemType: 'TimelineTweet',
                      tweet_results: {
                        result: {
                          __typename: 'Tweet',
                          rest_id: '1890001000',
                          core: {
                            user_results: {
                              result: {
                                __typename: 'User',
                                rest_id: '42001',
                                is_blue_verified: true,
                                legacy: {
                                  screen_name: 'TechReporter',
                                  name: 'Tech Reporter 📡',
                                  description: ' Investigative tech journalist ',
                                  created_at: 'Mon Jan 15 08:00:00 +0000 2018',
                                  followers_count: 128500,
                                  friends_count: 640,
                                  statuses_count: 15200,
                                  following: true,
                                  default_profile_image: false,
                                },
                              },
                            },
                          },
                          note_tweet: {
                            is_expandable: true,
                            note_tweet_results: {
                              result: {
                                id: 'Tm90ZVR3ZWV0OjE=',
                                text: longNoteText,
                              },
                            },
                          },
                          birdwatch_pivot: {
                            title: 'Readers added context',
                            subtitle: {
                              text: '官方财报第 14 页确认该季度营收同比增长 18%，并非网传下降。',
                            },
                          },
                          legacy: {
                            created_at: 'Sun Dec 07 10:00:00 +0000 2026',
                            conversation_id_str: '1890001000',
                            full_text: '这是一条超过 280 字符限制的 X 长推文（Note Tweet）…',
                            entities: {
                              media: [
                                {
                                  media_url_https: 'https://pbs.twimg.com/media/Chart1.jpg',
                                },
                              ],
                            },
                            extended_entities: {
                              media: [
                                {
                                  media_url_https: 'https://pbs.twimg.com/media/Chart1.jpg',
                                },
                                {
                                  media_url_https: 'https://pbs.twimg.com/media/Chart2.png',
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  },
                },
                {
                  entryId: 'conversationthread-1890001001',
                  content: {
                    entryType: 'TimelineTimelineModule',
                    items: [
                      {
                        entryId: 'tweet-1890001001',
                        item: {
                          itemContent: {
                            itemType: 'TimelineTweet',
                            tweet_results: {
                              result: {
                                __typename: 'TweetWithVisibilityResults',
                                birdwatch_pivot: {
                                  title: '背景提示：该截图系 2021 年旧闻拼凑',
                                },
                                tweet: {
                                  __typename: 'Tweet',
                                  rest_id: '1890001001',
                                  core: {
                                    user_results: {
                                      result: {
                                        __typename: 'User',
                                        rest_id: '998877',
                                        is_blue_verified: false,
                                        core: {
                                          screen_name: '@NewSchemaUser2026',
                                          name: '2026 Schema Account',
                                          created_at: 'Sat Nov 01 00:00:00 +0000 2025',
                                        },
                                        profile_bio: {
                                          description: 'Bio from newer profile_bio schema',
                                        },
                                        relationship_perspectives: {
                                          following: true,
                                        },
                                        legacy: {
                                          followers_count: 35,
                                          friends_count: 12,
                                          statuses_count: 89,
                                          default_profile_image: true,
                                        },
                                      },
                                    },
                                  },
                                  legacy: {
                                    created_at: 'Sun Dec 07 10:05:00 +0000 2026',
                                    conversation_id_str: '1890001000',
                                    in_reply_to_status_id_str: '1890001000',
                                    full_text: '@TechReporter 这张图怎么解释？ &amp; 看看真相',
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        entryId: 'tweet-1890001002',
                        item: {
                          itemContent: {
                            itemType: 'TimelineTweet',
                            tweet_results: {
                              result: {
                                __typename: 'Tweet',
                                rest_id: '1890001002',
                                core: {
                                  user_results: {
                                    result: {
                                      __typename: 'User',
                                      rest_id: '556677',
                                      is_blue_verified: true,
                                      core: {
                                        screen_name: 'FactReplyGuy',
                                        name: 'Rational Reader',
                                      },
                                      profile_bio: {
                                        description: 'Sarcasm & media literacy',
                                      },
                                      relationship_perspectives: {
                                        following: false,
                                      },
                                    },
                                  },
                                },
                                legacy: {
                                  created_at: 'Sun Dec 07 10:08:00 +0000 2026',
                                  conversation_id_str: '1890001000',
                                  in_reply_to_status_id_str: '1890001001',
                                  full_text:
                                    '@NewSchemaUser2026 “看看真相”——拿五年前的假图当证据真是太令人信服了😂',
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      },
    };

    const listener = vi.fn();
    const unsubscribe = onTweetsCaptured(listener);

    const extracted = extractTweetsFromPayload(tweetDetailFixture);
    expect(extracted).toHaveLength(3);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toHaveLength(3);

    unsubscribe();

    // 1. Verify Root Note Tweet + legacy user schema + Community Note + deduplicated media
    const root = getCapturedTweet('1890001000');
    expect(root).toBeDefined();
    expect(root?.text).toBe(longNoteText);
    expect(root?.communityNote).toBe(
      '官方财报第 14 页确认该季度营收同比增长 18%，并非网传下降。',
    );
    expect(root?.mediaUrls).toEqual([
      'https://pbs.twimg.com/media/Chart1.jpg',
      'https://pbs.twimg.com/media/Chart2.png',
    ]);
    expect(root?.author).toEqual({
      userId: '42001',
      screenName: 'TechReporter',
      displayName: 'Tech Reporter 📡',
      bio: ' Investigative tech journalist ',
      createdAt: 'Mon Jan 15 08:00:00 +0000 2018',
      followersCount: 128500,
      followingCount: 640,
      statusesCount: 15200,
      isBlueVerified: true,
      following: true,
      defaultAvatar: false,
    });

    // 2. Verify TweetWithVisibilityResults + 2025/2026 user.core / profile_bio / relationship_perspectives schema
    const level1Reply = getCapturedTweet('1890001001');
    expect(level1Reply).toBeDefined();
    expect(level1Reply?.text).toBe('@TechReporter 这张图怎么解释？ & 看看真相');
    expect(level1Reply?.communityNote).toBe('背景提示：该截图系 2021 年旧闻拼凑');
    expect(level1Reply?.author).toMatchObject({
      userId: '998877',
      screenName: 'NewSchemaUser2026', // stripped leading @
      displayName: '2026 Schema Account',
      bio: 'Bio from newer profile_bio schema',
      createdAt: 'Sat Nov 01 00:00:00 +0000 2025',
      following: true,
      defaultAvatar: true,
      isBlueVerified: false,
    });

    // 3. Verify multi-level reply chain context resolution
    expect(getTweetContext('1890001000')).toEqual({});
    expect(getTweetContext('1890001001')).toEqual({
      rootTweetText: longNoteText,
      parentTweetText: longNoteText,
    });
    expect(getTweetContext('1890001002')).toEqual({
      rootTweetText: longNoteText,
      parentTweetText: '@TechReporter 这张图怎么解释？ & 看看真相',
    });
  });

  it('skips pure Retweets while still extracting inner retweeted tweet and quoted tweet text', () => {
    const payload = {
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                entries: [
                  {
                    // Pure retweet wrapper (should be skipped, inner 2001 extracted)
                    tweet_results: {
                      result: {
                        __typename: 'Tweet',
                        rest_id: '2000',
                        core: {
                          user_results: {
                            result: {
                              rest_id: '10',
                              core: { screen_name: 'retweeter', name: 'Retweeter' },
                            },
                          },
                        },
                        legacy: {
                          full_text: 'RT @orig: Inner original post',
                          retweeted_status_result: {
                            result: {
                              __typename: 'Tweet',
                              rest_id: '2001',
                              core: {
                                user_results: {
                                  result: {
                                    rest_id: '11',
                                    core: { screen_name: 'orig', name: 'Original Author' },
                                  },
                                },
                              },
                              quoted_status_result: {
                                result: {
                                  __typename: 'Tweet',
                                  rest_id: '2002',
                                  core: {
                                    user_results: {
                                      result: {
                                        rest_id: '12',
                                        core: { screen_name: 'quoted_acc', name: 'Quoted Acc' },
                                      },
                                    },
                                  },
                                  legacy: {
                                    full_text: 'Outrageous claim being quoted for criticism',
                                  },
                                },
                              },
                              legacy: {
                                full_text: 'Look at this absurd take below:',
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    };

    const tweets = extractTweetsFromPayload(payload);
    const ids = tweets.map((t) => t.tweetId).sort();
    expect(ids).toEqual(['2001', '2002']);
    expect(getCapturedTweet('2000')).toBeUndefined();

    const inner = getCapturedTweet('2001');
    expect(inner?.quotedText).toBe('Outrageous claim being quoted for criticism');
    expect(getTweetContext('2001')).toEqual({
      parentTweetText: 'Outrageous claim being quoted for criticism',
    });
  });

  it('hooks fetch and XMLHttpRequest non-blockingly and captures X GraphQL payloads', async () => {
    const mockPayload = {
      data: {
        tweetResult: {
          result: {
            __typename: 'Tweet',
            rest_id: '3001',
            core: {
              user_results: {
                result: {
                  rest_id: '701',
                  core: { screen_name: 'fetch_user', name: 'Fetch User' },
                },
              },
            },
            legacy: {
              full_text: 'Captured via non-blocking fetch clone!',
            },
          },
        },
      },
    };

    const rawFetch = vi.fn(async () => {
      return new Response(JSON.stringify(mockPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    window.fetch = rawFetch as unknown as typeof fetch;

    // Stub underlying jsdom XHR network send before installing interceptor so no real DNS call occurs
    const rawXhrSend = vi
      .spyOn(window.XMLHttpRequest.prototype, 'send')
      .mockImplementation(() => {});

    // Idempotent even if called twice
    installNetworkInterceptor();
    installNetworkInterceptor();

    const res = await window.fetch(
      'https://x.com/i/api/graphql/abc123/TweetDetail?variables=%7B%7D',
    );
    // Original caller can still consume response body untouched
    const callerJson = (await res.json()) as typeof mockPayload;
    expect(callerJson.data.tweetResult.result.rest_id).toBe('3001');

    // Allow background clone().json() microtasks to settle
    await new Promise((resolve) => setTimeout(resolve, 15));

    const capturedFetchTweet = getCapturedTweet('3001');
    expect(capturedFetchTweet?.text).toBe('Captured via non-blocking fetch clone!');
    expect(capturedFetchTweet?.author.userId).toBe('701');

    // Test XMLHttpRequest interception
    const xhrPayload = {
      data: {
        tweetResult: {
          result: {
            __typename: 'Tweet',
            rest_id: '3002',
            core: {
              user_results: {
                result: {
                  rest_id: '702',
                  core: { screen_name: 'xhr_user', name: 'XHR User' },
                },
              },
            },
            legacy: {
              full_text: 'Captured via non-blocking XHR load listener!',
            },
          },
        },
      },
    };

    const xhr = new window.XMLHttpRequest();
    xhr.open('GET', 'https://x.com/i/api/graphql/xyz987/HomeTimeline');
    Object.defineProperty(xhr, 'responseType', { value: '', configurable: true });
    Object.defineProperty(xhr, 'responseText', {
      value: JSON.stringify(xhrPayload),
      configurable: true,
    });
    xhr.send();
    expect(rawXhrSend).toHaveBeenCalledTimes(1);
    xhr.dispatchEvent(new Event('load'));

    const capturedXhrTweet = getCapturedTweet('3002');
    expect(capturedXhrTweet?.text).toBe('Captured via non-blocking XHR load listener!');
    expect(capturedXhrTweet?.author.userId).toBe('702');
  });

  it('handles circular references safely, supports schema-less rest_id nodes, and upgrades SSR @handle fallback when GraphQL arrives', () => {
    // 1. Seed SSR DOM fallback with @handle userId
    upsertCapturedTweet({
      tweetId: '4001',
      text: 'Short SSR preview',
      mediaUrls: ['https://pbs.twimg.com/media/SsrImg.jpg'],
      author: {
        userId: '@late_graphql',
        screenName: 'late_graphql',
        displayName: 'Late GraphQL',
        bio: '',
      },
    });

    // 2. GraphQL arrives without __typename and with a circular reference
    const circularPayload: Record<string, unknown> = {
      data: {
        nodeWithoutTypename: {
          rest_id: '4001',
          core: {
            user_results: {
              result: {
                rest_id: '8884001',
                legacy: {
                  screen_name: 'late_graphql',
                  name: 'Late GraphQL Full',
                  description: 'Upgraded bio from GraphQL',
                  followers_count: 920,
                },
              },
            },
          },
          legacy: {
            full_text: 'Full authoritative GraphQL text after hydration',
          },
        },
      },
    };
    circularPayload.self = circularPayload;

    const extracted = extractTweetsFromPayload(circularPayload);
    expect(extracted).toHaveLength(1);

    const upgraded = getCapturedTweet('4001');
    expect(upgraded?.author.userId).toBe('8884001');
    expect(upgraded?.author.bio).toBe('Upgraded bio from GraphQL');
    expect(upgraded?.author.followersCount).toBe(920);
    expect(upgraded?.text).toBe('Full authoritative GraphQL text after hydration');
    // Preserves DOM mediaUrls since GraphQL node had none
    expect(upgraded?.mediaUrls).toEqual(['https://pbs.twimg.com/media/SsrImg.jpg']);
  });
});

describe('DOM Fallback & Merge Extractor (jsdom)', () => {
  beforeEach(() => {
    clearCapturedTweets();
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/home');
  });

  it('extracts fallback tweet from SSR DOM, ignores inner quoted tweet card links/photos, and populates root context on /status/<id>', () => {
    window.history.replaceState({}, '', '/alice_ai/status/900100');

    // 1. Focal Main Tweet on /alice_ai/status/900100
    const mainArticle = document.createElement('article');
    mainArticle.setAttribute('data-testid', 'tweet');
    mainArticle.innerHTML = `
      <div data-testid="User-Name">
        <a href="/alice_ai"><span>Alice AI Researcher</span></a>
        <a href="/alice_ai"><span>@alice_ai</span></a>
        <a href="/alice_ai/status/900100" role="link">
          <time datetime="2026-12-07T09:00:00.000Z">9:00 AM</time>
        </a>
      </div>
      <div data-testid="tweetText">刚刚发布了最新的开源基准测试报告 <img alt="🚀" /></div>
      <a href="/alice_ai/status/900100/photo/1" role="link">
        <div data-testid="tweetPhoto">
          <img src="https://pbs.twimg.com/media/MainBench.jpg?name=medium" />
        </div>
      </a>
      <div role="link" tabindex="0">
        <div data-testid="User-Name">
          <span>Quoted Person</span>
          <span>@quoted_person</span>
          <a href="/quoted_person/status/888888"><time datetime="2026-12-06T00:00:00.000Z">1d</time></a>
        </div>
        <div data-testid="tweetText">Quoted earlier benchmark claim</div>
        <div data-testid="tweetPhoto">
          <img src="https://pbs.twimg.com/media/QuotedPhotoShouldNotLeak.jpg" />
        </div>
      </div>
    `;

    const mainExtracted = extractTweetFromArticle(mainArticle);
    expect(mainExtracted).not.toBeNull();
    expect(mainExtracted?.isFocalMainTweet).toBe(true);
    expect(mainExtracted?.tweet).toMatchObject({
      tweetId: '900100',
      text: '刚刚发布了最新的开源基准测试报告 🚀',
      createdAt: '2026-12-07T09:00:00.000Z',
      conversationId: '900100',
      quotedText: 'Quoted earlier benchmark claim',
      mediaUrls: ['https://pbs.twimg.com/media/MainBench.jpg?name=medium'],
      author: {
        userId: '@alice_ai',
        screenName: 'alice_ai',
        displayName: 'Alice AI Researcher',
      },
    });

    // 2. Reply Tweet on /alice_ai/status/900100 (SSR fallback before GraphQL arrives)
    const replyArticle = document.createElement('article');
    replyArticle.setAttribute('data-testid', 'tweet');
    replyArticle.innerHTML = `
      <div data-testid="User-Name">
        <span>Bob Critic</span>
        <span>@Bob_Critic</span>
        <a href="/Bob_Critic/status/900101" role="link">
          <time datetime="2026-12-07T09:10:00.000Z">10m</time>
        </a>
      </div>
      <div data-testid="tweetText">测试数据集泄露了吧？</div>
    `;

    const replyExtracted = extractTweetFromArticle(replyArticle);
    expect(replyExtracted).not.toBeNull();
    expect(replyExtracted?.isFocalMainTweet).toBe(false);
    expect(replyExtracted?.tweet.author.userId).toBe('@bob_critic');
    expect(replyExtracted?.tweet.author.screenName).toBe('Bob_Critic');
    expect(replyExtracted?.tweet.author.displayName).toBe('Bob Critic');

    // Reply automatically resolves rootTweetText from the SSR-populated focal root tweet!
    expect(getTweetContext('900101')).toEqual({
      rootTweetText: '刚刚发布了最新的开源基准测试报告 🚀',
    });
  });

  it('merges DOM tweetPhoto mediaUrls when GraphQL store entry exists with empty mediaUrls', () => {
    const preCaptured: CapturedTweet = {
      tweetId: '950001',
      text: 'GraphQL full text with author bio',
      mediaUrls: [],
      author: {
        userId: '123456789',
        screenName: 'real_user',
        displayName: 'Real User',
        bio: 'Verified GraphQL Bio',
        followersCount: 5000,
      },
    };
    upsertCapturedTweet(preCaptured);

    const article = document.createElement('article');
    article.innerHTML = `
      <div data-testid="User-Name">
        <a href="/real_user/status/950001"><time datetime="2026-12-07T11:00:00.000Z">1h</time></a>
      </div>
      <div data-testid="tweetText">Truncated DOM text</div>
      <div data-testid="tweetPhoto">
        <img src="https://pbs.twimg.com/media/DomFallbackImg.png" />
      </div>
    `;

    const result = extractTweetFromArticle(article);
    expect(result).not.toBeNull();
    expect(result?.isFocalMainTweet).toBe(false);
    expect(result?.tweet.author.userId).toBe('123456789');
    expect(result?.tweet.author.bio).toBe('Verified GraphQL Bio');
    expect(result?.tweet.text).toBe('GraphQL full text with author bio');
    expect(result?.tweet.mediaUrls).toEqual(['https://pbs.twimg.com/media/DomFallbackImg.png']);
  });

  it('extracts 🇨🇳 Twemoji img inside User-Name both via alt attribute and fallback Twemoji SVG src', () => {
    const articleWithAlt = document.createElement('article');
    articleWithAlt.innerHTML = `
      <div data-testid="User-Name">
        <a href="/flag_alt_user"><span>爱国者<img alt="🇨🇳" src="https://abs-0.twimg.com/emoji/v2/svg/1f1e8-1f1f3.svg" /></span></a>
        <a href="/flag_alt_user"><span>@flag_alt_user</span></a>
        <a href="/flag_alt_user/status/960001"><time datetime="2026-12-08T10:00:00.000Z">1m</time></a>
      </div>
      <div data-testid="tweetText">评论内容</div>
    `;
    const res1 = extractTweetFromArticle(articleWithAlt);
    expect(res1?.tweet.author.displayName).toBe('爱国者🇨🇳');

    const articleWithoutAlt = document.createElement('article');
    articleWithoutAlt.innerHTML = `
      <div data-testid="User-Name">
        <a href="/flag_src_user"><span>账号<img src="https://abs-0.twimg.com/emoji/v2/svg/1f1e8-1f1f3.svg" /></span></a>
        <a href="/flag_src_user"><span>@flag_src_user</span></a>
        <a href="/flag_src_user/status/960002"><time datetime="2026-12-08T10:01:00.000Z">1m</time></a>
      </div>
      <div data-testid="tweetText">评论内容2</div>
    `;
    const res2 = extractTweetFromArticle(articleWithoutAlt);
    expect(res2?.tweet.author.displayName).toBe('账号🇨🇳');
  });
});
