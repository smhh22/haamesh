import type { Direction } from '@hamesh/core';
import { HybridLogicalClock } from '@hamesh/core';
import type { DataStorePort } from '@hamesh/platform';
import type {
  BookGroupRecord,
  BookNoteRecord,
  BookRecord,
  LibrarySnapshot,
  ReadingState,
} from '@hamesh/storage';
import type { GroupDeletionPlan } from '../library/groups';
import { useLibraryStore } from '../stores/libraryStore';
import { useNotesStore } from '../stores/notesStore';
import { useReadingStore } from '../stores/readingStore';
import {
  cachedBookHashes,
  getBookFile,
  rememberBookFile,
  sweepOrphanBookFilesFromStore,
  withActiveBookFile,
} from './bookFiles';
import { createDataStore } from './dataStore';
import { enqueuePersistence } from './persistenceQueue';
import { type ActiveStorage, createActiveStorage } from './sqlStorage';
import { markStartup } from './startupTrace';
import { getOrCreateDeviceId, stampFieldClocks, stampRecordClock } from './syncStore';

const MANIFEST = 'library.json';

/** Wire field names written by persistBook / persistNoteRecord (ADR-0011). */
const BOOK_SYNC_FIELDS = [
  'title',
  'authors',
  'language',
  'publisher',
  'series',
  'identifiers',
  'direction',
  'category',
  'tags',
  'groupId',
  'sha256',
  'ext',
] as const;
/** Group fields (ADR-0025/0027); stamped on `group:<id>` like a book's fields. */
const GROUP_SYNC_FIELDS = ['name', 'category', 'parentId', 'order'] as const;
const NOTE_SYNC_FIELDS = ['bookId', 'type', 'locator', 'color', 'text', 'note'] as const;
let store: DataStorePort | null = null;
let activeStorage: ActiveStorage | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let syncClock: HybridLogicalClock | null = null;

const bookPath = (hash: string, format: BookRecord['format']): string => `books/${hash}.${format}`;
const coverPath = (hash: string): string => `covers/${hash}`;
const equalValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface PersistBookResult {
  persisted: boolean;
  existing: BookRecord;
}

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
};

const readSnapshot = async (dataStore: DataStorePort): Promise<LibrarySnapshot | null> => {
  const raw = await dataStore.read(MANIFEST);
  if (!raw) return null;
  try {
    const snapshot = JSON.parse(new TextDecoder().decode(raw)) as LibrarySnapshot;
    return snapshot.version === 1 ? snapshot : null;
  } catch {
    return null;
  }
};

/** Reattach persisted covers as runtime blob URLs. Book bytes load on open. */
const hydrateCovers = async (
  books: BookRecord[],
  dataStore: DataStorePort | null,
): Promise<BookRecord[]> => {
  if (!dataStore) return books.map((book) => ({ ...book, coverPath: null }));

  const hydrated: BookRecord[] = [];
  for (const book of books) {
    const coverBytes = await dataStore.read(coverPath(book.hash));
    const runtimeCover = coverBytes
      ? URL.createObjectURL(
          new Blob([toArrayBuffer(coverBytes)], { type: book.coverMime ?? 'image/jpeg' }),
        )
      : null;

    hydrated.push({ ...book, coverPath: runtimeCover, coverMime: book.coverMime ?? null });
  }
  return hydrated;
};

/**
 * Read a book's bytes the first time it is opened. Opening every book at
 * startup meant large PDFs crossed the IPC bridge and sat in memory even when
 * the reader never opened them.
 */
export const loadBookFile = async (book: BookRecord): Promise<File | null> => {
  const cached = getBookFile(book.hash);
  if (cached) return cached;
  if (!store) return null;
  const bytes = await store.read(bookPath(book.hash, book.format));
  if (!bytes) return null;
  const file = new File([toArrayBuffer(bytes)], book.filePath, {
    type: book.format === 'pdf' ? 'application/pdf' : 'application/epub+zip',
  });
  rememberBookFile(book.hash, file);
  return file;
};

