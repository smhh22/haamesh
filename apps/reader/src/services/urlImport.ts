/**
 * Import a book by downloading it from a link (ADR-0019). Unlike the
 * link-only mode in `linkImport.ts`, the bytes arrive now and the book is
 * stored like a file import; the record keeps the link as provenance.
 */
import { normalizeFetchUrl } from '@hamesh/sync';
import { type ImportedBookFile, importBookFile } from './importBook';
import { downloadLink, LinkImportError, withTempDownload } from './linkImport';

/** How a URL-imported book syncs (ADR-0019): full bytes or just the link. */
export type UrlSyncMode = 'blob' | 'url';

export type UrlImportErrorCode = 'URL_INVALID' | 'URL_FAILED' | 'URL_TOO_LARGE';

export class UrlImportError extends Error {
  readonly code: UrlImportErrorCode;

  constructor(code: UrlImportErrorCode, message: string) {
    super(message);
    this.name = 'UrlImportError';
    this.code = code;
  }
}

const fileNameFromUrl = (url: URL, type: string): string => {
  let name = 'book';
  try {
    const last = new URL(url).pathname.split('/').pop();
    if (last) name = decodeURIComponent(last);
  } catch {
    // The URL was validated before the request; fall back to the base name.
  }
  if (/\.(epub|pdf|md|markdown)$/i.test(name)) return name;
  if (type === 'application/pdf') return `${name}.pdf`;
  if (type === 'text/markdown') return `${name}.md`;
  return `${name}.epub`;
};

/**
 * Download a book from a URL and import it. The record's identifiers keep the
 * provenance (`sourceUrl`, and `syncVia: 'url'` when the user chose to sync
 * the link instead of the file — ADR-0019).
 *
 * The download takes the same path as a link download: the shared URL policy
 * first (http(s) only, no credentials), then the proxy-aware bridge on
 * desktop or a capped stream on the web, under the configured link size cap.
 */
export const importBookFromUrl = async (
  url: string,
  syncVia: UrlSyncMode,
): Promise<ImportedBookFile> => {
  let parsed: URL;
  try {
    parsed = normalizeFetchUrl(url);
  } catch (error) {
    throw new UrlImportError('URL_INVALID', error instanceof Error ? error.message : 'not a URL');
  }
  parsed.hash = '';
  const token = crypto.randomUUID();
  const tempRelative = `downloads/url-import-${token}`;
  const outcome = await withTempDownload(tempRelative, () =>
    downloadLink(parsed, { token, tempRelative }, new AbortController().signal),
  ).catch((error: unknown) => {
    if (error instanceof LinkImportError && error.code === 'TOO_LARGE') {
      throw new UrlImportError('URL_TOO_LARGE', error.message);
    }
    throw new UrlImportError(
      'URL_FAILED',
      error instanceof Error ? error.message : 'the download failed',
    );
  });
  const type = outcome.contentType?.split(';')[0] ?? '';
  // BlobPart needs a plain ArrayBuffer; copy the view's bytes once.
  const buffer = new ArrayBuffer(outcome.bytes.byteLength);
  new Uint8Array(buffer).set(outcome.bytes);
  const file = new File([buffer], fileNameFromUrl(parsed, type), { type });
  const imported = await importBookFile(file);
  imported.record.identifiers = {
    ...imported.record.identifiers,
    sourceUrl: parsed.toString(),
    ...(syncVia === 'url' ? { syncVia: 'url' } : {}),
  };
  return imported;
};
