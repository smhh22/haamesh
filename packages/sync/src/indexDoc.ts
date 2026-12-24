/**
 * The remote index document is the whole sync state: one JSON file per
 * provider root (ADR-0006). Records are envelope maps keyed by stable ids;
 * merge is per-field LWW with remove-wins tombstones plus explicit revival
 * (ADR-0030). Merge must be commutative, associative, and idempotent
 * (verified by property tests). Dead records never carry field payloads.
 */
import { compareHlc, parseHlc } from '@hamesh/core';

import type { Envelope } from './envelope';
import { mergeEnvelope, mergeEnvelopeOpt } from './envelope';

export const SCHEMA_VERSION = 2 as const;

/**
 * Stepwise wire-format upgrades. `SCHEMA_MIGRATIONS[v]` upgrades a document
 * written with schema version `v` to `v + 1`, so an app that only knows
 * version N still reads every older version and rewrites the index at N.
 * Each migration must be total: it may reshape known keys, but unknown keys
 * are preserved by the decoder regardless. A version that only ADDS fields
 * needs no entry — decoding already tolerates unknown keys — and exists here
 * only to document the chain.
 */
export const SCHEMA_MIGRATIONS: Readonly<
  Record<number, (doc: Record<string, unknown>) => Record<string, unknown>>
> = {
  // v1 → v2: categories and tags became ordinary record fields, so no
  // structural change is needed; recorded to keep the chain explicit.
  1: (doc) => doc,
};

/** Versions this build can read: current and everything the migration chain reaches. */
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = (() => {
  const supported: number[] = [SCHEMA_VERSION];
  for (let version = SCHEMA_VERSION - 1; version >= 1; version -= 1) {
    if (!SCHEMA_MIGRATIONS[version]) break;
    supported.push(version);
  }
  return supported;
})();

/** Upgrade a parsed document from `fromVersion` to the current schema. */
const migrateToCurrent = (
  raw: Record<string, unknown>,
  fromVersion: number,
): Record<string, unknown> => {
  let doc = raw;
  for (let version = fromVersion; version < SCHEMA_VERSION; version += 1) {
    const step = SCHEMA_MIGRATIONS[version];
    if (!step) {
      throw new SyncError('MALFORMED', `no migration from schemaVersion ${version}`);
    }
    doc = step(doc);
    doc.schemaVersion = version + 1;
  }
  return doc;
};

export class SyncError extends Error {
  readonly code: 'SCHEMA_VERSION' | 'MALFORMED';
  constructor(code: 'SCHEMA_VERSION' | 'MALFORMED', message: string) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}

/**
 * A synced record. `fields` carries every syncable value except the id
 * (the map key). `deletedAt` is the tombstone: once present, field writes
 * never revive the record unless `revivedAt` is strictly newer (ADR-0030).
 */
export interface RecordDoc {
  fields: Record<string, Envelope>;
  deletedAt: Envelope<string> | null;
  /** Explicit revival state; absent/null means no revival (ADR-0030 D1). */
  revivedAt?: Envelope<string> | null;
}

export interface DeviceDoc {
  /** Packed HLC of the last index write by this device. */
  lastWrite: Envelope<string> | null;
}

export interface IndexDoc {
  schemaVersion: typeof SCHEMA_VERSION;
  devices: Record<string, DeviceDoc>;
  books: Record<string, RecordDoc>;
  notes: Record<string, RecordDoc>;
  /** ADR-0025: category shelves. Additive; absent in older documents. */
  groups: Record<string, RecordDoc>;
  /** Unknown top-level keys from newer clients; preserved on rewrite. */
  extra?: Record<string, unknown>;
}

export const emptyIndexDoc = (): IndexDoc => ({
  schemaVersion: SCHEMA_VERSION,
  devices: {},
  books: {},
  notes: {},
  groups: {},
});

/** Liveness rule (ADR-0030 D1): a record is live unless a tombstone exists without a newer revival. */
export const isLiveRecord = (record: RecordDoc): boolean =>
  record.deletedAt === null ||
  (record.revivedAt != null && compareHlc(record.revivedAt.t, record.deletedAt.t) > 0);

