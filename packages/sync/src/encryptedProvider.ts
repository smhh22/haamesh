/**
 * E2E wrapper for the hamesh-server provider: every object body is sealed
 * with HSE1 before it reaches the inner provider and opened on the way out.
 * Plaintext never leaves this boundary; the inner provider only sees
 * ciphertext objects and ciphertext ETags.
 */
import { decryptObjectBytes, encryptObjectBytes } from './crypto/hse1';
import type { ProviderCapabilities, StorageProvider } from './provider';
import { ProviderError } from './provider';

const exactBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
};

export const createEncryptedProvider = (
  inner: StorageProvider,
  libraryKey: Uint8Array,
): StorageProvider => {
  if (libraryKey.byteLength !== 32) throw new Error('library key must be 32 bytes');

  const encrypt = async (plaintext: Uint8Array): Promise<ArrayBuffer> =>
    exactBuffer(await encryptObjectBytes(libraryKey, plaintext));

  const decrypt = async (ciphertext: ArrayBuffer): Promise<Uint8Array> => {
    try {
      return await decryptObjectBytes(libraryKey, new Uint8Array(ciphertext));
    } catch (cause) {
      throw new ProviderError(
        `encrypted object is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`,
        'CORRUPT',
      );
    }
  };

  const conditional = (
    path: string,
    body: ArrayBuffer,
    etag: string | null,
  ): Promise<'ok' | 'conflict'> => {
    if (!inner.writeBinaryConditional) {
      throw new ProviderError(
        'the underlying provider does not support conditional binary writes',
        'UNKNOWN',
      );
    }
    return inner.writeBinaryConditional(path, body, etag);
  };

  const capabilities: ProviderCapabilities = { ...inner.capabilities, streaming: false };

  return {
    id: inner.id,
    capabilities,

    async readText(path) {
      const data = await inner.readBinary(path);
      if (data === null) return null;
      const plaintext = await decrypt(data);
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
      } catch {
        throw new ProviderError('decrypted object is not valid UTF-8', 'CORRUPT');
      }
    },

    async readBinary(path) {
      const data = await inner.readBinary(path);
      if (data === null) return null;
      return exactBuffer(await decrypt(data));
    },

    async head(path) {
      return inner.head(path);
    },

    async list(path) {
      return inner.list(path);
    },

    async writeText(path, body) {
      const plaintext = new TextEncoder().encode(body);
      await inner.writeBinary(path, await encrypt(plaintext));
    },

    async writeTextConditional(path, body, etag) {
      const plaintext = new TextEncoder().encode(body);
      return conditional(path, await encrypt(plaintext), etag);
    },

    async writeBinary(path, body) {
      const plaintext = new Uint8Array(body);
      await inner.writeBinary(path, await encrypt(plaintext));
    },

    async writeBinaryConditional(path, body, etag) {
      const plaintext = new Uint8Array(body);
      return conditional(path, await encrypt(plaintext), etag);
    },

    async ensureDir(paths) {
      await inner.ensureDir(paths);
    },

    async deleteFile(path) {
      await inner.deleteFile(path);
    },

    async deleteDir(path) {
      await inner.deleteDir(path);
    },
  };
};
