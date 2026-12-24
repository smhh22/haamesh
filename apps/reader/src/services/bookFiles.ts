/**
 * Runtime cache of opened book files. The reader holds the File it was given,
 * so evicting an older entry only means the next open reads it again; without
 * a cap, a long session kept every book's bytes (large PDFs included) in
 * memory forever. Two entries cover "current book + the one just switched
 * from"; WebKit does not return freed heap to the OS promptly, so a lower cap
 * is the only lever that actually shows in the process's RSS.
 */
import type { DataStorePort } from '@hamesh/platform';

const MAX_CACHED_BOOKS = 2;

const files = new Map<string, File>();

export const rememberBookFile = (hash: string, file: File): void => {
  files.delete(hash);
  files.set(hash, file);
  while (files.size > MAX_CACHED_BOOKS) {
    const oldest = files.keys().next().value;
    if (oldest === undefined) break;
    files.delete(oldest);
  }
};

export const getBookFile = (hash: string): File | null => {
  const file = files.get(hash);
  if (!file) return null;
  // Refresh recency so the books actually being read survive eviction.
  files.delete(hash);
  files.set(hash, file);
  return file;
};

export const forgetBookFile = (hash: string): void => {
  files.delete(hash);
};

/** Hashes currently held in memory (fresh imports, recently opened books). */
export const cachedBookHashes = (): Set<string> => new Set(files.keys());

// ADR-0030 D7/D8 helpers: files being written (imports, downloads) are never
// swept as orphans.
const activeHashes = new Set<string>();

export const withActiveBookFile = async <T>(hash: string, task: () => Promise<T>): Promise<T> => {
  activeHashes.add(hash);
  try {
    return await task();
  } finally {
    activeHashes.delete(hash);
  }
};

export const sweepOrphanBookFilesFromStore = async (
  dataStore: DataStorePort,
  liveHashes: Set<string>,
): Promise<void> => {
  const keep = new Set<string>([...liveHashes, ...cachedBookHashes(), ...activeHashes]);
  const hashOf = (name: string): string | null => {
    const base = name.replace(/\.[a-z0-9]+$/i, '');
    return /^[0-9a-f]{64}$/.test(base) ? base : null;
  };
  for (const dir of ['books', 'covers'] as const) {
    for (const name of await dataStore.list(dir)) {
      const hash = hashOf(name);
      if (!hash || keep.has(hash)) continue;
      await dataStore.remove(`${dir}/${name}`);
    }
  }
};
