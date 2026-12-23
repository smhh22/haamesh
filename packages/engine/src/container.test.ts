import { describe, expect, it } from 'vitest';
import {
  assertContainerSignature,
  assertSafeEpubDocuments,
  isPdfContainer,
  isZipContainer,
} from './container';
import { ImportError } from './error';

const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const PDF = new TextEncoder().encode('%PDF-1.7\n');
const MOBI = (() => {
  const bytes = new Uint8Array(68);
  bytes.set(new TextEncoder().encode('BOOKMOBI'), 60);
  return bytes;
})();

const makeBook = (mediaTypes: Array<string | null | undefined>, idrefs?: string[]) => ({
  resources: {
    spine: (idrefs ?? mediaTypes.map((_, index) => `d${index}`)).map((idref) => ({ idref })),
    getItemByID: (id: string) => {
      const index = Number(id.slice(1));
      return { mediaType: mediaTypes[index] };
    },
  },
});

describe('container signatures', () => {
  it('recognizes ZIP and PDF containers', () => {
    expect(isZipContainer(ZIP)).toBe(true);
    expect(isZipContainer(PDF)).toBe(false);
    expect(isPdfContainer(PDF)).toBe(true);
    expect(isPdfContainer(ZIP)).toBe(false);
  });

  it('rejects a MOBI renamed as EPUB and a ZIP renamed as PDF', () => {
    expect(() => assertContainerSignature('epub', MOBI)).toThrow(ImportError);
    expect(() => assertContainerSignature('epub', MOBI)).toThrow(/not an EPUB/);
    expect(() => assertContainerSignature('pdf', ZIP)).toThrow(/not a PDF/);
    expect(() => assertContainerSignature('epub', ZIP)).not.toThrow();
    expect(() => assertContainerSignature('pdf', PDF)).not.toThrow();
  });
});

describe('assertSafeEpubDocuments', () => {
  it('accepts sanitizable spine document types', () => {
    expect(() =>
      assertSafeEpubDocuments(
        makeBook(['application/xhtml+xml', 'text/html; charset=utf-8', 'image/svg+xml']),
      ),
    ).not.toThrow();
  });

  it('rejects missing or non-document spine media types before rendering', () => {
    for (const type of [null, undefined, '', 'application/octet-stream', 'text/javascript']) {
      expect(() => assertSafeEpubDocuments(makeBook([type]))).toThrow(/unsupported spine/);
    }
  });

  it('rejects a missing resource lookup or dangling spine item', () => {
    expect(() => assertSafeEpubDocuments({})).toThrow(/no readable spine/);
    expect(() =>
      assertSafeEpubDocuments(makeBook(['application/xhtml+xml'], ['missing-id'])),
    ).toThrow(/invalid item reference|unsupported spine/);
  });
});