const isValidHlc = (value: string): boolean => {
  try {
    parseHlc(value);
    return true;
  } catch {
    return false;
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An envelope must be `{v, t}` with a valid packed HLC timestamp (ADR-0030 D12). */
const decodeEnvelope = (value: unknown): Envelope | null => {
  if (!isPlainObject(value)) return null;
  if (!('v' in value) || !('t' in value)) return null;
  if (typeof value.t !== 'string' || !isValidHlc(value.t)) return null;
  return value as unknown as Envelope;
};

/** Drop field payloads from dead records; revival clocks stay for LWW. */
const canonicalRecord = (record: RecordDoc): RecordDoc => {
  const live = isLiveRecord(record);
  const out: RecordDoc = {
    fields: live ? record.fields : {},
    deletedAt: record.deletedAt,
  };
  if (record.revivedAt) out.revivedAt = record.revivedAt;
  return out;
};

const decodeRecordDoc = (input: unknown): RecordDoc | null => {
  if (!isPlainObject(input)) return null;
  const rawFields = input.fields;
  if (!isPlainObject(rawFields)) return null;
  const fields: Record<string, Envelope> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    const envelope = decodeEnvelope(value);
    if (!envelope) return null;
    fields[key] = envelope;
  }
  let deletedAt: Envelope<string> | null = null;
  if (input.deletedAt !== undefined && input.deletedAt !== null) {
    const envelope = decodeEnvelope(input.deletedAt);
    if (!envelope) return null;
    deletedAt = envelope as Envelope<string>;
  }
  let revivedAt: Envelope<string> | undefined;
  if (input.revivedAt !== undefined && input.revivedAt !== null) {
    const envelope = decodeEnvelope(input.revivedAt);
    if (!envelope) return null;
    revivedAt = envelope as Envelope<string>;
  }
  const record: RecordDoc = { fields, deletedAt };
  if (revivedAt) record.revivedAt = revivedAt;
  return canonicalRecord(record);
};

export interface DecodedIndexDoc {
  doc: IndexDoc;
  /** Keys of malformed records that were dropped, e.g. `books:abc`. */
  droppedRecords: string[];
}

/**
 * Decode with permissive forward-compatibility: unknown top-level keys are
 * ignored and kept, malformed individual records are dropped (the caller
 * quarantines the raw bytes first), and unknown fields stay untouched.
 * Throws `SCHEMA_VERSION` for a newer schema and `MALFORMED` for structurally
 * invalid documents (ADR-0030 D3/D12).
 */
export const decodeIndexDocWithReport = (input: unknown): DecodedIndexDoc => {
  if (!isPlainObject(input)) {
    throw new SyncError('MALFORMED', 'index document is not an object');
  }
  const raw = input as {
    schemaVersion?: unknown;
    devices?: unknown;
    books?: unknown;
    notes?: unknown;
    groups?: unknown;
  };
  const version = raw.schemaVersion;
  if (typeof version === 'number' && Number.isInteger(version) && version > SCHEMA_VERSION) {
    throw new SyncError('SCHEMA_VERSION', `unsupported schemaVersion: ${version}`);
  }
  if (
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 1 ||
    !SUPPORTED_SCHEMA_VERSIONS.includes(version)
  ) {
    throw new SyncError('MALFORMED', `invalid schemaVersion: ${String(version)}`);
  }
  // Older versions upgrade stepwise to the current shape before decoding.
  const migrated = migrateToCurrent(input, version);
  const doc = emptyIndexDoc();
  // Unknown top-level keys belong to newer clients; keep them so a rewrite
  // does not silently drop additive data (AGENTS.md wire invariant).
  const known = new Set(['schemaVersion', 'devices', 'books', 'notes', 'groups']);
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(migrated)) {
    if (!known.has(key)) extra[key] = value;
  }
  if (Object.keys(extra).length > 0) doc.extra = extra;

  const section = (value: unknown, name: string): Record<string, unknown> => {
    if (value === undefined) return {};
    if (!isPlainObject(value)) throw new SyncError('MALFORMED', `${name} is not an object`);
    return value;
  };
  const droppedRecords: string[] = [];
  for (const [key, value] of Object.entries(section(raw.devices, 'devices'))) {
    const lastWrite = isPlainObject(value) ? decodeEnvelope(value.lastWrite) : null;
    doc.devices[key] = { lastWrite: lastWrite as Envelope<string> | null };
  }
  for (const [sectionName, target] of [
    ['books', doc.books],
    ['notes', doc.notes],
    ['groups', doc.groups],
  ] as const) {
    for (const [key, value] of Object.entries(section(raw[sectionName], sectionName))) {
      const record = decodeRecordDoc(value);
      if (!record) {
        droppedRecords.push(`${sectionName}:${key}`);
        continue;
      }
      target[key] = record;
    }
  }
  return { doc, droppedRecords };
};

