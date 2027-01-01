import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./dataStore', () => ({ isTauriRuntime: () => true }));

import { mediaUrlFor, servedContainer } from './mediaServer';

const BASE = 'http://127.0.0.1:43123/media/0123456789abcdef0123456789abcdef/';

describe('mediaUrlFor', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(BASE);
  });

  it('names the stored blob by its hash under the server base', async () => {
    const sha = 'a'.repeat(64);
    const url = await mediaUrlFor(new File([], 'course.mp4'), sha, 'mp4');
    expect(invoke).toHaveBeenCalledWith('media_server_start');
    // The server resolves books/<sha256>.video itself; the suffix only picks
    // the MIME type.
    expect(url).toBe(`${BASE}${sha}.mp4`);
  });

  it('keeps a served container and maps an unidentified one to mp4', () => {
    expect(servedContainer('mkv')).toBe('mkv');
    expect(servedContainer('webm')).toBe('webm');
    expect(servedContainer('video')).toBe('mp4');
    expect(servedContainer('')).toBe('mp4');
    expect(servedContainer('../../etc/passwd')).toBe('mp4');
  });
});
