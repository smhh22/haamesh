/**
 * Library key bundle (ADR-0031): a random 32-byte library key is wrapped by a
 * passphrase-derived Argon2id KEK and by a one-time recovery key. The bundle
 * is stored on the server as opaque JSON; only clients can unwrap it.
 */
import { type Bytes, b64urlDecode, b64urlEncode, randomBytes, toBytes, utf8Encode } from './bytes';

export const LIBRARY_KEY_BYTES = 32;
export const DEFAULT_LIBRARY_KDF = { m: 65536, t: 3, p: 1 } as const;
const MAX_KDF_M = 1_048_576;
const MAX_KDF_T = 16;
const MAX_KDF_P = 8;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const WRAP_CT_BYTES = 48;
const RECOVERY_KEY_PREFIX = 'HRK1-';
const KEY_AAD = utf8Encode('hamesh:library-key:v1');
const RECOVERY_AAD = utf8Encode('hamesh:library-recovery:v1');
const RECOVERY_INFO = utf8Encode('hamesh:library-recovery:v1');

export interface Argon2idKdf {
  alg: 'argon2id';
  m: number;
  t: number;
  p: number;
  salt: string;
}

export interface AesGcmWrap {
  alg: 'aes-256-gcm';
  nonce: string;
  ct: string;
}

export interface RecoveryWrap {
  alg: 'aes-256-gcm';
  kdf: 'hkdf-sha256';
  salt: string;
  nonce: string;
  ct: string;
}

export interface LibraryKeyBundle {
  v: 1;
  kdf: Argon2idKdf;
  wrap: AesGcmWrap;
  recovery?: RecoveryWrap;
}

export type LibraryCryptoErrorCode =
  | 'WRONG_PASSPHRASE'
  | 'WRONG_RECOVERY_KEY'
  | 'INVALID_RECOVERY_KEY'
  | 'INVALID_KEY_BUNDLE';

export class LibraryCryptoError extends Error {
  readonly code: LibraryCryptoErrorCode;

  constructor(code: LibraryCryptoErrorCode, message: string) {
    super(message);
    this.name = 'LibraryCryptoError';
    this.code = code;
  }
}

