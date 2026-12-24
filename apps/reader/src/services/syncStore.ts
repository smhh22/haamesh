/**
 * App-side SyncStore adapter: bridges the provider-agnostic sync engine to
 * SQLite storage, the content-addressed data store, and the per-record sync
 * clocks. Local writes must stamp the clock (see SyncStore contract) — the
 * persistence layer calls `stampRecordClock` for that.
 */
import type { HybridLogicalClock, ReadingStatus } from '@hamesh/core';
import { compareHlc, formatHlc, isLocator } from '@hamesh/core';
import type { DataStorePort } from '@hamesh/platform';
import type { BookNoteRecord, BookRecord } from '@hamesh/storage';
import type { RemoteClocks, SyncKind, SyncRecord, SyncStore } from '@hamesh/sync';
import { enqueuePersistence } from './persistenceQueue';
import type { ActiveStorage } from './sqlStorage';

const clockFor = (clock: HybridLogicalClock): string => clock.now();

/** Stamp (or overwrite) the sync clock of one record after a local write. */
export const stampRecordClock = async (
  clocks: ActiveStorage['clocks'],
  clock: HybridLogicalClock,
  key: string,
): Promise<void> => {
  await clocks.set([[key, clockFor(clock)]]);
};

/** ADR-0011: stamp exactly the fields a local write touches. */
export const stampFieldClocks = async (
  clocks: ActiveStorage['clocks'],
  clock: HybridLogicalClock,
  key: string,
  fields: readonly string[],
): Promise<void> => {
  await clocks.setFields(fields.map((field) => [key, field, clockFor(clock)] as const));
};

