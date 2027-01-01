/**
 * The sync engine (ADR-0006): pull every provider's index, merge, apply
 * remote-wins fields locally, transfer content-addressed book blobs, then
 * write the merged index back as the commit point. Provider-agnostic: it
 * only sees StorageProvider and the SyncStore port implemented by the app.
 */
import { formatHlc, type HybridLogicalClock } from '@hamesh/core';
import type { Envelope } from './envelope';
import { isFetchableUrl } from './fetchUrl';
import type { IndexDoc, RecordDoc } from './indexDoc';
import {
  decodeIndexDoc,
  decodeIndexDocWithReport,
  diffPull,
  emptyIndexDoc,
  encodeIndexDoc,
  isLiveRecord,
  mergeIndexDoc,
  SCHEMA_VERSION,
  SyncError,
} from './indexDoc';
import type { StorageProvider } from './provider';
import { ProviderError } from './provider';
import { sha256Hex } from './providers/awsV4';

/** Downloads larger than this are rejected before they reach storage. */
/** Hard ceiling for one book blob the engine will read into memory. */
export const MAX_BLOB_BYTES = 1024 * 1024 * 1024;
/** Covers are thumbnails; anything larger is skipped rather than synced. */
const MAX_COVER_BYTES = 512 * 1024;

export type SyncKind = 'book' | 'reading' | 'note' | 'group';

/**
 * Kind-neutral record exchanged between the engine and the app store.
 * `reading` records use the book id as their id; their fields are stored on
 * the book's index entry behind a `reading.` prefix.
 */
export interface SyncRecord {
  id: string;
  kind: SyncKind;
  fields: Record<string, unknown>;
  deleted: boolean;
  /** Wall-clock ms of the last local edit; bootstrap HLC derivation. */
  updatedAt: number;
}

/** Local clock state: record-level (legacy, bootstrap, tombstones) and per-field (ADR-0011). */
export interface SyncClocks {
  /** `${kind}:${id}` -> packed HLC; `:deleted` suffix marks tombstones. */
  records: Record<string, string>;
  /** `${kind}:${id}` -> doc field name -> packed HLC. */
  fields: Record<string, Record<string, string>>;
}

/**
 * The app-side store seen by the engine. Field writes from `apply` must be
 * merged into existing local records (only the given fields change).
 *
 * Clock contract: the app stamps the FIELDS a local write touches with
 * `clock.now()` (ADR-0011) and the `:deleted` record key on removal; the
 * engine stamps arriving fields with the remote timestamps. Missing clocks
 * fall back to the record clock and then to the record's `updatedAt`.
 */
/** Remote timestamps carried into a conditional apply (ADR-0030 D11). */
export interface RemoteClocks {
  /** Field name -> remote packed HLC. */
  fields: Record<string, string>;
  deletedAt?: string;
  revivedAt?: string;
}

export interface SyncStore {
  list(): Promise<SyncRecord[]>;
  apply(record: SyncRecord): Promise<void>;
  /**
   * Conditional remote apply (ADR-0030 D11): when implemented, the engine
   * calls this instead of apply + clock setters, so the store can re-read the
   * current clocks under its persistence queue and keep any strictly newer
   * local value. Pulled clocks are merged with max(current, remote).
   */
  applyRemote?(record: SyncRecord, clocks: RemoteClocks): Promise<void>;
  clocks(): Promise<SyncClocks>;
  setClocks(entries: Array<readonly [string, string]>): Promise<void>;
  setFieldClocks(entries: Array<readonly [string, string, string]>): Promise<void>;
  bookFile(sha256: string): Promise<{ ext: string; data: Uint8Array } | null>;
  /**
   * Presence and extension only — no bytes. The round loop stats every book
   * to decide transfers; reading the full file here pulled every blob into
   * the webview each round (~1 GB spikes on real libraries).
   */
  bookFileStat(sha256: string): Promise<{ ext: string } | null>;
  saveBookFile(sha256: string, ext: string, data: Uint8Array): Promise<void>;
  /** Cover image bytes for the book, or null when this device has none. */
  coverFile(sha256: string): Promise<{ mime: string; data: Uint8Array } | null>;
  /** Presence check without reading the cover bytes (ADR-0030 D13). */
  coverFileStat?(sha256: string): Promise<boolean>;
  saveCoverFile(sha256: string, mime: string, data: Uint8Array): Promise<void>;
}

