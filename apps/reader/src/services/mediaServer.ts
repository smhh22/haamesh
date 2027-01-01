import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './dataStore';

/**
 * Containers the loopback server can name in a URL (its extension map). A
 * video whose container the importer could not identify is stored as the
 * generic `video` container; in practice those are ISO-BMFF sources
 * (.mov, .m4v) and play under the mp4 type.
 */
const SERVED_CONTAINERS = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm']);

/** The extension a media URL carries: the real container when the server knows it. */
export const servedContainer = (container: string): string =>
  SERVED_CONTAINERS.has(container) ? container : 'mp4';

/**
 * Media origin for video playback (ADR-0023). On the desktop shell the Rust
 * loopback server streams content-addressed blobs with Range support; on the
 * web (tests, dev) an object URL over the file bytes works instead.
 */
export const mediaUrlFor = async (
  file: File,
  sha256: string,
  container: string,
): Promise<string> => {
  if (!isTauriRuntime()) return URL.createObjectURL(file);
  const base = await invoke<string>('media_server_start');
  return `${base}${sha256}.${servedContainer(container)}`;
};
