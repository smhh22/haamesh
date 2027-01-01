import { createTestEpub } from '@hamesh/test-fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveLinkSizeCapMb } from './linkImport';
import { importBookFromUrl, UrlImportError } from './urlImport';

const stubDownload = (body: BodyInit, headers: Record<string, string> = {}) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { headers })),
  );

const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'resolved',
    (error: unknown) => (error instanceof UrlImportError ? error.code : String(error)),
  );

beforeEach(() => saveLinkSizeCapMb(2048));
afterEach(() => {
  vi.unstubAllGlobals();
  saveLinkSizeCapMb(2048);
});

describe('importBookFromUrl', () => {
  it('rejects a link with credentials before touching the network', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(
      codeOf(importBookFromUrl('https://user:pass@example.com/a.epub', 'blob')),
    ).resolves.toBe('URL_INVALID');
    await expect(codeOf(importBookFromUrl('file:///etc/passwd', 'blob'))).resolves.toBe(
      'URL_INVALID',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('imports the bytes and keeps the normalized link as provenance', async () => {
    stubDownload(createTestEpub(), { 'content-type': 'application/epub+zip' });
    const { record, file } = await importBookFromUrl(
      'https://example.com/course%20one.epub#page=2',
      'blob',
    );
    expect(file.name).toBe('course one.epub');
    expect(record.id).toBe(record.hash);
    expect(record.identifiers.sourceUrl).toBe('https://example.com/course%20one.epub');
    expect(record.identifiers.syncVia).toBeUndefined();
  });

  it('marks the record when the user chose to sync the link', async () => {
    stubDownload(createTestEpub(), { 'content-type': 'application/epub+zip' });
    const { record } = await importBookFromUrl('https://example.com/one.epub', 'url');
    expect(record.identifiers.syncVia).toBe('url');
  });

  it('names an extension-less link from the content type', async () => {
    stubDownload(new TextEncoder().encode('# Notes\n'), { 'content-type': 'text/markdown' });
    const { record } = await importBookFromUrl('https://example.com/get?id=7', 'blob');
    // Markdown is converted to EPUB on import; the record keeps the file name.
    expect(record.filePath).toBe('get.md');
    expect(record.format).toBe('epub');
  });

  it('reports a body over the link size cap instead of importing it', async () => {
    saveLinkSizeCapMb(1);
    stubDownload(new Uint8Array(2 * 1024 * 1024));
    await expect(codeOf(importBookFromUrl('https://example.com/big.pdf', 'blob'))).resolves.toBe(
      'URL_TOO_LARGE',
    );
  });

  it('maps a failed download to URL_FAILED', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    await expect(codeOf(importBookFromUrl('https://example.com/a.epub', 'blob'))).resolves.toBe(
      'URL_FAILED',
    );
  });
});