export interface SyncOptions {
  deviceId: string;
  clock: HybridLogicalClock;
  store: SyncStore;
  providers: StorageProvider[];
  /**
   * Fetcher for URL-sourced books (ADR-0019): a device missing the file of a
   * `syncVia: 'url'` book downloads it from the record's sourceUrl. The app
   * supplies a proxy-aware, scheme-allowlisted fetch; tests supply fakes.
   */
  fetchUrl?: (url: string) => Promise<ArrayBuffer>;
  /**
   * `'all'` (default) transfers every book blob both ways — the historical
   * behavior and what the conformance suite covers. `'metadata'` (ADR-0020)
   * merges records and covers and still uploads local blobs the remote lacks,
   * but never downloads book bytes: the app fetches a book explicitly via
   * `downloadBookBlobs`.
   */
  blobs?: 'all' | 'metadata';
}

export interface SyncProviderReport {
  providerId: string;
  ok: boolean;
  error?: string;
  /** Machine-readable failure kind for localized UI copy. */
  code?: string;
  /** Non-fatal warnings, e.g. INDEX_QUARANTINED (ADR-0030 D3). */
  warnings?: string[];
  pulledRecords: number;
  uploadedBlobs: number;
  downloadedBlobs: number;
  uploadedCovers?: number;
  downloadedCovers?: number;
}

export interface SyncReport {
  ok: boolean;
  providers: SyncProviderReport[];
}

export const REMOTE_ROOT = 'Hamesh';
export const INDEX_PATH = `${REMOTE_ROOT}/index.json`;
export const bookBlobPath = (sha256: string, ext: string): string =>
  `${REMOTE_ROOT}/books/${sha256}/book.${ext}`;
export const bookMetaPath = (sha256: string): string => `${REMOTE_ROOT}/books/${sha256}/meta.json`;

const READING_PREFIX = 'reading.';

const recordKey = (record: SyncRecord): string => `${record.kind}:${record.id}`;
const deletedKey = (record: SyncRecord): string => `${record.kind}:${record.id}:deleted`;

/** HLC for a record without a persisted clock: derived from its updatedAt. */
export const legacyTimestamp = (record: SyncRecord, deviceId: string): string =>
  formatHlc({ physical: Math.max(0, record.updatedAt), counter: 0, deviceId });

