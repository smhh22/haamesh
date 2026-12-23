/**
 * Container-level gates that run before foliate-js parses a book.
 *
 * A file's name/type is user-supplied; foliate's makeBook sniffs magic bytes
 * and can open MOBI/FB2/CBZ regardless of a `.epub` name. Those renderers
 * serialize documents outside the EPUB sanitizer/CSP hook, so only approved
 * containers may reach makeBook and every EPUB spine document type must be
 * one the sanitizer handles.
 */
import { ImportError } from './error';
import { isSanitizableMediaType } from './sanitize';

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]): boolean =>
  bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);

export const isZipContainer = (bytes: Uint8Array): boolean => hasPrefix(bytes, ZIP_MAGIC);
export const isPdfContainer = (bytes: Uint8Array): boolean => hasPrefix(bytes, PDF_MAGIC);

/** Reject a file whose bytes do not match the format the importer will parse. */
export const assertContainerSignature = (format: 'epub' | 'pdf', bytes: Uint8Array): void => {
  if (format === 'epub' && !isZipContainer(bytes)) {
    throw new ImportError('PARSE_FAILED', 'The file is not an EPUB container.');
  }
  if (format === 'pdf' && !isPdfContainer(bytes)) {
    throw new ImportError('PARSE_FAILED', 'The file is not a PDF document.');
  }
};

/** Signature check before opening a stored book (reads only the first bytes). */
export const assertBookContainerFormat = async (
  file: Blob,
  format: 'epub' | 'pdf',
): Promise<void> => {
  const bytes = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  assertContainerSignature(format, bytes);
};

interface EpubResourcesLike {
  spine?: unknown;
  getItemByID?: (id: string) => unknown;
}

interface EpubBookLike {
  resources?: EpubResourcesLike;
}

/**
 * A parsed EPUB may only contain spine documents whose media type the
 * sanitizer handles (XHTML, HTML, SVG). Missing/unknown media types otherwise
 * bypass the transformTarget sanitizer and load as blob documents.
 */
export const assertSafeEpubDocuments = (book: unknown): void => {
  const resources = (book as EpubBookLike | null | undefined)?.resources;
  if (
    !resources ||
    !Array.isArray(resources.spine) ||
    typeof resources.getItemByID !== 'function'
  ) {
    throw new ImportError('PARSE_FAILED', 'The EPUB package has no readable spine.');
  }
  const spine: unknown[] = resources.spine;
  for (const entry of spine) {
    const idref = (entry as { idref?: unknown } | null)?.idref;
    if (typeof idref !== 'string' || idref.length === 0) {
      throw new ImportError('PARSE_FAILED', 'The EPUB spine has an invalid item reference.');
    }
    const item = resources.getItemByID(idref) as { mediaType?: unknown } | null | undefined;
    const mediaType = typeof item?.mediaType === 'string' ? item.mediaType : null;
    if (!isSanitizableMediaType(mediaType)) {
      throw new ImportError(
        'PARSE_FAILED',
        'The EPUB contains an unsupported spine document type.',
      );
    }
  }
};
