/**
 * HSE1 object encryption (ADR-0031): every object body written to the
 * hamesh-server provider is encrypted client-side with a library key.
 *
 * Header (28 bytes): magic "HSE1" | salt (16) | nonce prefix (8).
 * Per-object key = HKDF-SHA256(libraryKey, salt, info "hamesh:object:v1").
 * Body: frames of [u32be plaintext length][u8 final flag][AES-256-GCM ct+tag],
 * chunk plaintext <= 1 MiB, nonce = prefix(8) || counter(4 BE),
 * AAD = header || counter(4 BE) || final flag. A zero-length object is one
 * empty final frame.
 */
import { type Bytes, concatBytes, randomBytes, toBytes, utf8Encode } from './bytes';

const MAGIC = new Uint8Array([0x48, 0x53, 0x45, 0x31]); // HSE1
export const HSE1_HEADER_BYTES = 28;
export const HSE1_CHUNK_BYTES = 1_048_576;
const FRAME_HEADER_BYTES = 5;
const TAG_BYTES = 16;
const MAX_FRAMES = 1_000_000;

const subtle = (): SubtleCrypto => {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new Error('WebCrypto is unavailable');
  return value;
};

const deriveObjectKey = async (libraryKey: Uint8Array, salt: Uint8Array): Promise<CryptoKey> => {
  const base = await subtle().importKey('raw', toBytes(libraryKey), 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toBytes(salt),
      info: utf8Encode('hamesh:object:v1'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

const buildNonce = (prefix: Uint8Array, counter: number): Bytes => {
  const nonce = new Uint8Array(12);
  nonce.set(prefix, 0);
  new DataView(nonce.buffer).setUint32(8, counter, false);
  return nonce;
};

const buildAad = (header: Uint8Array, counter: number, final: boolean): Bytes => {
  const aad = new Uint8Array(HSE1_HEADER_BYTES + 5);
  aad.set(header, 0);
  new DataView(aad.buffer).setUint32(HSE1_HEADER_BYTES, counter, false);
  aad[HSE1_HEADER_BYTES + 4] = final ? 1 : 0;
  return aad;
};

export const encryptObjectBytes = async (
  libraryKey: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> => {
  if (libraryKey.byteLength !== 32) throw new Error('library key must be 32 bytes');
  const data = toBytes(plaintext);
  const salt = randomBytes(16);
  const prefix = randomBytes(8);
  const header = new Uint8Array(HSE1_HEADER_BYTES);
  header.set(MAGIC, 0);
  header.set(salt, 4);
  header.set(prefix, 20);
  const key = await deriveObjectKey(libraryKey, salt);
  const parts: Uint8Array[] = [header];
  let offset = 0;
  let counter = 0;
  do {
    const end = Math.min(offset + HSE1_CHUNK_BYTES, data.byteLength);
    const final = end === data.byteLength;
    const chunk = toBytes(data.subarray(offset, end));
    const frameHeader = new Uint8Array(FRAME_HEADER_BYTES);
    new DataView(frameHeader.buffer).setUint32(0, chunk.byteLength, false);
    frameHeader[4] = final ? 1 : 0;
    const ciphertext = await subtle().encrypt(
      {
        name: 'AES-GCM',
        iv: buildNonce(prefix, counter),
        additionalData: buildAad(header, counter, final),
      },
      key,
      chunk,
    );
    parts.push(frameHeader, new Uint8Array(ciphertext));
    offset = end;
    counter += 1;
  } while (offset < data.byteLength);
  return concatBytes(...parts);
};

export const decryptObjectBytes = async (
  libraryKey: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> => {
  if (libraryKey.byteLength !== 32) throw new Error('library key must be 32 bytes');
  const data = toBytes(ciphertext);
  if (data.byteLength < HSE1_HEADER_BYTES + FRAME_HEADER_BYTES + TAG_BYTES) {
    throw new Error('encrypted object is truncated');
  }
  for (let index = 0; index < MAGIC.byteLength; index += 1) {
    if (data[index] !== MAGIC[index]) {
      throw new Error('unsupported encrypted object format');
    }
  }
  const header = data.subarray(0, HSE1_HEADER_BYTES);
  const salt = data.subarray(4, 20);
  const prefix = data.subarray(20, 28);
  const key = await deriveObjectKey(libraryKey, salt);
  const parts: Uint8Array[] = [];
  let offset = HSE1_HEADER_BYTES;
  let counter = 0;
  for (;;) {
    if (counter > MAX_FRAMES) throw new Error('encrypted object has too many frames');
    if (offset + FRAME_HEADER_BYTES > data.byteLength) {
      throw new Error('encrypted object is truncated');
    }
    const frameHeader = data.subarray(offset, offset + FRAME_HEADER_BYTES);
    const view = new DataView(frameHeader.buffer, frameHeader.byteOffset, FRAME_HEADER_BYTES);
    const length = view.getUint32(0, false);
    const finalFlag = frameHeader[4];
    if (finalFlag !== 0 && finalFlag !== 1) {
      throw new Error('encrypted object frame is malformed');
    }
    if (length > HSE1_CHUNK_BYTES) {
      throw new Error('encrypted object chunk is too large');
    }
    const chunkStart = offset + FRAME_HEADER_BYTES;
    const chunkEnd = chunkStart + length + TAG_BYTES;
    if (chunkEnd > data.byteLength) {
      throw new Error('encrypted object is truncated');
    }
    const final = finalFlag === 1;
    let plaintext: Uint8Array;
    try {
      const decrypted = await subtle().decrypt(
        {
          name: 'AES-GCM',
          iv: buildNonce(prefix, counter),
          additionalData: buildAad(header, counter, final),
        },
        key,
        data.subarray(chunkStart, chunkEnd),
      );
      plaintext = new Uint8Array(decrypted);
    } catch {
      throw new Error('encrypted object failed authentication');
    }
    if (plaintext.byteLength !== length) {
      throw new Error('encrypted object frame length mismatch');
    }
    parts.push(plaintext);
    offset = chunkEnd;
    counter += 1;
    if (final) {
      if (offset !== data.byteLength) {
        throw new Error('encrypted object has trailing data');
      }
      break;
    }
  }
  return concatBytes(...parts);
};
