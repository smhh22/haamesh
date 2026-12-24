import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, check } = vi.hoisted(() => ({
  invoke: vi.fn(),
  check: vi.fn(),
}));

vi.mock('./dataStore', () => ({ isTauriRuntime: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '1.0.0' }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }));

import { checkForUpdate, installUpdate, UpdateError } from './updater';

const PROXY = 'socks5h://127.0.0.1:2080';

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe('updater proxy', () => {
  it('passes the app-level proxy to the Tauri updater check', async () => {
    localStorage.setItem('hamesh.network.proxy', PROXY);
    invoke.mockResolvedValue('appimage');
    check.mockResolvedValue(null);

    await expect(checkForUpdate()).resolves.toEqual({ status: 'current' });
    expect(check).toHaveBeenCalledWith({ proxy: PROXY });
  });

  it('passes the proxy when reading latest.json on deb installs', async () => {
    localStorage.setItem('hamesh.network.proxy', PROXY);
    const body = Array.from(
      new TextEncoder().encode(JSON.stringify({ version: '9.9.9', notes: null })),
    );
    invoke.mockImplementation(async (command: string) => {
      if (command === 'install_kind') return 'deb';
      if (command === 'http_request') return { status: 200, body };
      return null;
    });

    await expect(checkForUpdate()).resolves.toMatchObject({
      status: 'available',
      version: '9.9.9',
    });
    expect(invoke).toHaveBeenCalledWith('http_request', expect.objectContaining({ proxy: PROXY }));
  });

  it('rejects a malformed version in latest.json', async () => {
    localStorage.setItem('hamesh.network.proxy', PROXY);
    const body = Array.from(
      new TextEncoder().encode(JSON.stringify({ version: 'not-a-version', notes: null })),
    );
    invoke.mockImplementation(async (command: string) => {
      if (command === 'install_kind') return 'deb';
      if (command === 'http_request') return { status: 200, body };
      return null;
    });
    await expect(checkForUpdate()).resolves.toEqual({ status: 'error' });
  });

  it('hands the proxy to the deb installer', async () => {
    localStorage.setItem('hamesh.network.proxy', PROXY);
    invoke.mockImplementation(async (command: string) => {
      if (command === 'install_kind') return 'deb';
      return null;
    });

    await installUpdate('9.9.9');
    expect(invoke).toHaveBeenCalledWith(
      'install_deb_update',
      expect.objectContaining({ proxy: PROXY }),
    );
  });

  it('checks Android updates from latest.json and hands installation to the native command', async () => {
    localStorage.setItem('hamesh.network.proxy', PROXY);
    const body = Array.from(
      new TextEncoder().encode(JSON.stringify({ version: '9.9.9', notes: 'notes' })),
    );
    invoke.mockImplementation(async (command: string) => {
      if (command === 'install_kind') return 'android';
      if (command === 'http_request') return { status: 200, body };
      if (command === 'android_update_install') return { ok: true, code: null };
      return null;
    });

    await expect(checkForUpdate()).resolves.toEqual({
      status: 'available',
      version: '9.9.9',
      notes: 'notes',
    });
    await expect(installUpdate('9.9.9')).resolves.toBe('prompt');
    expect(invoke).toHaveBeenCalledWith(
      'android_update_install',
      expect.objectContaining({ version: '9.9.9', proxy: PROXY }),
    );
  });

  it('surfaces native Android installer error codes', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'install_kind') return 'android';
      if (command === 'android_update_install') return { ok: false, code: 'permission_required' };
      return null;
    });

    await expect(installUpdate('9.9.9')).rejects.toMatchObject({
      name: 'UpdateError',
      code: 'permission_required',
    });
    await expect(installUpdate('9.9.9')).rejects.toBeInstanceOf(UpdateError);
  });
});