export const buildLocalDoc = (
  records: SyncRecord[],
  clocks: SyncClocks,
  deviceId: string,
): IndexDoc => {
  const doc = emptyIndexDoc();
  const ensureBook = (id: string): RecordDoc => {
    const existing = doc.books[id];
    if (existing) return existing;
    const fresh = { fields: {}, deletedAt: null };
    doc.books[id] = fresh;
    return fresh;
  };
  /** ADR-0011 resolution: field clock -> record clock -> legacy updatedAt.
   * Reading fields are written under the book's key (book:<id>), not the
   * reading record key, so the caller can pass the key explicitly. */
  const stampFor = (
    record: SyncRecord,
    docField: string,
    clockKey: string = recordKey(record),
  ): string =>
    clocks.fields[clockKey]?.[docField] ??
    clocks.records[recordKey(record)] ??
    legacyTimestamp(record, deviceId);

  for (const record of records) {
    if (record.kind === 'reading') {
      const book = ensureBook(record.id);
      const clockKey = `book:${record.id}`;
      for (const [field, value] of Object.entries(record.fields)) {
        const docField = `${READING_PREFIX}${field}`;
        book.fields[docField] = { v: value, t: stampFor(record, docField, clockKey) };
      }
      continue;
    }
    const target =
      record.kind === 'note' ? doc.notes : record.kind === 'group' ? doc.groups : doc.books;
    // ADR-0030 D10: dead records never carry field payloads on the wire.
    const fields: Record<string, Envelope> = {};
    if (!record.deleted) {
      for (const [field, value] of Object.entries(record.fields)) {
        fields[field] = { v: value, t: stampFor(record, field) };
      }
    }
    const recordClock = clocks.records[recordKey(record)] ?? legacyTimestamp(record, deviceId);
    const entry: RecordDoc = {
      fields,
      deletedAt: record.deleted
        ? { v: recordClock, t: clocks.records[deletedKey(record)] ?? recordClock }
        : null,
    };
    // ADR-0030 D1: explicit revival state outdates a tombstone held by other
    // devices; the local clock table is the source.
    const revived = clocks.records[`${recordKey(record)}:revived`];
    if (revived) entry.revivedAt = { v: revived, t: revived };
    target[record.id] = entry;
  }
  return doc;
};

/** Split a pulled book entry into plain fields and `reading.*` fields. */
const splitBookFields = (
  fields: Record<string, Envelope>,
): { book: Record<string, unknown>; reading: Record<string, unknown> } => {
  const book: Record<string, unknown> = {};
  const reading: Record<string, unknown> = {};
  for (const [field, envelope] of Object.entries(fields)) {
    if (field.startsWith(READING_PREFIX)) {
      reading[field.slice(READING_PREFIX.length)] = envelope.v;
    } else {
      book[field] = envelope.v;
    }
  }
  return { book, reading };
};

