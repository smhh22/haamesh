// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildPairingLink,
  createLibraryKeyBundle,
  decryptObjectBytes,
  derivePairingKey,
  encryptObjectBytes,
  generatePairingKeyPair,
  HSE1_CHUNK_BYTES,
  HSE1_HEADER_BYTES,
  LIBRARY_KEY_BYTES,
  LibraryCryptoError,
  normalizeServerUrl,
  PairingCryptoError,
  PairingLinkError,
  pairingSas,
  parseLibraryKeyBundle,
  parsePairingLink,
  recoverLibraryKey,
  rewrapLibraryKey,
  ServerUrlError,
  unlockLibraryKey,
  unwrapLibraryKeyFromPairing,
  wrapLibraryKeyForPairing,
} from '../index';

const fixedKey = (fill: number): Uint8Array => {
  const key = new Uint8Array(32);
  for (let index = 0; index < key.length; index += 1) key[index] = (fill + index) & 0xff;
  return key;
};

const pattern = (length: number, seed = 7): Uint8Array => {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index * 31 + seed) & 0xff;
  }
  return out;
};

const bytesEqual = (first: Uint8Array, second: Uint8Array): boolean => {
  if (first.byteLength !== second.byteLength) return false;
  for (let index = 0; index < first.byteLength; index += 1) {
    if (first[index] !== second[index]) return false;
  }
  return true;
};

describe('HSE1 object encryption', () => {
  const key = fixedKey(1);

  it('round-trips empty, small, boundary, and multi-frame objects', async () => {
    for (const length of [
      0,
      1,
      100,
      HSE1_CHUNK_BYTES - 1,
      HSE1_CHUNK_BYTES,
      HSE1_CHUNK_BYTES + 1,
      2 * HSE1_CHUNK_BYTES + 123,
    ]) {
      const plaintext = pattern(length);
      const ciphertext = await encryptObjectBytes(key, plaintext);
      expect(ciphertext[0]).toBe(0x48);
      expect(ciphertext[1]).toBe(0x53);
      expect(ciphertext[2]).toBe(0x45);
      expect(ciphertext[3]).toBe(0x31);
      expect(ciphertext.byteLength).toBeGreaterThanOrEqual(HSE1_HEADER_BYTES + 5 + 16);
      const decrypted = await decryptObjectBytes(key, ciphertext);
      expect(bytesEqual(decrypted, plaintext)).toBe(true);
    }
  });

  it('lays out one small object as header + one final frame', async () => {
    const plaintext = pattern(100);
    const ciphertext = await encryptObjectBytes(key, plaintext);
    expect(ciphertext.byteLength).toBe(HSE1_HEADER_BYTES + 5 + 100 + 16);
    const view = new DataView(ciphertext.buffer, ciphertext.byteOffset);
    expect(view.getUint32(HSE1_HEADER_BYTES, false)).toBe(100);
    expect(ciphertext[HSE1_HEADER_BYTES + 4]).toBe(1);
  });

  it('uses fresh randomness so identical plaintext encrypts differently', async () => {
    const plaintext = pattern(64);
    const first = await encryptObjectBytes(key, plaintext);
    const second = await encryptObjectBytes(key, plaintext);
    expect(bytesEqual(first, second)).toBe(false);
    expect(bytesEqual(first.subarray(4, 28), second.subarray(4, 28))).toBe(false);
  });

  it('rejects the wrong key and any tampering', async () => {
    const plaintext = pattern(1000);
    const ciphertext = await encryptObjectBytes(key, plaintext);

    const wrongKey = fixedKey(99);
    await expect(decryptObjectBytes(wrongKey, ciphertext)).rejects.toThrow();

    // Flip one ciphertext byte.
    const flipped = ciphertext.slice();
    flipped[HSE1_HEADER_BYTES + 5 + 10] = (flipped[HSE1_HEADER_BYTES + 5 + 10] ?? 0) ^ 0x01;
    await expect(decryptObjectBytes(key, flipped)).rejects.toThrow();

    // Flip the header salt.
    const badSalt = ciphertext.slice();
    badSalt[8] = (badSalt[8] ?? 0) ^ 0x01;
    await expect(decryptObjectBytes(key, badSalt)).rejects.toThrow();

    // Truncation is detected.
    await expect(
      decryptObjectBytes(key, ciphertext.slice(0, ciphertext.byteLength - 1)),
    ).rejects.toThrow();
    await expect(decryptObjectBytes(key, ciphertext.slice(0, HSE1_HEADER_BYTES))).rejects.toThrow();

    // Appending a byte after the final frame is rejected.
    const appended = new Uint8Array(ciphertext.byteLength + 1);
    appended.set(ciphertext);
    await expect(decryptObjectBytes(key, appended)).rejects.toThrow();

    // A corrupted magic is rejected.
    const badMagic = ciphertext.slice();
    badMagic[0] = 0x58;
    await expect(decryptObjectBytes(key, badMagic)).rejects.toThrow();

    // A forged frame length larger than the chunk cap is rejected before decrypt.
    const bigLength = ciphertext.slice();
    new DataView(bigLength.buffer, bigLength.byteOffset).setUint32(
      HSE1_HEADER_BYTES,
      HSE1_CHUNK_BYTES + 1,
      false,
    );
    await expect(decryptObjectBytes(key, bigLength)).rejects.toThrow(/too large/);

    // A non-final frame followed by nothing is detected.
    const nonFinal = ciphertext.slice();
    nonFinal[HSE1_HEADER_BYTES + 4] = 0;
    await expect(decryptObjectBytes(key, nonFinal)).rejects.toThrow();

    // Rejecting a missing final flag's frame sequence: build two objects where
    // the first frame claims another frame follows.
    const multi = await encryptObjectBytes(key, pattern(HSE1_CHUNK_BYTES + 10));
    const firstFrameLength = HSE1_HEADER_BYTES + 5 + HSE1_CHUNK_BYTES + 16;
    const cutAtFirstFrame = multi.slice(0, firstFrameLength);
    await expect(decryptObjectBytes(key, cutAtFirstFrame)).rejects.toThrow();
  });

  it('rejects invalid key lengths', async () => {
    await expect(encryptObjectBytes(new Uint8Array(31), new Uint8Array(1))).rejects.toThrow();
    await expect(decryptObjectBytes(new Uint8Array(16), new Uint8Array(64))).rejects.toThrow();
  });
});

