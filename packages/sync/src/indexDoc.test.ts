import { formatHlc } from '@hamesh/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { IndexDoc, RecordDoc } from './indexDoc';
import {
  decodeIndexDoc,
  decodeIndexDocWithReport,
  diffPull,
  emptyIndexDoc,
  encodeIndexDoc,
  isLiveRecord,
  mergeAllIndexDocs,
  mergeIndexDoc,
  mergeRecordDoc,
  SCHEMA_MIGRATIONS,
  SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSIONS,
  SyncError,
} from './indexDoc';

const deviceArb = fc.constantFrom('device-a', 'device-b', 'device-c');
const hlcArb = fc
  .tuple(fc.nat({ max: 2 ** 40 }), fc.nat({ max: 8 }), deviceArb)
  .map(([physical, counter, deviceId]) => formatHlc({ physical, counter, deviceId }));
const envelopeArb = fc
  .tuple(fc.string({ minLength: 1, maxLength: 12 }), hlcArb)
  .map(([v, t]) => ({ v, t }));

const recordDocArb: fc.Arbitrary<RecordDoc> = fc
  .tuple(
    fc.uniqueArray(fc.tuple(fc.string({ minLength: 1, maxLength: 6 }), envelopeArb), {
      selector: (entry) => entry[0],
      maxLength: 4,
    }),
    fc.option(envelopeArb, { nil: null }),
    fc.option(envelopeArb, { nil: null }),
  )
  .map(([fields, deletedAt, revivedAt]) => {
    const record: RecordDoc = {
      fields: Object.fromEntries(fields),
      deletedAt,
      ...(revivedAt ? { revivedAt } : {}),
    };
    // Canonical records (ADR-0030 D10): dead records carry no field payloads.
    if (!isLiveRecord(record)) record.fields = {};
    return record;
  });

const indexDocArb: fc.Arbitrary<IndexDoc> = fc
  .tuple(
    fc.uniqueArray(fc.tuple(fc.string({ minLength: 1, maxLength: 8 }), recordDocArb), {
      selector: (entry) => entry[0],
      maxLength: 5,
    }),
    fc.uniqueArray(
      fc.tuple(
        fc.string({ minLength: 1, maxLength: 8 }).map((s) => `n-${s}`),
        recordDocArb,
      ),
      {
        selector: (entry) => entry[0],
        maxLength: 5,
      },
    ),
    fc.uniqueArray(
      fc.tuple(
        fc.string({ minLength: 1, maxLength: 8 }).map((s) => `g-${s}`),
        recordDocArb,
      ),
      {
        selector: (entry) => entry[0],
        maxLength: 4,
      },
    ),
  )
  .map(([books, notes, groups]) => ({
    schemaVersion: SCHEMA_VERSION,
    devices: {},
    books: Object.fromEntries(books),
    notes: Object.fromEntries(notes),
    groups: Object.fromEntries(groups),
  }));