/** Decode without the report; callers that must quarantine use the detailed form. */
export const decodeIndexDoc = (input: unknown): IndexDoc => decodeIndexDocWithReport(input).doc;

/** Unknown keys are written back at the top level, never under `extra`. */
export const encodeIndexDoc = (doc: IndexDoc): string => {
  const { extra, ...known } = doc;
  const scrub = (records: Record<string, RecordDoc>): Record<string, RecordDoc> =>
    Object.fromEntries(
      Object.entries(records).map(([id, record]) => [id, canonicalRecord(record)]),
    );
  const clean: IndexDoc = {
    ...known,
    books: scrub(doc.books),
    notes: scrub(doc.notes),
    groups: scrub(doc.groups),
  };
  return JSON.stringify(extra ? { ...extra, ...clean } : clean);
};

/** Merge two record docs field-wise; tombstones are sticky until revived (ADR-0030). */
export const mergeRecordDoc = (a: RecordDoc, b: RecordDoc): RecordDoc => {
  const fields: Record<string, Envelope> = {};
  // Dead sides contribute no fields: deleted content must not be revived by
  // an unrelated newer revival and must never be re-published (D10).
  if (isLiveRecord(a)) Object.assign(fields, a.fields);
  if (isLiveRecord(b)) {
    for (const [key, envelope] of Object.entries(b.fields)) {
      const mine = fields[key];
      fields[key] = mine ? mergeEnvelope(mine, envelope) : envelope;
    }
  }
  const deletedAt = mergeEnvelopeOpt(a.deletedAt ?? null, b.deletedAt ?? null);
  const revivedAt = mergeEnvelopeOpt(a.revivedAt ?? null, b.revivedAt ?? null);
  const merged: RecordDoc = { fields, deletedAt };
  if (revivedAt) merged.revivedAt = revivedAt;
  return canonicalRecord(merged);
};

export const mergeIndexDoc = (a: IndexDoc, b: IndexDoc): IndexDoc => {
  if (a.schemaVersion !== b.schemaVersion) {
    throw new SyncError(
      'SCHEMA_VERSION',
      `cannot merge schemaVersion ${a.schemaVersion} with ${b.schemaVersion}`,
    );
  }
  const mergeMaps = (
    first: Record<string, RecordDoc>,
    second: Record<string, RecordDoc>,
  ): Record<string, RecordDoc> => {
    const out: Record<string, RecordDoc> = { ...first };
    for (const [key, doc] of Object.entries(second)) {
      out[key] = out[key] ? mergeRecordDoc(out[key], doc) : doc;
    }
    return out;
  };
  const devices: Record<string, DeviceDoc> = { ...a.devices };
  for (const [key, device] of Object.entries(b.devices)) {
    devices[key] = {
      lastWrite: mergeEnvelopeOpt(devices[key]?.lastWrite ?? null, device.lastWrite),
    };
  }
  const merged: IndexDoc = {
    schemaVersion: a.schemaVersion,
    devices,
    books: mergeMaps(a.books, b.books),
    notes: mergeMaps(a.notes, b.notes),
    groups: mergeMaps(a.groups, b.groups),
  };
  if (a.extra || b.extra) {
    // Conflicting unknown values keep a's copy; additive keys from either
    // side survive.
    merged.extra = { ...b.extra, ...a.extra };
  }
  return merged;
};

