import type { GmXhrRequest, GmXhrResponse } from '../types';

const DEFAULT_JSON_TIMEOUT_MS = 20_000;
const DEFAULT_IMAGE_TIMEOUT_MS = 12_000;

function createAbortError(): Error {
  const err = new Error('Request aborted');
  err.name = 'AbortError';
  return err;
}

function resolveGmXhr(): ((details: GmXhrRequest) => { abort?: () => void } | void) | null {
  if (typeof GM_xmlhttpRequest === 'function') {
    return GM_xmlhttpRequest;
  }
  const g = globalThis as unknown as {
    GM_xmlhttpRequest?: (details: GmXhrRequest) => { abort?: () => void } | void;
  };
  if (typeof g.GM_xmlhttpRequest === 'function') {
    return g.GM_xmlhttpRequest;
  }
  return null;
}

function extractErrorMessage(status: number, rawText: string): string {
  const trimmed = (rawText || '').trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof parsed?.error === 'object' && parsed.error?.message) {
        return `HTTP ${status}: ${parsed.error.message}`;
      }
      if (typeof parsed?.error === 'string') {
        return `HTTP ${status}: ${parsed.error}`;
      }
      if (typeof parsed?.message === 'string') {
        return `HTTP ${status}: ${parsed.message}`;
      }
    } catch {
      // Not JSON; fall through to raw snippet
    }
    return `HTTP ${status}: ${trimmed.slice(0, 240)}`;
  }
  return `HTTP ${status}`;
}

export async function httpPostJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number = DEFAULT_JSON_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const finalHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    ...headers,
  };
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const gmXhr = resolveGmXhr();

  if (gmXhr) {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let reqHandle: { abort?: () => void } | void;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          reqHandle?.abort?.();
        } catch {
          // Ignore abort errors from GM_xmlhttpRequest handle
        }
        reject(createAbortError());
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      reqHandle = gmXhr({
        method: 'POST',
        url,
        headers: finalHeaders,
        data: payload,
        responseType: 'text',
        timeout: timeoutMs,
        onload: (res: GmXhrResponse) => {
          if (settled) return;
          settled = true;
          cleanup();

          const text =
            typeof res.responseText === 'string' && res.responseText.length > 0
              ? res.responseText
              : typeof res.response === 'string'
                ? res.response
                : '';

          if (res.status < 200 || res.status >= 300) {
            reject(new Error(extractErrorMessage(res.status, text)));
            return;
          }

          if (res.response && typeof res.response === 'object' && !text) {
            resolve(res.response as T);
            return;
          }

          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error('Invalid JSON response from API'));
          }
        },
        onerror: () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Network error while requesting ${url}`));
        },
        ontimeout: () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Request timed out after ${timeoutMs}ms`));
        },
      });
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();

  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: finalHeaders,
      body: payload,
      signal: controller.signal,
    });

    const rawText =
      typeof res.text === 'function'
        ? await res.text()
        : JSON.stringify(await res.json());

    if (!res.ok) {
      throw new Error(extractErrorMessage(res.status, rawText));
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      throw new Error('Invalid JSON response from API');
    }
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

function parseContentTypeHeader(rawHeaders?: string): string | undefined {
  if (!rawHeaders) return undefined;
  const match = rawHeaders.match(/^\s*content-type\s*:\s*([^\r\n;]+)/im);
  return match?.[1]?.trim().toLowerCase();
}

function detectImageMimeType(
  bytes: Uint8Array,
  headerContentType?: string,
  url?: string,
): string {
  if (bytes.length >= 4) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return 'image/png';
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return 'image/gif';
    }
  }

  const ct = headerContentType?.toLowerCase() ?? '';
  if (ct.includes('image/png')) return 'image/png';
  if (ct.includes('image/webp')) return 'image/webp';
  if (ct.includes('image/gif')) return 'image/gif';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return 'image/jpeg';

  const lowerUrl = (url || '').toLowerCase();
  if (lowerUrl.includes('format=png') || /\.png(?:\?|$)/.test(lowerUrl)) {
    return 'image/png';
  }
  if (lowerUrl.includes('format=webp') || /\.webp(?:\?|$)/.test(lowerUrl)) {
    return 'image/webp';
  }
  if (lowerUrl.includes('format=gif') || /\.gif(?:\?|$)/.test(lowerUrl)) {
    return 'image/gif';
  }

  return 'image/jpeg';
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + CHUNK_SIZE);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

async function httpRequestBinary(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; contentType?: string }> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const gmXhr = resolveGmXhr();

  if (gmXhr) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let reqHandle: { abort?: () => void } | void;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          reqHandle?.abort?.();
        } catch {
          // Ignore abort errors from GM_xmlhttpRequest handle
        }
        reject(createAbortError());
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      reqHandle = gmXhr({
        method: 'GET',
        url,
        responseType: 'arraybuffer',
        timeout: timeoutMs,
        onload: (res: GmXhrResponse) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (res.status < 200 || res.status >= 300) {
            reject(new Error(`HTTP ${res.status}`));
            return;
          }
          const raw = res.response;
          let bytes: Uint8Array | null = null;
          if (raw instanceof ArrayBuffer) {
            bytes = new Uint8Array(raw);
          } else if (ArrayBuffer.isView(raw)) {
            bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          }
          if (!bytes || bytes.byteLength === 0) {
            reject(new Error('Empty binary response'));
            return;
          }
          resolve({
            bytes,
            contentType: parseContentTypeHeader(res.responseHeaders),
          });
        },
        onerror: () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Binary network error'));
        },
        ontimeout: () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Binary request timeout'));
        },
      });
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();

  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const buffer = await res.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0) {
      throw new Error('Empty binary response');
    }
    const contentType = res.headers?.get?.('content-type') ?? undefined;
    return { bytes, contentType };
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new Error('Binary request timeout');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function httpGetBase64Image(
  url: string,
  timeoutMs: number = DEFAULT_IMAGE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ data: string; mimeType: string } | null> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (!url || !/^https?:\/\//i.test(url.trim())) {
    return null;
  }

  try {
    const { bytes, contentType } = await httpRequestBinary(url.trim(), timeoutMs, signal);
    const mimeType = detectImageMimeType(bytes, contentType, url);
    const data = uint8ArrayToBase64(bytes);
    if (!data) return null;
    return { data, mimeType };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw createAbortError();
    }
    return null;
  }
}