/**
 * Hashes whose bytes exist locally — the device-local "downloaded" state of
 * ADR-0020, derived from one directory listing plus the runtime cache (a
 * freshly imported book has a file before it is ever written to the store).
 */
export const listBookHashes = async (): Promise<Set<string>> => {
  const hashes = cachedBookHashes();
  if (!store) return hashes;
  const names = await store.list('books');
  for (const name of names) {
    const hash = (name.split('/').pop() ?? '').replace(/\.[a-z0-9]+$/i, '');
    if (/^[0-9a-f]{64}$/.test(hash)) hashes.add(hash);
  }
  return hashes;
};

/**
 * Load the library. SQLite is authoritative when available; the Phase 1 JSON
 * manifest is read once for migration and kept as a fallback.
 */
export const initLibraryPersistence = async (): Promise<void> => {
  markStartup('data-store-opening');
  store = await createDataStore();
  markStartup('data-store-open');
  const snapshot = store ? await readSnapshot(store) : null;
  if (store) {
    syncClock = new HybridLogicalClock(await getOrCreateDeviceId(store));
  }

  const sql = await createActiveStorage(snapshot);
  markStartup('sql-storage-open');
  if (sql) {
    activeStorage = sql;
    // ADR-0030 D5: hydrate the HLC from persisted clocks at startup so a
    // wall-clock regression cannot mint stamps below existing ones.
    if (syncClock) {
      const records = await sql.clocks.list();
      const fields = await sql.clocks.listFields();
      let max: string | null = null;
      for (const value of Object.values(records)) {
        if (max === null || value > max) max = value;
      }
      for (const bucket of Object.values(fields)) {
        for (const value of Object.values(bucket)) {
          if (max === null || value > max) max = value;
        }
      }
      if (max !== null) {
        try {
          syncClock.observe(max);
        } catch {
          // Malformed legacy clock; ignore rather than fail startup.
        }
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void activeStorage?.flush();
      });
    }

    await reloadLibraryFromStorage();
    markStartup('library-loaded');
    return;
  }

  if (!snapshot) return;

  const hydrated = await hydrateCovers(snapshot.books, store);
  useLibraryStore.setState({ books: hydrated, groups: snapshot.groups ?? [] });
  useReadingStore.setState({ states: snapshot.reading ?? {} });
  useNotesStore.setState({ notes: snapshot.notes ?? [] });
};

const persistNow = async (): Promise<void> => {
  if (!store) return;
  const snapshot: LibrarySnapshot = {
    version: 1,
    books: useLibraryStore.getState().books.map((book) => ({ ...book, coverPath: null })),
    reading: useReadingStore.getState().states,
    notes: useNotesStore.getState().notes,
    groups: useLibraryStore.getState().groups,
  };
  await store.write(MANIFEST, new TextEncoder().encode(JSON.stringify(snapshot)));
};

/** Write a newly imported book's bytes and cover, then commit both stores. */
/**
 * Write a newly imported book's bytes and cover, then commit both stores.
 * ADR-0030 D8: identical bytes already in the library is a no-op (existing
 * metadata, group and clocks stay untouched). A tombstoned id revives
 * explicitly (D1).
 */
export const persistBook = async (
  book: BookRecord,
  file: File,
  cover: Blob | null,
): Promise<PersistBookResult> =>
  enqueuePersistence(async () => {
    if (activeStorage) {
      const existing = await activeStorage.storage.books.get(book.id);
      if (existing) return { persisted: false, existing };
    }
    let revive = false;
    if (activeStorage) {
      const clocks = await activeStorage.clocks.list();
      revive = `book:${book.id}:deleted` in clocks;
    }
    if (store) {
      await withActiveBookFile(book.hash, async () => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await store?.write(bookPath(book.hash, book.format), bytes);
        if (cover) {
          await store?.write(coverPath(book.hash), new Uint8Array(await cover.arrayBuffer()));
        }
      });
    }
    await activeStorage?.storage.books.upsert(book);
    if (activeStorage && syncClock) {
      if (revive) {
        await stampRecordClock(activeStorage.clocks, syncClock, `book:${book.id}:revived`);
      }
      await activeStorage.clocks.remove([`book:${book.id}:deleted`]);
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, BOOK_SYNC_FIELDS);
    }
    await activeStorage?.flush();
    await persistNow();
    return { persisted: true, existing: book };
  });

