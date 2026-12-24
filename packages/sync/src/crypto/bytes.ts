/** Small byte/base64/UTF-8 helpers shared by the library crypto modules. */

/** A Uint8Array backed by a plain ArrayBuffer, which WebCrypto's BufferSource needs. */
export type Bytes = Uint8Array<ArrayBuffer>;

/**
 * View/copy a byte array as a WebCrypto-safe BufferSource. Ordinary views are
 * returned without copying; shared or offset-backed views are copied.
 */
export const toBytes = (view: Uint8Array): Bytes => {
  if (view.buffer instanceof ArrayBuffer) return view as Bytes;
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
};

export const utf8Encode = (text: string): Bytes => toBytes(new TextEncoder().encode(text));

export const utf8Decode = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { fatal: true }).decode(bytes);

export const concatBytes = (...parts: Uint8Array[]): Bytes => {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

export const randomBytes = (length: number): Bytes => {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
};

export const b64urlEncode = (bytes: Uint8Array): string => {
  let binary = '';
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const b64urlDecode = (text: string): Bytes => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('invalid base64url');
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
};