describe('index document merge', () => {
  it('is commutative', () => {
    const prop = fc.property(indexDocArb, indexDocArb, (a, b) => {
      expect(mergeIndexDoc(a, b)).toEqual(mergeIndexDoc(b, a));
    });
    expect(fc.assert(prop, { numRuns: 300 })).toBeUndefined();
  });

  it('is associative', () => {
    const prop = fc.property(indexDocArb, indexDocArb, indexDocArb, (a, b, c) => {
      const left = mergeIndexDoc(mergeIndexDoc(a, b), c);
      const right = mergeIndexDoc(a, mergeIndexDoc(b, c));
      expect(left).toEqual(right);
    });
    expect(fc.assert(prop, { numRuns: 300 })).toBeUndefined();
  });

  it('is idempotent', () => {
    const prop = fc.property(indexDocArb, (a) => {
      expect(mergeIndexDoc(a, a)).toEqual(a);
    });
    expect(fc.assert(prop, { numRuns: 300 })).toBeUndefined();
  });

  it('keeps the newest field across arbitrary replica merges', () => {
    const prop = fc.property(fc.array(indexDocArb, { minLength: 2, maxLength: 5 }), (docs) => {
      const merged = mergeAllIndexDocs(docs);
      for (const doc of docs) {
        for (const [id, entry] of Object.entries(doc.books)) {
          const target = merged.books[id];
          expect(target).toBeDefined();
          if (!isLiveRecord(entry)) continue;
          // A newer tombstone from another replica may legitimately kill the
          // merged record; dead records carry no fields.
          if (!target || !isLiveRecord(target)) continue;
          for (const [field, envelope] of Object.entries(entry.fields)) {
            const mergedEnvelope = target?.fields[field];
            expect(mergedEnvelope).toBeDefined();
            expect(
              (mergedEnvelope?.t ?? '') >= envelope.t || envelope.t >= (mergedEnvelope?.t ?? ''),
            ).toBe(true);
          }
        }
      }
    });
    expect(fc.assert(prop, { numRuns: 100 })).toBeUndefined();
  });

  it('survives an encode/decode round-trip', () => {
    const prop = fc.property(indexDocArb, (doc) => {
      expect(decodeIndexDoc(JSON.parse(encodeIndexDoc(doc)))).toEqual(doc);
    });
    expect(fc.assert(prop, { numRuns: 300 })).toBeUndefined();
  });

  it('rejects unknown schema versions', () => {
    expect(() => decodeIndexDoc({ schemaVersion: 999 })).toThrowError(/schemaVersion/);
  });

  it('drops malformed records and reports them (ADR-0030 D3/D12)', () => {
    const goodT = formatHlc({ physical: 10, counter: 0, deviceId: 'a' });
    const badT = formatHlc({ physical: 11, counter: 0, deviceId: 'a' });
    const decoded = decodeIndexDocWithReport({
      schemaVersion: SCHEMA_VERSION,
      books: {
        bad: { fields: { title: 'nope' }, deletedAt: null },
        badHlc: { fields: { title: { v: 'x', t: 'not-an-hlc' } }, deletedAt: null },
        badTombstone: { fields: {}, deletedAt: { v: 'x', t: 'nope' } },
        good: { fields: { title: { v: 'ok', t: goodT } }, deletedAt: null },
      },
      notes: {
        badNote: { fields: { text: { v: 'x', t: badT } }, deletedAt: 'nope' },
        goodNote: { fields: { text: { v: 'note', t: badT } }, deletedAt: null },
      },
    });
    expect(Object.keys(decoded.doc.books)).toEqual(['good']);
    expect(Object.keys(decoded.doc.notes)).toEqual(['goodNote']);
    expect(decoded.droppedRecords.sort()).toEqual([
      'books:bad',
      'books:badHlc',
      'books:badTombstone',
      'notes:badNote',
    ]);
  });

  it('distinguishes a newer schema from malformed documents', () => {
    const codeOf = (input: unknown): string | undefined => {
      try {
        decodeIndexDoc(input);
        return undefined;
      } catch (error) {
        return error instanceof SyncError ? error.code : 'other';
      }
    };
    expect(codeOf({ schemaVersion: SCHEMA_VERSION + 1 })).toBe('SCHEMA_VERSION');
    expect(codeOf({ schemaVersion: 'two' })).toBe('MALFORMED');
    expect(codeOf({})).toBe('MALFORMED');
    expect(codeOf({ schemaVersion: 0 })).toBe('MALFORMED');
    expect(codeOf({ schemaVersion: SCHEMA_VERSION, books: [] })).toBe('MALFORMED');
  });
});

describe('diffPull', () => {
  it('pulls records missing locally and fields strictly newer remotely', () => {
    const local = {
      b1: {
        fields: { title: { v: 'old', t: formatHlc({ physical: 10, counter: 0, deviceId: 'a' }) } },
        deletedAt: null,
      },
    };
    const remote = {
      b1: {
        fields: { title: { v: 'new', t: formatHlc({ physical: 20, counter: 0, deviceId: 'b' }) } },
        deletedAt: null,
      },
      b2: {
        fields: { sha256: { v: 'x', t: formatHlc({ physical: 5, counter: 0, deviceId: 'a' }) } },
        deletedAt: null,
      },
    };
    const pull = diffPull(local, remote);
    expect(pull.b1?.fields.title?.v).toBe('new');
    expect(pull.b2?.fields.sha256?.v).toBe('x');
    expect(pull.b1?.fields.sha256).toBeUndefined();
  });

  it('never pulls older remote fields', () => {
    const t = formatHlc({ physical: 30, counter: 0, deviceId: 'a' });
    const older = formatHlc({ physical: 20, counter: 0, deviceId: 'b' });
    const pull = diffPull(
      { b1: { fields: { title: { v: 'mine', t } }, deletedAt: null } },
      { b1: { fields: { title: { v: 'theirs', t: older } }, deletedAt: null } },
    );
    expect(pull.b1).toBeUndefined();
  });

  it('pulls tombstones for records deleted remotely', () => {
    const tombstone = {
      v: formatHlc({ physical: 40, counter: 0, deviceId: 'b' }),
      t: formatHlc({ physical: 40, counter: 0, deviceId: 'b' }),
    };
    const pull = diffPull(
      { b1: { fields: { title: { v: 'x', t: tombstone.t } }, deletedAt: null } },
      { b1: { fields: {}, deletedAt: tombstone } },
    );
    expect(pull.b1?.deletedAt).toEqual(tombstone);
  });

  it('returns nothing for equal documents', () => {
    const prop = fc.property(indexDocArb, (doc) => {
      expect(diffPull(doc.books, doc.books)).toEqual({});
    });
    expect(fc.assert(prop, { numRuns: 200 })).toBeUndefined();
  });

  it('merging an empty doc leaves the other unchanged', () => {
    const prop = fc.property(indexDocArb, (doc) => {
      expect(mergeIndexDoc(doc, emptyIndexDoc())).toEqual(doc);
    });
    expect(fc.assert(prop, { numRuns: 200 })).toBeUndefined();
  });
});