/**
 * Persist a link-only pending record (ADR-0026). Pending records have no
 * bytes yet, so this only writes the metadata row and its synced fields.
 */
/**
 * Persist a link-only pending record (ADR-0026). Pending records have no
 * bytes yet, so this only writes the metadata row and its synced fields.
 * A live record with the same id is never wiped by a re-import (ADR-0030 D8).
 */
export const persistPendingBook = async (book: BookRecord): Promise<PersistBookResult> =>
  enqueuePersistence(async () => {
    if (activeStorage) {
      const existing = await activeStorage.storage.books.get(book.id);
      if (existing) return { persisted: false, existing };
    }
    let revive = false;
    if (activeStorage) {
      const clocks = await activeStorage.clocks.list();
      revive = `book:${book.id}:deleted` in clocks;
    }
    await activeStorage?.storage.books.upsert(book);
    if (activeStorage && syncClock) {
      if (revive) {
        await stampRecordClock(activeStorage.clocks, syncClock, `book:${book.id}:revived`);
      }
      await activeStorage.clocks.remove([`book:${book.id}:deleted`]);
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, BOOK_SYNC_FIELDS);
    }
    await activeStorage?.flush();
    await persistNow();
    return { persisted: true, existing: book };
  });

/**
 * Rescue signalling for url-mode books (ADR-0026). When a device cannot fetch
 * a book from its source link it asks the sync fleet for the bytes; any device
 * holding the file uploads it once. The identifiers object carries both flags.
 */
export const markBookBlobNeeded = async (book: BookRecord): Promise<void> =>
  enqueuePersistence(async () => {
    if (book.identifiers.syncVia !== 'url' || book.identifiers.blobNeeded === '1') return;
    const updated: BookRecord = {
      ...book,
      identifiers: { ...book.identifiers, blobNeeded: '1' },
      updatedAt: Date.now(),
    };
    await activeStorage?.storage.books.upsert(updated);
    if (activeStorage && syncClock) {
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, ['identifiers']);
    }
    await activeStorage?.flush();
    await persistNow();
  });

export const clearBookBlobNeeded = async (book: BookRecord): Promise<void> =>
  enqueuePersistence(async () => {
    if (book.identifiers.blobNeeded !== '1') return;
    const { blobNeeded: _removed, ...identifiers } = book.identifiers;
    void _removed;
    const updated: BookRecord = { ...book, identifiers, updatedAt: Date.now() };
    await activeStorage?.storage.books.upsert(updated);
    if (activeStorage && syncClock) {
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, ['identifiers']);
    }
    await activeStorage?.flush();
    await persistNow();
  });

/**
 * Persist a book details edit (ADR-0013, plus language/direction overrides).
 * Only the fields present in `organization` are stamped, so a concurrent
 * progress write on another device is not clobbered.
 */
/**
 * Persist a book details edit (ADR-0013, plus language/direction overrides).
 * ADR-0030 D9: only fields whose stored value actually changed are stamped,
 * so concurrent edits to different fields both survive.
 */
