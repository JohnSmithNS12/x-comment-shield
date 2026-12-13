import type {
  BlacklistEntry,
  FactCheckResult,
  FilterDecision,
  RlCategoryOffsets,
  RlFeedbackEntry,
  ShieldSettings,
  ShieldStats,
  TweetAuthor,
} from '../types';
import { setUiLanguage, tr } from '../i18n';

export const DEFAULT_SETTINGS: ShieldSettings = {
  enabled: true,
  uiLanguage: 'zh',
  provider: 'gemini',
  geminiApiKey: '',
  jevApiKey: '',
  openrouterApiKey: '',
  openrouterFilterModel: 'google/gemini-3.5-flash-lite',
  openrouterFactModel: 'google/gemini-4-hydrogen:online',
  strictness: 'standard',
  categories: {
    direct_abuse: true,
    propaganda_troll: true,
    ai_slop: true,
    custom_keyword: true,
    elon_ads: true,
  },
  autoWhitelistFollowing: true,
  // Off by default: AI false positives would otherwise become silent permanent blocks.
  autoBlacklistStrikes: 0,
  // Off by default: hides accounts by identity rather than by what they wrote.
  blockChinaFlagInId: false,
  whitelistKeywordsEnabled: true,
  whitelistKeywords: [],
  customKeywords: [],
  showFactCheckButton: true,
  factCheckThinkingLevel: 'low',
  factCheckTimeoutSec: 90,
  factCheckIncludeImages: true,
  factCheckImageTimeoutSec: 8,
  factCheckImageQuality: 'medium',
  factCheckAutoRetry: true,
  rlEnabled: true,
  showMissedTeachButton: true,
  rlAutoThreshold: true,
  rlCategoryOffsets: {
    direct_abuse: 0,
    propaganda_troll: 0,
    ai_slop: 0,
  },
  rlDistilledRules: '',
  gistToken: '',
  gistId: '',
  subscriptions: [],
};

const DEFAULT_STATS: ShieldStats = {
  localBlocked: 0,
  aiBlocked: 0,
  aiEvaluated: 0,
  factChecked: 0,
};

const KV_SETTINGS_KEY = 'xshield_settings_v1';
const KV_STATS_KEY = 'xshield_stats_v1';
const IDB_NAME = 'x_comment_shield_db';
const IDB_VERSION = 2;

const STORE_WHITELIST = 'whitelist';
const STORE_BLACKLIST = 'blacklist';
const STORE_META = 'meta';
const STORE_DECISIONS = 'decisions';
const STORE_FACT_CHECKS = 'fact_checks';
const STORE_STRIKES = 'strikes';
const STORE_RL_FEEDBACK = 'rl_feedback';

const MAX_DECISION_CACHE = 5000;
const MAX_FACT_CHECK_CACHE = 1000;
const MAX_RL_FEEDBACK = 200;
const MIN_RL_OFFSET = -0.18;
const MAX_RL_OFFSET = 0.22;

interface WhitelistRecord {
  id: string;
  screenName?: string;
}

interface StrikeRecord {
  userId: string;
  count: number;
  updatedAt: number;
}

const memoryKv = new Map<string, string>();
let currentSettings: ShieldSettings = cloneSettings(DEFAULT_SETTINGS);
let currentStats: ShieldStats = { ...DEFAULT_STATS };
let kvHydrated = false;

const settingsListeners = new Set<(s: ShieldSettings) => void>();

// Whitelist: canonical id -> optional normalized screenName (without '@', lowercase)
const whitelistMap = new Map<string, string | undefined>();
// Secondary lookup: normalized screenName (without '@', lowercase) -> canonical id
const whitelistHandleIndex = new Map<string, string>();

// Local blacklist: canonical userId -> BlacklistEntry
const localBlacklistMap = new Map<string, BlacklistEntry>();
// Secondary lookup: normalized screenName (without '@', lowercase) -> canonical userId
const blacklistHandleIndex = new Map<string, string>();

// Cloud / subscription remote blacklist normalized tokens ('123456' or '@handle_lower')
const remoteBlacklistSet = new Set<string>();

// Violation strikes counter: canonical userId -> StrikeRecord
const strikesMap = new Map<string, StrikeRecord>();

// Fast O(1) synchronous caches
const decisionCache = new Map<string, FilterDecision>();
const factCheckCache = new Map<string, FactCheckResult>();
// Preference RL feedback examples: id -> RlFeedbackEntry
const rlFeedbackMap = new Map<string, RlFeedbackEntry>();

let dbInstance: IDBDatabase | null = null;
let initPromise: Promise<void> | null = null;

function clampRlOffset(val: unknown): number {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) return 0;
  return Number(Math.min(MAX_RL_OFFSET, Math.max(MIN_RL_OFFSET, num)).toFixed(4));
}

function normalizeRlOffsets(raw: Partial<RlCategoryOffsets> | undefined): RlCategoryOffsets {
  return {
    direct_abuse: clampRlOffset(raw?.direct_abuse ?? DEFAULT_SETTINGS.rlCategoryOffsets.direct_abuse),
    propaganda_troll: clampRlOffset(
      raw?.propaganda_troll ?? DEFAULT_SETTINGS.rlCategoryOffsets.propaganda_troll,
    ),
    ai_slop: clampRlOffset(raw?.ai_slop ?? DEFAULT_SETTINGS.rlCategoryOffsets.ai_slop),
  };
}