export const createSqlSyncStore = (
  activeStorage: ActiveStorage,
  dataStore: DataStorePort,
): SyncStore => {
  const { storage, clocks } = activeStorage;
  // ADR-0030 D13: cache the books/ listing for a round; refresh on save/remove.
  let booksListing: string[] | null = null;
  const listBooksDir = async (): Promise<string[]> => {
    booksListing ??= await dataStore.list('books');
    return booksListing;
  };

  const listBooks = async (): Promise<SyncRecord[]> => {
    const books = await storage.books.list();
    // Video books are device-local (ADR-0023): no meta record, no blob, so
    // multi-GB files never reach the user's sync storage.
    const syncable = books.filter((book) => book.format !== 'video');
    return syncable.map((book) => ({
      id: book.id,
      kind: 'book',
      fields: {
        title: book.title,
        authors: book.authors,
        language: book.language,
        publisher: book.publisher,
        series: book.series,
        identifiers: book.identifiers,
        direction: book.direction,
        category: book.category,
        tags: book.tags,
        groupId: book.groupId,
        sha256: book.hash,
        ext: book.format,
        coverMime: book.coverMime,
      },
      deleted: false,
      updatedAt: book.updatedAt,
    }));
  };

  const listReading = async (): Promise<SyncRecord[]> => {
    // ADR-0030 D6: video is device-local (ADR-0023); its reading rows must
    // never become ghost records in the index.
    const videoIds = new Set(
      (await storage.books.list()).filter((book) => book.format === 'video').map((book) => book.id),
    );
    const states = (await storage.reading.list()).filter((state) => !videoIds.has(state.bookId));
    return states.map((state) => ({
      id: state.bookId,
      kind: 'reading',
      fields: { locator: state.locator, fraction: state.fraction, status: state.status },
      deleted: false,
      updatedAt: state.updatedAt,
    }));
  };

  const listNotes = async (): Promise<SyncRecord[]> => {
    // ADR-0030 D10: live notes only; dead notes are emitted as tombstone
    // records below and never carry field payloads.
    const notes = (await storage.notes.listAll()).filter((note) => note.deletedAt === null);
    return notes.map((note) => ({
      id: note.id,
      kind: 'note',
      fields: {
        bookId: note.bookId,
        type: note.type,
        locator: note.locator,
        color: note.color,
        text: note.text,
        note: note.note,
      },
      deleted: false,
      updatedAt: note.updatedAt,
    }));
  };

  /** Notes deleted directly or cascaded by a book delete (D10). */
  const listNoteTombstones = async (live: Set<string>): Promise<SyncRecord[]> => {
    const all = await clocks.list();
    const out: SyncRecord[] = [];
    for (const key of Object.keys(all)) {
      const match = /^note:([^:]+):deleted$/.exec(key);
      if (match?.[1] && !live.has(match[1])) {
        out.push({ id: match[1], kind: 'note', fields: {}, deleted: true, updatedAt: 0 });
      }
    }
    return out;
  };

  const listGroups = async (): Promise<SyncRecord[]> => {
    const groups = await storage.groups.list();
    return groups.map((group) => ({
      id: group.id,
      kind: 'group',
      fields: {
        name: group.name,
        category: group.category,
        parentId: group.parentId,
        order: group.order,
      },
      deleted: false,
      updatedAt: group.updatedAt,
    }));
  };

  /** Books deleted locally keep only a `book:<id>:deleted` clock tombstone. */
  const listBookTombstones = async (live: Set<string>): Promise<SyncRecord[]> => {
    const all = await clocks.list();
    const out: SyncRecord[] = [];
    for (const key of Object.keys(all)) {
      const match = /^book:([^:]+):deleted$/.exec(key);
      if (match?.[1] && !live.has(match[1])) {
        out.push({ id: match[1], kind: 'book', fields: {}, deleted: true, updatedAt: 0 });
      }
    }
    return out;
  };

  /** Groups deleted locally keep a `group:<id>:deleted` tombstone clock. */
  const listGroupTombstones = async (live: Set<string>): Promise<SyncRecord[]> => {
    const all = await clocks.list();
    const out: SyncRecord[] = [];
    for (const key of Object.keys(all)) {
      const match = /^group:([^:]+):deleted$/.exec(key);
      if (match?.[1] && !live.has(match[1])) {
        out.push({ id: match[1], kind: 'group', fields: {}, deleted: true, updatedAt: 0 });
      }
    }
    return out;
  };

  const clockKeyFor = (kind: SyncKind, id: string): string =>
    kind === 'reading' ? `book:${id}` : `${kind}:${id}`;
  const legacyHlc = (ms: number): string =>
    formatHlc({ physical: Math.max(0, Math.floor(ms)), counter: 0, deviceId: 'legacy' });

  /** Wire-level field validation (ADR-0030 D12): invalid values are skipped. */
  const validWireField = (kind: SyncKind, field: string, value: unknown): boolean => {
    if (kind === 'book') {
      switch (field) {
        case 'title':
        case 'language':
        case 'publisher':
        case 'series':
        case 'category':
        case 'groupId':
        case 'coverMime':
          return value === null || typeof value === 'string';
        case 'authors':
        case 'tags':
          return Array.isArray(value) && value.every((item) => typeof item === 'string');
        case 'sha256':
          return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
        case 'ext':
          return value === 'epub' || value === 'pdf' || value === 'audio' || value === 'video';
        case 'direction':
          return value === 'rtl' || value === 'ltr';
        case 'identifiers':
          return typeof value === 'object' && value !== null && !Array.isArray(value);
        default:
          return true;
      }
    }
    if (kind === 'note') {
      switch (field) {
        case 'bookId':
          return typeof value === 'string' && value.length > 0;
        case 'type':
          return value === 'highlight' || value === 'bookmark' || value === 'note';
        case 'locator':
          return isLocator(value);
        case 'color':
        case 'text':
        case 'note':
          return value === null || typeof value === 'string';
        default:
          return true;
      }
    }
    if (kind === 'group') {
      switch (field) {
        case 'name':
          return typeof value === 'string';
        case 'category':
        case 'parentId':
          return value === null || typeof value === 'string';
        case 'order':
          return Array.isArray(value) && value.every((item) => typeof item === 'string');
        default:
          return true;
      }
    }
    if (kind === 'reading') {
      switch (field) {
        case 'locator':
          return value === null || isLocator(value);
        case 'fraction':
          return typeof value === 'number' && Number.isFinite(value);
        case 'status':
          return value === 'finished' || value === 'unread' || value === 'reading';
        default:
          return true;
      }
    }
    return true;
  };

  /**
   * Conditional apply (ADR-0030 D11): re-read current clocks under the
   * persistence queue and keep any strictly newer local field. Pulled clocks
   * are written as max(current, remote) and never lower an existing clock.
   */
  const applyRemoteRecord = async (record: SyncRecord, remote: RemoteClocks): Promise<void> => {
    const storageKey = clockKeyFor(record.kind, record.id);
    const allRecords = await clocks.list();
    const allFieldClocks = await clocks.listFields();
    const existingBook = record.kind === 'book' ? await storage.books.get(record.id) : null;
    const existingGroup = record.kind === 'group' ? await storage.groups.get(record.id) : null;
    const existingNote =
      record.kind === 'note'
        ? ((await storage.notes.listAll()).find((note) => note.id === record.id) ?? null)
        : null;
    const existingReading = record.kind === 'reading' ? await storage.reading.get(record.id) : null;
    const existingUpdatedAt =
      record.kind === 'book'
        ? (existingBook?.updatedAt ?? 0)
        : record.kind === 'group'
          ? (existingGroup?.updatedAt ?? 0)
          : record.kind === 'note'
            ? (existingNote?.updatedAt ?? 0)
            : (existingReading?.updatedAt ?? 0);
    const localDeleted = allRecords[`${storageKey}:deleted`];
    const localRevived = allRecords[`${storageKey}:revived`];
    const localRecordClock =
      allRecords[storageKey] ?? (existingUpdatedAt > 0 ? legacyHlc(existingUpdatedAt) : undefined);
    const rowMissing =
      record.kind === 'book'
        ? existingBook === null
        : record.kind === 'group'
          ? existingGroup === null
          : record.kind === 'note'
            ? existingNote === null
            : existingReading === null;
    const clockUpdates: Array<[string, string]> = [];
    const fieldClockUpdates: Array<[string, string, string]> = [];
    const maxClock = (current: string | undefined, incoming: string): string =>
      !current || compareHlc(incoming, current) > 0 ? incoming : current;

    if (record.deleted) {
      const remoteDeleted = remote.deletedAt;
      if (!remoteDeleted) return;
      // A local revival that outdates the tombstone keeps the record alive;
      // an already-newer local tombstone ignores the older one.
      if (localRevived && compareHlc(localRevived, remoteDeleted) >= 0) return;
      if (localDeleted && compareHlc(localDeleted, remoteDeleted) >= 0) return;
      if (record.kind === 'book') {
        // Pulling a book tombstone removes its local notes (ADR-0030 D10).
        const notes = (await storage.notes.listAll()).filter((note) => note.bookId === record.id);
        for (const note of notes) {
          if (note.deletedAt === null) {
            const now = Date.now();
            await storage.notes.upsert({ ...note, deletedAt: now, updatedAt: now });
          }
          const key = `note:${note.id}:deleted`;
          if (!allRecords[key] || compareHlc(remoteDeleted, allRecords[key] ?? '') > 0) {
            clockUpdates.push([key, maxClock(allRecords[key], remoteDeleted)]);
          }
        }
      }
      await applyRecord({ ...record, fields: {}, deleted: true });
      clockUpdates.push([`${storageKey}:deleted`, maxClock(localDeleted, remoteDeleted)]);
      if (clockUpdates.length > 0) await clocks.set(clockUpdates);
      return;
    }

    // Live record: apply only fields strictly newer than the local field
    // clock (or all supplied fields when the local row is absent, e.g. a
    // revival of a deleted book).
    const applied: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(record.fields)) {
      const clockField = record.kind === 'reading' ? `reading.${field}` : field;
      const remoteT = remote.fields[clockField];
      if (!remoteT) continue;
      const localT = allFieldClocks[storageKey]?.[clockField] ?? localRecordClock;
      if (!rowMissing && localT && compareHlc(remoteT, localT) <= 0) continue;
      if (!validWireField(record.kind, field, value)) continue;
      applied[field] = value;
      fieldClockUpdates.push([storageKey, clockField, maxClock(localT, remoteT)]);
    }
    if (Object.keys(applied).length > 0 || (record.kind === 'reading' && rowMissing)) {
      await applyRecord({ ...record, fields: applied, deleted: false });
    }
    if (remote.revivedAt) {
      clockUpdates.push([`${storageKey}:revived`, maxClock(localRevived, remote.revivedAt)]);
    }
    if (remote.deletedAt) {
      clockUpdates.push([`${storageKey}:deleted`, maxClock(localDeleted, remote.deletedAt)]);
    }
    if (fieldClockUpdates.length > 0) await clocks.setFields(fieldClockUpdates);
    if (clockUpdates.length > 0) await clocks.set(clockUpdates);
  };

  const applyRecord = async (record: SyncRecord): Promise<void> => {
    const now = Date.now();
    if (record.kind === 'book') {
      const existing = await storage.books.get(record.id);
      const fields = record.fields as Record<string, unknown>;
      const hash =
        typeof fields.sha256 === 'string' ? fields.sha256 : (existing?.hash ?? `sync-${record.id}`);
      // A partial diff may carry only some fields; unknown ones fall back to
      // the existing row instead of defaulting (which would flip direction
      // or turn a PDF into an EPUB).
      const format =
        fields.ext === 'pdf' || fields.ext === 'epub' || fields.ext === 'audio'
          ? fields.ext
          : (existing?.format ?? 'epub');
      const book: BookRecord = {
        id: record.id,
        hash,
        format,
        title: typeof fields.title === 'string' ? fields.title : (existing?.title ?? record.id),
        authors: Array.isArray(fields.authors)
          ? (fields.authors as string[])
          : (existing?.authors ?? []),
        language:
          typeof fields.language === 'string' ? fields.language : (existing?.language ?? null),
        publisher:
          typeof fields.publisher === 'string' ? fields.publisher : (existing?.publisher ?? null),
        series: typeof fields.series === 'string' ? fields.series : (existing?.series ?? null),
        identifiers:
          typeof fields.identifiers === 'object' && fields.identifiers !== null
            ? (fields.identifiers as Record<string, string>)
            : (existing?.identifiers ?? {}),
        direction:
          fields.direction === 'rtl' || fields.direction === 'ltr'
            ? fields.direction
            : (existing?.direction ?? 'ltr'),
        category:
          typeof fields.category === 'string' ? fields.category : (existing?.category ?? null),
        tags: Array.isArray(fields.tags)
          ? (fields.tags as string[]).filter((tag) => typeof tag === 'string')
          : (existing?.tags ?? []),
        groupId:
          typeof fields.groupId === 'string'
            ? fields.groupId
            : fields.groupId === null
              ? null
              : (existing?.groupId ?? null),
        filePath: existing?.filePath ?? `books/${hash}.${format}`,
        coverPath: existing?.coverPath ?? null,
        coverMime:
          typeof fields.coverMime === 'string' ? fields.coverMime : (existing?.coverMime ?? null),
        addedAt: existing?.addedAt ?? now,
        updatedAt: now,
      };
      if (record.deleted) {
        await storage.books.remove(record.id);
        await storage.reading.save({
          bookId: record.id,
          locator: null,
          fraction: 0,
          status: 'unread' satisfies ReadingStatus,
          updatedAt: now,
        });
        return;
      }
      await storage.books.upsert(book);
      return;
    }

    if (record.kind === 'group') {
      const fields = record.fields as Record<string, unknown>;
      if (record.deleted) {
        // Remove-wins (ADR-0006): the tombstone clears the shelf; members
        // keep their books and files, only the membership link is dropped.
        await storage.groups.clearMembers(record.id);
        await storage.groups.remove(record.id);
        return;
      }
      const existing = await storage.groups.get(record.id);
      await storage.groups.upsert({
        id: record.id,
        name: typeof fields.name === 'string' ? fields.name : (existing?.name ?? record.id),
        category:
          fields.category === null || typeof fields.category === 'string'
            ? (fields.category as string | null)
            : (existing?.category ?? null),
        order: Array.isArray(fields.order)
          ? (fields.order as unknown[]).filter((id): id is string => typeof id === 'string')
          : (existing?.order ?? []),
        parentId:
          typeof fields.parentId === 'string'
            ? fields.parentId
            : fields.parentId === null
              ? null
              : (existing?.parentId ?? null),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return;
    }

    if (record.kind === 'reading') {
      if (record.deleted) return;
      const fields = record.fields as Record<string, unknown>;
      // Reading diffs are per-field too; missing fields keep the local value.
      const prior = (await storage.reading.list()).find((item) => item.bookId === record.id);
      await storage.reading.save({
        bookId: record.id,
        locator: isLocator(fields.locator) ? fields.locator : (prior?.locator ?? null),
        fraction: typeof fields.fraction === 'number' ? fields.fraction : (prior?.fraction ?? 0),
        status:
          fields.status === 'finished' || fields.status === 'unread' || fields.status === 'reading'
            ? (fields.status as ReadingStatus)
            : (prior?.status ?? 'reading'),
        updatedAt: now,
      });
      return;
    }

    const fields = record.fields as Record<string, unknown>;
    const notes = await storage.notes.listAll();
    const existing = notes.find((note) => note.id === record.id) ?? null;
    // A tombstone for an unknown note only keeps its clock; never create
    // an empty ghost row.
    if (record.deleted && !existing) return;
    const note: BookNoteRecord = {
      id: record.id,
      bookId: typeof fields.bookId === 'string' ? fields.bookId : (existing?.bookId ?? ''),
      type:
        fields.type === 'bookmark' || fields.type === 'note'
          ? fields.type
          : (existing?.type ?? 'highlight'),
      locator: isLocator(fields.locator)
        ? fields.locator
        : (existing?.locator ?? { kind: 'cfi', cfi: '', fraction: 0 }),
      color: typeof fields.color === 'string' ? fields.color : (existing?.color ?? null),
      text: typeof fields.text === 'string' ? fields.text : (existing?.text ?? null),
      note: typeof fields.note === 'string' ? fields.note : (existing?.note ?? null),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      deletedAt: record.deleted ? now : (existing?.deletedAt ?? null),
    };
    await storage.notes.upsert(note);
  };

  return {
    async list() {
      const books = await listBooks();
      const live = new Set(books.map((book) => book.id));
      const tombstones = await listBookTombstones(live);
      const groups = await listGroups();
      const liveGroups = new Set(groups.map((group) => group.id));
      const notes = await listNotes();
      const liveNotes = new Set(notes.map((note) => note.id));
      return [
        ...books,
        ...(await listReading()),
        ...notes,
        ...groups,
        ...tombstones,
        ...(await listGroupTombstones(liveGroups)),
        ...(await listNoteTombstones(liveNotes)),
      ];
    },

    async apply(record) {
      return enqueuePersistence(() => applyRecord(record));
    },

    async applyRemote(record, remote) {
      return enqueuePersistence(() => applyRemoteRecord(record, remote));
    },

    async clocks() {
      return { records: await clocks.list(), fields: await clocks.listFields() };
    },

    async setClocks(entries) {
      await clocks.set([...entries]);
    },

    async setFieldClocks(entries) {
      await clocks.setFields([...entries]);
    },

    async bookFileStat(sha256) {
      const entries = await listBooksDir();
      const match = entries.find((entry) => entry.startsWith(`${sha256}.`));
      if (!match) return null;
      return { ext: match.slice(sha256.length + 1) };
    },
    async bookFile(sha256) {
      const entries = await listBooksDir();
      const match = entries.find((entry) => entry.startsWith(`${sha256}.`));
      if (!match) return null;
      const ext = match.slice(sha256.length + 1);
      const data = await dataStore.read(`books/${match}`);
      return data ? { ext, data } : null;
    },

    async saveBookFile(sha256, ext, data) {
      await dataStore.write(`books/${sha256}.${ext}`, data);
      booksListing = null;
    },

    async coverFile(sha256) {
      const data = await dataStore.read(`covers/${sha256}`);
      if (!data) return null;
      const book = await storage.books.get(sha256);
      return { mime: book?.coverMime ?? 'image/jpeg', data };
    },
    async coverFileStat(sha256) {
      return (await dataStore.list('covers')).includes(sha256);
    },

    async saveCoverFile(sha256, _mime, data) {
      await dataStore.write(`covers/${sha256}`, data);
    },
  };
};

/** Stable per-install device id for HLC tie-breaks (ADR-0006). */
const resolveDeviceId = async (dataStore: DataStorePort): Promise<string> => {
  const existing = await dataStore.read('device-id');
  if (existing) {
    const id = new TextDecoder().decode(existing).trim();
    if (id) return id;
  }
  const id = crypto.randomUUID();
  await dataStore.write('device-id', new TextEncoder().encode(id));
  return id;
};

// Startup calls this from two places (clock creation and the first sync
// round); memoize so a race cannot mint two ids.
let deviceIdPromise: Promise<string> | null = null;

export const getOrCreateDeviceId = (dataStore: DataStorePort): Promise<string> => {
  deviceIdPromise ??= resolveDeviceId(dataStore);
  return deviceIdPromise;
};
