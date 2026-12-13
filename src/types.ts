export type AiViolationCategory = 'direct_abuse' | 'propaganda_troll' | 'ai_slop';

export type ViolationCategory =
  | AiViolationCategory
  | 'china_flag_id'
  | 'custom_keyword'
  | 'elon_ad'
  | 'blacklist'
  | 'normal_or_irony';

export interface TweetAuthor {
  userId: string;
  screenName: string;
  displayName: string;
  bio: string;
  createdAt?: string;
  followersCount?: number;
  followingCount?: number;
  statusesCount?: number;
  isBlueVerified?: boolean;
  following?: boolean;
  defaultAvatar?: boolean;
}

export interface CapturedTweet {
  tweetId: string;
  text: string;
  createdAt?: string;
  conversationId?: string;
  inReplyToTweetId?: string;
  quotedText?: string;
  communityNote?: string;
  mediaUrls: string[];
  /** Outbound link targets (expanded URLs and card domains), used to recognise ad destinations. */
  linkUrls?: string[];
  /** True when X marked the post as an ad (GraphQL promotedMetadata or the "Ad" label in the page). */
  isPromoted?: boolean;
  author: TweetAuthor;
}

export interface TweetContext {
  rootTweetText?: string;
  parentTweetText?: string;
}

export interface FilterDecision {
  tweetId: string;
  blocked: boolean;
  category: ViolationCategory;
  reasonLabel: string;
  confidence: number;
  source: 'cache' | 'whitelist' | 'blacklist' | 'local_rule' | 'ai' | 'user_feedback';
  evaluatedAt: number;
}

export type FactCheckVerdict = 'accurate' | 'misleading' | 'outdated' | 'false' | 'unverified';

export interface FactCheckCitation {
  title: string;
  url: string;
}

export interface FactCheckResult {
  tweetId: string;
  verdict: FactCheckVerdict;
  verdictLabel: string;
  summary: string;
  citations: FactCheckCitation[];
  checkedAt: number;
}

export interface BlacklistEntry {
  userId: string;
  screenName: string;
  displayName: string;
  reason: string;
  addedAt: number;
  source: 'auto' | 'manual' | 'cloud';
}

export interface SubscriptionSource {
  url: string;
  name: string;
  enabled: boolean;
  lastSyncedAt?: number;
  count?: number;
}

export type AiProvider = 'gemini' | 'jev' | 'openrouter';
export type UiLanguage = 'zh' | 'en';
export type StrictnessLevel = 'relaxed' | 'standard' | 'strict';
export type FactCheckThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh';
export type FactCheckImageQuality = 'low' | 'medium' | 'high';

export interface RlFeedbackEntry {
  id: string;
  tweetText: string;
  contextText?: string;
  authorHandle?: string;
  verdict: 'allow' | 'block';
  originalCategory?: ViolationCategory;
  targetCategory: AiViolationCategory | 'normal_or_irony';
  createdAt: number;
}

export interface RlCategoryOffsets {
  direct_abuse: number;
  propaganda_troll: number;
  ai_slop: number;
}

export interface ShieldSettings {
  enabled: boolean;
  uiLanguage: UiLanguage;
  provider: AiProvider;
  geminiApiKey: string;
  jevApiKey: string;
  openrouterApiKey: string;
  openrouterFilterModel: string;
  openrouterFactModel: string;
  strictness: StrictnessLevel;
  categories: {
    direct_abuse: boolean;
    propaganda_troll: boolean;
    ai_slop: boolean;
    custom_keyword: boolean;
    elon_ads: boolean;
  };
  autoWhitelistFollowing: boolean;
  autoBlacklistStrikes: number;
  blockChinaFlagInId: boolean;
  whitelistKeywordsEnabled: boolean;
  whitelistKeywords: string[];
  customKeywords: string[];
  showFactCheckButton: boolean;
  factCheckThinkingLevel: FactCheckThinkingLevel;
  factCheckTimeoutSec: number;
  factCheckIncludeImages: boolean;
  factCheckImageTimeoutSec: number;
  factCheckImageQuality: FactCheckImageQuality;
  factCheckAutoRetry: boolean;
  rlEnabled: boolean;
  showMissedTeachButton: boolean;
  rlAutoThreshold: boolean;
  rlCategoryOffsets: RlCategoryOffsets;
  rlDistilledRules: string;
  rlLastDistilledAt?: number;
  gistToken: string;
  gistId: string;
  subscriptions: SubscriptionSource[];
}

export interface ShieldStats {
  localBlocked: number;
  aiBlocked: number;
  aiEvaluated: number;
  factChecked: number;
}

export interface GmXhrRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  url: string;
  headers?: Record<string, string>;
  data?: string;
  responseType?: 'text' | 'json' | 'arraybuffer' | 'blob';
  timeout?: number;
  onload?: (response: GmXhrResponse) => void;
  onerror?: (error: unknown) => void;
  ontimeout?: () => void;
}

export interface GmXhrResponse {
  status: number;
  statusText?: string;
  responseText: string;
  response?: unknown;
  responseHeaders?: string;
}

declare global {
  function GM_xmlhttpRequest(details: GmXhrRequest): { abort?: () => void } | void;
  function GM_getValue<T = unknown>(key: string, defaultValue?: T): T;
  function GM_setValue(key: string, value: unknown): void;
  var unsafeWindow: Window & typeof globalThis;
}
