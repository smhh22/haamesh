import { formatHlc, HybridLogicalClock } from '@hamesh/core';
import { describe, expect, it } from 'vitest';
import type { SyncRecord, SyncStore } from './engine';
import { buildLocalDoc, createSyncEngine, downloadBookBlobs } from './engine';
import type { StorageProvider } from './provider';
import { ProviderError } from './provider';
import { sha256Hex } from './providers/awsV4';
import { createMemoryProvider } from './providers/memory';

interface MemoryStore extends SyncStore {
  clock: HybridLogicalClock;
  records: Map<string, SyncRecord>;
  localEdit(record: SyncRecord): Promise<void>;
}

/**
 * Minimal SyncStore over plain maps: records merge field-wise on apply.
 * `localEdit` mirrors the real app write path — every local write stamps the
 * record clock (the engine stamps clocks only for remote pulls).
 */
const coverMimes = new Map<string, string>();

const createMemoryStore = (
  deviceId: string,
  now: () => number,
  blobMap: Map<string, Uint8Array> = blobs,
): MemoryStore => {
  const clock = new HybridLogicalClock(deviceId, now);
  const records = new Map<string, SyncRecord>();
  const clocks = new Map<string, string>();
  const fieldClocks = new Map<string, Map<string, string>>();
  const key = (kind: string, id: string) => `${kind}:${id}`;
  const build: MemoryStore = {
    clock,
    records,
    async list() {
      return [...records.values()];
    },
    async apply(record: SyncRecord) {
      const id = key(record.kind, record.id);
      const existing = records.get(id);
      if (existing) {
        existing.fields = { ...existing.fields, ...record.fields };
        existing.updatedAt = Math.max(existing.updatedAt, now());
        // ADR-0030 D1: the engine only sends a live record for a
        // tombstoned id when a newer revival won the merge.
        existing.deleted = record.deleted;
      } else {
        records.set(id, { ...record, fields: { ...record.fields } });
      }
    },
    async clocks() {
      return {
        records: Object.fromEntries(clocks),
        fields: Object.fromEntries(
          [...fieldClocks.entries()].map(([k, map]) => [k, Object.fromEntries(map)]),
        ),
      };
    },
    async setClocks(entries: Array<readonly [string, string]>) {
      for (const [k, t] of entries) clocks.set(k, t);
    },
    async setFieldClocks(entries: Array<readonly [string, string, string]>) {
      for (const [k, field, t] of entries) {
        const bucket = fieldClocks.get(k) ?? new Map<string, string>();
        bucket.set(field, t);
        fieldClocks.set(k, bucket);
      }
    },
    async bookFileStat(sha256: string) {
      const file = await this.bookFile(sha256);
      return file ? { ext: file.ext } : null;
    },
    async bookFile(sha256: string) {
      const record = [...records.values()].find(
        (item) => item.kind === 'book' && item.fields.sha256 === sha256 && !item.deleted,
      );
      const data = blobMap.get(sha256);
      if (!record || !data) return null;
      return { ext: String(record.fields.ext ?? 'epub'), data };
    },
    async saveBookFile(sha256: string, ext: string, data: Uint8Array) {
      blobMap.set(sha256, data);
      void ext;
    },
    async coverFile(sha256: string) {
      const data = blobMap.get(`cover:${sha256}`);
      return data ? { mime: coverMimes.get(sha256) ?? 'image/jpeg', data } : null;
    },
    async saveCoverFile(sha256: string, mime: string, data: Uint8Array) {
      blobMap.set(`cover:${sha256}`, data);
      coverMimes.set(sha256, mime);
    },
    /** Local write: merges the given fields and stamps exactly those (ADR-0011). */
    async localEdit(record: SyncRecord) {
      const key = `${record.kind}:${record.id}`;
      const existing = records.get(key);
      records.set(key, {
        ...record,
        fields: { ...existing?.fields, ...record.fields },
      });
      const stamps: Array<readonly [string, string, string]> = Object.keys(record.fields).map(
        (field) => [key, field, clock.now()] as const,
      );
      await build.setFieldClocks(stamps);
      if (record.deleted) {
        await build.setClocks([[`${key}:deleted`, clock.now()]]);
      } else if (existing?.deleted) {
        // Re-import over a tombstone: explicit revival (ADR-0030 D1).
        await build.setClocks([[`${key}:revived`, clock.now()]]);
      }
    },
  };
  return build;
};

const blobs = new Map<string, Uint8Array>();

const bookRecord = (id: string, title: string, updatedAt: number): SyncRecord => ({
  id,
  kind: 'book',
  // Hash-shaped so the engine's remote path validation accepts it.
  fields: {
    sha256: id
      .repeat(64)
      .slice(0, 64)
      .replace(/[^0-9a-f]/g, '0'),
    ext: 'epub',
    title,
  },
  deleted: false,
  updatedAt,
});