const subtle = (): SubtleCrypto => {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new Error('WebCrypto is unavailable');
  return value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const invalidBundle = (field: string): LibraryCryptoError =>
  new LibraryCryptoError('INVALID_KEY_BUNDLE', `invalid library key bundle: ${field}`);

const decodeField = (value: unknown, field: string): Uint8Array => {
  if (typeof value !== 'string') throw invalidBundle(field);
  try {
    return b64urlDecode(value);
  } catch {
    throw invalidBundle(field);
  }
};

const decodeSized = (value: unknown, length: number, field: string): Uint8Array => {
  const bytes = decodeField(value, field);
  if (bytes.byteLength !== length) throw invalidBundle(field);
  return bytes;
};

const parseKdf = (value: unknown): Argon2idKdf => {
  if (!isRecord(value)) throw invalidBundle('kdf');
  if (value.alg !== 'argon2id') throw invalidBundle('kdf.alg');
  const { m, t, p } = value;
  if (
    typeof m !== 'number' ||
    typeof t !== 'number' ||
    typeof p !== 'number' ||
    !Number.isInteger(m) ||
    !Number.isInteger(t) ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > MAX_KDF_P ||
    t < 1 ||
    t > MAX_KDF_T ||
    m < 8 * p ||
    m > MAX_KDF_M
  ) {
    throw invalidBundle('kdf parameters');
  }
  const salt = decodeField(value.salt, 'kdf.salt');
  if (salt.byteLength !== SALT_BYTES) throw invalidBundle('kdf.salt');
  return {
    ...value,
    alg: 'argon2id',
    m,
    t,
    p,
    salt: value.salt as string,
  };
};

const parseWrap = (value: unknown, field: string): AesGcmWrap => {
  if (!isRecord(value)) throw invalidBundle(field);
  if (value.alg !== 'aes-256-gcm') throw invalidBundle(`${field}.alg`);
  decodeSized(value.nonce, NONCE_BYTES, `${field}.nonce`);
  decodeSized(value.ct, WRAP_CT_BYTES, `${field}.ct`);
  return {
    ...value,
    alg: 'aes-256-gcm',
    nonce: value.nonce as string,
    ct: value.ct as string,
  };
};

const parseRecovery = (value: unknown): RecoveryWrap => {
  if (!isRecord(value)) throw invalidBundle('recovery');
  if (value.alg !== 'aes-256-gcm') throw invalidBundle('recovery.alg');
  if (value.kdf !== 'hkdf-sha256') throw invalidBundle('recovery.kdf');
  decodeSized(value.salt, SALT_BYTES, 'recovery.salt');
  decodeSized(value.nonce, NONCE_BYTES, 'recovery.nonce');
  decodeSized(value.ct, WRAP_CT_BYTES, 'recovery.ct');
  return {
    ...value,
    alg: 'aes-256-gcm',
    kdf: 'hkdf-sha256',
    salt: value.salt as string,
    nonce: value.nonce as string,
    ct: value.ct as string,
  };
};

/** Validate an untrusted bundle (e.g. from the server) before use. */
export const parseLibraryKeyBundle = (value: unknown): LibraryKeyBundle => {
  if (!isRecord(value)) throw invalidBundle('object');
  if (value.v !== 1) throw invalidBundle('v');
  const kdf = parseKdf(value.kdf);
  const wrap = parseWrap(value.wrap, 'wrap');
  if (value.recovery === undefined) {
    return { ...value, v: 1, kdf, wrap };
  }
  return { ...value, v: 1, kdf, wrap, recovery: parseRecovery(value.recovery) };
};

const deriveKek = async (passphrase: string, kdf: Argon2idKdf): Promise<CryptoKey> => {
  // Load the WebAssembly module on demand so app startup does not pay for it.
  const { argon2id } = await import('hash-wasm');
  const salt = b64urlDecode(kdf.salt);
  const derived = await argon2id({
    password: utf8Encode(passphrase),
    salt,
    parallelism: kdf.p,
    iterations: kdf.t,
    memorySize: kdf.m,
    hashLength: LIBRARY_KEY_BYTES,
    outputType: 'binary',
  });
  return subtle().importKey('raw', toBytes(derived), { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
};

const deriveRecoveryKek = async (
  recoveryBytes: Uint8Array,
  salt: Uint8Array,
): Promise<CryptoKey> => {
  const base = await subtle().importKey('raw', toBytes(recoveryBytes), 'HKDF', false, [
    'deriveKey',
  ]);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: toBytes(salt), info: RECOVERY_INFO },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

const wrapKey = async (
  kek: CryptoKey,
  key: Uint8Array,
  aad: Bytes,
): Promise<{ nonce: string; ct: string }> => {
  const nonce = randomBytes(NONCE_BYTES);
  const ciphertext = await subtle().encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad },
    kek,
    toBytes(key),
  );
  return { nonce: b64urlEncode(nonce), ct: b64urlEncode(new Uint8Array(ciphertext)) };
};

const unwrapKey = async (
  kek: CryptoKey,
  nonceText: string,
  ctText: string,
  aad: Bytes,
): Promise<Uint8Array> => {
  const nonce = b64urlDecode(nonceText);
  const ct = b64urlDecode(ctText);
  const plaintext = await subtle().decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad },
    kek,
    ct,
  );
  return new Uint8Array(plaintext);
};

export interface CreatedLibraryKey {
  /** Random library key (DEK) to store in the device's secret store. */
  key: Uint8Array;
  /** One-time recovery key, shown to the user exactly once. */
  recoveryKey: string;
  /** Opaque bundle to upload as the account's library key. */
  bundle: LibraryKeyBundle;
}

export const createLibraryKeyBundle = async (passphrase: string): Promise<CreatedLibraryKey> => {
  const key = randomBytes(LIBRARY_KEY_BYTES);
  const kdf: Argon2idKdf = {
    alg: 'argon2id',
    ...DEFAULT_LIBRARY_KDF,
    salt: b64urlEncode(randomBytes(SALT_BYTES)),
  };
  const kek = await deriveKek(passphrase, kdf);
  const wrapped = await wrapKey(kek, key, KEY_AAD);
  const wrap: AesGcmWrap = {
    alg: 'aes-256-gcm',
    nonce: wrapped.nonce,
    ct: wrapped.ct,
  };

  const recoveryBytes = randomBytes(LIBRARY_KEY_BYTES);
  const recoveryKey = `${RECOVERY_KEY_PREFIX}${b64urlEncode(recoveryBytes)}`;
  const recoverySalt = randomBytes(SALT_BYTES);
  const recoveryKek = await deriveRecoveryKek(recoveryBytes, recoverySalt);
  const recoveryWrap = await wrapKey(recoveryKek, key, RECOVERY_AAD);
  const recovery: RecoveryWrap = {
    alg: 'aes-256-gcm',
    kdf: 'hkdf-sha256',
    salt: b64urlEncode(recoverySalt),
    nonce: recoveryWrap.nonce,
    ct: recoveryWrap.ct,
  };
  return {
    key,
    recoveryKey,
    bundle: { v: 1, kdf, wrap, recovery },
  };
};

