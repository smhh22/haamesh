/**
 * URL policy for book bytes fetched outside a sync provider (ADR-0019,
 * ADR-0026): link imports, HEAD probes, and URL-sourced downloads. Book links
 * are http(s) only and never carry credentials, so a `sourceUrl` that syncs to
 * another device can be fetched again without leaking a secret. Redirect hops
 * are checked by the desktop bridge, which follows them itself.
 */

export type FetchUrlErrorCode = 'INVALID_URL' | 'UNSUPPORTED_SCHEME' | 'CREDENTIALS_NOT_ALLOWED';

export class FetchUrlError extends Error {
  readonly code: FetchUrlErrorCode;

  constructor(code: FetchUrlErrorCode, message: string) {
    super(message);
    this.name = 'FetchUrlError';
    this.code = code;
  }
}

/** Validate a link the app is about to fetch book bytes from. */
export const normalizeFetchUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new FetchUrlError('INVALID_URL', 'not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchUrlError('UNSUPPORTED_SCHEME', 'only http(s) URLs are supported');
  }
  if (url.username || url.password) {
    throw new FetchUrlError('CREDENTIALS_NOT_ALLOWED', 'credentials in URLs are not allowed');
  }
  return url;
};

/** True when `raw` passes the policy; for untrusted records such as a synced `sourceUrl`. */
export const isFetchableUrl = (raw: string): boolean => {
  try {
    normalizeFetchUrl(raw);
    return true;
  } catch {
    return false;
  }
};