describe('url-sourced books', () => {
  it('syncs the link instead of the bytes and verifies downloads', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([7, 7, 7]);
    // The identity is the hash of the actual bytes, like a real import.
    const sha1 = await sha256Hex(bytes);
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit({
      ...bookRecord('1', 'Linked Book', 1000),
      fields: {
        ...bookRecord('1', 'Linked Book', 1000).fields,
        sha256: sha1,
        identifiers: {
          sourceUrl: 'https://books.example/linked.epub',
          syncVia: 'url',
        },
      },
    });
    blobs.set(sha1, bytes);
    const fetches: string[] = [];
    const fetchOk = async (url: string): Promise<ArrayBuffer> => {
      fetches.push(url);
      const blobBytes = blobs.get(sha1) ?? new Uint8Array();
      const copy = new ArrayBuffer(blobBytes.byteLength);
      new Uint8Array(copy).set(blobBytes);
      return copy;
    };

    // Device A holds the file but must not upload it: the link is the path.
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
      fetchUrl: fetchOk,
    }).sync();
    expect(await provider.head(`Hamesh/books/${sha1}/book.epub`)).toBeNull();

    // Device B has no file and fetches it from the link; the bytes verify.
    wall = 2000;
    const storeB = createMemoryStore('device-b', now, new Map());
    const roundB = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
      fetchUrl: fetchOk,
    }).sync();
    expect(roundB.ok).toBe(true);
    expect(fetches).toEqual(['https://books.example/linked.epub']);
    const file = await storeB.bookFile(sha1);
    expect([...(file?.data ?? [])]).toEqual([7, 7, 7]);

    // A link whose content no longer matches the identity is refused.
    wall = 3000;
    const storeC = createMemoryStore('device-c', now, new Map());
    const fetchWrong = async (): Promise<ArrayBuffer> =>
      new Uint8Array([9, 9, 9]).buffer as ArrayBuffer;
    const roundC = await createSyncEngine({
      deviceId: 'device-c',
      clock: storeC.clock,
      store: storeC,
      providers: [provider],
      fetchUrl: fetchWrong,
    }).sync();
    expect(roundC.ok).toBe(false);
    expect(roundC.providers[0]?.code).toBe('INTEGRITY');
    expect(await storeC.bookFile(sha1)).toBeNull();
  });

  it('never fetches a synced source link that breaks the URL policy', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([3, 3, 3]);
    const sha = await sha256Hex(bytes);
    const fetches: string[] = [];
    const fetchSpy = async (url: string): Promise<ArrayBuffer> => {
      fetches.push(url);
      return bytes.buffer.slice(0) as ArrayBuffer;
    };
    const linked = (id: string, sourceUrl: string) => ({
      ...bookRecord(id, `Link ${id}`, 1000),
      fields: {
        ...bookRecord(id, `Link ${id}`, 1000).fields,
        sha256: sha,
        identifiers: { sourceUrl, syncVia: 'url' },
      },
    });

    // A hostile or corrupted index cannot make the app request a URL with
    // credentials or a non-http scheme, in a round or on explicit download.
    const store = createMemoryStore('device-a', () => 1000);
    await store.localEdit(linked('1', 'https://user:pass@books.example/a.epub'));
    await store.localEdit(linked('2', 'ftp://books.example/a.epub'));
    await store.localEdit(linked('3', 'javascript:alert(1)'));
    const round = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
      fetchUrl: fetchSpy,
      blobs: 'all',
    }).sync();
    expect(fetches).toEqual([]);
    expect(round.ok).toBe(true);
    expect(await store.bookFile(sha)).toBeNull();

    for (const sourceUrl of [
      'https://user:pass@books.example/a.epub',
      'ftp://books.example/a.epub',
    ]) {
      const result = await downloadBookBlobs({
        provider,
        store,
        sha256: sha,
        ext: 'epub',
        sourceUrl,
        fetchUrl: fetchSpy,
      });
      expect(result).toMatchObject({ ok: false, code: 'INTEGRITY' });
    }
    expect(fetches).toEqual([]);
  });

  it('uploads a url-mode blob once a device asks for rescue', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([5, 5, 5]);
    const sha = await sha256Hex(bytes);
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    blobs.set(sha, bytes);

    // Device B could not reach the link and set the rescue flag; it carries
    // no bytes itself (the flag rides the synced identifiers).
    const storeB = createMemoryStore('device-b', now, new Map());
    await storeB.localEdit({
      ...bookRecord('3', 'Dead Link', 500),
      fields: {
        ...bookRecord('3', 'Dead Link', 500).fields,
        sha256: sha,
        identifiers: { syncVia: 'url', blobNeeded: '1' },
      },
    });
    const fetchDead = async (): Promise<ArrayBuffer> => {
      throw new Error('404');
    };

    // First a round so device A learns the record (and the flag) …
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
      fetchUrl: fetchDead,
    }).sync();

    // … then A holds the file and the flag, so it uploads the bytes.
    await storeA.localEdit({
      ...bookRecord('3', 'Dead Link', 1000),
      fields: {
        ...bookRecord('3', 'Dead Link', 1000).fields,
        sha256: sha,
        identifiers: { syncVia: 'url', blobNeeded: '1' },
      },
    });
    wall = 2000;
    const roundA = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(roundA.ok).toBe(true);
    expect(roundA.providers[0]?.uploadedBlobs).toBe(1);
    expect(await provider.head(`Hamesh/books/${sha}/book.epub`)).not.toBeNull();

    // Without the flag, the same holder stays silent (no storage waste).
    const provider2 = createMemoryProvider();
    const storeC = createMemoryStore('device-c', now);
    await storeC.localEdit({
      ...bookRecord('4', 'Healthy Link', 1000),
      fields: {
        ...bookRecord('4', 'Healthy Link', 1000).fields,
        sha256: sha,
        identifiers: { syncVia: 'url' },
      },
    });
    const roundC = await createSyncEngine({
      deviceId: 'device-c',
      clock: storeC.clock,
      store: storeC,
      providers: [provider2],
    }).sync();
    expect(roundC.providers[0]?.uploadedBlobs).toBe(0);
    expect(await provider2.head(`Hamesh/books/${sha}/book.epub`)).toBeNull();
  });

  it('ignores url sync for books without a fetcher', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([1]);
    const sha2 = await sha256Hex(bytes);
    const wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit({
      ...bookRecord('2', 'Linked Book', 1000),
      fields: {
        ...bookRecord('2', 'Linked Book', 1000).fields,
        sha256: sha2,
        identifiers: { syncVia: 'url' },
      },
    });
    blobs.set(sha2, bytes);

    // No fetchUrl injected: the engine neither uploads (no consent to sync
    // bytes) nor fetches (no port), and the round still succeeds.
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    expect(await provider.head(`Hamesh/books/${sha2}/book.epub`)).toBeNull();
  });
});