function cloneSettings(s: ShieldSettings): ShieldSettings {
  return {
    ...s,
    categories: { ...s.categories },
    whitelistKeywords: [...s.whitelistKeywords],
    customKeywords: [...s.customKeywords],
    rlCategoryOffsets: { ...s.rlCategoryOffsets },
    subscriptions: s.subscriptions.map((sub) => ({ ...sub })),
  };
}

function mergeWithDefaultSettings(raw: Partial<ShieldSettings> | null | undefined): ShieldSettings {
  if (!raw || typeof raw !== 'object') {
    return cloneSettings(DEFAULT_SETTINGS);
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
    uiLanguage: raw.uiLanguage === 'en' || raw.uiLanguage === 'zh' ? raw.uiLanguage : DEFAULT_SETTINGS.uiLanguage,
    provider:
      raw.provider === 'gemini' || raw.provider === 'jev' || raw.provider === 'openrouter'
        ? raw.provider
        : DEFAULT_SETTINGS.provider,
    geminiApiKey: typeof raw.geminiApiKey === 'string' ? raw.geminiApiKey : DEFAULT_SETTINGS.geminiApiKey,
    jevApiKey: typeof raw.jevApiKey === 'string' ? raw.jevApiKey : DEFAULT_SETTINGS.jevApiKey,
    openrouterApiKey:
      typeof raw.openrouterApiKey === 'string' ? raw.openrouterApiKey : DEFAULT_SETTINGS.openrouterApiKey,
    openrouterFilterModel:
      typeof raw.openrouterFilterModel === 'string' && raw.openrouterFilterModel.trim()
        ? raw.openrouterFilterModel.trim()
        : DEFAULT_SETTINGS.openrouterFilterModel,
    openrouterFactModel:
      typeof raw.openrouterFactModel === 'string' && raw.openrouterFactModel.trim()
        ? raw.openrouterFactModel.trim()
        : DEFAULT_SETTINGS.openrouterFactModel,
    strictness:
      raw.strictness === 'relaxed' || raw.strictness === 'standard' || raw.strictness === 'strict'
        ? raw.strictness
        : DEFAULT_SETTINGS.strictness,
    categories: {
      direct_abuse:
        typeof raw.categories?.direct_abuse === 'boolean'
          ? raw.categories.direct_abuse
          : DEFAULT_SETTINGS.categories.direct_abuse,
      propaganda_troll:
        typeof raw.categories?.propaganda_troll === 'boolean'
          ? raw.categories.propaganda_troll
          : DEFAULT_SETTINGS.categories.propaganda_troll,
      ai_slop:
        typeof raw.categories?.ai_slop === 'boolean'
          ? raw.categories.ai_slop
          : DEFAULT_SETTINGS.categories.ai_slop,
      custom_keyword:
        typeof raw.categories?.custom_keyword === 'boolean'
          ? raw.categories.custom_keyword
          : DEFAULT_SETTINGS.categories.custom_keyword,
      elon_ads:
        typeof raw.categories?.elon_ads === 'boolean'
          ? raw.categories.elon_ads
          : DEFAULT_SETTINGS.categories.elon_ads,
    },
    autoWhitelistFollowing:
      typeof raw.autoWhitelistFollowing === 'boolean'
        ? raw.autoWhitelistFollowing
        : DEFAULT_SETTINGS.autoWhitelistFollowing,
    autoBlacklistStrikes:
      typeof raw.autoBlacklistStrikes === 'number' && Number.isFinite(raw.autoBlacklistStrikes)
        ? Math.max(0, Math.floor(raw.autoBlacklistStrikes))
        : DEFAULT_SETTINGS.autoBlacklistStrikes,
    blockChinaFlagInId:
      typeof raw.blockChinaFlagInId === 'boolean'
        ? raw.blockChinaFlagInId
        : DEFAULT_SETTINGS.blockChinaFlagInId,
    whitelistKeywordsEnabled:
      typeof raw.whitelistKeywordsEnabled === 'boolean'
        ? raw.whitelistKeywordsEnabled
        : DEFAULT_SETTINGS.whitelistKeywordsEnabled,
    whitelistKeywords: Array.isArray(raw.whitelistKeywords)
      ? raw.whitelistKeywords.filter((k): k is string => typeof k === 'string')
      : [...DEFAULT_SETTINGS.whitelistKeywords],
    customKeywords: Array.isArray(raw.customKeywords)
      ? raw.customKeywords.filter((k): k is string => typeof k === 'string')
      : [...DEFAULT_SETTINGS.customKeywords],
    showFactCheckButton:
      typeof raw.showFactCheckButton === 'boolean'
        ? raw.showFactCheckButton
        : DEFAULT_SETTINGS.showFactCheckButton,
    factCheckThinkingLevel:
      raw.factCheckThinkingLevel === 'low' ||
      raw.factCheckThinkingLevel === 'medium' ||
      raw.factCheckThinkingLevel === 'high' ||
      raw.factCheckThinkingLevel === 'xhigh'
        ? raw.factCheckThinkingLevel
        : DEFAULT_SETTINGS.factCheckThinkingLevel,
    factCheckTimeoutSec:
      typeof raw.factCheckTimeoutSec === 'number' && Number.isFinite(raw.factCheckTimeoutSec)
        ? Math.min(300, Math.max(15, Math.round(raw.factCheckTimeoutSec)))
        : DEFAULT_SETTINGS.factCheckTimeoutSec,
    factCheckIncludeImages:
      typeof raw.factCheckIncludeImages === 'boolean'
        ? raw.factCheckIncludeImages
        : DEFAULT_SETTINGS.factCheckIncludeImages,
    factCheckImageTimeoutSec:
      typeof raw.factCheckImageTimeoutSec === 'number' && Number.isFinite(raw.factCheckImageTimeoutSec)
        ? Math.min(60, Math.max(3, Math.round(raw.factCheckImageTimeoutSec)))
        : DEFAULT_SETTINGS.factCheckImageTimeoutSec,
    factCheckImageQuality:
      raw.factCheckImageQuality === 'low' ||
      raw.factCheckImageQuality === 'medium' ||
      raw.factCheckImageQuality === 'high'
        ? raw.factCheckImageQuality
        : DEFAULT_SETTINGS.factCheckImageQuality,
    factCheckAutoRetry:
      typeof raw.factCheckAutoRetry === 'boolean'
        ? raw.factCheckAutoRetry
        : DEFAULT_SETTINGS.factCheckAutoRetry,
    rlEnabled: typeof raw.rlEnabled === 'boolean' ? raw.rlEnabled : DEFAULT_SETTINGS.rlEnabled,
    showMissedTeachButton:
      typeof raw.showMissedTeachButton === 'boolean'
        ? raw.showMissedTeachButton
        : DEFAULT_SETTINGS.showMissedTeachButton,
    rlAutoThreshold:
      typeof raw.rlAutoThreshold === 'boolean'
        ? raw.rlAutoThreshold
        : DEFAULT_SETTINGS.rlAutoThreshold,
    rlCategoryOffsets: normalizeRlOffsets(raw.rlCategoryOffsets),
    rlDistilledRules:
      typeof raw.rlDistilledRules === 'string'
        ? raw.rlDistilledRules
        : DEFAULT_SETTINGS.rlDistilledRules,
    ...(typeof raw.rlLastDistilledAt === 'number' && Number.isFinite(raw.rlLastDistilledAt)
      ? { rlLastDistilledAt: raw.rlLastDistilledAt }
      : {}),
    gistToken: typeof raw.gistToken === 'string' ? raw.gistToken : DEFAULT_SETTINGS.gistToken,
    gistId: typeof raw.gistId === 'string' ? raw.gistId : DEFAULT_SETTINGS.gistId,
    subscriptions: Array.isArray(raw.subscriptions)
      ? raw.subscriptions
          .filter((sub) => sub && typeof sub.url === 'string')
          .map((sub) => ({
            url: sub.url,
            name: typeof sub.name === 'string' ? sub.name : sub.url,
            enabled: typeof sub.enabled === 'boolean' ? sub.enabled : true,
            ...(typeof sub.lastSyncedAt === 'number' ? { lastSyncedAt: sub.lastSyncedAt } : {}),
            ...(typeof sub.count === 'number' ? { count: sub.count } : {}),
          }))
      : [],
  };
}

