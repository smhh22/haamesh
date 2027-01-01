/**
 * Package boundary: the transport contract, the merge core, the engine, and
 * the built-in providers. App code depends on this entry point only.
 */

export { HybridLogicalClock } from '@hamesh/core';
export {
  decryptObjectBytes,
  encryptObjectBytes,
  HSE1_CHUNK_BYTES,
  HSE1_HEADER_BYTES,
} from './crypto/hse1';
export type {
  AesGcmWrap,
  Argon2idKdf,
  CreatedLibraryKey,
  LibraryCryptoErrorCode,
  LibraryKeyBundle,
  RecoveryWrap,
} from './crypto/libraryKey';
export {
  createLibraryKeyBundle,
  DEFAULT_LIBRARY_KDF,
  LIBRARY_KEY_BYTES,
  LibraryCryptoError,
  parseLibraryKeyBundle,
  recoverLibraryKey,
  rewrapLibraryKey,
  unlockLibraryKey,
} from './crypto/libraryKey';
export type {
  EphemeralPairingKey,
  PairingCryptoErrorCode,
  PairingLink,
  PairingLinkErrorCode,
} from './crypto/pairing';
export {
  buildPairingLink,
  derivePairingKey,
  generatePairingKeyPair,
  PairingCryptoError,
  PairingLinkError,
  pairingSas,
  parsePairingLink,
  unwrapLibraryKeyFromPairing,
  wrapLibraryKeyForPairing,
} from './crypto/pairing';
export { createEncryptedProvider } from './encryptedProvider';
export type {
  BookDownloadInput,
  BookDownloadResult,
  RemoteClocks,
  SyncEngine,
  SyncKind,
  SyncOptions,
  SyncRecord,
  SyncReport,
  SyncStore,
} from './engine';
export {
  bookBlobPath,
  bookMetaPath,
  buildLocalDoc,
  createSyncEngine,
  downloadBookBlobs,
  INDEX_PATH,
  legacyTimestamp,
  MAX_BLOB_BYTES,
  REMOTE_ROOT,
} from './engine';
export type { Envelope } from './envelope';
export { makeEnvelope, mergeEnvelope } from './envelope';
export type { FetchUrlErrorCode } from './fetchUrl';
export { FetchUrlError, isFetchableUrl, normalizeFetchUrl } from './fetchUrl';
export type {
  ServerAuthResult,
  ServerDevice,
  ServerHealth,
  ServerMe,
  ServerPairingClaim,
  ServerPairingCreated,
  ServerPairingStatus,
} from './hameshServerApi';
export {
  ServerApiError,
  serverApprovePairing,
  serverCancelPairing,
  serverChangePassword,
  serverClaimPairing,
  serverCreatePairing,
  serverGetLibraryKey,
  serverGetPairing,
  serverHealth,
  serverJoinPairing,
  serverListDevices,
  serverLogin,
  serverMe,
  serverPutLibraryKey,
  serverRedeemInvite,
  serverRevokeDevice,
} from './hameshServerApi';
export type { DecodedIndexDoc, DeviceDoc, IndexDoc, RecordDoc } from './indexDoc';
export {
  decodeIndexDoc,
  decodeIndexDocWithReport,
  diffPull,
  emptyIndexDoc,
  encodeIndexDoc,
  isLiveRecord,
  mergeAllIndexDocs,
  mergeIndexDoc,
  mergeRecordDoc,
  SCHEMA_VERSION,
  SyncError,
} from './indexDoc';
export type {
  ProviderCapabilities,
  ProviderEntry,
  ProviderErrorCode,
  ProviderHead,
  StorageProvider,
} from './provider';
export { ProviderError } from './provider';
export {
  createDropboxProvider,
  dropboxAuthorizeUrl,
  exchangeDropboxCode,
} from './providers/dropbox';
export type { HameshServerConfig } from './providers/hameshServer';
export { createHameshServerProvider } from './providers/hameshServer';
export type { FolderFs } from './providers/localFolder';
export { createLocalFolderProvider } from './providers/localFolder';
export { createMemoryProvider } from './providers/memory';
export type { S3Config } from './providers/s3';
export { createS3Provider } from './providers/s3';
export type { FetchLike, WebDavConfig } from './providers/webdav';
export { createWebDavProvider } from './providers/webdav';
export type { ServerUrlErrorCode } from './serverUrl';
export { isLoopbackHost, normalizeServerUrl, ServerUrlError } from './serverUrl';