describe('cover syncing', () => {
  it('uploads the local cover and downloads it on devices without one', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit({
      ...bookRecord('1', 'Book', 1000),
      fields: { ...bookRecord('1', 'Book', 1000).fields, coverMime: 'image/png' },
    });
    blobs.set(`cover:${'1'.repeat(64)}`, new Uint8Array([9, 9, 9]));
    coverMimes.set('1'.repeat(64), 'image/png');

    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    const remoteCover = await provider.head(`Hamesh/covers/${'1'.repeat(64)}`);
    expect(remoteCover).not.toBeNull();
    // The mime travels as a book field so receivers can rebuild the blob.
    const stored = JSON.parse((await provider.readText('Hamesh/index.json')) ?? '{}');
    expect(stored.books?.['1']?.fields?.coverMime?.v).toBe('image/png');

    wall = 2000;
    const storeB = createMemoryStore('device-b', now, new Map());
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    const cover = await storeB.coverFile('1'.repeat(64));
    expect([...(cover?.data ?? [])]).toEqual([9, 9, 9]);
  });
});

describe('sync engine', () => {
  it('propagates a new book from device A to device B', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Persian Book', 1000));
    const storeB = createMemoryStore('device-b', now);

    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 2000;
    const report = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    expect(report.ok).toBe(true);
    expect(report.providers[0]?.pulledRecords).toBeGreaterThan(0);
    const pulled = storeB.records.get('book:1');
    expect(pulled?.fields.title).toBe('Persian Book');
    expect(pulled?.fields.sha256).toBe(
      '1111111111111111111111111111111111111111111111111111111111111111',
    );
  });

  it('converges concurrent title edits to one winner', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);

    await storeA.localEdit(bookRecord('1', 'from-a', 1000));
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    wall = 2000;
    await storeA.localEdit(bookRecord('1', 'edited-on-a', 2000));
    await storeB.localEdit(bookRecord('1', 'edited-on-b', 2000));
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();

    const titleA = storeA.records.get('book:1')?.fields.title;
    const titleB = storeB.records.get('book:1')?.fields.title;
    expect(titleA).toBe(titleB);
    expect(['edited-on-a', 'edited-on-b']).toContain(titleA);
  });

  it('keeps concurrent edits to different fields of the same book', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);

    await storeA.localEdit(bookRecord('1', 'Original', 1000));
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    wall = 2000;
    // Device A renames; device B edits a different field of the same book.
    await storeA.localEdit({
      id: '1',
      kind: 'book',
      fields: { title: 'Renamed' },
      deleted: false,
      updatedAt: 2000,
    });
    await storeB.localEdit({
      id: '1',
      kind: 'book',
      fields: { series: 'Series B' },
      deleted: false,
      updatedAt: 2000,
    });
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();

    for (const store of [storeA, storeB]) {
      expect(store.records.get('book:1')?.fields.title).toBe('Renamed');
      expect(store.records.get('book:1')?.fields.series).toBe('Series B');
    }
  });

  it('propagates reading state as book fields', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    await storeA.localEdit({
      id: '1',
      kind: 'reading',
      fields: { fraction: 0.42, status: 'reading' },
      deleted: false,
      updatedAt: 1100,
    });
    const storeB = createMemoryStore('device-b', now);

    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 3000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    const reading = storeB.records.get('reading:1');
    expect(reading?.fields.fraction).toBe(0.42);
  });

  it('transfers the book blob to a provider that lacks it', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    blobs.set(
      '1111111111111111111111111111111111111111111111111111111111111111',
      new Uint8Array([1, 2, 3]),
    );
    const storeB = createMemoryStore('device-b', now);

    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    const expectedPath = `Hamesh/books/${'1'.repeat(64)}/book.epub`;
    expect(await provider.head(expectedPath)).not.toBeNull();

    wall = 2000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    const file = await storeB.bookFile(
      '1111111111111111111111111111111111111111111111111111111111111111',
    );
    expect([...(file?.data ?? [])]).toEqual([1, 2, 3]);
  });

  it('recovers to a converged state after a connection drop mid-round', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    blobs.set(
      '1111111111111111111111111111111111111111111111111111111111111111',
      new Uint8Array([1, 2, 3]),
    );

    // Drop the first blob upload, then the first index commit; every later
    // call goes through. The index is the commit point, so an interrupted
    // round must leave the remote without it and the next round redoes the
    // transfer idempotently.
    let droppedBlobUploads = 0;
    let indexWriteDropped = false;
    const dropIndexWrite = (path: string): boolean => {
      if (path !== 'Hamesh/index.json' || indexWriteDropped) return false;
      indexWriteDropped = true;
      return true;
    };
    const flaky: StorageProvider = {
      ...provider,
      async writeBinary(path, body) {
        if (droppedBlobUploads++ === 0) throw new ProviderError('connection reset', 'NETWORK');
        return provider.writeBinary(path, body);
      },
      async writeText(path, body) {
        if (dropIndexWrite(path)) throw new ProviderError('connection reset', 'NETWORK');
        return provider.writeText(path, body);
      },
      async writeTextConditional(path, body, etag) {
        if (dropIndexWrite(path)) throw new ProviderError('connection reset', 'NETWORK');
        return provider.writeTextConditional?.(path, body, etag) ?? 'ok';
      },
    };

    const engine = () =>
      createSyncEngine({
        deviceId: 'device-a',
        clock: storeA.clock,
        store: storeA,
        providers: [flaky],
      });

    const first = await engine().sync();
    expect(first.ok).toBe(false);
    expect(first.providers[0]?.code).toBe('NETWORK');
    // The commit point never happened.
    expect(await provider.readText('Hamesh/index.json')).toBeNull();

    const second = await engine().sync();
    expect(second.ok).toBe(false);
    expect(second.providers[0]?.code).toBe('NETWORK');

    const third = await engine().sync();
    expect(third.ok).toBe(true);
    const index = await provider.readText('Hamesh/index.json');
    expect(index).not.toBeNull();
    expect(JSON.parse(index ?? '')).toMatchObject({ schemaVersion: expect.anything() });
    expect(await provider.head(`Hamesh/books/${'1'.repeat(64)}/book.epub`)).not.toBeNull();

    // Another device converges from the recovered remote state.
    wall = 5000;
    const storeB = createMemoryStore('device-b', now);
    const pulled = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    expect(pulled.ok).toBe(true);
    expect(storeB.records.get('book:1')?.fields.title).toBe('Book');
    const file = await storeB.bookFile(
      '1111111111111111111111111111111111111111111111111111111111111111',
    );
    expect([...(file?.data ?? [])]).toEqual([1, 2, 3]);
  });

  it('propagates a note tombstone as remove-wins', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    await storeA.localEdit({
      id: 'note-1',
      kind: 'note',
      fields: { bookId: '1', text: 'highlighted text' },
      deleted: false,
      updatedAt: 1100,
    });
    const storeB = createMemoryStore('device-b', now);
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    expect(storeB.records.get('note:note-1')?.fields.text).toBe('highlighted text');

    wall = 2000;
    await storeA.localEdit({
      id: 'note-1',
      kind: 'note',
      fields: {},
      deleted: true,
      updatedAt: 2000,
    });
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 2500;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    const note = storeB.records.get('note:note-1');
    expect(note?.deleted).toBe(true);
  });

  it('does not resurrect a locally deleted book from remote fields', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);

    // Remote (B) still holds the live book with all fields.
    await storeB.localEdit(bookRecord('1', 'Live Book', 1000));
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    // A never saw the book, deletes nothing... simulate a local import-then-
    // delete: A pulls nothing yet; delete means a tombstone record.
    await storeA.localEdit({ id: '1', kind: 'book', fields: {}, deleted: true, updatedAt: 1200 });
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();

    expect(storeA.records.get('book:1')?.deleted).toBe(true);
    expect(storeA.records.get('book:1')?.fields.title).toBeUndefined();

    // The tombstone must now reach B and delete the live record there.
    wall = 3000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    expect(storeB.records.get('book:1')?.deleted).toBe(true);

    // And a second A round must not re-create anything.
    wall = 4000;
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(storeA.records.get('book:1')?.deleted).toBe(true);
  });

  it('retries the index write when a concurrent writer wins the race', async () => {
    const provider = createMemoryProvider();
    const wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);
    await storeA.localEdit(bookRecord('1', 'Mine', 1000));
    await storeB.localEdit(bookRecord('2', 'Theirs', 1000));
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    // Inject a concurrent writer into A's first read: A must notice the
    // etag stomp on commit, re-read, and merge instead of clobbering book 2.
    let injected = false;
    const racing: StorageProvider = {
      ...provider,
      async readText(path: string) {
        const result = await provider.readText(path);
        if (!injected && path.endsWith('index.json')) {
          injected = true;
          await storeB.localEdit(bookRecord('3', 'Late', 1500));
          await createSyncEngine({
            deviceId: 'device-b',
            clock: storeB.clock,
            store: storeB,
            providers: [provider],
          }).sync();
        }
        return result;
      },
    };

    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [racing],
    }).sync();

    expect(report.ok).toBe(true);
    expect(injected).toBe(true);
    const raw = await provider.readText('Hamesh/index.json');
    const doc = JSON.parse(raw ?? '{}') as { books: Record<string, unknown> };
    expect(Object.keys(doc.books).sort()).toEqual(['1', '2', '3']);
  });

  it('reports a failed provider without failing the others', async () => {
    const failing = createMemoryProvider({ id: 'flaky', failFirst: 1 });
    const healthy = createMemoryProvider({ id: 'solid' });
    const wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));

    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [failing, healthy],
    }).sync();

    expect(report.ok).toBe(false);
    expect(report.providers.find((r) => r.providerId === 'flaky')?.ok).toBe(false);
    expect(report.providers.find((r) => r.providerId === 'solid')?.ok).toBe(true);
    expect(await healthy.readText('Hamesh/index.json')).not.toBeNull();
  });

  it('a second sync round is a no-op (idempotent convergence)', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    const engineA = createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    });
    await engineA.sync();
    wall = 1500;
    const first = await engineA.sync();
    const second = await engineA.sync();
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.providers[0]?.pulledRecords).toBe(0);
    expect(second.providers[0]?.uploadedBlobs).toBe(0);
  });

  it('keeps books added concurrently on both replicas', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);
    await storeA.localEdit(bookRecord('a', 'From A', 1000));
    await storeB.localEdit(bookRecord('b', 'From B', 1000));

    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 2000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    wall = 3000;
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();

    const titles = (store: MemoryStore) =>
      [...store.records.values()]
        .filter((record) => record.kind === 'book' && !record.deleted)
        .map((record) => String(record.fields.title))
        .sort();
    expect(titles(storeA)).toEqual(['From A', 'From B']);
    expect(titles(storeB)).toEqual(['From A', 'From B']);
  });

  it('keeps a delete even when the other replica edits concurrently', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);
    await storeA.localEdit(bookRecord('1', 'Book', 1000));
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 2000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    wall = 3000;
    await storeA.localEdit({ id: '1', kind: 'book', fields: {}, deleted: true, updatedAt: 3000 });
    await storeB.localEdit(bookRecord('1', 'Renamed on B', 3000));

    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    wall = 4000;
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    wall = 5000;
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();

    const book = (store: MemoryStore) =>
      [...store.records.values()].find((record) => record.kind === 'book' && record.id === '1');
    expect(book(storeA)?.deleted).toBe(true);
    expect(book(storeB)?.deleted).toBe(true);
  });

  it('reports a machine-readable code for provider failures', async () => {
    const store = createMemoryStore('device-a', () => 1000);
    const base = createMemoryProvider({ id: 'replica-a' });

    const authFailure: StorageProvider = {
      ...base,
      ensureDir: async () => {
        throw new ProviderError('auth failed', 'AUTH_FAILED', 401);
      },
    };
    const authReport = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [authFailure],
    }).sync();
    expect(authReport.ok).toBe(false);
    expect(authReport.providers[0]).toMatchObject({
      providerId: 'replica-a',
      ok: false,
      code: 'AUTH_FAILED',
    });

    const plainFailure: StorageProvider = {
      ...base,
      ensureDir: async () => {
        throw new Error('boom');
      },
    };
    const plainReport = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [plainFailure],
    }).sync();
    expect(plainReport.providers[0]?.code).toBe('UNKNOWN');
  });

  it('treats an empty remote index as absent', async () => {
    const provider = createMemoryProvider();
    await provider.writeText('Hamesh/index.json', '');
    const store = createMemoryStore('device-a', () => 1000);

    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();

    expect(report.ok).toBe(true);
    const written = await provider.readText('Hamesh/index.json');
    expect(written).toBeTruthy();
    expect(() => JSON.parse(written ?? '')).not.toThrow();
  });

  it('copies a corrupt remote index aside, warns, and rebuilds it', async () => {
    const provider = createMemoryProvider();
    await provider.writeText('Hamesh/index.json', '{not json');
    const store = createMemoryStore('device-a', () => 1000);
    await store.localEdit(bookRecord('a', 'Local', 1000));

    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();

    expect(report.ok).toBe(true);
    expect(report.providers[0]?.warnings).toEqual(['INDEX_QUARANTINED']);
    const entries = await provider.list('Hamesh');
    const copy = entries.find((entry) => entry.name.startsWith('index.corrupt-'));
    expect(copy).toBeDefined();
    expect(await provider.readText(copy?.path ?? '')).toBe('{not json');
    const rebuilt = JSON.parse((await provider.readText('Hamesh/index.json')) ?? '{}');
    expect(rebuilt.books.a?.fields.title?.v).toBe('Local');
  });

  it('aborts without overwriting when copying a corrupt index aside fails', async () => {
    const base = createMemoryProvider();
    await base.writeText('Hamesh/index.json', '{not json');
    const provider: StorageProvider = {
      ...base,
      async writeText(path, body) {
        if (path.includes('index.corrupt-')) throw new ProviderError('disk full', 'UNKNOWN');
        await base.writeText(path, body);
      },
    };
    const store = createMemoryStore('device-a', () => 1000);
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(false);
    expect(report.providers[0]?.code).toBe('CORRUPT');
    expect(await base.readText('Hamesh/index.json')).toBe('{not json');
  });

  it('stops on a newer schema index without touching it', async () => {
    const provider = createMemoryProvider();
    const newer = JSON.stringify({ schemaVersion: 99, devices: {}, books: {}, notes: {} });
    await provider.writeText('Hamesh/index.json', newer);
    const store = createMemoryStore('device-a', () => 1000);
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(false);
    expect(report.providers[0]?.code).toBe('SCHEMA');
    expect(await provider.readText('Hamesh/index.json')).toBe(newer);
  });

  it('drops a malformed record, keeps the rest, and quarantines a copy', async () => {
    const provider = createMemoryProvider();
    const t = formatHlc({ physical: 500, counter: 0, deviceId: 'device-b' });
    const raw = JSON.stringify({
      schemaVersion: 2,
      devices: {},
      books: {
        good: { fields: { title: { v: 'Keep', t } }, deletedAt: null },
        bad: { fields: { title: { v: 'Drop', t: 'not-an-hlc' } }, deletedAt: null },
      },
      notes: {},
    });
    await provider.writeText('Hamesh/index.json', raw);
    const store = createMemoryStore('device-a', () => 1000);
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    expect(report.providers[0]?.warnings).toEqual(['INDEX_QUARANTINED']);
    expect(store.records.get('book:good')?.fields.title).toBe('Keep');
    expect(store.records.get('book:bad')).toBeUndefined();
    const copy = (await provider.list('Hamesh')).find((entry) =>
      entry.name.startsWith('index.corrupt-'),
    );
    expect(await provider.readText(copy?.path ?? '')).toBe(raw);
  });

  it('does not let a remote tombstone wipe a local revival from the same round', async () => {
    const provider = createMemoryProvider();
    const store = createMemoryStore('device-a', () => 1000);
    const local = bookRecord('r', 'Revived', 1000);
    await store.localEdit(local);
    // Seed a remote index with an older tombstone.
    const oldT = formatHlc({ physical: 500, counter: 0, deviceId: 'device-b' });
    await provider.writeText(
      'Hamesh/index.json',
      JSON.stringify({
        schemaVersion: 2,
        devices: {},
        books: {
          r: { fields: {}, deletedAt: { v: oldT, t: oldT } },
        },
        notes: {},
      }),
    );
    // Delete then re-import: the local revival clock is newer than the
    // remote tombstone (D1 explicit revival).
    await store.localEdit({ id: 'r', kind: 'book', fields: {}, deleted: true, updatedAt: 1200 });
    await store.localEdit({ ...local, deleted: false, updatedAt: 1500 });
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    expect(store.records.get('book:r')?.deleted).toBe(false);
    const index = JSON.parse((await provider.readText('Hamesh/index.json')) ?? '{}');
    expect(index.books.r?.revivedAt).toBeDefined();
    expect(index.books.r?.fields.title?.v).toBe('Revived');
  });
});

