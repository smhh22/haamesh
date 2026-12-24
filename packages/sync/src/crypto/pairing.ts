/**
 * Device pairing crypto (ADR-0031): ephemeral ECDH P-256 between the unlocked
 * device (initiator) and the new device (joiner), HKDF-SHA256 key derivation,
 * a 6-digit SAS for user verification, and AES-256-GCM wrapping of the
 * library key. The server only relays public keys and the wrapped key.
 *
 * AAD / info / SAS inputs use raw bytes:
 * - info = "hamesh:pair-v1" || A_pub || B_pub (65-byte uncompressed points)
 * - AAD  = "hamesh:pair-key-v1" || sessionId || A_pub || B_pub
 * - SAS  = SHA-256("hamesh:pair-sas-v1" || sessionId || A_pub || B_pub),
 *          first 4 bytes big-endian mod 1_000_000, zero-padded to 6 digits.
 */
import { normalizeServerUrl } from '../serverUrl';
import {
  type Bytes,
  b64urlDecode,
  b64urlEncode,
  concatBytes,
  randomBytes,
  toBytes,
  utf8Encode,
} from './bytes';

const PAIR_INFO_PREFIX = utf8Encode('hamesh:pair-v1');
const PAIR_KEY_AAD_PREFIX = utf8Encode('hamesh:pair-key-v1');
const PAIR_SAS_PREFIX = utf8Encode('hamesh:pair-sas-v1');
const PUBKEY_BYTES = 65;
const NONCE_BYTES = 12;
const WRAPPED_KEY_BYTES = 48;
const LIBRARY_KEY_BYTES = 32;

export type PairingLinkErrorCode = 'INVALID_LINK' | 'INVALID_PARAMETERS';

export class PairingLinkError extends Error {
  readonly code: PairingLinkErrorCode;

  constructor(code: PairingLinkErrorCode, message: string) {
    super(message);
    this.name = 'PairingLinkError';
    this.code = code;
  }
}

export type PairingCryptoErrorCode =
  | 'INVALID_PUBLIC_KEY'
  | 'INVALID_KEY_DATA'
  | 'KEY_TRANSFER_FAILED';

export class PairingCryptoError extends Error {
  readonly code: PairingCryptoErrorCode;

  constructor(code: PairingCryptoErrorCode, message: string) {
    super(message);
    this.name = 'PairingCryptoError';
    this.code = code;
  }
}

export interface PairingLink {
  serverUrl: string;
  id: string;
  code: string;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

export const buildPairingLink = (serverUrl: string, id: string, code: string): string => {
  const server = normalizeServerUrl(serverUrl);
  if (!SESSION_ID_PATTERN.test(id) || !PAIRING_CODE_PATTERN.test(code)) {
    throw new PairingLinkError('INVALID_PARAMETERS', 'invalid pairing session parameters');
  }
  const query = new URLSearchParams({ server, id, code }).toString();
  return `hamesh://pair?${query}`;
};

export const parsePairingLink = (raw: string): PairingLink => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PairingLinkError('INVALID_LINK', 'invalid pairing link');
  }
  if (url.protocol !== 'hamesh:' || url.hostname !== 'pair') {
    throw new PairingLinkError('INVALID_LINK', 'invalid pairing link');
  }
  if (url.username || url.password || url.port || (url.pathname !== '' && url.pathname !== '/')) {
    throw new PairingLinkError('INVALID_LINK', 'invalid pairing link');
  }
  const id = url.searchParams.get('id') ?? '';
  const code = url.searchParams.get('code') ?? '';
  if (!SESSION_ID_PATTERN.test(id) || !PAIRING_CODE_PATTERN.test(code)) {
    throw new PairingLinkError('INVALID_PARAMETERS', 'invalid pairing session parameters');
  }
  const serverUrl = normalizeServerUrl(url.searchParams.get('server') ?? '');
  return { serverUrl, id, code };
};

const subtle = (): SubtleCrypto => {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new Error('WebCrypto is unavailable');
  return value;
};

const decodePublicKey = (text: string): Uint8Array => {
  let bytes: Uint8Array;
  try {
    bytes = b64urlDecode(text);
  } catch {
    throw new PairingCryptoError('INVALID_PUBLIC_KEY', 'invalid pairing public key');
  }
  if (bytes.byteLength !== PUBKEY_BYTES || bytes[0] !== 0x04) {
    throw new PairingCryptoError('INVALID_PUBLIC_KEY', 'invalid pairing public key');
  }
  return bytes;
};

