import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, library } = vi.hoisted(() => ({
  invoke: vi.fn(),
  library: {
    books: [] as unknown[],
    addBook: vi.fn(),
    removeBook: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => undefined),
}));

// The orchestration imports (persistence/stores) pull the storage stack in;
// these tests exercise the URL/id/probe helpers and the desktop download
// path against a mocked bridge.
vi.mock('./libraryPersistence', () => ({
  persistBook: vi.fn(),
  deletePersistedBook: vi.fn(),
}));
vi.mock('../stores/libraryStore', () => ({
  useLibraryStore: { getState: () => library },
}));

import type { BookRecord } from '@hamesh/storage';
import { saveAppProxy } from './httpFetch';
import {
  detectLinkFormat,
  downloadLink,
  isPendingBook,
  LinkImportError,
  materializePendingBook,
  normalizeLinkUrl,
  pendingBookId,
  probeLink,
  readLinkSizeCapMb,
  saveLinkSizeCapMb,
  titleFromLink,
} from './linkImport';

const book = (identifiers: Record<string, string>): BookRecord =>
  ({ identifiers }) as unknown as BookRecord;

describe('normalizeLinkUrl', () => {
  it('accepts http(s), strips the fragment', () => {
    expect(normalizeLinkUrl('https://example.com/a.pdf#page=3').toString()).toBe(
      'https://example.com/a.pdf',
    );
    expect(normalizeLinkUrl('http://example.com/a.epub').protocol).toBe('http:');
  });

  it('rejects non-http schemes and credentials', () => {
    expect(() => normalizeLinkUrl('ftp://example.com/a.epub')).toThrow(LinkImportError);
    expect(() => normalizeLinkUrl('file:///etc/passwd')).toThrow(LinkImportError);
    expect(() => normalizeLinkUrl('https://user:pass@example.com/a.epub')).toThrow(LinkImportError);
    expect(() => normalizeLinkUrl('not a url')).toThrow(LinkImportError);
  });
});