describe('local document field clocks', () => {
  it('reads reading-state field clocks from the book key, not the reading key', () => {
    // Writers stamp reading fields under `book:<id>` (ADR-0011); if the
    // builder looks under `reading:<id>` the HLC is ignored and wall-clock
    // skew decides merge order.
    const stamp = formatHlc({ physical: 5000, counter: 1, deviceId: 'device-a' });
    const records: SyncRecord[] = [
      {
        id: 'b1',
        kind: 'reading',
        fields: { fraction: 0.5, status: 'reading', locator: null },
        deleted: false,
        updatedAt: 1000,
      },
    ];
    const doc = buildLocalDoc(
      records,
      {
        records: {},
        fields: { 'book:b1': { 'reading.fraction': stamp, 'reading.status': stamp } },
      },
      'device-a',
    );
    expect(doc.books.b1?.fields['reading.fraction']?.t).toBe(stamp);
    expect(doc.books.b1?.fields['reading.status']?.t).toBe(stamp);
  });
});

describe('metadata-only rounds (ADR-0020)', () => {
  it('pulls records and covers, uploads local blobs, and never downloads', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([1, 2, 3]);
    const sha1 = await sha256Hex(bytes);
    let wall = 1000;
    const now = () => wall;
    const base = bookRecord('1', 'Local Book', 1000);
    const storeA = createMemoryStore('device-a', now, new Map([[sha1, bytes]]));
    await storeA.localEdit({ ...base, fields: { ...base.fields, sha256: sha1 } });
    await storeA.saveCoverFile(sha1, 'image/jpeg', new Uint8Array([9]));

    // Device A runs a full round: the blob and the cover go up.
    const roundA = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(roundA.providers[0]?.uploadedBlobs).toBe(1);

    // Device B runs metadata-only: record + cover arrive, bytes do not.
    wall = 2000;
    const storeB = createMemoryStore('device-b', now, new Map());
    const roundB = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
      blobs: 'metadata',
    }).sync();
    expect(roundB.ok).toBe(true);
    expect(roundB.providers[0]?.downloadedBlobs).toBe(0);
    expect(await storeB.bookFile(sha1)).toBeNull();
    const pulled = (await storeB.list()).find((item) => item.kind === 'book');
    expect(pulled?.fields.title).toBe('Local Book');
    expect((await storeB.coverFile(sha1))?.data.length).toBe(1);
  });

  it('downloads one book on demand with hash verification', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([4, 5, 6]);
    const sha1 = await sha256Hex(bytes);
    await provider.writeBinary(`Hamesh/books/${sha1}/book.epub`, bytes.buffer);

    // The record exists (it was pulled); only the bytes are missing.
    const store = createMemoryStore('device-b', () => 1000, new Map());
    const base = bookRecord('1', 'Remote Book', 1000);
    await store.localEdit({ ...base, fields: { ...base.fields, sha256: sha1 } });
    expect(await store.bookFile(sha1)).toBeNull();
    expect(await downloadBookBlobs({ provider, store, sha256: sha1, ext: 'epub' })).toEqual({
      ok: true,
    });
    expect([...((await store.bookFile(sha1))?.data ?? [])]).toEqual([4, 5, 6]);
    // Already present: a second call is a no-op.
    expect(await downloadBookBlobs({ provider, store, sha256: sha1, ext: 'epub' })).toEqual({
      ok: true,
    });
  });

  it('refuses mismatched bytes and books with neither blob nor link', async () => {
    const provider = createMemoryProvider();
    const wrong = new Uint8Array([9, 9, 9]);
    const shaRight = await sha256Hex(new Uint8Array([1]));
    await provider.writeBinary(`Hamesh/books/${shaRight}/book.epub`, wrong.buffer);

    const store = createMemoryStore('device-b', () => 1000, new Map());
    expect(await downloadBookBlobs({ provider, store, sha256: shaRight, ext: 'epub' })).toEqual({
      ok: false,
      code: 'INTEGRITY',
      error: `blob hash mismatch: ${shaRight}`,
    });
    expect(await store.bookFile(shaRight)).toBeNull();

    const empty = createMemoryProvider();
    expect(
      await downloadBookBlobs({ provider: empty, store, sha256: shaRight, ext: 'epub' }),
    ).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      error: `no blob and no source link: ${shaRight}`,
    });
  });
});