export const createSyncEngine = (options: SyncOptions) => {
  const { deviceId, clock, store, providers, fetchUrl } = options;
  const metadataOnly = options.blobs === 'metadata';

  const INDEX_WRITE_ATTEMPTS = 3;

  const syncWithProvider = async (
    provider: StorageProvider,
    localDoc: IndexDoc,
  ): Promise<SyncProviderReport> => {
    const report: SyncProviderReport = {
      providerId: provider.id,
      ok: true,
      pulledRecords: 0,
      uploadedBlobs: 0,
      downloadedBlobs: 0,
    };
    try {
      await provider.ensureDir([REMOTE_ROOT, `${REMOTE_ROOT}/books`, `${REMOTE_ROOT}/devices`]);

      for (let attempt = 1; attempt <= INDEX_WRITE_ATTEMPTS; attempt += 1) {
        // Per-attempt state: a failed attempt followed by a success must not
        // leave ok/error/code behind (ADR-0030 D2).
        report.ok = true;
        delete report.error;
        delete report.code;
        delete report.uploadedCovers;
        delete report.downloadedCovers;
        report.pulledRecords = 0;
        report.uploadedBlobs = 0;
        report.downloadedBlobs = 0;

        // Etag first: if another writer lands between HEAD and GET, the
        // commit's If-Match fails and we retry — reading the etag after the
        // body could adopt the concurrent writer's etag and clobber it.
        const rawEtag = (await provider.head(INDEX_PATH))?.etag ?? null;
        let remote = emptyIndexDoc();
        const remoteRaw = await provider.readText(INDEX_PATH).catch((error: unknown) => {
          if (error instanceof ProviderError && error.code === 'NOT_FOUND') return null;
          throw error;
        });
        const indexExists = remoteRaw !== null;
        // Weak validators cannot satisfy If-Match; when the object exists but
        // has no usable validator, fall back to an unconditional commit
        // instead of a create-only write that would conflict forever.
        const indexEtag = rawEtag && !rawEtag.startsWith('W/') ? rawEtag : null;

        // An interrupted write can leave the index empty. Treat that as no
        // index (the object still exists, so the conditional write keeps its
        // etag). A non-empty unreadable index is copied aside before rebuild
        // (ADR-0030 D3); a newer schema aborts the round untouched.
        if (remoteRaw !== null && remoteRaw.trim() !== '') {
          const quarantine = async (): Promise<void> => {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const copyPath = `${REMOTE_ROOT}/index.corrupt-${stamp}.json`;
            try {
              await provider.writeText(copyPath, remoteRaw);
            } catch (error) {
              throw new ProviderError(
                `could not copy corrupt index aside: ${error instanceof Error ? error.message : String(error)}`,
                'CORRUPT',
              );
            }
            if (!report.warnings?.includes('INDEX_QUARANTINED')) {
              report.warnings = [...(report.warnings ?? []), 'INDEX_QUARANTINED'];
            }
          };
          let parsed: unknown;
          let parseFailed = false;
          try {
            parsed = JSON.parse(remoteRaw);
          } catch {
            parseFailed = true;
          }
          if (parseFailed) {
            await quarantine();
          } else {
            try {
              const decoded = decodeIndexDocWithReport(parsed);
              if (decoded.droppedRecords.length > 0) await quarantine();
              remote = decoded.doc;
            } catch (error) {
              if (error instanceof SyncError && error.code === 'SCHEMA_VERSION') throw error;
              await quarantine();
            }
          }
        }

        // 1. Pull remote-wins fields into the local store. Liveness is the
        // D1 rule (tombstone unless a newer revival exists), never the raw
        // deletedAt presence: a revived record keeps its old tombstone.
        const pullBooks = diffPull(localDoc.books, remote.books);
        const pullNotes = diffPull(localDoc.notes, remote.notes);
        const fallbackClocks = !store.applyRemote;
        const fieldClockEntries: Array<readonly [string, string, string]> = [];
        const recordClockEntries: Array<readonly [string, string]> = [];
        /** Observe every pulled clock; collect fallback writes when needed. */
        const stampPulled = (kind: string, id: string, entry: RecordDoc): void => {
          for (const [field, envelope] of Object.entries(entry.fields)) {
            clock.observe(envelope.t);
            if (fallbackClocks) {
              fieldClockEntries.push([`${kind}:${id}`, field, envelope.t] as const);
            }
          }
          if (entry.deletedAt) {
            clock.observe(entry.deletedAt.t);
            if (fallbackClocks) {
              recordClockEntries.push([`${kind}:${id}:deleted`, entry.deletedAt.t] as const);
            }
          }
          if (entry.revivedAt) {
            clock.observe(entry.revivedAt.t);
            if (fallbackClocks) {
              recordClockEntries.push([`${kind}:${id}:revived`, entry.revivedAt.t] as const);
            }
          }
        };
        const remoteClocks = (
          fieldEntries: Record<string, Envelope>,
          entry: RecordDoc | null,
        ): RemoteClocks => ({
          fields: Object.fromEntries(
            Object.entries(fieldEntries).map(([field, envelope]) => [field, envelope.t]),
          ),
          ...(entry?.deletedAt ? { deletedAt: entry.deletedAt.t } : {}),
          ...(entry?.revivedAt ? { revivedAt: entry.revivedAt.t } : {}),
        });
        const applyWith = async (
          record: SyncRecord,
          fieldEntries: Record<string, Envelope>,
          entry: RecordDoc | null,
        ): Promise<void> => {
          if (store.applyRemote) await store.applyRemote(record, remoteClocks(fieldEntries, entry));
          else await store.apply(record);
        };
        const valuesOf = (fields: Record<string, Envelope>): Record<string, unknown> =>
          Object.fromEntries(Object.entries(fields).map(([key, envelope]) => [key, envelope.v]));
        for (const [id, entry] of Object.entries(pullBooks)) {
          const live = isLiveRecord(entry);
          const { book, reading } = splitBookFields(entry.fields);
          const bookEnvelopes: Record<string, Envelope> = {};
          const readingEnvelopes: Record<string, Envelope> = {};
          for (const [field, envelope] of Object.entries(entry.fields)) {
            if (field.startsWith(READING_PREFIX)) readingEnvelopes[field] = envelope;
            else bookEnvelopes[field] = envelope;
          }
          // A tombstone-only or revival-metadata diff must still update local state.
          if (!live || Object.keys(book).length > 0 || entry.deletedAt || entry.revivedAt) {
            await applyWith(
              {
                id,
                kind: 'book',
                fields: live ? book : {},
                deleted: !live,
                updatedAt: 0,
              },
              bookEnvelopes,
              entry,
            );
            report.pulledRecords += 1;
          }
          if (live && Object.keys(reading).length > 0) {
            await applyWith(
              { id, kind: 'reading', fields: reading, deleted: false, updatedAt: 0 },
              readingEnvelopes,
              null,
            );
            report.pulledRecords += 1;
          }
          stampPulled('book', id, entry);
        }
        for (const [id, entry] of Object.entries(pullNotes)) {
          const live = isLiveRecord(entry);
          if (!live || Object.keys(entry.fields).length > 0 || entry.deletedAt || entry.revivedAt) {
            await applyWith(
              {
                id,
                kind: 'note',
                fields: live ? valuesOf(entry.fields) : {},
                deleted: !live,
                updatedAt: 0,
              },
              entry.fields,
              entry,
            );
            report.pulledRecords += 1;
          }
          stampPulled('note', id, entry);
        }
        const pullGroups = diffPull(localDoc.groups, remote.groups);
        for (const [id, entry] of Object.entries(pullGroups)) {
          const live = isLiveRecord(entry);
          if (!live || Object.keys(entry.fields).length > 0 || entry.deletedAt || entry.revivedAt) {
            await applyWith(
              {
                id,
                kind: 'group',
                fields: live ? valuesOf(entry.fields) : {},
                deleted: !live,
                updatedAt: 0,
              },
              entry.fields,
              entry,
            );
            report.pulledRecords += 1;
          }
          stampPulled('group', id, entry);
        }
        if (fallbackClocks) {
          if (fieldClockEntries.length > 0) await store.setFieldClocks(fieldClockEntries);
          if (recordClockEntries.length > 0) await store.setClocks(recordClockEntries);
        }

        // 2. Transfer content-addressed blobs against the merged state.
        const merged = mergeIndexDoc(localDoc, remote);
        for (const [id, entry] of Object.entries(merged.books)) {
          if (!isLiveRecord(entry)) continue;
          const sha256 = entry.fields.sha256?.v;
          const ext = entry.fields.ext?.v;
          // The index is untrusted remote data: only hash-shaped ids and known
          // formats may be used to build paths.
          if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) continue;
          if (ext !== 'epub' && ext !== 'pdf' && ext !== 'audio') continue;
          const blobPath = bookBlobPath(sha256, ext);
          const remoteBlob = await provider.head(blobPath);
          const localBlob = await store.bookFileStat(sha256);
          // URL-sourced books (ADR-0019) carry their provenance in the
          // identifiers object: { sourceUrl, syncVia: 'url' }. They do not
          // push their bytes; the link is the transfer path. A provider blob
          // that already exists (an older client uploaded one) stays the
          // preferred source.
          const identifiers = entry.fields.identifiers?.v;
          const meta =
            typeof identifiers === 'object' && identifiers !== null
              ? (identifiers as Record<string, unknown>)
              : {};
          const syncViaUrl = meta.syncVia === 'url';
          // A device that could not reach a dead link sets blobNeeded
          // (ADR-0026): whoever holds the file then uploads it once, so the
          // user's storage is only used when a source actually rots.
          const blobNeeded = meta.blobNeeded === '1';
          if (!remoteBlob && localBlob && (!syncViaUrl || blobNeeded)) {
            // Read the bytes only when an upload is actually happening; the
            // stat above decided the transfer, the file could still vanish.
            const local = await store.bookFile(sha256);
            if (!local) continue;
            const copy = new Uint8Array(local.data.byteLength);
            copy.set(local.data);
            await provider.writeBinary(blobPath, copy.buffer);
            await provider.writeText(
              bookMetaPath(sha256),
              JSON.stringify({ schemaVersion: SCHEMA_VERSION, bookId: id, sha256, ext }),
            );
            report.uploadedBlobs += 1;
          } else if (metadataOnly) {
            // Metadata-only rounds (ADR-0020) never pull book bytes; the app
            // fetches a book explicitly via downloadBookBlobs. Uploading a
            // local blob the remote lacks still happened above: otherwise the
            // user's own books would never reach their storage.
          } else if (remoteBlob && !localBlob) {
            // The index is untrusted: refuse before reading so a hostile
            // storage cannot push an oversized body into memory.
            if ((remoteBlob.size ?? 0) > MAX_BLOB_BYTES) {
              report.ok = false;
              report.error = `blob too large: ${sha256}`;
              report.code = 'INTEGRITY';
              continue;
            }
            const data = await provider.readBinary(blobPath);
            if (data) {
              if (data.byteLength > MAX_BLOB_BYTES) {
                report.ok = false;
                report.error = `blob too large: ${sha256}`;
                report.code = 'INTEGRITY';
                continue;
              }
              const digest = await sha256Hex(new Uint8Array(data));
              if (digest !== sha256) {
                report.ok = false;
                report.error = `blob hash mismatch: ${sha256}`;
                report.code = 'INTEGRITY';
                continue;
              }
              await store.saveBookFile(sha256, ext, new Uint8Array(data));
              report.downloadedBlobs += 1;
            }
          } else if (!remoteBlob && !localBlob && syncViaUrl && fetchUrl) {
            const sourceUrl = meta.sourceUrl;
            if (typeof sourceUrl !== 'string' || !isFetchableUrl(sourceUrl)) continue;
            let data: ArrayBuffer;
            try {
              data = await fetchUrl(sourceUrl);
            } catch {
              // A dead link is not a data conflict: the record stays, the file
              // can be fetched on a later round.
              report.ok = false;
              report.error = `could not download from the book's link: ${id}`;
              report.code = 'NETWORK';
              continue;
            }
            if (data.byteLength > MAX_BLOB_BYTES) {
              report.ok = false;
              report.error = `blob too large: ${sha256}`;
              report.code = 'INTEGRITY';
              continue;
            }
            const bytes = new Uint8Array(data);
            // The link's content must match the recorded identity exactly; a
            // changed file keeps local state untouched (ADR-0019).
            const digest = await sha256Hex(bytes);
            if (digest !== sha256) {
              report.ok = false;
              report.error = `downloaded book does not match its recorded hash: ${id}`;
              report.code = 'INTEGRITY';
              continue;
            }
            await store.saveBookFile(sha256, ext, bytes);
            report.downloadedBlobs += 1;
          }

          // Covers are small, content-addressed images; they sync like blobs
          // so every device gets the artwork its record references. When the
          // remote already has the cover, check local presence without reading
          // the bytes (ADR-0030 D13).
          const coverMime =
            typeof entry.fields.coverMime?.v === 'string' ? entry.fields.coverMime.v : 'image/jpeg';
          const remoteCover = await provider.head(`${REMOTE_ROOT}/covers/${sha256}`);
          if (!remoteCover) {
            const localCover = await store.coverFile(sha256);
            if (localCover) {
              const copy = new Uint8Array(localCover.data.byteLength);
              copy.set(localCover.data);
              await provider.writeBinary(`${REMOTE_ROOT}/covers/${sha256}`, copy.buffer);
              report.uploadedCovers = (report.uploadedCovers ?? 0) + 1;
            }
          } else {
            const hasLocal = store.coverFileStat
              ? await store.coverFileStat(sha256)
              : (await store.coverFile(sha256)) !== null;
            if (!hasLocal && (remoteCover.size ?? Infinity) <= MAX_COVER_BYTES) {
              const data = await provider.readBinary(`${REMOTE_ROOT}/covers/${sha256}`);
              if (data && data.byteLength <= MAX_COVER_BYTES) {
                await store.saveCoverFile(sha256, coverMime, new Uint8Array(data));
                report.downloadedCovers = (report.downloadedCovers ?? 0) + 1;
              }
            }
          }
        }

        // Commit point (ADR-0006, ADR-0030 D2). Conditional writers detect a
        // concurrent writer via ETag preconditions. Unconditional writers
        // re-read right before building the body and, after writing, verify
        // our device stamp landed — a clobbered write retries on a fresh read.
        const expectedStampRef: { value: string | null } = { value: null };
        let body: string | null = null;
        const buildBody = (): string => {
          if (body === null) {
            const devices = {
              ...merged.devices,
              [deviceId]: { lastWrite: { v: clock.now(), t: clock.peek() } },
            };
            expectedStampRef.value = devices[deviceId]?.lastWrite?.t ?? null;
            body = encodeIndexDoc({ ...merged, devices });
          }
          return body;
        };
        if (provider.writeTextConditional && (!indexExists || indexEtag)) {
          const result = await provider.writeTextConditional(INDEX_PATH, buildBody(), indexEtag);
          if (result === 'conflict') continue;
        } else {
          const currentEtag = (await provider.head(INDEX_PATH))?.etag ?? null;
          const currentRaw = await provider.readText(INDEX_PATH).catch((error: unknown) => {
            if (error instanceof ProviderError && error.code === 'NOT_FOUND') return null;
            throw error;
          });
          if (currentEtag !== rawEtag || currentRaw !== remoteRaw) continue;
          await provider.writeText(INDEX_PATH, buildBody());
          const verifyRaw = await provider.readText(INDEX_PATH);
          let verified = false;
          if (verifyRaw) {
            try {
              const verifyDoc = decodeIndexDoc(JSON.parse(verifyRaw));
              verified =
                expectedStampRef.value !== null &&
                verifyDoc.devices[deviceId]?.lastWrite?.t === expectedStampRef.value;
            } catch {
              verified = false;
            }
          }
          if (!verified) continue;
        }
        return report;
      }
      report.ok = false;
      report.error = 'index write conflict after retries';
      report.code = 'CONFLICT';
      return report;
    } catch (error) {
      report.ok = false;
      report.error = error instanceof Error ? error.message : String(error);
      // A schema mismatch means another device wrote with a newer Hāmesh;
      // surface it distinctly so the UI can ask for an app update instead of
      // reporting a generic failure.
      report.code =
        error instanceof SyncError && error.code === 'SCHEMA_VERSION'
          ? 'SCHEMA'
          : error instanceof ProviderError
            ? error.code
            : 'UNKNOWN';
      return report;
    }
  };

  return {
    /** Run a full sync round across every enabled provider. */
    sync: async (): Promise<SyncReport> => {
      const reports: SyncProviderReport[] = [];
      for (const provider of providers) {
        // Rebuild after each provider: an earlier pull mutates the local store
        // and the next provider must be merged against that state, not a
        // stale snapshot (two mirrors could otherwise regress each other).
        const records = await store.list();
        const clocks = await store.clocks();
        // ADR-0030 D5: hydrate the clock from the persisted clock table so a
        // wall-clock regression can never mint stamps below existing ones.
        let maxClock: string | null = null;
        for (const value of Object.values(clocks.records)) {
          if (maxClock === null || value > maxClock) maxClock = value;
        }
        for (const fields of Object.values(clocks.fields)) {
          for (const value of Object.values(fields)) {
            if (maxClock === null || value > maxClock) maxClock = value;
          }
        }
        if (maxClock !== null) {
          try {
            clock.observe(maxClock);
          } catch {
            // Ignore a malformed legacy timestamp; validation is the decoder's job.
          }
        }
        const localDoc = buildLocalDoc(records, clocks, deviceId);
        reports.push(await syncWithProvider(provider, localDoc));
      }
      return { ok: reports.every((report) => report.ok), providers: reports };
    },
  };
};

