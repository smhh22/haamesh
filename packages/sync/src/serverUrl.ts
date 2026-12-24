/**
 * Server URL validation shared by the provider, API client, and pairing link
 * parser. The client never sends credentials to plain http except loopback.
 */

export type ServerUrlErrorCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_SCHEME'
  | 'CREDENTIALS_NOT_ALLOWED'
  | 'INSECURE_URL'
  | 'QUERY_NOT_ALLOWED';

export class ServerUrlError extends Error {
  readonly code: ServerUrlErrorCode;

  constructor(code: ServerUrlErrorCode, message: string) {
    super(message);
    this.name = 'ServerUrlError';
    this.code = code;
  }
}

export const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' ||
  hostname === '127.0.0.1' ||
  hostname === '[::1]' ||
  hostname === '::1';

export const normalizeServerUrl = (raw: string): string => {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ServerUrlError('INVALID_URL', 'enter a valid server URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ServerUrlError('UNSUPPORTED_SCHEME', 'server URL must use https://');
  }
  if (url.username || url.password) {
    throw new ServerUrlError('CREDENTIALS_NOT_ALLOWED', 'server URL must not include credentials');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new ServerUrlError(
      'INSECURE_URL',
      'server URL must use https:// (plain http is only allowed for localhost)',
    );
  }
  if (url.search || url.hash) {
    throw new ServerUrlError(
      'QUERY_NOT_ALLOWED',
      'server URL must not include a query or fragment',
    );
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
};