describe('audio book blobs (ADR-0021)', () => {
  it('transfers an audio book like any other blob', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const sha = await sha256Hex(bytes);
    const base = bookRecord('9', 'Audio Book', 1000);
    const storeA = createMemoryStore('device-a', () => 1000, new Map([[sha, bytes]]));
    await storeA.localEdit({ ...base, fields: { ...base.fields, sha256: sha, ext: 'audio' } });

    const roundA = await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(roundA.providers[0]?.uploadedBlobs).toBe(1);

    const storeB = createMemoryStore('device-b', () => 2000, new Map());
    const pulled = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
      blobs: 'metadata',
    }).sync();
    expect(pulled.ok).toBe(true);
    expect(await downloadBookBlobs({ provider, store: storeB, sha256: sha, ext: 'audio' })).toEqual(
      {
        ok: true,
      },
    );
    expect([...((await storeB.bookFile(sha))?.data ?? [])]).toEqual([1, 2, 3, 4]);
  });
});

describe('group records (ADR-0025)', () => {
  it('propagates a group, membership, and its deletion', async () => {
    const provider = createMemoryProvider();
    let wall = 1000;
    const now = () => wall;
    const storeA = createMemoryStore('device-a', now);
    const storeB = createMemoryStore('device-b', now);

    await storeA.localEdit({
      id: 'g1',
      kind: 'group',
      fields: { name: 'Lecture Notes', category: 'Calculus II', order: ['b1'] },
      deleted: false,
      updatedAt: 1000,
    });
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();

    wall = 2000;
    const report = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    const pulled = storeB.records.get('group:g1');
    expect(pulled?.fields.name).toBe('Lecture Notes');
    expect(pulled?.fields.order).toEqual(['b1']);

    // Deleting the group tombstones it; the tombstone reaches device A.
    wall = 3000;
    await storeB.localEdit({ id: 'g1', kind: 'group', fields: {}, deleted: true, updatedAt: 3000 });
    await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    expect(storeA.records.get('group:g1')?.deleted).toBe(true);
  });
});