function normalizeHandle(handle?: string): string {
  if (!handle) return '';
  return handle.trim().replace(/^@+/, '').toLowerCase();
}

function normalizeIdKey(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('@')) {
    const h = normalizeHandle(trimmed);
    return h ? `@${h}` : '';
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  // Plain non-numeric handle passed as ID
  return `@${trimmed.toLowerCase()}`;
}

export function normalizeRemoteIdToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  const h = normalizeHandle(trimmed);
  if (!h || !/^[a-z0-9_]{1,30}$/i.test(h)) {
    return '';
  }
  return `@${h}`;
}

function readKvRaw(key: string): unknown {
  try {
    if (typeof GM_getValue === 'function') {
      const val = GM_getValue<unknown>(key, undefined);
      if (val !== undefined && val !== null) {
        return val;
      }
    }
  } catch {
    // Fallback below
  }

  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      const val = localStorage.getItem(key);
      if (val !== null) {
        return val;
      }
    }
  } catch {
    // Fallback below
  }

  return memoryKv.get(key);
}

function writeKvRaw(key: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  memoryKv.set(key, serialized);

  let wroteGm = false;
  try {
    if (typeof GM_setValue === 'function') {
      GM_setValue(key, serialized);
      wroteGm = true;
    }
  } catch {
    // Fallback to localStorage
  }

  if (!wroteGm) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage !== null) {
        localStorage.setItem(key, serialized);
      }
    } catch {
      // In-memory map already updated
    }
  }
}

function parseKvJson<T>(raw: unknown): T | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    return raw as T;
  }
  return null;
}

function ensureKvHydrated(): void {
  if (kvHydrated) return;
  kvHydrated = true;

  const rawSettings = parseKvJson<Partial<ShieldSettings>>(readKvRaw(KV_SETTINGS_KEY));
  if (rawSettings) {
    currentSettings = mergeWithDefaultSettings(rawSettings);
    setUiLanguage(currentSettings.uiLanguage);
  }

  const rawStats = parseKvJson<Partial<ShieldStats>>(readKvRaw(KV_STATS_KEY));
  if (rawStats) {
    currentStats = {
      localBlocked: Number(rawStats.localBlocked) || 0,
      aiBlocked: Number(rawStats.aiBlocked) || 0,
      aiEvaluated: Number(rawStats.aiEvaluated) || 0,
      factChecked: Number(rawStats.factChecked) || 0,
    };
  }
}

function openIndexedDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined' || indexedDB === null) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_WHITELIST)) {
          db.createObjectStore(STORE_WHITELIST, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_BLACKLIST)) {
          db.createObjectStore(STORE_BLACKLIST, { keyPath: 'userId' });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_DECISIONS)) {
          db.createObjectStore(STORE_DECISIONS, { keyPath: 'tweetId' });
        }
        if (!db.objectStoreNames.contains(STORE_FACT_CHECKS)) {
          db.createObjectStore(STORE_FACT_CHECKS, { keyPath: 'tweetId' });
        }
        if (!db.objectStoreNames.contains(STORE_STRIKES)) {
          db.createObjectStore(STORE_STRIKES, { keyPath: 'userId' });
        }
        if (!db.objectStoreNames.contains(STORE_RL_FEEDBACK)) {
          db.createObjectStore(STORE_RL_FEEDBACK, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGetAll<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function idbPut(db: IDBDatabase | null, storeName: string, value: unknown): Promise<void> {
  if (!db) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function idbDelete(db: IDBDatabase | null, storeName: string, key: string): Promise<void> {
  if (!db) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function putWhitelistInMemory(id: string, screenName?: string): WhitelistRecord | null {
  const cleanHandle = normalizeHandle(screenName);
  const key = normalizeIdKey(id || (cleanHandle ? `@${cleanHandle}` : ''));
  if (!key) return null;

  const inferredHandle = cleanHandle || (key.startsWith('@') ? key.slice(1) : undefined);
  whitelistMap.set(key, inferredHandle);
  if (inferredHandle) {
    whitelistHandleIndex.set(inferredHandle, key);
  }
  return { id: key, ...(inferredHandle ? { screenName: inferredHandle } : {}) };
}

function putBlacklistInMemory(entry: BlacklistEntry): BlacklistEntry | null {
  const cleanHandle = normalizeHandle(entry.screenName);
  const rawUserId = entry.userId?.trim() || (cleanHandle ? `@${cleanHandle}` : '');
  const key = normalizeIdKey(rawUserId);
  if (!key) return null;

  const normalizedEntry: BlacklistEntry = {
    userId: key,
    screenName: cleanHandle || (key.startsWith('@') ? key.slice(1) : ''),
    displayName: entry.displayName?.trim() || cleanHandle || key,
    reason: entry.reason || '违规账号',
    addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : Date.now(),
    source: entry.source === 'auto' || entry.source === 'cloud' ? entry.source : 'manual',
  };

  const prev = localBlacklistMap.get(key);
  if (prev?.screenName) {
    blacklistHandleIndex.delete(normalizeHandle(prev.screenName));
  }

  localBlacklistMap.set(key, normalizedEntry);
  if (normalizedEntry.screenName) {
    blacklistHandleIndex.set(normalizedEntry.screenName, key);
  }
  return normalizedEntry;
}

export async function initStorage(): Promise<void> {
  kvHydrated = false;
  ensureKvHydrated();

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    dbInstance = await openIndexedDb();
    if (!dbInstance) return;

    const [whitelistRows, blacklistRows, metaRows, decisionRows, factRows, strikeRows, rlRows] =
      await Promise.all([
        idbGetAll<WhitelistRecord>(dbInstance, STORE_WHITELIST),
        idbGetAll<BlacklistEntry>(dbInstance, STORE_BLACKLIST),
        idbGetAll<{ key: string; ids?: string[] }>(dbInstance, STORE_META),
        idbGetAll<FilterDecision>(dbInstance, STORE_DECISIONS),
        idbGetAll<FactCheckResult>(dbInstance, STORE_FACT_CHECKS),
        idbGetAll<StrikeRecord>(dbInstance, STORE_STRIKES),
        idbGetAll<RlFeedbackEntry>(dbInstance, STORE_RL_FEEDBACK),
      ]);

    for (const row of whitelistRows) {
      if (row && typeof row.id === 'string') {
        putWhitelistInMemory(row.id, row.screenName);
      }
    }

    for (const entry of blacklistRows) {
      if (entry && typeof entry.userId === 'string') {
        putBlacklistInMemory(entry);
      }
    }

    for (const meta of metaRows) {
      if (meta?.key === 'remote_blacklist' && Array.isArray(meta.ids)) {
        for (const id of meta.ids) {
          const tok = normalizeRemoteIdToken(id);
          if (tok) remoteBlacklistSet.add(tok);
        }
      }
    }

    const sortedDecisions = decisionRows
      .filter((d) => d && typeof d.tweetId === 'string')
      .sort((a, b) => (a.evaluatedAt || 0) - (b.evaluatedAt || 0))
      .slice(-MAX_DECISION_CACHE);
    for (const d of sortedDecisions) {
      decisionCache.set(d.tweetId, d);
    }

    const sortedFacts = factRows
      .filter((f) => f && typeof f.tweetId === 'string')
      .sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))
      .slice(-MAX_FACT_CHECK_CACHE);
    for (const f of sortedFacts) {
      factCheckCache.set(f.tweetId, f);
    }

    for (const s of strikeRows) {
      if (s && typeof s.userId === 'string' && typeof s.count === 'number') {
        strikesMap.set(s.userId, s);
      }
    }

    const sortedRl = rlRows
      .filter((r) => r && typeof r.id === 'string' && typeof r.tweetText === 'string')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(-MAX_RL_FEEDBACK);
    for (const r of sortedRl) {
      rlFeedbackMap.set(r.id, r);
    }
  })();

  return initPromise;
}

