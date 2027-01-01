/**
 * What this build can do, reported by the shell. Local-folder and SFTP sync
 * need a desktop shell (a native folder picker, long-lived SSH sessions); the
 * web build and the Android app report false so the UI never offers them.
 */
import { isTauriRuntime } from './dataStore';

export interface PlatformCaps {
  desktopSync: boolean;
}

let cached: PlatformCaps | null = null;

export const isAndroidPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

/** The best answer before the shell has reported: the web and Android never have desktop sync. */
const guess = (): PlatformCaps => ({ desktopSync: isTauriRuntime() && !isAndroidPlatform() });

export const platformCaps = (): PlatformCaps => cached ?? guess();

export const loadPlatformCaps = async (): Promise<PlatformCaps> => {
  if (!isTauriRuntime()) {
    cached = { desktopSync: false };
    return cached;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const raw = await invoke<{ desktop_sync?: unknown }>('platform_caps');
    cached = { desktopSync: raw?.desktop_sync === true };
  } catch {
    // An older shell without the command: keep the user-agent answer.
    cached = guess();
  }
  return cached;
};