describe('ADR-0030 sync integrity', () => {
  it('revives a deleted book on re-import and transfers its blob and cover again', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([1, 4, 9, 16]);
    const sha = await sha256Hex(bytes);
    const cover = new Uint8Array([5, 6, 7]);
    let wall = 1000;
    const now = () => wall;
    const mapA = new Map<string, Uint8Array>();
    const mapB = new Map<string, Uint8Array>();
    const storeA = createMemoryStore('device-a', now, mapA);
    const storeB = createMemoryStore('device-b', now, mapB);
    const record: SyncRecord = {
      id: 'revivable',
      kind: 'book',
      fields: { sha256: sha, ext: 'epub', title: 'Revivable', coverMime: 'image/png' },
      deleted: false,
      updatedAt: 1000,
    };
    const engineA = () =>
      createSyncEngine({
        deviceId: 'device-a',
        clock: storeA.clock,
        store: storeA,
        providers: [provider],
      });
    const engineB = () =>
      createSyncEngine({
        deviceId: 'device-b',
        clock: storeB.clock,
        store: storeB,
        providers: [provider],
      });

    await storeA.localEdit(record);
    mapA.set(sha, bytes);
    mapA.set(`cover:${sha}`, cover);
    await engineA().sync();
    expect((await provider.head(`Hamesh/books/${sha}/book.epub`))?.size).toBe(4);

    wall = 2000;
    await engineB().sync();
    expect(storeB.records.get('book:revivable')?.deleted).toBe(false);
    expect(mapB.get(sha)).toEqual(bytes);
    expect(mapB.get(`cover:${sha}`)).toEqual(cover);

    // Device A deletes the book: tombstone plus local file removal.
    wall = 3000;
    await storeA.localEdit({
      id: 'revivable',
      kind: 'book',
      fields: {},
      deleted: true,
      updatedAt: 3000,
    });
    mapA.delete(sha);
    mapA.delete(`cover:${sha}`);
    await engineA().sync();
    await engineB().sync();
    expect(storeB.records.get('book:revivable')?.deleted).toBe(true);

    // Device B re-imports the same bytes: explicit revival.
    wall = 4000;
    await storeB.localEdit({ ...record, updatedAt: 4000 });
    expect(storeB.records.get('book:revivable')?.deleted).toBe(false);
    // The provider lost the blob/cover meanwhile; B re-uploads them because
    // the record is live again.
    await provider.deleteFile(`Hamesh/books/${sha}/book.epub`);
    await provider.deleteFile(`Hamesh/covers/${sha}`);
    const roundB = await engineB().sync();
    expect(roundB.ok).toBe(true);
    expect(roundB.providers[0]?.uploadedBlobs).toBe(1);
    expect(roundB.providers[0]?.uploadedCovers).toBe(1);
    const indexAfterB = JSON.parse((await provider.readText('Hamesh/index.json')) ?? '{}');
    expect(indexAfterB.books.revivable?.revivedAt).toBeDefined();
    expect(indexAfterB.books.revivable?.fields?.title?.v).toBe('Revivable');

    // Device A pulls the revival, fetches the blob/cover again, and is live.
    wall = 5000;
    const roundA = await engineA().sync();
    expect(roundA.ok).toBe(true);
    expect(roundA.providers[0]?.downloadedBlobs).toBe(1);
    expect(roundA.providers[0]?.downloadedCovers).toBe(1);
    expect(storeA.records.get('book:revivable')?.deleted).toBe(false);
    expect(storeA.records.get('book:revivable')?.fields.title).toBe('Revivable');
    expect(mapA.get(sha)).toEqual(bytes);
    expect(mapA.get(`cover:${sha}`)).toEqual(cover);

    // A third round converges: no transfers, no pulls.
    wall = 6000;
    const settled = await engineA().sync();
    expect(settled.providers[0]).toMatchObject({
      ok: true,
      pulledRecords: 0,
      uploadedBlobs: 0,
      downloadedBlobs: 0,
    });
    expect(settled.providers[0]?.uploadedCovers).toBeUndefined();
    expect(settled.providers[0]?.downloadedCovers).toBeUndefined();
  });

  it('restarts an unconditional commit when another writer clobbers it', async () => {
    const base = createMemoryProvider();
    const foreignT = formatHlc({ physical: 900, counter: 0, deviceId: 'device-x' });
    let sabotaged = false;
    const provider: StorageProvider = {
      ...base,
      writeTextConditional: undefined,
      async writeText(path, body) {
        if (path === 'Hamesh/index.json' && !sabotaged) {
          sabotaged = true;
          // Our write lands, then a competing writer overwrites it before
          // the verification read.
          await base.writeText(path, body);
          await base.writeText(
            path,
            JSON.stringify({
              schemaVersion: 2,
              devices: {},
              books: {
                foreign: {
                  fields: { title: { v: 'Foreign', t: foreignT } },
                  deletedAt: null,
                },
              },
              notes: {},
            }),
          );
          return;
        }
        await base.writeText(path, body);
      },
      async head(path) {
        return base.head(path);
      },
      async readText(path) {
        return base.readText(path);
      },
    };
    const store = createMemoryStore('device-a', () => 1000);
    await store.localEdit(bookRecord('a', 'Local', 1000));
    const report = await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    expect(report.providers[0]?.ok).toBe(true);
    expect(report.providers[0]?.error).toBeUndefined();
    const final = JSON.parse((await base.readText('Hamesh/index.json')) ?? '{}');
    expect(final.books.a?.fields.title?.v).toBe('Local');
    expect(final.books.foreign?.fields.title?.v).toBe('Foreign');
  });

  it('hydrates the clock from persisted clocks ahead of the wall clock', async () => {
    const provider = createMemoryProvider();
    const store = createMemoryStore('device-a', () => 1000);
    const future = formatHlc({ physical: 9_999_999, counter: 0, deviceId: 'device-a' });
    await store.setClocks([['book:x:deleted', future]]);
    await createSyncEngine({
      deviceId: 'device-a',
      clock: store.clock,
      store,
      providers: [provider],
    }).sync();
    const index = JSON.parse((await provider.readText('Hamesh/index.json')) ?? '{}');
    expect(String(index.devices['device-a']?.lastWrite?.t) > future).toBe(true);
  });

  it('transfers audio book blobs like any other format', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([8, 8, 8, 8]);
    const sha = await sha256Hex(bytes);
    const mapA = new Map<string, Uint8Array>();
    const mapB = new Map<string, Uint8Array>();
    const storeA = createMemoryStore('device-a', () => 1000, mapA);
    const storeB = createMemoryStore('device-b', () => 2000, mapB);
    await storeA.localEdit({
      id: 'audio1',
      kind: 'book',
      fields: { sha256: sha, ext: 'audio', title: 'Audiobook' },
      deleted: false,
      updatedAt: 1000,
    });
    mapA.set(sha, bytes);
    await createSyncEngine({
      deviceId: 'device-a',
      clock: storeA.clock,
      store: storeA,
      providers: [provider],
    }).sync();
    const report = await createSyncEngine({
      deviceId: 'device-b',
      clock: storeB.clock,
      store: storeB,
      providers: [provider],
    }).sync();
    expect(report.ok).toBe(true);
    expect(report.providers[0]?.downloadedBlobs).toBe(1);
    expect(mapB.get(sha)).toEqual(bytes);
  });

  it('does not read a local cover when the remote already has it', async () => {
    const provider = createMemoryProvider();
    const bytes = new Uint8Array([2, 2, 2]);
    const sha = await sha256Hex(bytes);
    const map = new Map<string, Uint8Array>();
    const base = createMemoryStore('device-a', () => 1000, map);
    map.set(sha, bytes);
    map.set(`cover:${sha}`, new Uint8Array([3, 3, 3]));
    await base.localEdit({
      id: 'cover-book',
      kind: 'book',
      fields: { sha256: sha, ext: 'epub', title: 'Cover', coverMime: 'image/png' },
      deleted: false,
      updatedAt: 1000,
    });
    await createSyncEngine({
      deviceId: 'device-a',
      clock: base.clock,
      store: base,
      providers: [provider],
    }).sync();
    let coverReads = 0;
    const wrapped: MemoryStore = {
      ...base,
      async coverFileStat() {
        return true;
      },
      async coverFile(sha256) {
        coverReads += 1;
        return base.coverFile(sha256);
      },
    };
    await createSyncEngine({
      deviceId: 'device-a',
      clock: base.clock,
      store: wrapped,
      providers: [provider],
    }).sync();
    expect(coverReads).toBe(0);
  });
});
