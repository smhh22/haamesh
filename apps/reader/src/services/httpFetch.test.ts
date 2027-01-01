import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./dataStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dataStore')>()),
  isTauriRuntime: vi.fn(() => false),
}));

import { FetchUrlError } from '@hamesh/sync';
import { isTauriRuntime } from './dataStore';
import {
  createTauriFetch,
  fetchSourceBytes,
  ResponseTooLargeError,
  readBodyBounded,
  saveAppProxy,
} from './httpFetch';

const streamOf = (chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel: onCancel,
  });

describe('readBodyBounded', () => {
  it('returns the whole body when it fits the cap', async () => {
    const response = new Response(streamOf([new Uint8Array([1, 2]), new Uint8Array([3])]));
    expect([...(await readBodyBounded(response, 3))]).toEqual([1, 2, 3]);
  });

  it('refuses a declared length over the cap without reading the body', async () => {
    const response = new Response(streamOf([new Uint8Array([1])]), {
      headers: { 'content-length': '9999' },
    });
    await expect(readBodyBounded(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('cancels an undeclared body the moment it crosses the cap', async () => {
    const onCancel = vi.fn();
    const chunks = [new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)];
    const response = new Response(streamOf(chunks, onCancel));
    await expect(readBodyBounded(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('treats an empty body as zero bytes', async () => {
    expect((await readBodyBounded(new Response(null), 1)).byteLength).toBe(0);
  });
});

describe('createTauriFetch', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue({ status: 200, headers: [], body: [1, 2, 3] });
  });

  it('forwards the proxy and the byte cap to the bridge', async () => {
    const response = await createTauriFetch('socks5://127.0.0.1:1080', { maxBytes: 4096 })(
      'https://example.com/a',
      { method: 'HEAD' },
    );
    expect(invoke).toHaveBeenCalledWith('http_request', {
      method: 'HEAD',
      url: 'https://example.com/a',
      headers: {},
      body: null,
      proxy: 'socks5://127.0.0.1:1080',
      maxBytes: 4096,
    });
    expect(response.status).toBe(200);
  });

  it('leaves the cap to the bridge default when none is given', async () => {
    await createTauriFetch(null)('https://example.com/a');
    expect(invoke).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({ proxy: null, maxBytes: null }),
    );
  });
});

describe('fetchSourceBytes', () => {
  beforeEach(() => {
    vi.mocked(isTauriRuntime).mockReturnValue(false);
    invoke.mockReset();
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    saveAppProxy('');
  });

  it('rejects credentials before any request is made', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(fetchSourceBytes('https://u:p@example.com/a.epub', 10)).rejects.toBeInstanceOf(
      FetchUrlError,
    );
    await expect(fetchSourceBytes('ftp://example.com/a.epub', 10)).rejects.toBeInstanceOf(
      FetchUrlError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('streams on the web under the cap', async () => {
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4, 5])));
    vi.stubGlobal('fetch', fetchSpy);
    const bytes = await fetchSourceBytes('https://example.com/a.epub', 10);
    expect([...bytes]).toEqual([1, 2, 3, 4, 5]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('stops a web body that crosses the cap', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(streamOf([new Uint8Array(8), new Uint8Array(8)]))),
    );
    await expect(fetchSourceBytes('https://example.com/a.epub', 10)).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
  });

  it('surfaces an HTTP failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await expect(fetchSourceBytes('https://example.com/a.epub', 10)).rejects.toThrow('HTTP 404');
  });

  it('goes through the proxy-aware bridge with the cap on desktop', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    saveAppProxy('http://127.0.0.1:2080');
    invoke.mockResolvedValue({ status: 200, headers: [], body: [7, 7] });
    const bytes = await fetchSourceBytes('https://example.com/a.epub', 512);
    expect(invoke).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({ proxy: 'http://127.0.0.1:2080', maxBytes: 512 }),
    );
    expect([...bytes]).toEqual([7, 7]);
  });
});