export type SyncEngine = ReturnType<typeof createSyncEngine>;

export interface BookDownloadInput {
  provider: StorageProvider;
  store: SyncStore;
  sha256: string;
  ext: string;
  /** For link-synced books (ADR-0019) when the provider has no blob. */
  sourceUrl?: string | null;
  fetchUrl?: (url: string) => Promise<ArrayBuffer>;
}

export type BookDownloadResult =
  | { ok: true }
  | { ok: false; code: 'INTEGRITY' | 'NETWORK' | 'NOT_FOUND'; error: string };

/**
 * Fetch one book's bytes on demand (ADR-0020): the provider blob first, the
 * record's source link for URL-sourced books otherwise. Every path verifies
 * the SHA-256 before anything is stored, mirroring the round-time gates.
 */
export const downloadBookBlobs = async (input: BookDownloadInput): Promise<BookDownloadResult> => {
  const { provider, store, sha256, ext } = input;
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    return { ok: false, code: 'INTEGRITY', error: `invalid hash: ${sha256}` };
  }
  if (!(await store.bookFileStat(sha256))) {
    const blobPath = bookBlobPath(sha256, ext);
    const remoteBlob = await provider.head(blobPath);
    if (remoteBlob) {
      // Untrusted storage: refuse before reading so a hostile size cannot
      // push bytes into memory.
      if ((remoteBlob.size ?? 0) > MAX_BLOB_BYTES) {
        return { ok: false, code: 'INTEGRITY', error: `blob too large: ${sha256}` };
      }
      const data = await provider.readBinary(blobPath);
      if (!data) {
        return { ok: false, code: 'NOT_FOUND', error: `missing blob: ${sha256}` };
      }
      if (data.byteLength > MAX_BLOB_BYTES) {
        return { ok: false, code: 'INTEGRITY', error: `blob too large: ${sha256}` };
      }
      const digest = await sha256Hex(new Uint8Array(data));
      if (digest !== sha256) {
        return { ok: false, code: 'INTEGRITY', error: `blob hash mismatch: ${sha256}` };
      }
      await store.saveBookFile(sha256, ext, new Uint8Array(data));
      return { ok: true };
    }
    const sourceUrl = input.sourceUrl;
    if (typeof sourceUrl === 'string' && input.fetchUrl) {
      if (!isFetchableUrl(sourceUrl)) {
        return { ok: false, code: 'INTEGRITY', error: `invalid source URL: ${sourceUrl}` };
      }
      let data: ArrayBuffer;
      try {
        data = await input.fetchUrl(sourceUrl);
      } catch {
        return {
          ok: false,
          code: 'NETWORK',
          error: `could not download from the book's link: ${sha256}`,
        };
      }
      if (data.byteLength > MAX_BLOB_BYTES) {
        return { ok: false, code: 'INTEGRITY', error: `blob too large: ${sha256}` };
      }
      const bytes = new Uint8Array(data);
      const digest = await sha256Hex(bytes);
      if (digest !== sha256) {
        return {
          ok: false,
          code: 'INTEGRITY',
          error: `downloaded book does not match its recorded hash: ${sha256}`,
        };
      }
      await store.saveBookFile(sha256, ext, bytes);
      return { ok: true };
    }
    return { ok: false, code: 'NOT_FOUND', error: `no blob and no source link: ${sha256}` };
  }
  return { ok: true };
};
