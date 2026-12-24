/**
 * Hāmesh server storage provider (ADR-0031): maps the StorageProvider
 * contract onto the self-hosted server's object API (`/v1/objects/...`) with
 * a per-device bearer token. Path data is opaque; encryption is layered by
 * `createEncryptedProvider` above this transport.
 */
import type {
  ProviderCapabilities,
  ProviderEntry,
  ProviderErrorCode,
  ProviderHead,
  StorageProvider,
} from '../provider';
import { ProviderError } from '../provider';
import type { FetchLike } from './webdav';

export interface HameshServerConfig {
  /** Normalized server base URL, e.g. https://sync.example.com */
  baseUrl: string;
  /** Per-device bearer token from login, invite redemption, or pairing. */
  token: string;
  /** Stable id used in sync reports; defaults to "hamesh-server". */
  id?: string;
}

interface ServerObjectEntry {
  path: string;
  size: number;
  etag: string;
  lastModified: number;
}

interface ServerListBody {
  entries?: ServerObjectEntry[];
  nextCursor?: string;
}

interface ServerErrorBody {
  error?: { code?: string; message?: string };
}

const MAX_LIST_PAGES = 10_000;
const PATH_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

/** Mirror the server's path grammar so ambiguous URLs are never built. */
const validObjectPath = (path: string): boolean => {
  if (path === '' || path.length > 1024) return false;
  const segments = path.split('/');
  if (segments.length > 8) return false;
  return segments.every(
    (segment) => segment !== '.' && segment !== '..' && PATH_SEGMENT.test(segment),
  );
};

const assertDirectoryPath = (path: string): string => {
  const dir = path.replace(/\/+$/, '');
  if (dir !== '' && !validObjectPath(dir)) {
    throw new ProviderError(`invalid object path: ${path}`, 'UNKNOWN');
  }
  return dir;
};