export function getSettings(): ShieldSettings {
  ensureKvHydrated();
  return cloneSettings(currentSettings);
}

export async function saveSettings(partial: Partial<ShieldSettings>): Promise<ShieldSettings> {
  ensureKvHydrated();
  const merged: ShieldSettings = mergeWithDefaultSettings({
    ...currentSettings,
    ...partial,
    categories: {
      ...currentSettings.categories,
      ...(partial.categories ?? {}),
    },
    rlCategoryOffsets: {
      ...currentSettings.rlCategoryOffsets,
      ...(partial.rlCategoryOffsets ?? {}),
    },
  });
  currentSettings = merged;
  setUiLanguage(currentSettings.uiLanguage);
  writeKvRaw(KV_SETTINGS_KEY, currentSettings);

  const snapshot = cloneSettings(currentSettings);
  for (const listener of settingsListeners) {
    try {
      listener(cloneSettings(snapshot));
    } catch {
      // Ignore listener failure
    }
  }
  return snapshot;
}

export function onSettingsChanged(cb: (s: ShieldSettings) => void): () => void {
  settingsListeners.add(cb);
  return () => {
    settingsListeners.delete(cb);
  };
}

export function isWhitelisted(userId: string, screenName?: string): boolean {
  const key = userId ? normalizeIdKey(userId) : '';
  if (key && whitelistMap.has(key)) {
    return true;
  }
  const cleanHandle = normalizeHandle(screenName) || (key.startsWith('@') ? key.slice(1) : '');
  if (cleanHandle) {
    if (whitelistMap.has(`@${cleanHandle}`) || whitelistHandleIndex.has(cleanHandle)) {
      return true;
    }
  }
  return false;
}

export async function addWhitelist(userId: string, screenName?: string): Promise<void> {
  const record = putWhitelistInMemory(userId, screenName);
  if (!record) return;
  await idbPut(dbInstance, STORE_WHITELIST, record);
}

export async function removeWhitelist(userId: string): Promise<void> {
  const key = normalizeIdKey(userId);
  if (!key) return;

  const keysToDelete = new Set<string>();
  if (whitelistMap.has(key)) {
    keysToDelete.add(key);
  }
  const handle = key.startsWith('@') ? key.slice(1) : normalizeHandle(userId);
  if (handle) {
    const mappedKey = whitelistHandleIndex.get(handle);
    if (mappedKey) {
      keysToDelete.add(mappedKey);
    }
    if (whitelistMap.has(`@${handle}`)) {
      keysToDelete.add(`@${handle}`);
    }
  }

  for (const k of keysToDelete) {
    const associatedHandle = whitelistMap.get(k);
    whitelistMap.delete(k);
    if (associatedHandle && whitelistHandleIndex.get(associatedHandle) === k) {
      whitelistHandleIndex.delete(associatedHandle);
    }
    await idbDelete(dbInstance, STORE_WHITELIST, k);
  }
}

export function getWhitelist(): string[] {
  return Array.from(whitelistMap.keys());
}

export function isBlacklisted(userId: string, screenName?: string): BlacklistEntry | null {
  const key = userId ? normalizeIdKey(userId) : '';
  const cleanHandle = normalizeHandle(screenName) || (key.startsWith('@') ? key.slice(1) : '');

  if (key) {
    const direct = localBlacklistMap.get(key);
    if (direct) return { ...direct };
  }

  if (cleanHandle) {
    const byAtKey = localBlacklistMap.get(`@${cleanHandle}`);
    if (byAtKey) return { ...byAtKey };

    const mappedId = blacklistHandleIndex.get(cleanHandle);
    if (mappedId) {
      const mappedEntry = localBlacklistMap.get(mappedId);
      if (mappedEntry) return { ...mappedEntry };
    }
  }

  const hitRemote =
    (key && remoteBlacklistSet.has(key)) ||
    (cleanHandle && remoteBlacklistSet.has(`@${cleanHandle}`));

  if (hitRemote) {
    return {
      userId: key || `@${cleanHandle}`,
      screenName: cleanHandle,
      displayName: cleanHandle ? `@${cleanHandle}` : key,
      reason: '云端共享黑名单',
      addedAt: 0,
      source: 'cloud',
    };
  }

  return null;
}

export async function addBlacklist(entry: BlacklistEntry): Promise<void> {
  const normalized = putBlacklistInMemory(entry);
  if (!normalized) return;
  await idbPut(dbInstance, STORE_BLACKLIST, normalized);
}

export async function removeBlacklist(userId: string): Promise<void> {
  const key = normalizeIdKey(userId);
  if (!key) return;

  const keysToDelete = new Set<string>();
  if (localBlacklistMap.has(key)) {
    keysToDelete.add(key);
  }

  const handle = key.startsWith('@') ? key.slice(1) : normalizeHandle(userId);
  if (handle) {
    const mapped = blacklistHandleIndex.get(handle);
    if (mapped) keysToDelete.add(mapped);
    if (localBlacklistMap.has(`@${handle}`)) {
      keysToDelete.add(`@${handle}`);
    }
  }

  for (const k of keysToDelete) {
    const existing = localBlacklistMap.get(k);
    localBlacklistMap.delete(k);
    if (existing?.screenName) {
      const h = normalizeHandle(existing.screenName);
      if (blacklistHandleIndex.get(h) === k) {
        blacklistHandleIndex.delete(h);
      }
    }
    strikesMap.delete(k);
    await Promise.all([
      idbDelete(dbInstance, STORE_BLACKLIST, k),
      idbDelete(dbInstance, STORE_STRIKES, k),
    ]);
  }
}