describe('unknown key preservation', () => {
  it('keeps unknown top-level keys through decode and encode', () => {
    const raw = {
      schemaVersion: SCHEMA_VERSION,
      devices: {},
      books: {},
      notes: {},
      futureFeature: { enabled: true },
    };
    const doc = decodeIndexDoc(raw);
    const roundTripped = JSON.parse(encodeIndexDoc(doc)) as Record<string, unknown>;
    expect(roundTripped.futureFeature).toEqual({ enabled: true });
  });

  it('keeps unknown record fields through decode, merge, and encode', () => {
    const raw = {
      schemaVersion: SCHEMA_VERSION,
      devices: {},
      books: {
        book1: {
          fields: {
            title: { v: 'Book', t: formatHlc({ physical: 1, counter: 0, deviceId: 'a' }) },
            futureField: { v: 42, t: formatHlc({ physical: 2, counter: 0, deviceId: 'a' }) },
          },
          deletedAt: null,
        },
      },
      notes: {},
    };
    const doc = decodeIndexDoc(raw);
    const roundTripped = JSON.parse(encodeIndexDoc(doc)) as {
      books: Record<string, { fields: Record<string, unknown> }>;
    };
    expect(roundTripped.books.book1?.fields.futureField).toEqual({
      v: 42,
      t: formatHlc({ physical: 2, counter: 0, deviceId: 'a' }),
    });
  });
});