export const persistBookOrganization = async (
  book: BookRecord,
  organization: {
    title?: string;
    authors?: string[];
    series?: string | null;
    publisher?: string | null;
    category: string | null;
    tags: string[];
    groupId?: string | null;
    language?: string | null;
    direction?: Direction;
  },
): Promise<void> =>
  enqueuePersistence(async () => {
    const current = (await activeStorage?.storage.books.get(book.id)) ?? book;
    const updated: BookRecord = { ...book, ...organization, updatedAt: Date.now() };
    const changed: string[] = [];
    if (organization.category !== current.category) changed.push('category');
    if (!equalValue(organization.tags, current.tags)) changed.push('tags');
    if (organization.language !== undefined && organization.language !== current.language) {
      changed.push('language');
    }
    if (organization.direction !== undefined && organization.direction !== current.direction) {
      changed.push('direction');
    }
    if (organization.title !== undefined && organization.title !== current.title) {
      changed.push('title');
    }
    if (organization.authors !== undefined && !equalValue(organization.authors, current.authors)) {
      changed.push('authors');
    }
    if (organization.series !== undefined && organization.series !== current.series) {
      changed.push('series');
    }
    if (organization.publisher !== undefined && organization.publisher !== current.publisher) {
      changed.push('publisher');
    }
    if (organization.groupId !== undefined && organization.groupId !== current.groupId) {
      changed.push('groupId');
    }
    if (changed.length === 0) return;
    await activeStorage?.storage.books.upsert(updated);
    if (activeStorage && syncClock) {
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, changed);
    }
    await activeStorage?.flush();
    // The JSON manifest remains the reload fallback; keep it in step.
    await persistNow();
  });

/** Persist a group create/edit (name, category, member order) — ADR-0025. */
/** Persist a group create/edit (name, category, member order) — ADR-0025/0030 D9. */
export const persistGroup = async (group: BookGroupRecord): Promise<void> =>
  enqueuePersistence(async () => {
    const clock = syncClock;
    const existing = (await activeStorage?.storage.groups.get(group.id)) ?? null;
    const changed: string[] = [];
    if (!existing) {
      changed.push(...GROUP_SYNC_FIELDS);
    } else {
      if (existing.name !== group.name) changed.push('name');
      if (existing.category !== group.category) changed.push('category');
      if (existing.parentId !== group.parentId) changed.push('parentId');
      if (!equalValue(existing.order, group.order)) changed.push('order');
    }
    await activeStorage?.storage.groups.upsert(group);
    if (activeStorage && clock && changed.length > 0) {
      await stampFieldClocks(activeStorage.clocks, clock, `group:${group.id}`, changed);
    }
    useLibraryStore.getState().upsertGroup(group);
    await activeStorage?.flush();
    schedulePersist();
  });

/**
 * Delete groups and adjust the surviving records according to a plan
 * (ADR-0027): every removed group tombstones for sync, promoted child groups
 * and moved books each stamp only the field that changed. Books in
 * `deletedBookIds` are removed by the caller through the normal book-delete
 * path so files and notes go with them; this function never touches files.
 */
export const applyGroupDeletionPersisted = async (plan: GroupDeletionPlan): Promise<void> =>
  enqueuePersistence(async () => {
    const clock = syncClock;
    if (activeStorage) {
      for (const id of plan.groupIds) {
        if (clock) await stampRecordClock(activeStorage.clocks, clock, `group:${id}:deleted`);
        await activeStorage.storage.groups.remove(id);
      }
      const groups = useLibraryStore.getState().groups;
      for (const promoted of plan.promoteGroups) {
        const group = groups.find((item) => item.id === promoted.id);
        if (!group) continue;
        const updatedAt = Date.now();
        await activeStorage.storage.groups.upsert({
          ...group,
          parentId: promoted.parentId,
          updatedAt,
        });
        if (clock) {
          await stampFieldClocks(activeStorage.clocks, clock, `group:${group.id}`, ['parentId']);
        }
      }
      const books = useLibraryStore.getState().books;
      for (const moved of plan.moveBooks) {
        const book = books.find((item) => item.id === moved.id);
        if (!book) continue;
        const updatedAt = Date.now();
        await activeStorage.storage.books.upsert({ ...book, groupId: moved.groupId, updatedAt });
        if (clock) {
          await stampFieldClocks(activeStorage.clocks, clock, `book:${book.id}`, ['groupId']);
        }
      }
      await activeStorage.flush();
    }
    for (const id of plan.groupIds) useLibraryStore.getState().removeGroup(id);
    for (const promoted of plan.promoteGroups) {
      const group = useLibraryStore.getState().groups.find((item) => item.id === promoted.id);
      if (group) {
        useLibraryStore
          .getState()
          .upsertGroup({ ...group, parentId: promoted.parentId, updatedAt: Date.now() });
      }
    }
    for (const moved of plan.moveBooks) {
      useLibraryStore
        .getState()
        .updateBook(moved.id, { groupId: moved.groupId, updatedAt: Date.now() });
    }
    schedulePersist();
  });