export function getBlacklist(): BlacklistEntry[] {
  return Array.from(localBlacklistMap.values())
    .map((entry) => ({ ...entry }))
    .sort((a, b) => b.addedAt - a.addedAt);
}

export async function setRemoteBlacklistIds(ids: string[]): Promise<void> {
  remoteBlacklistSet.clear();
  for (const raw of ids) {
    if (typeof raw === 'string') {
      const tok = normalizeRemoteIdToken(raw);
      if (tok) remoteBlacklistSet.add(tok);
    }
  }
  await idbPut(dbInstance, STORE_META, {
    key: 'remote_blacklist',
    ids: Array.from(remoteBlacklistSet),
  });
}

export async function recordViolationAndMaybeBlacklist(
  author: TweetAuthor,
  reason: string,
  confidence: number,
): Promise<boolean> {
  const settings = getSettings();
  const threshold = settings.autoBlacklistStrikes;
  if (threshold <= 0) {
    return false;
  }

  const rawId = author.userId || (author.screenName ? `@${normalizeHandle(author.screenName)}` : '');
  const key = normalizeIdKey(rawId);
  if (!key) {
    return false;
  }

  if (author.following || isWhitelisted(key, author.screenName)) {
    return false;
  }

  if (localBlacklistMap.has(key)) {
    // Already blacklisted: report false so callers don't announce it as a new block.
    return false;
  }

  const prev = strikesMap.get(key)?.count ?? 0;
  const nextCount = prev + 1;
  const strikeRecord: StrikeRecord = {
    userId: key,
    count: nextCount,
    updatedAt: Date.now(),
  };
  strikesMap.set(key, strikeRecord);
  await idbPut(dbInstance, STORE_STRIKES, strikeRecord);

  const shouldBlacklist =
    threshold === 1
      ? confidence >= 0.85 || nextCount >= 2
      : nextCount >= threshold;

  if (!shouldBlacklist) {
    return false;
  }

  await addBlacklist({
    userId: key,
    screenName: author.screenName || '',
    displayName: author.displayName || author.screenName || key,
    reason,
    addedAt: Date.now(),
    source: 'auto',
  });
  return true;
}

export async function revertStrikeOnFalsePositive(author: TweetAuthor): Promise<boolean> {
  const rawId = author.userId || (author.screenName ? `@${normalizeHandle(author.screenName)}` : '');
  const key = normalizeIdKey(rawId);
  if (!key) return false;

  const existingStrike = strikesMap.get(key);
  const nextCount = existingStrike ? Math.max(0, existingStrike.count - 1) : 0;

  if (existingStrike) {
    if (nextCount === 0) {
      strikesMap.delete(key);
      await idbDelete(dbInstance, STORE_STRIKES, key);
    } else {
      const updated: StrikeRecord = {
        userId: key,
        count: nextCount,
        updatedAt: Date.now(),
      };
      strikesMap.set(key, updated);
      await idbPut(dbInstance, STORE_STRIKES, updated);
    }
  }

  const bl = localBlacklistMap.get(key);
  const threshold = getSettings().autoBlacklistStrikes;
  if (bl && bl.source === 'auto' && threshold > 0 && nextCount < threshold) {
    localBlacklistMap.delete(key);
    if (bl.screenName) {
      const h = normalizeHandle(bl.screenName);
      if (blacklistHandleIndex.get(h) === key) {
        blacklistHandleIndex.delete(h);
      }
    }
    await idbDelete(dbInstance, STORE_BLACKLIST, key);
    return true;
  }

  return false;
}

