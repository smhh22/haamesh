import { describe, expect, it } from 'vitest';
import {
  decodeLibraryKey,
  encodeLibraryKey,
  isProviderConfigured,
  newProvider,
  SYNCTHING_PRESET,
  WEBDAV_PRESETS,
} from './syncService';

describe('isProviderConfigured', () => {
  it('requires the minimum details for each provider kind', () => {
    const webdav = newProvider('webdav');
    expect(isProviderConfigured(webdav)).toBe(false);
    expect(isProviderConfigured({ ...webdav, baseUrl: 'https://dav.example.com' })).toBe(true);

    const local = newProvider('local-folder');
    expect(isProviderConfigured(local)).toBe(false);
    expect(isProviderConfigured({ ...local, localFolder: '/tmp/hamesh-sync' })).toBe(true);

    const dropbox = newProvider('dropbox');
    expect(isProviderConfigured(dropbox)).toBe(false);
    expect(
      isProviderConfigured({
        ...dropbox,
        appKey: 'key',
        hasAppSecret: true,
        hasRefreshToken: true,
      }),
    ).toBe(true);
    expect(isProviderConfigured({ ...dropbox, appKey: 'key', hasAppSecret: true })).toBe(false);

    const sftp = newProvider('sftp');
    expect(isProviderConfigured(sftp)).toBe(false);
    expect(
      isProviderConfigured({ ...sftp, baseUrl: 'host', username: 'u', hasPassword: true }),
    ).toBe(true);
    expect(isProviderConfigured({ ...sftp, baseUrl: 'host', username: 'u' })).toBe(false);
    // A picked key file also satisfies the credential requirement (Android).
    expect(
      isProviderConfigured({
        ...sftp,
        baseUrl: 'host',
        username: 'u',
        sftpKeyData: '-----BEGIN OPENSSH PRIVATE KEY-----',
      }),
    ).toBe(true);
    expect(
      isProviderConfigured({ ...sftp, baseUrl: 'host', username: 'u', hasSftpKeyData: true }),
    ).toBe(true);

    const s3 = newProvider('s3');
    expect(isProviderConfigured(s3)).toBe(false);
    expect(isProviderConfigured({ ...s3, endpoint: 'https://s3.example.com', bucket: 'b' })).toBe(
      false,
    );
    expect(
      isProviderConfigured({
        ...s3,
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        accessKeyId: 'AKID',
      }),
    ).toBe(false);
    expect(
      isProviderConfigured({
        ...s3,
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        accessKeyId: 'AKID',
        hasSecretKey: true,
      }),
    ).toBe(true);
    expect(
      isProviderConfigured({
        ...s3,
        endpoint: 'https://s3.example.com',
        bucket: 'b',
        accessKeyId: 'AKID',
        secretAccessKey: 'secret',
      }),
    ).toBe(true);

    const server = newProvider('hamesh-server');
    expect(server.deviceName).toBe('');
    expect(server.hasToken).toBe(false);
    expect(server.hasLibraryKey).toBe(false);
    expect(isProviderConfigured(server)).toBe(false);
    expect(isProviderConfigured({ ...server, baseUrl: 'https://sync.example.com' })).toBe(false);
    expect(
      isProviderConfigured({
        ...server,
        baseUrl: 'https://sync.example.com',
        hasToken: true,
      }),
    ).toBe(false);
    expect(
      isProviderConfigured({
        ...server,
        baseUrl: 'https://sync.example.com',
        hasToken: true,
        hasLibraryKey: true,
      }),
    ).toBe(true);
    expect(
      isProviderConfigured({
        ...server,
        baseUrl: 'https://sync.example.com',
        token: 'runtime-token',
        libraryKey: 'runtime-key',
      }),
    ).toBe(true);
  });
});

describe('library key encoding for keychain storage', () => {
  it('round-trips a 32-byte key as base64url', () => {
    const key = new Uint8Array(32);
    for (let index = 0; index < key.length; index += 1) key[index] = (index * 7 + 3) & 0xff;
    const encoded = encodeLibraryKey(key);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Array.from(decodeLibraryKey(encoded))).toEqual(Array.from(key));
  });

  it('rejects malformed or wrong-length keys', () => {
    expect(() => decodeLibraryKey('')).toThrow();
    expect(() => decodeLibraryKey('not base64!')).toThrow();
    expect(() => decodeLibraryKey(encodeLibraryKey(new Uint8Array(16)))).toThrow();
    expect(() => decodeLibraryKey(encodeLibraryKey(new Uint8Array(33)))).toThrow();
  });
});

describe('provider presets', () => {
  it('applies overrides for the Syncthing preset', () => {
    const provider = newProvider('local-folder', { preset: SYNCTHING_PRESET });
    expect(provider.kind).toBe('local-folder');
    expect(provider.preset).toBe('syncthing');
  });

  it('carries a URL pattern for every WebDAV preset', () => {
    expect(WEBDAV_PRESETS.length).toBeGreaterThan(0);
    for (const preset of WEBDAV_PRESETS) {
      expect(preset.baseUrl.startsWith('https://')).toBe(true);
    }
  });
});