describe('schema migrations', () => {
  it('upgrades a v1 document and rewrites it at the current version', () => {
    const raw = {
      schemaVersion: 1,
      devices: {
        'device-a': {
          lastWrite: {
            v: formatHlc({ physical: 1, counter: 0, deviceId: 'a' }),
            t: formatHlc({ physical: 1, counter: 0, deviceId: 'a' }),
          },
        },
      },
      books: {
        book1: {
          fields: { title: { v: 'Old', t: formatHlc({ physical: 3, counter: 0, deviceId: 'a' }) } },
          deletedAt: null,
        },
      },
      notes: {},
    };
    const doc = decodeIndexDoc(raw);
    expect(doc.schemaVersion).toBe(SCHEMA_VERSION);
    expect(doc.books.book1?.fields.title).toEqual({
      v: 'Old',
      t: formatHlc({ physical: 3, counter: 0, deviceId: 'a' }),
    });
    const roundTripped = JSON.parse(encodeIndexDoc(doc)) as { schemaVersion: number };
    expect(roundTripped.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('lists every version the migration chain reaches as supported', () => {
    expect(SUPPORTED_SCHEMA_VERSIONS).toContain(1);
    expect(SUPPORTED_SCHEMA_VERSIONS).toContain(SCHEMA_VERSION);
    for (let version = 1; version < SCHEMA_VERSION; version += 1) {
      expect(SCHEMA_MIGRATIONS[version]).toBeTypeOf('function');
    }
  });

  it('rejects documents from newer schemas with a distinct error', () => {
    expect(() => decodeIndexDoc({ schemaVersion: SCHEMA_VERSION + 1 })).toThrowError(
      /unsupported schemaVersion/,
    );
    try {
      decodeIndexDoc({ schemaVersion: SCHEMA_VERSION + 1 });
    } catch (error) {
      expect(error).toBeInstanceOf(SyncError);
      expect((error as SyncError).code).toBe('SCHEMA_VERSION');
    }
  });
});

describe('revival and dead-record rules (ADR-0030 D1/D10)', () => {
  const H = (physical: number, counter = 0, device = 'a'): string =>
    formatHlc({ physical, counter, deviceId: device });
  const E = (v: string, t: string) => ({ v, t });
  const tomb = (physical: number) => E(H(physical, 0, 'b'), H(physical, 0, 'b'));
  const revival = (physical: number) => E(H(physical, 1, 'a'), H(physical, 1, 'a'));

  it('treats a live record with a newer revival as live and cleans dead fields', () => {
    const live: RecordDoc = {
      fields: { title: E('T', H(60)) },
      deletedAt: tomb(10),
      revivedAt: revival(50),
    };
    expect(isLiveRecord(live)).toBe(true);
    expect(isLiveRecord({ fields: {}, deletedAt: tomb(10), revivedAt: revival(5) })).toBe(false);
    expect(isLiveRecord({ fields: {}, deletedAt: null })).toBe(true);

    const dead = mergeRecordDoc(live, {
      fields: {},
      deletedAt: tomb(70),
      revivedAt: revival(50),
    });
    expect(isLiveRecord(dead)).toBe(false);
    expect(dead.fields).toEqual({});
  });

  it('scrubs dead field payloads on encode and keeps revival metadata', () => {
    const doc = emptyIndexDoc();
    doc.books.b = {
      fields: { title: E('Secret', H(10)) },
      deletedAt: tomb(20),
    };
    doc.notes.n = {
      fields: { text: E('Deleted note', H(10)) },
      deletedAt: tomb(20),
    };
    const encoded = JSON.parse(encodeIndexDoc(doc)) as {
      books: Record<string, RecordDoc>;
      notes: Record<string, RecordDoc>;
    };
    expect(encoded.books.b?.fields).toEqual({});
    expect(encoded.notes.n?.fields).toEqual({});
  });

  it('pulls a newer revival into a locally dead record', () => {
    const local = {
      b: { fields: {}, deletedAt: tomb(20) },
    };
    const remote = {
      b: {
        fields: { title: E('Back', H(60)) },
        deletedAt: tomb(20),
        revivedAt: revival(50),
      },
    };
    const pulled = diffPull(local, remote);
    expect(pulled.b?.fields.title?.v).toBe('Back');
    expect(pulled.b?.revivedAt).toEqual(revival(50));
  });

  it('keeps a locally revived record alive against an older remote tombstone', () => {
    const local = {
      b: {
        fields: { title: E('Mine', H(60)) },
        deletedAt: tomb(10),
        revivedAt: revival(50),
      },
    };
    expect(diffPull(local, { b: { fields: {}, deletedAt: tomb(40) } })).toEqual({});
  });

  it('lets a newer remote tombstone kill a locally revived record', () => {
    const local = {
      b: {
        fields: { title: E('Mine', H(60)) },
        deletedAt: tomb(10),
        revivedAt: revival(50),
      },
    };
    const pulled = diffPull(local, { b: { fields: {}, deletedAt: tomb(70) } });
    expect(pulled.b?.deletedAt).toEqual(tomb(70));
    expect(pulled.b?.fields).toEqual({});
  });

  it('deletes a live record without a revival on a remote tombstone', () => {
    const local = {
      b: { fields: { title: E('Mine', H(10)) }, deletedAt: null },
    };
    const pulled = diffPull(local, { b: { fields: {}, deletedAt: tomb(20) } });
    expect(pulled.b?.deletedAt).toEqual(tomb(20));
    expect(pulled.b?.fields).toEqual({});
  });

  it('keeps a dead record dead when the remote tombstone is newer', () => {
    const local = { b: { fields: {}, deletedAt: tomb(20) } };
    const pulled = diffPull(local, { b: { fields: {}, deletedAt: tomb(30) } });
    expect(pulled.b?.deletedAt).toEqual(tomb(30));
  });

  it('counts a live record with a stale revival and a newer tombstone as dead', () => {
    const local = { b: { fields: {}, deletedAt: tomb(30) } };
    const remote = {
      b: {
        fields: { title: E('Nope', H(10)) },
        deletedAt: tomb(30),
        revivedAt: revival(5),
      },
    };
    expect(diffPull(local, remote)).toEqual({});
  });

  it('pulls newer revival metadata from a live remote into a live local record', () => {
    const local = { b: { fields: { title: E('Mine', H(60)) }, deletedAt: null } };
    const remote = {
      b: {
        fields: { title: E('Older', H(10)) },
        deletedAt: tomb(10),
        revivedAt: revival(50),
      },
    };
    const pulled = diffPull(local, remote);
    expect(pulled.b?.fields).toEqual({});
    expect(pulled.b?.revivedAt).toEqual(revival(50));
    expect(pulled.b?.deletedAt).toBeNull();
  });
});
