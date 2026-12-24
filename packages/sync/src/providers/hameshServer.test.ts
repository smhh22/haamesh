// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { describeProviderConformance } from '../conformance.vitest';
import { createEncryptedProvider } from '../encryptedProvider';
import {
  ServerApiError,
  serverClaimPairing,
  serverGetLibraryKey,
  serverLogin,
  serverMe,
  serverPutLibraryKey,
} from '../hameshServerApi';
import { ProviderError } from '../provider';
import { createHameshServerProvider } from './hameshServer';
import type { FetchLike } from './webdav';

interface StoredObject {
  body: Uint8Array;
  etag: string;
  updatedAt: number;
}

const jsonResponse = (
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const errorResponse = (status: number, code: string): Response =>
  jsonResponse(status, { error: { code, message: code } });

const exactBytes = (input: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out;
};

const bodyToBytes = async (body: BodyInit | null | undefined): Promise<Uint8Array> => {
  if (body === null || body === undefined) return new Uint8Array(0);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(
      body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    );
  }
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return new Uint8Array(0);
};

/** Minimal in-memory implementation of the server's object API. */
class FakeObjectServer {
  readonly token = 'test-token';
  readonly objects = new Map<string, StoredObject>();
  pageSize = 1000;
  now = 1_700_000_000_000;
  readonly requests: Array<{ method: string; url: string }> = [];