export interface EphemeralPairingKey {
  /** Base64url of the 65-byte uncompressed P-256 public point. */
  publicKey: string;
  privateKey: CryptoKey;
}

export const generatePairingKeyPair = async (): Promise<EphemeralPairingKey> => {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const raw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  if (raw.byteLength !== PUBKEY_BYTES || raw[0] !== 0x04) {
    throw new PairingCryptoError('INVALID_PUBLIC_KEY', 'invalid generated pairing public key');
  }
  return { publicKey: b64urlEncode(raw), privateKey: pair.privateKey };
};

export const derivePairingKey = async (
  privateKey: CryptoKey,
  peerPublicKey: string,
  sessionId: string,
  initiatorPublicKey: string,
  joinerPublicKey: string,
): Promise<CryptoKey> => {
  const peerBytes = decodePublicKey(peerPublicKey);
  const initiatorBytes = decodePublicKey(initiatorPublicKey);
  const joinerBytes = decodePublicKey(joinerPublicKey);
  const peerKey = await subtle().importKey(
    'raw',
    toBytes(peerBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = toBytes(
    new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256)),
  );
  const base = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = concatBytes(PAIR_INFO_PREFIX, initiatorBytes, joinerBytes);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8Encode(sessionId), info },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
};

export const pairingSas = async (
  sessionId: string,
  initiatorPublicKey: string,
  joinerPublicKey: string,
): Promise<string> => {
  const initiatorBytes = decodePublicKey(initiatorPublicKey);
  const joinerBytes = decodePublicKey(joinerPublicKey);
  const digest = new Uint8Array(
    await subtle().digest(
      'SHA-256',
      concatBytes(PAIR_SAS_PREFIX, utf8Encode(sessionId), initiatorBytes, joinerBytes),
    ),
  );
  const value = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0, false);
  return String(value % 1_000_000).padStart(6, '0');
};

const keyTransferAad = (
  sessionId: string,
  initiatorPublicKey: string,
  joinerPublicKey: string,
): Bytes =>
  concatBytes(
    PAIR_KEY_AAD_PREFIX,
    utf8Encode(sessionId),
    decodePublicKey(initiatorPublicKey),
    decodePublicKey(joinerPublicKey),
  );

export const wrapLibraryKeyForPairing = async (
  libraryKey: Uint8Array,
  pairingKey: CryptoKey,
  sessionId: string,
  initiatorPublicKey: string,
  joinerPublicKey: string,
): Promise<{ encryptedKey: string; nonce: string }> => {
  if (libraryKey.byteLength !== LIBRARY_KEY_BYTES) {
    throw new PairingCryptoError('INVALID_KEY_DATA', 'library key must be 32 bytes');
  }
  const nonce = randomBytes(NONCE_BYTES);
  const ciphertext = await subtle().encrypt(
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: keyTransferAad(sessionId, initiatorPublicKey, joinerPublicKey),
    },
    pairingKey,
    toBytes(libraryKey),
  );
  return {
    encryptedKey: b64urlEncode(new Uint8Array(ciphertext)),
    nonce: b64urlEncode(nonce),
  };
};

export const unwrapLibraryKeyFromPairing = async (
  encryptedKey: string,
  nonce: string,
  pairingKey: CryptoKey,
  sessionId: string,
  initiatorPublicKey: string,
  joinerPublicKey: string,
): Promise<Uint8Array> => {
  let ciphertext: Bytes;
  let nonceBytes: Bytes;
  try {
    ciphertext = b64urlDecode(encryptedKey);
    nonceBytes = b64urlDecode(nonce);
  } catch {
    throw new PairingCryptoError('INVALID_KEY_DATA', 'invalid encrypted key transfer');
  }
  if (ciphertext.byteLength !== WRAPPED_KEY_BYTES || nonceBytes.byteLength !== NONCE_BYTES) {
    throw new PairingCryptoError('INVALID_KEY_DATA', 'invalid encrypted key transfer');
  }
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await subtle().decrypt(
        {
          name: 'AES-GCM',
          iv: nonceBytes,
          additionalData: keyTransferAad(sessionId, initiatorPublicKey, joinerPublicKey),
        },
        pairingKey,
        ciphertext,
      ),
    );
  } catch {
    throw new PairingCryptoError('KEY_TRANSFER_FAILED', 'could not decrypt the library key');
  }
  if (plaintext.byteLength !== LIBRARY_KEY_BYTES) {
    throw new PairingCryptoError('INVALID_KEY_DATA', 'invalid library key length');
  }
  return plaintext;
};
