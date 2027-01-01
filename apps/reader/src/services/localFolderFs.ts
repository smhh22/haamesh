/**
 * Desktop adapter for the local-folder sync provider (ADR-0006, Syncthing
 * story). The native side owns the user-picked root and rejects any path that
 * escapes it; this module only speaks root-relative paths.
 */
import type { FolderFs } from '@hamesh/sync';
import { isTauriRuntime } from './dataStore';
import { platformCaps } from './platformCaps';

const invokeFs = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
};

export const isLocalFolderAvailable = (): boolean => platformCaps().desktopSync;

/** Native folder picker; stores the chosen root in the Rust side. */
/**
 * Pick the sync folder with the native dialog. The path is chosen and
 * stored in Rust, so the webview never supplies a filesystem root.
 */
export const pickSyncFolder = async (): Promise<string | null> => {
  if (!isTauriRuntime()) return null;
  return invokeFs<string | null>('sync_pick_root', {});
};

/**
 * Re-establish the saved root after a restart (needed before fs commands).
 * Only the Rust-owned persisted root is used; a folder left in old webview
 * config is re-picked through the native dialog once.
 */
export const restoreSyncRoot = async (): Promise<string | null> => {
  if (!isTauriRuntime()) return null;
  try {
    return await invokeFs<string | null>('sync_restore_root', {});
  } catch {
    return null;
  }
};

export const getSyncRoot = async (): Promise<string | null> => {
  if (!isTauriRuntime()) return null;
  return invokeFs<string | null>('sync_root', {});
};

export const createLocalFolderFs = (): FolderFs => ({
  async readFile(relative) {
    const data = await invokeFs<number[] | null>('sync_fs_read', { relative });
    const bytes = new Uint8Array(data ?? []);
    if (bytes.byteLength === 0 && data === null) throw new Error(`ENOENT: ${relative}`);
    return bytes;
  },
  async writeFile(relative, data) {
    await invokeFs<null>('sync_fs_write', { relative, data: Array.from(data) });
  },
  async exists(relative) {
    return invokeFs<boolean>('sync_fs_exists', { relative });
  },
  async readFileOrNull(relative) {
    const data = await invokeFs<number[] | null>('sync_fs_read', { relative });
    return data === null ? null : Uint8Array.from(data);
  },
  async stat(relative) {
    return invokeFs<number | null>('sync_fs_stat', { relative });
  },
  async remove(relative) {
    await invokeFs<null>('sync_fs_remove', { relative });
  },
  async list(relative) {
    return invokeFs<string[]>('sync_fs_list', { relative });
  },
  async mkdir(relative) {
    await invokeFs<null>('sync_fs_mkdir', { relative });
  },
});