/** Unwrap the library key with the passphrase. */
export const unlockLibraryKey = async (
  bundleValue: unknown,
  passphrase: string,
): Promise<Uint8Array> => {
  const bundle = parseLibraryKeyBundle(bundleValue);
  const kek = await deriveKek(passphrase, bundle.kdf);
  let key: Uint8Array;
  try {
    key = await unwrapKey(kek, bundle.wrap.nonce, bundle.wrap.ct, KEY_AAD);
  } catch {
    throw new LibraryCryptoError('WRONG_PASSPHRASE', 'incorrect library passphrase');
  }
  if (key.byteLength !== LIBRARY_KEY_BYTES) {
    throw invalidBundle('wrapped key length');
  }
  return key;
};

const parseRecoveryKey = (text: string): Uint8Array => {
  const trimmed = text.trim();
  if (!trimmed.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new LibraryCryptoError('INVALID_RECOVERY_KEY', 'invalid recovery key');
  }
  let bytes: Uint8Array;
  try {
    bytes = b64urlDecode(trimmed.slice(RECOVERY_KEY_PREFIX.length));
  } catch {
    throw new LibraryCryptoError('INVALID_RECOVERY_KEY', 'invalid recovery key');
  }
  if (bytes.byteLength !== LIBRARY_KEY_BYTES) {
    throw new LibraryCryptoError('INVALID_RECOVERY_KEY', 'invalid recovery key');
  }
  return bytes;
};

/** Unwrap the library key with the one-time recovery key. */
export const recoverLibraryKey = async (
  bundleValue: unknown,
  recoveryKey: string,
): Promise<Uint8Array> => {
  const recoveryBytes = parseRecoveryKey(recoveryKey);
  const bundle = parseLibraryKeyBundle(bundleValue);
  const recovery = bundle.recovery;
  if (!recovery) {
    throw new LibraryCryptoError('INVALID_KEY_BUNDLE', 'library key has no recovery wrap');
  }
  const recoveryKek = await deriveRecoveryKek(recoveryBytes, b64urlDecode(recovery.salt));
  let key: Uint8Array;
  try {
    key = await unwrapKey(recoveryKek, recovery.nonce, recovery.ct, RECOVERY_AAD);
  } catch {
    throw new LibraryCryptoError('WRONG_RECOVERY_KEY', 'incorrect recovery key');
  }
  if (key.byteLength !== LIBRARY_KEY_BYTES) {
    throw invalidBundle('recovery key length');
  }
  return key;
};

/**
 * Re-wrap the same library key under a new passphrase (fresh salt and nonce).
 * Object ciphertexts stay valid because the library key itself is unchanged;
 * the recovery wrap is carried over.
 */
export const rewrapLibraryKey = async (
  bundleValue: unknown,
  key: Uint8Array,
  newPassphrase: string,
): Promise<LibraryKeyBundle> => {
  if (key.byteLength !== LIBRARY_KEY_BYTES) throw new Error('library key must be 32 bytes');
  const bundle = parseLibraryKeyBundle(bundleValue);
  const kdf: Argon2idKdf = {
    alg: 'argon2id',
    ...DEFAULT_LIBRARY_KDF,
    salt: b64urlEncode(randomBytes(SALT_BYTES)),
  };
  const kek = await deriveKek(newPassphrase, kdf);
  const wrapped = await wrapKey(kek, key, KEY_AAD);
  const wrap: AesGcmWrap = {
    alg: 'aes-256-gcm',
    nonce: wrapped.nonce,
    ct: wrapped.ct,
  };
  const raw = bundleValue as Record<string, unknown>;
  return {
    ...raw,
    v: 1,
    kdf,
    wrap,
    ...(bundle.recovery ? { recovery: bundle.recovery } : {}),
  } as LibraryKeyBundle;
};
