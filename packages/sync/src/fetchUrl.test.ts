import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FetchUrlError,
  type FetchUrlErrorCode,
  isFetchableUrl,
  normalizeFetchUrl,
} from './fetchUrl';

const codeOf = (raw: string): FetchUrlErrorCode | null => {
  try {
    normalizeFetchUrl(raw);
    return null;
  } catch (error) {
    if (!(error instanceof FetchUrlError)) throw error;
    return error.code;
  }
};

describe('normalizeFetchUrl', () => {
  it('accepts http(s) links and keeps query strings', () => {
    expect(normalizeFetchUrl('https://example.com/a.pdf?page=2').toString()).toBe(
      'https://example.com/a.pdf?page=2',
    );
    expect(normalizeFetchUrl('  http://example.com/a.epub  ').protocol).toBe('http:');
  });

  it('rejects other schemes, malformed input, and embedded credentials', () => {
    expect(codeOf('ftp://example.com/a.epub')).toBe('UNSUPPORTED_SCHEME');
    expect(codeOf('file:///etc/passwd')).toBe('UNSUPPORTED_SCHEME');
    expect(codeOf('javascript:alert(1)')).toBe('UNSUPPORTED_SCHEME');
    expect(codeOf('not a url')).toBe('INVALID_URL');
    expect(codeOf('')).toBe('INVALID_URL');
    expect(codeOf('https://user:pass@example.com/a.epub')).toBe('CREDENTIALS_NOT_ALLOWED');
    expect(codeOf('https://user@example.com/a.epub')).toBe('CREDENTIALS_NOT_ALLOWED');
    // The URL parser strips tabs and newlines before the scheme is read.
    expect(codeOf('ht\ntps://user:pass@example.com/a.epub')).toBe('CREDENTIALS_NOT_ALLOWED');
  });

  it('isFetchableUrl mirrors the validator', () => {
    expect(isFetchableUrl('https://example.com/a.pdf')).toBe(true);
    expect(isFetchableUrl('https://user:pass@example.com/a.pdf')).toBe(false);
    expect(isFetchableUrl('data:text/plain,hi')).toBe(false);
  });

  it('property: every accepted link is http(s), credential-free, and stable', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        let url: URL;
        try {
          url = normalizeFetchUrl(raw);
        } catch (error) {
          if (!(error instanceof FetchUrlError)) throw error;
          return true;
        }
        expect(url.protocol === 'http:' || url.protocol === 'https:').toBe(true);
        expect(url.username).toBe('');
        expect(url.password).toBe('');
        expect(isFetchableUrl(raw)).toBe(true);
        // Idempotent: normalizing the normalized form changes nothing.
        expect(normalizeFetchUrl(url.toString()).toString()).toBe(url.toString());
        return true;
      }),
      { numRuns: 500 },
    );
  });
});