export function getRlFeedbackEntries(): RlFeedbackEntry[] {
  return Array.from(rlFeedbackMap.values())
    .map((entry) => ({ ...entry }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function addRlFeedbackEntry(entry: RlFeedbackEntry): Promise<void> {
  if (!entry?.id || !entry.tweetText) return;
  const normalized: RlFeedbackEntry = {
    ...entry,
    tweetText: entry.tweetText.trim().slice(0, 500),
    ...(entry.contextText ? { contextText: entry.contextText.trim().slice(0, 300) } : {}),
    createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
  };

  if (rlFeedbackMap.has(normalized.id)) {
    rlFeedbackMap.delete(normalized.id);
  } else if (rlFeedbackMap.size >= MAX_RL_FEEDBACK) {
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [id, item] of rlFeedbackMap.entries()) {
      if (item.createdAt < oldestTs) {
        oldestTs = item.createdAt;
        oldestId = id;
      }
    }
    if (oldestId) {
      rlFeedbackMap.delete(oldestId);
      void idbDelete(dbInstance, STORE_RL_FEEDBACK, oldestId);
    }
  }

  rlFeedbackMap.set(normalized.id, normalized);
  await idbPut(dbInstance, STORE_RL_FEEDBACK, normalized);
}

export async function removeRlFeedbackEntry(id: string): Promise<void> {
  if (!id || !rlFeedbackMap.has(id)) return;
  rlFeedbackMap.delete(id);
  await idbDelete(dbInstance, STORE_RL_FEEDBACK, id);
}

export async function clearRlFeedbackEntries(): Promise<void> {
  const ids = Array.from(rlFeedbackMap.keys());
  rlFeedbackMap.clear();
  for (const id of ids) {
    await idbDelete(dbInstance, STORE_RL_FEEDBACK, id);
  }
}

export function getCachedDecision(tweetId: string): FilterDecision | null {
  if (!tweetId) return null;
  const hit = decisionCache.get(tweetId);
  if (!hit) return null;
  // Refresh insertion order for LRU behavior
  decisionCache.delete(tweetId);
  decisionCache.set(tweetId, hit);
  return { ...hit };
}

export async function setCachedDecision(decision: FilterDecision): Promise<void> {
  if (!decision?.tweetId) return;
  if (decisionCache.has(decision.tweetId)) {
    decisionCache.delete(decision.tweetId);
  } else if (decisionCache.size >= MAX_DECISION_CACHE) {
    const oldestKey = decisionCache.keys().next().value;
    if (oldestKey !== undefined) {
      decisionCache.delete(oldestKey);
      void idbDelete(dbInstance, STORE_DECISIONS, oldestKey);
    }
  }
  const copy: FilterDecision = { ...decision };
  decisionCache.set(copy.tweetId, copy);
  await idbPut(dbInstance, STORE_DECISIONS, copy);
}

export function getCachedFactCheck(tweetId: string): FactCheckResult | null {
  if (!tweetId) return null;
  const hit = factCheckCache.get(tweetId);
  if (!hit) return null;
  factCheckCache.delete(tweetId);
  factCheckCache.set(tweetId, hit);
  return {
    ...hit,
    citations: hit.citations.map((c) => ({ ...c })),
  };
}

export async function setCachedFactCheck(result: FactCheckResult): Promise<void> {
  if (!result?.tweetId) return;
  if (factCheckCache.has(result.tweetId)) {
    factCheckCache.delete(result.tweetId);
  } else if (factCheckCache.size >= MAX_FACT_CHECK_CACHE) {
    const oldestKey = factCheckCache.keys().next().value;
    if (oldestKey !== undefined) {
      factCheckCache.delete(oldestKey);
      void idbDelete(dbInstance, STORE_FACT_CHECKS, oldestKey);
    }
  }
  const copy: FactCheckResult = {
    ...result,
    citations: Array.isArray(result.citations) ? result.citations.map((c) => ({ ...c })) : [],
  };
  factCheckCache.set(copy.tweetId, copy);
  await idbPut(dbInstance, STORE_FACT_CHECKS, copy);
}

export function getStats(): ShieldStats {
  ensureKvHydrated();
  return { ...currentStats };
}

export async function incrementStats(delta: Partial<ShieldStats>): Promise<void> {
  ensureKvHydrated();
  currentStats = {
    localBlocked: currentStats.localBlocked + (Number(delta.localBlocked) || 0),
    aiBlocked: currentStats.aiBlocked + (Number(delta.aiBlocked) || 0),
    aiEvaluated: currentStats.aiEvaluated + (Number(delta.aiEvaluated) || 0),
    factChecked: currentStats.factChecked + (Number(delta.factChecked) || 0),
  };
  writeKvRaw(KV_STATS_KEY, currentStats);
}

export interface BackupPayload {
  version: number;
  exportedAt: number;
  blacklist: BlacklistEntry[];
  whitelist: string[];
  whitelistKeywords?: string[];
  customKeywords?: string[];
  rlFeedback?: RlFeedbackEntry[];
  rlCategoryOffsets?: RlCategoryOffsets;
  rlDistilledRules?: string;
}

export function exportBackupJson(): string {
  ensureKvHydrated();
  const payload: BackupPayload = {
    version: 2,
    exportedAt: Date.now(),
    blacklist: getBlacklist(),
    whitelist: getWhitelist(),
    whitelistKeywords: [...currentSettings.whitelistKeywords],
    customKeywords: [...currentSettings.customKeywords],
    rlFeedback: getRlFeedbackEntries(),
    rlCategoryOffsets: { ...currentSettings.rlCategoryOffsets },
    rlDistilledRules: currentSettings.rlDistilledRules,
  };
  return JSON.stringify(payload, null, 2);
}

export async function importBackupJson(
  jsonStr: string,
): Promise<{ blacklistAdded: number; whitelistAdded: number }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error(tr('无效的 JSON 备份文件格式', 'Invalid JSON backup file'));
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(tr('备份文件内容必须为 JSON 对象', 'Backup file must contain a JSON object'));
  }

  const data = parsed as {
    blacklist?: unknown[];
    whitelist?: unknown[];
    whitelistKeywords?: unknown[];
    customKeywords?: unknown[];
    rlFeedback?: unknown[];
    rlCategoryOffsets?: Partial<RlCategoryOffsets>;
    rlDistilledRules?: string;
  };

  let blacklistAdded = 0;
  let whitelistAdded = 0;

  if (Array.isArray(data.blacklist)) {
    for (const item of data.blacklist) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<BlacklistEntry>;
      const cleanHandle = normalizeHandle(entry.screenName);
      const rawId =
        (typeof entry.userId === 'string' && entry.userId.trim()) ||
        (cleanHandle ? `@${cleanHandle}` : '');
      const key = normalizeIdKey(rawId);
      if (!key) continue;

      const alreadyExists =
        localBlacklistMap.has(key) ||
        (Boolean(cleanHandle) && blacklistHandleIndex.has(cleanHandle));

      if (!alreadyExists) {
        await addBlacklist({
          userId: key,
          screenName: typeof entry.screenName === 'string' ? entry.screenName : '',
          displayName:
            typeof entry.displayName === 'string'
              ? entry.displayName
              : typeof entry.screenName === 'string'
                ? entry.screenName
                : key,
          reason: typeof entry.reason === 'string' ? entry.reason : '备份导入',
          addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : Date.now(),
          source:
            entry.source === 'auto' || entry.source === 'cloud' || entry.source === 'manual'
              ? entry.source
              : 'manual',
        });
        blacklistAdded++;
      }
    }
  }

  if (Array.isArray(data.whitelist)) {
    for (const item of data.whitelist) {
      if (typeof item === 'string') {
        const key = normalizeIdKey(item);
        if (key && !isWhitelisted(key)) {
          await addWhitelist(key);
          whitelistAdded++;
        }
      } else if (item && typeof item === 'object') {
        const obj = item as { id?: string; userId?: string; screenName?: string };
        const raw = obj.id || obj.userId || obj.screenName || '';
        const key = normalizeIdKey(raw);
        if (key && !isWhitelisted(key, obj.screenName)) {
          await addWhitelist(key, obj.screenName);
          whitelistAdded++;
        }
      }
    }
  }

  if (Array.isArray(data.whitelistKeywords) && data.whitelistKeywords.length > 0) {
    ensureKvHydrated();
    const mergedWhitelistKeywords = Array.from(
      new Set([
        ...currentSettings.whitelistKeywords,
        ...data.whitelistKeywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0),
      ]),
    );
    if (mergedWhitelistKeywords.length !== currentSettings.whitelistKeywords.length) {
      await saveSettings({ whitelistKeywords: mergedWhitelistKeywords });
    }
  }

  if (Array.isArray(data.customKeywords) && data.customKeywords.length > 0) {
    ensureKvHydrated();
    const mergedKeywords = Array.from(
      new Set([
        ...currentSettings.customKeywords,
        ...data.customKeywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0),
      ]),
    );
    if (mergedKeywords.length !== currentSettings.customKeywords.length) {
      await saveSettings({ customKeywords: mergedKeywords });
    }
  }

  if (Array.isArray(data.rlFeedback) && data.rlFeedback.length > 0) {
    for (const rawItem of data.rlFeedback) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Partial<RlFeedbackEntry>;
      if (
        typeof item.id !== 'string' ||
        !item.id.trim() ||
        typeof item.tweetText !== 'string' ||
        !item.tweetText.trim()
      ) {
        continue;
      }
      if (rlFeedbackMap.has(item.id)) continue;
      const verdict = item.verdict === 'block' ? 'block' : 'allow';
      const targetCategory =
        item.targetCategory === 'direct_abuse' ||
        item.targetCategory === 'propaganda_troll' ||
        item.targetCategory === 'ai_slop' ||
        item.targetCategory === 'normal_or_irony'
          ? item.targetCategory
          : verdict === 'allow'
            ? 'normal_or_irony'
            : 'propaganda_troll';
      await addRlFeedbackEntry({
        id: item.id,
        tweetText: item.tweetText,
        ...(typeof item.contextText === 'string' && item.contextText.trim()
          ? { contextText: item.contextText }
          : {}),
        ...(typeof item.authorHandle === 'string' && item.authorHandle.trim()
          ? { authorHandle: item.authorHandle }
          : {}),
        verdict,
        ...(item.originalCategory ? { originalCategory: item.originalCategory } : {}),
        targetCategory,
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
      });
    }
  }

  if (data.rlCategoryOffsets && typeof data.rlCategoryOffsets === 'object') {
    ensureKvHydrated();
    const isDefaultOffsets =
      currentSettings.rlCategoryOffsets.direct_abuse === 0 &&
      currentSettings.rlCategoryOffsets.propaganda_troll === 0 &&
      currentSettings.rlCategoryOffsets.ai_slop === 0;
    if (isDefaultOffsets) {
      await saveSettings({
        rlCategoryOffsets: normalizeRlOffsets(data.rlCategoryOffsets),
      });
    }
  }

  if (typeof data.rlDistilledRules === 'string' && data.rlDistilledRules.trim()) {
    ensureKvHydrated();
    if (!currentSettings.rlDistilledRules.trim()) {
      await saveSettings({ rlDistilledRules: data.rlDistilledRules.trim() });
    }
  }

  return { blacklistAdded, whitelistAdded };
}

export async function resetStorageForTests(): Promise<void> {
  memoryKv.clear();
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      localStorage.removeItem(KV_SETTINGS_KEY);
      localStorage.removeItem(KV_STATS_KEY);
    }
  } catch {
    // Ignore
  }
  currentSettings = cloneSettings(DEFAULT_SETTINGS);
  setUiLanguage(currentSettings.uiLanguage);
  currentStats = { ...DEFAULT_STATS };
  kvHydrated = false;
  settingsListeners.clear();
  whitelistMap.clear();
  whitelistHandleIndex.clear();
  localBlacklistMap.clear();
  blacklistHandleIndex.clear();
  remoteBlacklistSet.clear();
  strikesMap.clear();
  decisionCache.clear();
  factCheckCache.clear();
  rlFeedbackMap.clear();
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // Ignore
    }
    dbInstance = null;
  }
  initPromise = null;
}
