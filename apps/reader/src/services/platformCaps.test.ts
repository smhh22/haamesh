import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./dataStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dataStore')>()),
  isTauriRuntime: vi.fn(() => false),
}));

import { isTauriRuntime } from './dataStore';
import { loadPlatformCaps, platformCaps } from './platformCaps';

describe('platformCaps', () => {
  beforeEach(() => {
    invoke.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('never offers desktop sync on the web build', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(false);
    expect(await loadPlatformCaps()).toEqual({ desktopSync: false });
    expect(invoke).not.toHaveBeenCalled();
    expect(platformCaps().desktopSync).toBe(false);
  });

  it('takes the shell answer on desktop', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    invoke.mockResolvedValue({ desktop_sync: true });
    expect(await loadPlatformCaps()).toEqual({ desktopSync: true });
    expect(invoke).toHaveBeenCalledWith('platform_caps');
    invoke.mockResolvedValue({ desktop_sync: false });
    expect(await loadPlatformCaps()).toEqual({ desktopSync: false });
  });

  it('fails closed on a malformed answer and falls back to the agent on an older shell', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    invoke.mockResolvedValue({ desktop_sync: 'yes' });
    expect(await loadPlatformCaps()).toEqual({ desktopSync: false });
    invoke.mockRejectedValue(new Error('unknown command'));
    expect(await loadPlatformCaps()).toEqual({ desktopSync: true });
  });

  it('does not offer desktop sync to an Android agent before the shell answers', async () => {
    vi.mocked(isTauriRuntime).mockReturnValue(true);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel) Chrome/120' });
    vi.resetModules();
    // A fresh module has no cached answer and must rely on the agent.
    const fresh = await import('./platformCaps');
    expect(fresh.platformCaps().desktopSync).toBe(false);
  });
});