describe('library key bundle', () => {
  it('creates, unlocks, recovers, and rewraps the same library key', async () => {
    const created = await createLibraryKeyBundle('correct horse battery staple');
    expect(created.key.byteLength).toBe(LIBRARY_KEY_BYTES);
    expect(created.recoveryKey.startsWith('HRK1-')).toBe(true);
    const parsed = parseLibraryKeyBundle(created.bundle);
    expect(parsed.v).toBe(1);
    expect(parsed.kdf.alg).toBe('argon2id');
    expect(parsed.kdf.m).toBe(65536);
    expect(parsed.kdf.t).toBe(3);
    expect(parsed.kdf.p).toBe(1);
    expect(parsed.wrap.alg).toBe('aes-256-gcm');
    expect(parsed.recovery?.kdf).toBe('hkdf-sha256');

    const unlocked = await unlockLibraryKey(created.bundle, 'correct horse battery staple');
    expect(bytesEqual(unlocked, created.key)).toBe(true);

    const recovered = await recoverLibraryKey(created.bundle, created.recoveryKey);
    expect(bytesEqual(recovered, created.key)).toBe(true);

    const rewrapped = await rewrapLibraryKey(created.bundle, created.key, 'a different passphrase');
    expect(rewrapped.kdf.salt).not.toBe(created.bundle.kdf.salt);
    expect(rewrapped.wrap.ct).not.toBe(created.bundle.wrap.ct);
    expect(rewrapped.recovery).toEqual(created.bundle.recovery);
    const afterRewrap = await unlockLibraryKey(rewrapped, 'a different passphrase');
    expect(bytesEqual(afterRewrap, created.key)).toBe(true);
    await expect(unlockLibraryKey(rewrapped, 'correct horse battery staple')).rejects.toMatchObject(
      {
        name: 'LibraryCryptoError',
        code: 'WRONG_PASSPHRASE',
      },
    );
    // The recovery key still works after a passphrase change.
    const recoveredAfter = await recoverLibraryKey(rewrapped, created.recoveryKey);
    expect(bytesEqual(recoveredAfter, created.key)).toBe(true);
  });

  it('reports wrong passphrases and recovery keys with distinct codes', async () => {
    const created = await createLibraryKeyBundle('passphrase-one');
    await expect(unlockLibraryKey(created.bundle, 'passphrase-two')).rejects.toMatchObject({
      code: 'WRONG_PASSPHRASE',
    });
    await expect(
      recoverLibraryKey(created.bundle, `${'HRK1-'}${'A'.repeat(43)}`),
    ).rejects.toMatchObject({
      code: 'WRONG_RECOVERY_KEY',
    });
    await expect(recoverLibraryKey(created.bundle, 'not-a-recovery-key')).rejects.toMatchObject({
      code: 'INVALID_RECOVERY_KEY',
    });
    await expect(recoverLibraryKey(created.bundle, 'HRK1-abc')).rejects.toMatchObject({
      code: 'INVALID_RECOVERY_KEY',
    });
  });

  it('validates untrusted bundles and bounds Argon2 parameters', () => {
    const b64Of = (length: number): string => {
      let binary = '';
      for (let index = 0; index < length; index += 1) binary += '\0';
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const salt = b64Of(16);
    const nonce = b64Of(12);
    const ct = b64Of(48);
    const base = {
      v: 1,
      kdf: { alg: 'argon2id', m: 65536, t: 3, p: 1, salt },
      wrap: { alg: 'aes-256-gcm', nonce, ct },
    };
    expect(() => parseLibraryKeyBundle(base)).not.toThrow();
    expect(() => parseLibraryKeyBundle(null)).toThrow(LibraryCryptoError);
    expect(() => parseLibraryKeyBundle({ ...base, v: 2 })).toThrow(/v/);
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, alg: 'pbkdf2' } })).toThrow(
      /kdf\.alg/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, m: 1_048_577 } })).toThrow(
      /parameters/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, t: 17 } })).toThrow(
      /parameters/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, p: 9 } })).toThrow(
      /parameters/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, p: 0 } })).toThrow(
      /parameters/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, m: 7 } })).toThrow(
      /parameters/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, kdf: { ...base.kdf, salt: 'AAAA' } })).toThrow(
      /kdf\.salt/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, wrap: { ...base.wrap, ct: 'AAAA' } })).toThrow(
      /wrap\.ct/,
    );
    expect(() => parseLibraryKeyBundle({ ...base, wrap: { ...base.wrap, alg: 'chacha' } })).toThrow(
      /wrap\.alg/,
    );
    expect(() =>
      parseLibraryKeyBundle({
        ...base,
        recovery: { alg: 'aes-256-gcm', kdf: 'hkdf-sha256', salt, nonce, ct: 'AAAA' },
      }),
    ).toThrow(/recovery\.ct/);
  });
});

