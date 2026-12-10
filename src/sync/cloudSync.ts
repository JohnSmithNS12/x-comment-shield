import {
  exportBackupJson,
  getBlacklist,
  getWhitelist,
  importBackupJson,
  normalizeRemoteIdToken,
  saveSettings,
  setRemoteBlacklistIds,
} from '../storage/db';
import type { ShieldSettings, SubscriptionSource } from '../types';
import { tr } from '../i18n';

const GIST_BACKUP_FILENAME = 'x-comment-shield-backup.json';
const GITHUB_API_BASE = 'https://api.github.com';
const MAX_SUBSCRIPTION_CHARS = 5_000_000;
const MAX_IDS_PER_SUBSCRIPTION = 200_000;

const CSV_HEADER_TOKENS = new Set([
  'id',
  'userid',
  'user_id',
  'rest_id',
  'restid',
  'screen_name',
  'screenname',
  'handle',
  'username',
  'name',
  'reason',
  'source',
  'added_at',
  'addedat',
]);

interface HttpTextResult {
  status: number;
  text: string;
}

function httpRequestText(
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  } = {},
): Promise<HttpTextResult> {
  const method = options.method ?? 'GET';
  const headers = options.headers ?? {};
  const timeout = options.timeoutMs ?? 15000;

  if (typeof GM_xmlhttpRequest === 'function') {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data: options.body,
        timeout,
        onload: (resp) => {
          resolve({
            status: resp.status,
            text: typeof resp.responseText === 'string' ? resp.responseText : '',
          });
        },
        onerror: (err) => {
          reject(new Error(tr(`网络请求失败 (${url}): ${String(err)}`, `Network request failed (${url}): ${String(err)}`)));
        },
        ontimeout: () => {
          reject(new Error(tr(`网络请求超时 (${url})`, `Network request timed out (${url})`)));
        },
      });
    });
  }

  return (async () => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: options.body,
        ...(controller ? { signal: controller.signal } : {}),
      });
      const text = await res.text();
      return { status: res.status, text };
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
}

function collectIdsFromJsonItem(item: unknown, out: Set<string>): void {
  if (typeof item === 'string' || typeof item === 'number') {
    const tok = normalizeRemoteIdToken(String(item));
    if (tok && !CSV_HEADER_TOKENS.has(tok.replace(/^@/, ''))) {
      out.add(tok);
    }
    return;
  }

  if (item && typeof item === 'object') {
    const rec = item as Record<string, unknown>;
    const candidateFields = [
      rec.userId,
      rec.user_id,
      rec.rest_id,
      rec.restId,
      rec.id,
      rec.screen_name,
      rec.screenName,
      rec.handle,
      rec.username,
    ];
    for (const field of candidateFields) {
      if (typeof field === 'string' || typeof field === 'number') {
        const str = String(field).trim();
        if (!str) continue;
        // Prefer '@' prefix for explicit handle fields so numeric-looking handles stay handles if needed
        const isHandleField =
          field === rec.screen_name ||
          field === rec.screenName ||
          field === rec.handle ||
          field === rec.username;
        const tok = normalizeRemoteIdToken(isHandleField && !/^\d+$/.test(str) ? `@${str}` : str);
        if (tok) {
          out.add(tok);
        }
      }
    }
  }
}

export function parseSubscriptionContent(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const collected = new Set<string>();

  // 1. Try JSON parsing (array of strings/objects, or wrapper object with blacklist/users/ids/data)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      let list: unknown[] | null = null;
      if (Array.isArray(parsed)) {
        list = parsed;
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        for (const key of ['blacklist', 'users', 'ids', 'data', 'items']) {
          if (Array.isArray(obj[key])) {
            list = obj[key] as unknown[];
            break;
          }
        }
      }
      if (list) {
        for (const entry of list) {
          collectIdsFromJsonItem(entry, collected);
        }
        return Array.from(collected);
      }
    } catch {
      // Fall back to line-by-line .txt / .csv parsing below
    }
  }

  // 2. Line-by-line .txt / .csv parsing
  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    // Strip '#' comments (only when '#' starts the line or follows whitespace/comma)
    const withoutComment = rawLine.replace(/(?:^|[\s,])#.*$/, '').trim();
    if (!withoutComment || withoutComment.startsWith('//')) {
      continue;
    }

    const columns = withoutComment
      .split(/[,\t;]/)
      .map((col) => col.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);

    if (columns.length === 0) continue;

    // Skip CSV header line
    if (columns.every((c) => CSV_HEADER_TOKENS.has(c.toLowerCase()))) {
      continue;
    }
    if (CSV_HEADER_TOKENS.has(columns[0].toLowerCase()) && columns.length > 1) {
      continue;
    }

    // Check first two columns (typically user_id and/or screen_name; later columns may be free-text reason)
    const maxCols = Math.min(columns.length, 2);
    for (let i = 0; i < maxCols; i++) {
      const cell = columns[i];
      if (!cell || CSV_HEADER_TOKENS.has(cell.toLowerCase())) continue;

      if (/^\d+$/.test(cell)) {
        collected.add(cell);
      } else if (/^@?[a-zA-Z0-9_]{1,20}$/.test(cell)) {
        // Avoid treating generic CSV tags like 'manual', 'auto', 'cloud' in col 2 as Twitter handles
        const lower = cell.replace(/^@/, '').toLowerCase();
        if (i === 1 && (lower === 'auto' || lower === 'manual' || lower === 'cloud')) {
          continue;
        }
        const tok = normalizeRemoteIdToken(`@${lower}`);
        if (tok) collected.add(tok);
      }
    }
  }

  return Array.from(collected);
}