/** Merge N docs in any order (used by the engine and by property tests). */
export const mergeAllIndexDocs = (docs: IndexDoc[]): IndexDoc =>
  docs.reduce((acc, doc) => mergeIndexDoc(acc, doc), emptyIndexDoc());

/**
 * Fields/states of `remote` that should be pulled into `local` (ADR-0030 D1):
 * - a newer revival outdates a local tombstone and pulls the live record;
 * - a tombstone pulls only when it outdates the local revival (or the local
 *   record was never revived);
 * - live records pull strictly newer fields plus newer revival/tombstone
 *   clocks so all replicas converge;
 * - dead records carry no fields.
 */
export const diffPull = (
  local: Record<string, RecordDoc>,
  remote: Record<string, RecordDoc>,
): Record<string, RecordDoc> => {
  const out: Record<string, RecordDoc> = {};
  for (const [key, remoteDoc] of Object.entries(remote)) {
    const localDoc = local[key];
    if (!localDoc) {
      out[key] = canonicalRecord(remoteDoc);
      continue;
    }
    const localLive = isLiveRecord(localDoc);
    const remoteLive = isLiveRecord(remoteDoc);

    if (!localLive) {
      const localTombstone = localDoc.deletedAt;
      if (!localTombstone) continue; // unreachable: !live implies a tombstone
      if (
        remoteLive &&
        remoteDoc.revivedAt != null &&
        compareHlc(remoteDoc.revivedAt.t, localTombstone.t) > 0
      ) {
        out[key] = canonicalRecord(remoteDoc);
        continue;
      }
      // Still dead: propagate strictly newer tombstone clocks without
      // resurrecting anything (any accompanying revival clock travels too).
      if (remoteDoc.deletedAt && compareHlc(remoteDoc.deletedAt.t, localTombstone.t) > 0) {
        const pulled: RecordDoc = { fields: {}, deletedAt: remoteDoc.deletedAt };
        if (remoteDoc.revivedAt) pulled.revivedAt = remoteDoc.revivedAt;
        out[key] = pulled;
      }
      continue;
    }

    if (!remoteLive) {
      const remoteTombstone = remoteDoc.deletedAt;
      if (!remoteTombstone) continue;
      const localRevival = localDoc.revivedAt;
      const kills = localRevival ? compareHlc(remoteTombstone.t, localRevival.t) > 0 : true;
      if (kills) out[key] = { fields: {}, deletedAt: remoteTombstone };
      continue;
    }

    // Both live: pull newer fields plus newer revival/tombstone clocks.
    const fields: Record<string, Envelope> = {};
    for (const [field, envelope] of Object.entries(remoteDoc.fields)) {
      const mine = localDoc.fields[field];
      if (!mine || compareHlc(mine.t, envelope.t) < 0) fields[field] = envelope;
    }
    let revivedAt = localDoc.revivedAt ?? null;
    let revivalChanged = false;
    if (remoteDoc.revivedAt && (!revivedAt || compareHlc(revivedAt.t, remoteDoc.revivedAt.t) < 0)) {
      revivedAt = remoteDoc.revivedAt;
      revivalChanged = true;
    }
    // A live local row emits deletedAt: null; the remote record may still
    // carry an older tombstone merged from a third device. Pulling that
    // tombstone back as metadata would create a pull loop, and liveness is
    // already decided by revivedAt, so only fields and revival travel here.
    if (Object.keys(fields).length === 0 && !revivalChanged) continue;
    const pulled: RecordDoc = { fields, deletedAt: localDoc.deletedAt };
    if (revivedAt) pulled.revivedAt = revivedAt;
    out[key] = canonicalRecord(pulled);
  }
  return out;
};