describe('pendingBookId', () => {
  it('is deterministic and URL-sensitive', async () => {
    const one = await pendingBookId(normalizeLinkUrl('https://example.com/a.epub'));
    const again = await pendingBookId(normalizeLinkUrl('https://example.com/a.epub#x'));
    const other = await pendingBookId(normalizeLinkUrl('https://example.com/b.epub'));
    expect(one).toBe(again);
    expect(one).not.toBe(other);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('titleFromLink', () => {
  it('uses the decoded file stem, falling back to the host', () => {
    expect(titleFromLink(normalizeLinkUrl('https://example.com/notes%20one.pdf'))).toBe(
      'notes one',
    );
    expect(titleFromLink(normalizeLinkUrl('https://example.com/'))).toBe('example.com');
  });
});

describe('detectLinkFormat', () => {
  it('detects from the extension and the content type', () => {
    expect(detectLinkFormat(normalizeLinkUrl('https://e.com/x.epub'), null)).toBe('epub');
    expect(detectLinkFormat(normalizeLinkUrl('https://e.com/x'), 'application/pdf')).toBe('pdf');
    expect(detectLinkFormat(normalizeLinkUrl('https://e.com/x'), 'video/mp4; codecs=avc1')).toBe(
      'video',
    );
    expect(detectLinkFormat(normalizeLinkUrl('https://e.com/x'), 'text/html')).toBeNull();
  });
});

describe('probeLink', () => {
  beforeEach(() => saveLinkSizeCapMb(1));
  afterEach(() => saveLinkSizeCapMb(2048));

  it('rejects unsupported types', async () => {
    const fake = vi.fn(
      async () => new Response(null, { headers: { 'content-type': 'text/html' } }),
    );
    await expect(
      probeLink(normalizeLinkUrl('https://e.com/page'), fake as never),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_FORMAT',
    });
  });

  it('enforces the size cap from HEAD', async () => {
    const fake = vi.fn(
      async () =>
        new Response(null, {
          headers: { 'content-type': 'application/pdf', 'content-length': String(2 * 1024 * 1024) },
        }),
    );
    await expect(
      probeLink(normalizeLinkUrl('https://e.com/x.pdf'), fake as never),
    ).rejects.toMatchObject({
      code: 'TOO_LARGE',
    });
  });

  it('falls back to the extension when HEAD is unsupported', async () => {
    const fake = vi.fn(async () => new Response(null, { status: 405 }));
    await expect(
      probeLink(normalizeLinkUrl('https://e.com/x.pdf'), fake as never),
    ).resolves.toMatchObject({ format: 'pdf', contentType: null });
  });
});

describe('readLinkSizeCapMb', () => {
  it('defaults to 2048 with empty storage and persists a valid value', () => {
    // Empty storage must yield the default, not zero (Number(null) is 0).
    localStorage.removeItem('hamesh.library.linkSizeCapMb');
    expect(readLinkSizeCapMb()).toBe(2048);
    saveLinkSizeCapMb(512);
    expect(readLinkSizeCapMb()).toBe(512);
    saveLinkSizeCapMb(0);
    expect(readLinkSizeCapMb()).toBe(0);
  });
});

describe('isPendingBook', () => {
  it('reads the pending marker', () => {
    expect(isPendingBook(book({ pending: '1' }))).toBe(true);
    expect(isPendingBook(book({}))).toBe(false);
  });
});

describe('desktop download (Rust bridge)', () => {
  const url = normalizeLinkUrl('https://e.com/x.pdf');
  const options = { token: 'tok-app', tempRelative: 'downloads/pending-x.pdf' };

  beforeEach(() => {
    invoke.mockReset();
    library.books.length = 0;
    // `isTauriRuntime` keys off the Tauri internals marker in the window.
    Object.assign(window, { __TAURI_INTERNALS__: {} });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    saveAppProxy('');
  });

  it('registers the stream under the caller token with the app proxy', async () => {
    saveAppProxy('socks5://127.0.0.1:1080');
    saveLinkSizeCapMb(1);
    invoke.mockImplementation(async (command: string) => {
      if (command === 'link_download') {
        return { sha256: 'a'.repeat(64), bytes: 3, content_type: 'application/pdf' };
      }
      if (command === 'data_read') return [1, 2, 3];
      return null;
    });
    const outcome = await downloadLink(url, options, new AbortController().signal);
    expect(invoke).toHaveBeenCalledWith(
      'link_download',
      expect.objectContaining({
        token: 'tok-app',
        proxy: 'socks5://127.0.0.1:1080',
        url: 'https://e.com/x.pdf',
        relative: 'downloads/pending-x.pdf',
        maxBytes: 1024 * 1024,
      }),
    );
    expect(outcome.sha256).toBe('a'.repeat(64));
    expect(outcome.contentType).toBe('application/pdf');
    expect([...outcome.bytes]).toEqual([1, 2, 3]);
    expect(invoke).not.toHaveBeenCalledWith('link_cancel', expect.anything());
  });

  it('forwards an abort to link_cancel with the same token', async () => {
    let release = (): void => undefined;
    invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === 'link_download') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw 'cancelled';
      }
      if (command === 'link_cancel') {
        expect(args).toEqual({ token: 'tok-app' });
        release();
        return null;
      }
      return null;
    });
    const controller = new AbortController();
    const pending = downloadLink(url, options, controller.signal);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('link_download', expect.anything()));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('never starts a download whose signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(downloadLink(url, options, controller.signal)).rejects.toMatchObject({
      code: 'CANCELLED',
    });
    expect(invoke).not.toHaveBeenCalledWith('link_download', expect.anything());
  });

  it('maps the bridge errors', async () => {
    saveLinkSizeCapMb(2048);
    invoke.mockImplementation(async (command: string) => {
      if (command === 'link_download') throw 'download-too-large';
      return null;
    });
    await expect(downloadLink(url, options, new AbortController().signal)).rejects.toMatchObject({
      code: 'TOO_LARGE',
    });
  });

  it("materialize registers under the caller's token, the one Cancel uses", async () => {
    const sha = 'b'.repeat(64);
    const existing = { id: sha, hash: sha, title: 'Already here' } as BookRecord;
    library.books.push(existing);
    invoke.mockImplementation(async (command: string) => {
      if (command === 'link_download') {
        return { sha256: sha, bytes: 3, content_type: 'application/pdf' };
      }
      if (command === 'data_read') return [1, 2, 3];
      return null;
    });
    const pending = {
      ...book({ sourceUrl: 'https://e.com/x.pdf', syncVia: 'url', pending: '1' }),
      id: 'pending-1',
      hash: 'pending-1',
      format: 'pdf',
      title: 'Course pdf',
    } as BookRecord;
    const result = await materializePendingBook(pending, {
      signal: new AbortController().signal,
      token: 'tok-from-app',
    });
    expect(result).toMatchObject({ book: existing, deduped: true });
    expect(invoke).toHaveBeenCalledWith(
      'link_download',
      expect.objectContaining({ token: 'tok-from-app' }),
    );
  });
});

describe('probeLink network path', () => {
  beforeEach(() => {
    invoke.mockReset();
    saveAppProxy('http://127.0.0.1:2080');
    saveLinkSizeCapMb(2048);
  });
  afterEach(() => {
    saveAppProxy('');
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    vi.unstubAllGlobals();
  });

  it('probes through the proxy-aware bridge on desktop', async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    invoke.mockResolvedValue({
      status: 200,
      headers: [
        ['content-type', 'application/pdf'],
        ['content-length', '10'],
      ],
      body: [],
    });
    const probe = await probeLink(normalizeLinkUrl('https://e.com/x'));
    expect(probe).toMatchObject({ format: 'pdf', contentType: 'application/pdf', size: 10 });
    expect(invoke).toHaveBeenCalledWith(
      'http_request',
      expect.objectContaining({
        method: 'HEAD',
        url: 'https://e.com/x',
        proxy: 'http://127.0.0.1:2080',
      }),
    );
  });

  it('uses plain fetch on the web', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 405 }));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(probeLink(normalizeLinkUrl('https://e.com/x.pdf'))).resolves.toMatchObject({
      format: 'pdf',
    });
    expect(fetchSpy).toHaveBeenCalledWith('https://e.com/x.pdf', { method: 'HEAD' });
    expect(invoke).not.toHaveBeenCalled();
  });
});