export async function syncAllSubscriptions(
  settings: ShieldSettings,
): Promise<{ totalIds: number; updatedSources: SubscriptionSource[] }> {
  const allRemoteIds = new Set<string>();
  const updatedSources: SubscriptionSource[] = [];

  for (const sub of settings.subscriptions) {
    const cleanUrl = sub.url?.trim();
    if (!sub.enabled || !cleanUrl) {
      updatedSources.push({ ...sub });
      continue;
    }

    const res = await httpRequestText(cleanUrl, {
      method: 'GET',
      headers: { Accept: 'application/json, text/plain, */*' },
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(tr(`订阅源拉取失败 (${sub.name || cleanUrl}): HTTP ${res.status}`, `Failed to fetch subscription (${sub.name || cleanUrl}): HTTP ${res.status}`));
    }

    if (res.text.length > MAX_SUBSCRIPTION_CHARS) {
      throw new Error(tr(`订阅源过大，已拒绝 (${sub.name || cleanUrl})`, `Subscription too large, rejected (${sub.name || cleanUrl})`));
    }

    const ids = parseSubscriptionContent(res.text);
    if (ids.length > MAX_IDS_PER_SUBSCRIPTION) {
      throw new Error(tr(`订阅源条目过多，已拒绝 (${sub.name || cleanUrl}): ${ids.length}`, `Subscription has too many entries, rejected (${sub.name || cleanUrl}): ${ids.length}`));
    }
    for (const id of ids) {
      allRemoteIds.add(id);
    }

    updatedSources.push({
      ...sub,
      url: cleanUrl,
      lastSyncedAt: Date.now(),
      count: ids.length,
    });
  }

  await setRemoteBlacklistIds(Array.from(allRemoteIds));
  await saveSettings({ subscriptions: updatedSources });

  return {
    totalIds: allRemoteIds.size,
    updatedSources,
  };
}

interface GistApiResponse {
  id?: string;
  files?: Record<
    string,
    | {
        filename?: string;
        content?: string;
      }
    | undefined
  >;
}

export async function syncWithGist(
  settings: ShieldSettings,
): Promise<{ gistId: string; mergedCount: number }> {
  const token = settings.gistToken?.trim();
  if (!token) {
    throw new Error(tr('请先填写 GitHub Personal Access Token (需勾选 gist 权限)', 'Enter a GitHub Personal Access Token first (with gist scope)'));
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const existingGistId = settings.gistId?.trim();

  if (existingGistId) {
    const getRes = await httpRequestText(
      `${GITHUB_API_BASE}/gists/${encodeURIComponent(existingGistId)}`,
      {
        method: 'GET',
        headers,
      },
    );

    if (getRes.status < 200 || getRes.status >= 300) {
      throw new Error(tr(`读取 GitHub Gist 失败: HTTP ${getRes.status}`, `Failed to read GitHub Gist: HTTP ${getRes.status}`));
    }

    const gistData = JSON.parse(getRes.text) as GistApiResponse;
    const remoteFile = gistData.files?.[GIST_BACKUP_FILENAME];
    if (remoteFile?.content && remoteFile.content.trim()) {
      await importBackupJson(remoteFile.content);
    }

    const mergedPayload = exportBackupJson();
    const patchRes = await httpRequestText(
      `${GITHUB_API_BASE}/gists/${encodeURIComponent(existingGistId)}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          description: 'X Comment Shield 黑白名单与配置同步备份',
          files: {
            [GIST_BACKUP_FILENAME]: {
              content: mergedPayload,
            },
          },
        }),
      },
    );

    if (patchRes.status < 200 || patchRes.status >= 300) {
      throw new Error(tr(`更新 GitHub Gist 失败: HTTP ${patchRes.status}`, `Failed to update GitHub Gist: HTTP ${patchRes.status}`));
    }

    const mergedCount = getBlacklist().length + getWhitelist().length;
    return {
      gistId: existingGistId,
      mergedCount,
    };
  }

  // Create a new private Gist when gistId is empty
  const initialPayload = exportBackupJson();
  const createRes = await httpRequestText(`${GITHUB_API_BASE}/gists`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      description: 'X Comment Shield 黑白名单与配置同步备份',
      public: false,
      files: {
        [GIST_BACKUP_FILENAME]: {
          content: initialPayload,
        },
      },
    }),
  });

  if (createRes.status < 200 || createRes.status >= 300) {
    throw new Error(tr(`创建 GitHub Gist 失败: HTTP ${createRes.status}`, `Failed to create GitHub Gist: HTTP ${createRes.status}`));
  }

  const createdGist = JSON.parse(createRes.text) as GistApiResponse;
  const newGistId = createdGist.id?.trim();
  if (!newGistId) {
    throw new Error(tr('GitHub Gist 创建响应缺少 id 字段', 'GitHub Gist create response is missing the id field'));
  }

  await saveSettings({ gistId: newGistId });
  const mergedCount = getBlacklist().length + getWhitelist().length;

  return {
    gistId: newGistId,
    mergedCount,
  };
}