  readonly fetch: FetchLike = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    this.requests.push({ method, url: input });
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${this.token}`) {
      return errorResponse(401, 'unauthorized');
    }
    const url = new URL(input);
    if (!url.pathname.startsWith('/v1/objects')) return errorResponse(404, 'not_found');

    if (url.pathname === '/v1/objects') {
      if (method !== 'GET') return errorResponse(405, 'method_not_allowed');
      return this.list(url);
    }

    const rawPath = url.pathname.slice('/v1/objects/'.length);
    const path = rawPath
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
    const existing = this.objects.get(path);

    if (method === 'HEAD') {
      if (!existing) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          ETag: existing.etag,
          'Content-Length': String(existing.body.byteLength),
        },
      });
    }
    if (method === 'GET') {
      if (!existing) return errorResponse(404, 'not_found');
      return new Response(exactBytes(existing.body), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          ETag: existing.etag,
          'Content-Length': String(existing.body.byteLength),
        },
      });
    }
    if (method === 'DELETE') {
      this.objects.delete(path);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      const body = await bodyToBytes(init?.body);
      const ifNoneMatch = headers.get('if-none-match');
      const ifMatch = headers.get('if-match');
      if (ifNoneMatch === '*' && existing) return errorResponse(412, 'precondition_failed');
      if (ifMatch !== null && (!existing || existing.etag !== ifMatch)) {
        return errorResponse(412, 'precondition_failed');
      }
      this.now += 1000;
      const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
      this.objects.set(path, { body: exactBytes(body), etag, updatedAt: this.now });
      return new Response(null, { status: existing ? 200 : 201, headers: { ETag: etag } });
    }
    return errorResponse(405, 'method_not_allowed');
  };

  private list(url: URL): Response {
    const prefix = url.searchParams.get('prefix') ?? '';
    const cursor = url.searchParams.get('cursor');
    const requested = Number(url.searchParams.get('limit') ?? '100');
    const limit = Math.max(
      1,
      Math.min(Number.isFinite(requested) ? requested : 100, this.pageSize),
    );
    const all = [...this.objects.entries()]
      .filter(([path]) => path.startsWith(prefix) && (cursor === null || path > cursor))
      .sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0));
    const page = all.slice(0, limit);
    const nextCursor = all.length > limit ? page[page.length - 1]?.[0] : undefined;
    return jsonResponse(200, {
      entries: page.map(([path, object]) => ({
        path,
        size: object.body.byteLength,
        etag: object.etag,
        lastModified: object.updatedAt,
      })),
      ...(nextCursor ? { nextCursor } : {}),
    });
  }
}

const freshFake = (): {
  server: FakeObjectServer;
  provider: ReturnType<typeof createHameshServerProvider>;
} => {
  const server = new FakeObjectServer();
  const provider = createHameshServerProvider(
    { baseUrl: 'https://sync.example.com/', token: server.token, id: 'srv' },
    server.fetch,
  );
  return { server, provider };
};

describe('hamesh server provider', () => {
  describeProviderConformance(() => freshFake().provider);

  it('maps conditional writes with strong ETags and conflicts', async () => {
    const { provider } = freshFake();
    const path = 'Hamesh/index.json';
    expect(await provider.writeTextConditional?.(path, 'v1', null)).toBe('ok');
    expect(await provider.writeTextConditional?.(path, 'v2', null)).toBe('conflict');
    const head = await provider.head(path);
    expect(head?.etag).toBeTruthy();
    expect(await provider.writeTextConditional?.(path, 'v2', '"wrong"')).toBe('conflict');
    expect(await provider.writeTextConditional?.(path, 'v2', head?.etag ?? null)).toBe('ok');
    expect(await provider.readText(path)).toBe('v2');
    expect(await provider.writeBinaryConditional?.(path, new Uint8Array([1, 2]).buffer, null)).toBe(
      'conflict',
    );
    const binaryHead = await provider.head(path);
    expect(
      await provider.writeBinaryConditional?.(
        path,
        new Uint8Array([1, 2]).buffer,
        binaryHead?.etag ?? null,
      ),
    ).toBe('ok');
    expect(new Uint8Array((await provider.readBinary(path)) ?? new ArrayBuffer(0))).toEqual(
      new Uint8Array([1, 2]),
    );
  });

  it('maps HTTP and network failures to provider error codes', async () => {
    const unauthorized = createHameshServerProvider(
      { baseUrl: 'https://sync.example.com', token: 'bad' },
      new FakeObjectServer().fetch,
    );
    await expect(unauthorized.readText('Hamesh/index.json')).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'AUTH_FAILED',
      status: 401,
    });
    const offline = createHameshServerProvider(
      { baseUrl: 'https://sync.example.com', token: 'x' },
      async () => {
        throw new Error('offline');
      },
    );
    await expect(offline.head('Hamesh/index.json')).rejects.toMatchObject({ code: 'NETWORK' });
    const { provider } = freshFake();
    expect(await provider.readText('Hamesh/missing.json')).toBeNull();
    expect(await provider.readBinary('Hamesh/missing.bin')).toBeNull();
    expect(await provider.head('Hamesh/missing.json')).toBeNull();
    await expect(provider.readText('../Hamesh/index.json')).rejects.toBeInstanceOf(ProviderError);
    await expect(provider.writeText('Hamesh/%2e%2e/x', 'bad')).rejects.toBeInstanceOf(
      ProviderError,
    );
  });

  it('lists immediate children across paginated responses', async () => {
    const { server, provider } = freshFake();
    server.pageSize = 2;
    await provider.ensureDir(['Hamesh', 'Hamesh/books']);
    await provider.writeText('Hamesh/index.json', 'index');
    await provider.writeText('Hamesh/books/a/meta.json', 'a');
    await provider.writeText('Hamesh/books/a/book.epub', 'book');
    await provider.writeText('Hamesh/books/b/meta.json', 'b');

    const root = await provider.list('Hamesh');
    expect(root.map((entry) => [entry.name, entry.isDirectory]).sort()).toEqual([
      ['books', true],
      ['index.json', false],
    ]);
    const books = await provider.list('Hamesh/books');
    expect(books.map((entry) => [entry.name, entry.path, entry.isDirectory])).toEqual([
      ['a', 'Hamesh/books/a', true],
      ['b', 'Hamesh/books/b', true],
    ]);
    const bookA = await provider.list('Hamesh/books/a');
    expect(bookA.map((entry) => entry.name).sort()).toEqual(['book.epub', 'meta.json']);
    expect(bookA.find((entry) => entry.name === 'book.epub')?.size).toBe(4);
    expect(await provider.list('Hamesh/missing')).toEqual([]);
  });

  it('deletes files and directory trees', async () => {
    const { server, provider } = freshFake();
    await provider.writeText('tree/child/leaf.json', 'x');
    await provider.writeText('tree/other.json', 'y');
    await provider.writeText('keep.json', 'z');
    await provider.deleteDir('tree');
    expect(await provider.readText('tree/child/leaf.json')).toBeNull();
    expect(await provider.readText('tree/other.json')).toBeNull();
    expect(await provider.readText('keep.json')).toBe('z');
    await provider.deleteFile('keep.json');
    await provider.deleteFile('keep.json');
    expect(server.objects.size).toBe(0);
  });

  it('encrypts object bodies at rest and maps corruption to CORRUPT', async () => {
    const { server, provider } = freshFake();
    const key = new Uint8Array(32).fill(3);
    const encrypted = createEncryptedProvider(provider, key);
    await encrypted.writeText('Hamesh/index.json', '{"secret":"notes"}');
    await encrypted.writeText('Hamesh/books/a/meta.json', 'meta');
    expect(
      (await encrypted.list('Hamesh')).map((entry) => [entry.name, entry.isDirectory]).sort(),
    ).toEqual([
      ['books', true],
      ['index.json', false],
    ]);
    expect(await encrypted.head('Hamesh/index.json')).toEqual(
      await provider.head('Hamesh/index.json'),
    );
    const stored = server.objects.get('Hamesh/index.json');
    expect(stored).toBeDefined();
    const raw = stored?.body ?? new Uint8Array(0);
    expect([...raw.subarray(0, 4)]).toEqual([0x48, 0x53, 0x45, 0x31]);
    const rawText = new TextDecoder('latin1').decode(raw);
    expect(rawText.includes('secret')).toBe(false);
    expect(await encrypted.readText('Hamesh/index.json')).toBe('{"secret":"notes"}');

    const binary = new Uint8Array([0, 1, 2, 250, 251, 252]);
    await encrypted.writeBinary('Hamesh/book.bin', binary.buffer);
    const readBack = new Uint8Array(
      (await encrypted.readBinary('Hamesh/book.bin')) ?? new ArrayBuffer(0),
    );
    expect(readBack).toEqual(binary);

    // Wrong key fails closed as CORRUPT.
    const wrong = createEncryptedProvider(provider, new Uint8Array(32).fill(4));
    await expect(wrong.readText('Hamesh/index.json')).rejects.toBeInstanceOf(ProviderError);
    await expect(wrong.readText('Hamesh/index.json')).rejects.toMatchObject({ code: 'CORRUPT' });

    // Tampering fails closed as CORRUPT.
    const tampered = exactBytes(raw);
    tampered[30] = (tampered[30] ?? 0) ^ 0x01;
    server.objects.set('Hamesh/index.json', {
      body: tampered,
      etag: stored?.etag ?? '"x"',
      updatedAt: stored?.updatedAt ?? 0,
    });
    await expect(encrypted.readText('Hamesh/index.json')).rejects.toMatchObject({
      code: 'CORRUPT',
    });
    await encrypted.deleteDir('Hamesh/books');
    expect(await provider.readText('Hamesh/books/a/meta.json')).toBeNull();
  });

  it('keeps conditional index commits atomic through the encrypted wrapper', async () => {
    const { server, provider } = freshFake();
    const key = new Uint8Array(32).fill(6);
    const encrypted = createEncryptedProvider(provider, key);
    expect(await encrypted.writeTextConditional?.('Hamesh/index.json', 'v1', null)).toBe('ok');
    expect(await encrypted.writeTextConditional?.('Hamesh/index.json', 'v2', null)).toBe(
      'conflict',
    );
    const head = await encrypted.head('Hamesh/index.json');
    expect(head?.etag).toBeTruthy();
    expect(
      await encrypted.writeTextConditional?.('Hamesh/index.json', 'v2', head?.etag ?? null),
    ).toBe('ok');
    expect(await encrypted.readText('Hamesh/index.json')).toBe('v2');
    // Ciphertext bodies are stored, never the JSON plaintext.
    const stored = server.objects.get('Hamesh/index.json');
    expect(new TextDecoder('latin1').decode(stored?.body ?? new Uint8Array(0)).includes('v2')).toBe(
      false,
    );
  });
});

describe('hamesh server API client', () => {
  it('sends login requests to the normalized URL and parses the response', async () => {
    const calls: Array<{ url: string; method: string; body: string; auth: string | null }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: input,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : '',
        auth: headers.get('authorization'),
      });
      return jsonResponse(200, { token: 'tok', deviceId: 'dev', username: 'alice' });
    };
    const result = await serverLogin('https://sync.example.com/', fetchImpl, {
      username: 'alice',
      password: 'secret',
      deviceName: 'Laptop',
    });
    expect(result).toEqual({ token: 'tok', deviceId: 'dev', username: 'alice' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://sync.example.com/v1/auth/login');
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      username: 'alice',
      password: 'secret',
      deviceName: 'Laptop',
    });
  });

  it('maps API errors, conflicts, network failures, and invalid responses', async () => {
    const statusFetch =
      (status: number, body: unknown): FetchLike =>
      async () =>
        jsonResponse(status, body);
    await expect(
      serverLogin(
        'https://sync.example.com',
        statusFetch(401, { error: { code: 'invalid_credentials', message: 'bad' } }),
        {
          username: 'a',
          password: 'b',
          deviceName: 'c',
        },
      ),
    ).rejects.toMatchObject({ name: 'ServerApiError', code: 'invalid_credentials', status: 401 });

    const conflict = serverPutLibraryKey(
      'https://sync.example.com',
      'tok',
      statusFetch(409, { error: { code: 'conflict', message: 'changed', currentVersion: 4 } }),
      1,
      { v: 1 },
    );
    await expect(conflict).rejects.toBeInstanceOf(ServerApiError);
    await expect(conflict).rejects.toMatchObject({ code: 'conflict', currentVersion: 4 });

    const offline = serverLogin(
      'https://sync.example.com',
      async () => {
        throw new Error('no route');
      },
      { username: 'a', password: 'b', deviceName: 'c' },
    );
    await expect(offline).rejects.toMatchObject({ code: 'network_error', status: 0 });

    const garbage = serverLogin(
      'https://sync.example.com',
      async () => new Response('not json', { status: 200 }),
      { username: 'a', password: 'b', deviceName: 'c' },
    );
    await expect(garbage).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('returns null for a missing library key and parses claim responses', async () => {
    const requests: string[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      requests.push(
        `${init?.method ?? 'GET'} ${input} ${new Headers(init?.headers).get('authorization')}`,
      );
      if (input.includes('/v1/library/key')) return errorResponse(404, 'not_found');
      if (input.endsWith('/v1/me')) {
        return jsonResponse(200, { username: 'alice', deviceId: 'dev-1', deviceName: 'Phone' });
      }
      if (input.includes('/claim')) {
        return jsonResponse(200, {
          token: 'new-token',
          deviceId: 'dev-2',
          encryptedKey: 'enc',
          nonce: 'nonce',
          initiatorPublicKey: 'pub-a',
          joinerPublicKey: 'pub-b',
        });
      }
      return errorResponse(500, 'internal');
    };
    expect(await serverGetLibraryKey('https://sync.example.com', 'tok', fetchImpl)).toBeNull();
    const claim = await serverClaimPairing(
      'https://sync.example.com',
      fetchImpl,
      'session id',
      'code',
    );
    expect(claim).toEqual({
      token: 'new-token',
      deviceId: 'dev-2',
      encryptedKey: 'enc',
      nonce: 'nonce',
      initiatorPublicKey: 'pub-a',
      joinerPublicKey: 'pub-b',
    });
    expect(requests[0]).toBe('GET https://sync.example.com/v1/library/key Bearer tok');
    expect(requests[1]).toBe(
      'POST https://sync.example.com/v1/pairing/sessions/session%20id/claim null',
    );
    await expect(
      serverGetLibraryKey('http://sync.example.com', 'tok', fetchImpl),
    ).rejects.toMatchObject({ code: 'INSECURE_URL' });
    expect(await serverMe('https://sync.example.com', 'tok', fetchImpl)).toEqual({
      username: 'alice',
      deviceId: 'dev-1',
      deviceName: 'Phone',
    });
  });
});