describe('device pairing crypto', () => {
  it('derives the same key transfer on both devices with a matching SAS', async () => {
    const initiator = await generatePairingKeyPair();
    const joiner = await generatePairingKeyPair();
    const sessionId = 'session-1234567';
    const aPub = initiator.publicKey;
    const bPub = joiner.publicKey;
    expect(aPub).not.toBe(bPub);

    const initiatorKey = await derivePairingKey(initiator.privateKey, bPub, sessionId, aPub, bPub);
    const joinerKey = await derivePairingKey(joiner.privateKey, aPub, sessionId, aPub, bPub);

    const sasA = await pairingSas(sessionId, aPub, bPub);
    const sasB = await pairingSas(sessionId, aPub, bPub);
    expect(sasA).toBe(sasB);
    expect(sasA).toMatch(/^\d{6}$/);

    const libraryKey = fixedKey(5);
    const wrapped = await wrapLibraryKeyForPairing(libraryKey, initiatorKey, sessionId, aPub, bPub);
    expect(wrapped.nonce.length).toBeGreaterThan(0);
    const recovered = await unwrapLibraryKeyFromPairing(
      wrapped.encryptedKey,
      wrapped.nonce,
      joinerKey,
      sessionId,
      aPub,
      bPub,
    );
    expect(bytesEqual(recovered, libraryKey)).toBe(true);

    // A wrong session or swapped public keys fails the AAD check.
    await expect(
      unwrapLibraryKeyFromPairing(
        wrapped.encryptedKey,
        wrapped.nonce,
        joinerKey,
        `${sessionId}-other`,
        aPub,
        bPub,
      ),
    ).rejects.toMatchObject({ code: 'KEY_TRANSFER_FAILED' });
    await expect(
      unwrapLibraryKeyFromPairing(
        wrapped.encryptedKey,
        wrapped.nonce,
        joinerKey,
        sessionId,
        bPub,
        aPub,
      ),
    ).rejects.toMatchObject({ code: 'KEY_TRANSFER_FAILED' });

    const tampered = wrapped.encryptedKey.startsWith('A')
      ? `B${wrapped.encryptedKey.slice(1)}`
      : `A${wrapped.encryptedKey.slice(1)}`;
    await expect(
      unwrapLibraryKeyFromPairing(tampered, wrapped.nonce, joinerKey, sessionId, aPub, bPub),
    ).rejects.toMatchObject({ code: 'KEY_TRANSFER_FAILED' });
    await expect(
      unwrapLibraryKeyFromPairing('AAAA', wrapped.nonce, joinerKey, sessionId, aPub, bPub),
    ).rejects.toMatchObject({ code: 'INVALID_KEY_DATA' });

    // The SAS changes with the session or keys.
    const otherSas = await pairingSas(`${sessionId}-other`, aPub, bPub);
    expect(otherSas).not.toBe(sasA);
  });

  it('rejects malformed pairing public keys', async () => {
    const valid = await generatePairingKeyPair();
    await expect(pairingSas('session-1234567', 'AAAA', valid.publicKey)).rejects.toBeInstanceOf(
      PairingCryptoError,
    );
    const wrongPrefix = btoa(String.fromCharCode(...new Uint8Array(65).fill(2)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    await expect(pairingSas('session-1234567', wrongPrefix, valid.publicKey)).rejects.toMatchObject(
      { code: 'INVALID_PUBLIC_KEY' },
    );
  });

  it('builds and parses pairing links with strict server validation', () => {
    const link = buildPairingLink(
      'https://sync.example.com/hamesh/',
      'abcdefgh12345678',
      'a'.repeat(43),
    );
    expect(link.startsWith('hamesh://pair?')).toBe(true);
    const parsed = parsePairingLink(link);
    expect(parsed).toEqual({
      serverUrl: 'https://sync.example.com/hamesh',
      id: 'abcdefgh12345678',
      code: 'a'.repeat(43),
    });
    expect(
      parsePairingLink(
        buildPairingLink('http://127.0.0.1:8787', 'abcdefgh12345678', 'b'.repeat(43)),
      ).serverUrl,
    ).toBe('http://127.0.0.1:8787');
    expect(() => parsePairingLink('https://example.com')).toThrow(PairingLinkError);
    expect(() => parsePairingLink('hamesh://join?id=x')).toThrow(PairingLinkError);
    expect(() =>
      parsePairingLink('hamesh://pair?server=https%3A%2F%2Fsync.example.com&id=short&code=x'),
    ).toThrow(PairingLinkError);
    expect(() =>
      buildPairingLink('http://sync.example.com', 'abcdefgh12345678', 'a'.repeat(43)),
    ).toThrow(ServerUrlError);
  });
});

describe('server URL validation', () => {
  it('normalizes https URLs and loopback http, and rejects unsafe shapes', () => {
    expect(normalizeServerUrl(' https://sync.example.com/ ')).toBe('https://sync.example.com');
    expect(normalizeServerUrl('https://sync.example.com/hamesh/')).toBe(
      'https://sync.example.com/hamesh',
    );
    expect(normalizeServerUrl('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(normalizeServerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeServerUrl('http://[::1]:8787')).toBe('http://[::1]:8787');

    const codeOf = (call: () => string): string | undefined => {
      try {
        call();
      } catch (error) {
        return error instanceof ServerUrlError ? error.code : undefined;
      }
      return undefined;
    };
    expect(codeOf(() => normalizeServerUrl(''))).toBe('INVALID_URL');
    expect(codeOf(() => normalizeServerUrl('ftp://sync.example.com'))).toBe('UNSUPPORTED_SCHEME');
    expect(codeOf(() => normalizeServerUrl('http://sync.example.com'))).toBe('INSECURE_URL');
    expect(codeOf(() => normalizeServerUrl('https://user:pass@sync.example.com'))).toBe(
      'CREDENTIALS_NOT_ALLOWED',
    );
    expect(codeOf(() => normalizeServerUrl('https://sync.example.com?token=1'))).toBe(
      'QUERY_NOT_ALLOWED',
    );
    expect(codeOf(() => normalizeServerUrl('https://sync.example.com#x'))).toBe(
      'QUERY_NOT_ALLOWED',
    );
  });
});
