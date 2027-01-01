/**
 * Fetch-compatible bridge to the Rust HTTP client. Desktop sync providers use
 * this so requests can go through an HTTP or SOCKS5 proxy (sanctioned
 * networks) and bypass webview CORS; the web build keeps plain fetch.
 */
import { type FetchLike, normalizeFetchUrl } from '@hamesh/sync';
import { isTauriRuntime } from './dataStore';

interface HttpResult {
  status: number;
  headers: Array<[string, string]>;
  body: number[];
}

const bodyBytes = async (body: BodyInit | null | undefined): Promise<number[] | null> => {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return Array.from(new TextEncoder().encode(body));
  if (body instanceof ArrayBuffer) return Array.from(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) {
    return Array.from(new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength));
  }
  if (body instanceof Blob) return Array.from(new Uint8Array(await body.arrayBuffer()));
  return null;
};

export interface TauriFetchOptions {
  /**
   * Lower ceiling for one response body, in bytes. The bridge stops reading
   * as soon as the cap is crossed instead of buffering the body first.
   */
  maxBytes?: number;
}

export const createTauriFetch =
  (proxy: string | null, options: TauriFetchOptions = {}): FetchLike =>
  async (input, init) => {
    const { invoke } = await import('@tauri-apps/api/core');
    const url = input;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const limit = options.maxBytes ?? 0;
    const result = await invoke<HttpResult>('http_request', {
      method: init?.method ?? 'GET',
      url,
      headers,
      body: await bodyBytes(init?.body),
      proxy: proxy || null,
      maxBytes: Number.isFinite(limit) && limit > 0 ? limit : null,
    });
    return new Response(new Uint8Array(result.body), {
      status: result.status,
      headers: result.headers,
    });
  };

/** The app-level proxy (Settings), used when a caller sets none. */
const APP_PROXY_KEY = 'hamesh.network.proxy';

export const readAppProxy = (): string => {
  try {
    return localStorage.getItem(APP_PROXY_KEY) ?? '';
  } catch {
    return '';
  }
};

export const saveAppProxy = (value: string): void => {
  try {
    localStorage.setItem(APP_PROXY_KEY, value.trim());
  } catch {
    // storage may be unavailable; the in-memory value still applies
  }
};

/**
 * Provider fetch: proxy-aware bridge on desktop, plain fetch on the web.
 * A caller that sets no per-provider proxy falls back to the app-level one
 * (Settings), so a single field covers every sync/translation connection.
 * The updater's own HTTP client is separate and does not take this proxy.
 */
export const providerFetch = (proxy: string): FetchLike => {
  const effective = proxy || readAppProxy();
  if (isTauriRuntime()) return createTauriFetch(effective || null);
  return (input, init) => fetch(input, init);
};

/** A response body crossed the caller's byte cap before it was fully read. */
export class ResponseTooLargeError extends Error {
  constructor() {
    super('response too large');
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Read a response body under a hard byte cap: the declared length first, then
 * every streamed chunk. The stream is cancelled the moment the cap is crossed
 * so the remainder is never buffered.
 */
export const readBodyBounded = async (
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> => {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    received += chunk.value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/**
 * Fetch a book's bytes from its source link (ADR-0019, ADR-0026). The URL
 * policy runs first; desktop goes through the proxy-aware bridge, which caps
 * the body while it streams in Rust, and the web build streams under the same
 * cap. Desktop redirects are checked hop by hop by the bridge.
 */
export const fetchSourceBytes = async (rawUrl: string, maxBytes: number): Promise<Uint8Array> => {
  const url = normalizeFetchUrl(rawUrl);
  const fetchImpl: FetchLike = isTauriRuntime()
    ? createTauriFetch(readAppProxy() || null, { maxBytes })
    : (input, init) => fetch(input, init);
  const response = await fetchImpl(url.toString());
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readBodyBounded(response, maxBytes);
};