/**
 * File a book into a group (ADR-0025): membership plus the group's category
 * (the shelf wins), both stamped on the book.
 */
export const addBookToGroupPersisted = async (
  book: BookRecord,
  group: BookGroupRecord,
): Promise<void> =>
  enqueuePersistence(async () => {
    const clock = syncClock;
    const stamped: string[] = ['groupId'];
    if (book.category !== group.category) {
      stamped.push('category');
    }
    const updated: BookRecord = {
      ...book,
      groupId: group.id,
      category: group.category,
      updatedAt: Date.now(),
    };
    if (activeStorage) {
      await activeStorage.storage.books.upsert(updated);
      if (clock) await stampFieldClocks(activeStorage.clocks, clock, `book:${book.id}`, stamped);
    }
    useLibraryStore.getState().updateBook(book.id, {
      groupId: updated.groupId,
      category: updated.category,
      updatedAt: updated.updatedAt,
    });
    await activeStorage?.flush();
    schedulePersist();
  });

/** Remove a book from its group; the book stays in the group's category. */
export const removeBookFromGroupPersisted = async (book: BookRecord): Promise<void> =>
  enqueuePersistence(async () => {
    const clock = syncClock;
    const updated: BookRecord = { ...book, groupId: null, updatedAt: Date.now() };
    if (activeStorage) {
      await activeStorage.storage.books.upsert(updated);
      if (clock)
        await stampFieldClocks(activeStorage.clocks, clock, `book:${book.id}`, ['groupId']);
    }
    useLibraryStore.getState().updateBook(book.id, { groupId: null, updatedAt: updated.updatedAt });
    await activeStorage?.flush();
    schedulePersist();
  });

/**
 * Persist a detected (or manually edited) language and direction. Only those
 * two fields are stamped, so a concurrent progress write on another device is
 * not clobbered.
 */
/**
 * Persist a detected (or manually edited) language and direction, stamping
 * only the fields that changed (ADR-0030 D9).
 */