export const createHameshServerProvider = (
  config: HameshServerConfig,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): StorageProvider => {
  const base = config.baseUrl.replace(/\/+$/, '');
  const objectUrl = (path: string): string => {
    if (!validObjectPath(path)) {
      throw new ProviderError(`invalid object path: ${path}`, 'UNKNOWN');
    }
    return `${base}/v1/objects/${path
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')}`;
  };

  const request = async (
    method: string,
    url: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${config.token}`);
    try {
      return await fetchImpl(url, { ...init, method, headers });
    } catch (cause) {
      throw new ProviderError(`network error: ${String(cause)}`, 'NETWORK');
    }
  };

  const errorFor = async (
    method: string,
    target: string,
    response: Response,
  ): Promise<ProviderError> => {
    let detail = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as ServerErrorBody;
      if (body.error?.message) detail = body.error.message;
    } catch {
      // Non-JSON errors keep the HTTP status detail.
    }
    let code: ProviderErrorCode = 'UNKNOWN';
    if (response.status === 401 || response.status === 403) code = 'AUTH_FAILED';
    else if (response.status === 404) code = 'NOT_FOUND';
    else if (response.status === 409 || response.status === 412) code = 'CONFLICT';
    return new ProviderError(`${method} ${target}: ${detail}`, code, response.status);
  };

  const listPrefix = async (prefix: string): Promise<ServerObjectEntry[]> => {
    const entries: ServerObjectEntry[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const params = new URLSearchParams({ prefix, limit: '1000' });
      if (cursor) params.set('cursor', cursor);
      const response = await request('GET', `${base}/v1/objects?${params.toString()}`);
      if (!response.ok) throw await errorFor('LIST', prefix || '/', response);
      const body = (await response.json()) as ServerListBody;
      if (Array.isArray(body.entries)) entries.push(...body.entries);
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
    }
    return entries;
  };

  const putConditional = async (
    path: string,
    body: BodyInit,
    contentType: string,
    etag: string | null,
  ): Promise<'ok' | 'conflict'> => {
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if (etag) headers['If-Match'] = etag;
    else headers['If-None-Match'] = '*';
    const response = await request('PUT', objectUrl(path), { headers, body });
    if (response.status === 412) return 'conflict';
    if (!response.ok) throw await errorFor('PUT', path, response);
    return 'ok';
  };

  const put = async (path: string, body: BodyInit, contentType: string): Promise<void> => {
    const response = await request('PUT', objectUrl(path), {
      headers: { 'Content-Type': contentType },
      body,
    });
    if (!response.ok) throw await errorFor('PUT', path, response);
  };

  return {
    id: config.id ?? 'hamesh-server',
    capabilities: {
      etag: true,
      atomicRename: true,
      streaming: false,
      mkdirs: true,
      rangeRequests: false,
    } satisfies ProviderCapabilities,

    async readText(path) {
      const response = await request('GET', objectUrl(path));
      if (response.status === 404) return null;
      if (!response.ok) throw await errorFor('GET', path, response);
      return response.text();
    },

    async readBinary(path) {
      const response = await request('GET', objectUrl(path));
      if (response.status === 404) return null;
      if (!response.ok) throw await errorFor('GET', path, response);
      return response.arrayBuffer();
    },

    async head(path) {
      const response = await request('HEAD', objectUrl(path));
      if (response.status === 404) return null;
      if (!response.ok) throw await errorFor('HEAD', path, response);
      const head: ProviderHead = {};
      const etag = response.headers.get('etag');
      if (etag) head.etag = etag;
      const length = response.headers.get('content-length');
      if (length !== null && length !== '' && Number.isFinite(Number(length))) {
        head.size = Number(length);
      }
      return head;
    },

    async list(path) {
      const dir = assertDirectoryPath(path);
      const prefix = dir === '' ? '' : `${dir}/`;
      const entries = await listPrefix(prefix);
      const out: ProviderEntry[] = [];
      const seenDirectories = new Set<string>();
      for (const entry of entries) {
        if (typeof entry?.path !== 'string' || !entry.path.startsWith(prefix)) continue;
        const rest = entry.path.slice(prefix.length);
        if (rest === '') continue;
        const slash = rest.indexOf('/');
        if (slash >= 0) {
          const name = rest.slice(0, slash);
          if (!name || seenDirectories.has(name)) continue;
          seenDirectories.add(name);
          out.push({ name, path: `${prefix}${name}`, isDirectory: true });
        } else {
          const file: ProviderEntry = {
            name: rest,
            path: entry.path,
            isDirectory: false,
          };
          if (typeof entry.size === 'number' && Number.isFinite(entry.size)) {
            file.size = entry.size;
          }
          if (typeof entry.lastModified === 'number' && Number.isFinite(entry.lastModified)) {
            file.lastModified = new Date(entry.lastModified).toISOString();
          }
          out.push(file);
        }
      }
      return out;
    },

    async writeText(path, body) {
      await put(path, body, 'text/plain; charset=utf-8');
    },

    async writeTextConditional(path, body, etag) {
      return putConditional(path, body, 'text/plain; charset=utf-8', etag);
    },

    async writeBinary(path, body) {
      await put(path, body, 'application/octet-stream');
    },

    async writeBinaryConditional(path, body, etag) {
      return putConditional(path, body, 'application/octet-stream', etag);
    },

    async ensureDir(_paths) {
      // The object store has no directories; parents are implicit.
    },

    async deleteFile(path) {
      const response = await request('DELETE', objectUrl(path));
      if (response.status === 404) return;
      if (!response.ok) throw await errorFor('DELETE', path, response);
    },

    async deleteDir(path) {
      const dir = assertDirectoryPath(path);
      const prefix = dir === '' ? '' : `${dir}/`;
      const entries = await listPrefix(prefix);
      for (const entry of entries) {
        const response = await request('DELETE', objectUrl(entry.path));
        if (!response.ok && response.status !== 404) {
          throw await errorFor('DELETE', entry.path, response);
        }
      }
    },
  };
};