export const persistBookLanguage = async (
  book: BookRecord,
  language: string,
  direction: Direction,
): Promise<void> =>
  enqueuePersistence(async () => {
    const current = (await activeStorage?.storage.books.get(book.id)) ?? book;
    const changed: string[] = [];
    if (current.language !== language) changed.push('language');
    if (current.direction !== direction) changed.push('direction');
    if (changed.length === 0) return;
    const updated: BookRecord = { ...book, language, direction, updatedAt: Date.now() };
    await activeStorage?.storage.books.upsert(updated);
    if (activeStorage && syncClock) {
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${book.id}`, changed);
    }
    await activeStorage?.flush();
    await persistNow();
  });

export const deletePersistedBook = async (book: BookRecord): Promise<void> =>
  enqueuePersistence(async () => {
    if (store) {
      await store.remove(bookPath(book.hash, book.format));
      await store.remove(coverPath(book.hash));
    }
    // ADR-0030 D10: the book's notes get tombstone clocks before the row
    // cascade removes them, so a later pull cannot resurrect them. Deletion
    // stamps only the tombstone clock (D9), never note fields.
    if (activeStorage && syncClock) {
      const notes = (await activeStorage.storage.notes.listAll()).filter(
        (note) => note.bookId === book.id && note.deletedAt === null,
      );
      for (const note of notes) {
        await activeStorage.storage.notes.upsert({
          ...note,
          deletedAt: Date.now(),
          updatedAt: Date.now(),
        });
        await stampRecordClock(activeStorage.clocks, syncClock, `note:${note.id}:deleted`);
      }
    }
    await activeStorage?.storage.books.remove(book.id);
    if (activeStorage && syncClock) {
      // The row is gone; the tombstone lives in the clock table (ADR-0006).
      await stampRecordClock(activeStorage.clocks, syncClock, `book:${book.id}:deleted`);
    }
    await activeStorage?.flush();
    await persistNow();
  });

export const persistReadingState = async (state: ReadingState): Promise<void> =>
  enqueuePersistence(async () => {
    const existing = (await activeStorage?.storage.reading.get(state.bookId)) ?? null;
    const changed: string[] = [];
    if (!existing) {
      changed.push('reading.locator', 'reading.fraction', 'reading.status');
    } else {
      if (!equalValue(existing.locator, state.locator)) changed.push('reading.locator');
      if (existing.fraction !== state.fraction) changed.push('reading.fraction');
      if (existing.status !== state.status) changed.push('reading.status');
    }
    await activeStorage?.storage.reading.save(state);
    if (activeStorage && syncClock && changed.length > 0) {
      await stampFieldClocks(activeStorage.clocks, syncClock, `book:${state.bookId}`, changed);
    }
    schedulePersist();
  });

export const persistNoteRecord = async (note: BookNoteRecord): Promise<void> =>
  enqueuePersistence(async () => {
    const notes = (await activeStorage?.storage.notes.listAll()) ?? [];
    const existing = notes.find((item) => item.id === note.id) ?? null;
    await activeStorage?.storage.notes.upsert(note);
    if (activeStorage && syncClock) {
      if (note.deletedAt !== null) {
        // ADR-0030 D9/D10: deleting stamps only the tombstone clock.
        if (!existing || existing.deletedAt === null) {
          await stampRecordClock(activeStorage.clocks, syncClock, `note:${note.id}:deleted`);
        }
      } else {
        const changed: string[] = [];
        if (!existing) {
          changed.push(...NOTE_SYNC_FIELDS);
        } else {
          if (existing.bookId !== note.bookId) changed.push('bookId');
          if (existing.type !== note.type) changed.push('type');
          if (!equalValue(existing.locator, note.locator)) changed.push('locator');
          if (existing.color !== note.color) changed.push('color');
          if (existing.text !== note.text) changed.push('text');
          if (existing.note !== note.note) changed.push('note');
        }
        if (changed.length > 0) {
          await stampFieldClocks(activeStorage.clocks, syncClock, `note:${note.id}`, changed);
        }
      }
    }
    await activeStorage?.flush();
    schedulePersist();
  });

/**
 * Rehydrate the in-memory stores from SQLite. Called after init and after a
 * sync round that pulled changes — otherwise SQL writes never reach the UI.
 */
export const reloadLibraryFromStorage = async (): Promise<void> => {
  if (!activeStorage) return;
  const books = await activeStorage.storage.books.list();
  const hydrated = await hydrateCovers(books, store);
  const reading = await activeStorage.storage.reading.list();
  const notes = await activeStorage.storage.notes.listAll();
  const groups = await activeStorage.storage.groups.list();
  // Covers are replaced on every reload; release the previous blob URLs or a
  // long session leaks one cover per book per sync round.
  for (const book of useLibraryStore.getState().books) {
    if (book.coverPath?.startsWith('blob:')) URL.revokeObjectURL(book.coverPath);
  }
  useLibraryStore.setState({ books: hydrated, groups });
  useReadingStore.setState({
    states: Object.fromEntries(reading.map((state) => [state.bookId, state])),
  });
  useNotesStore.setState({ notes });
};

/** Runtime accessors for the sync service (null before init or on JSON fallback). */
export const getActiveStorage = (): ActiveStorage | null => activeStorage;
export const getSyncClock = (): HybridLogicalClock | null => syncClock;

/** Debounced JSON backup for reading-state and note changes. */
export const schedulePersist = (): void => {
  if (!store) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistNow();
  }, 400);
};

/** ADR-0030 D7: remove app-managed files whose book row is gone (after a round). */
export const sweepOrphanBookFiles = async (): Promise<void> => {
  if (!store) return;
  const liveHashes = new Set(useLibraryStore.getState().books.map((book) => book.hash));
  await sweepOrphanBookFilesFromStore(store, liveHashes);
};
