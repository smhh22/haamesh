/**
 * Sync orchestration for the app: builds the engine from the app's stores and
 * the configured providers. Clocks are stamped at the write sites, never here.
 *
 * ADR-0006 mirroring: every enabled provider holds a full replica of the same
 * library; the engine merges each with the same rules. No sharding.
 */

import type { BookRecord } from '@hamesh/storage';
import type { StorageProvider, SyncReport } from '@hamesh/sync';
import {
  createDropboxProvider,
  createEncryptedProvider,
  createHameshServerProvider,
  createLocalFolderProvider,
  createS3Provider,
  createSyncEngine,
  createWebDavProvider,
  downloadBookBlobs,
  exchangeDropboxCode,
  MAX_BLOB_BYTES,
} from '@hamesh/sync';
import { extractMissingBookTexts } from './bookTexts';
import { createDataStore, isTauriRuntime } from './dataStore';
import { fetchSourceBytes, providerFetch } from './httpFetch';
import { keychainDelete, keychainGet, keychainSet, migrateFallbackSecrets } from './keychain';
import {
  clearBookBlobNeeded,
  getActiveStorage,
  getSyncClock,
  markBookBlobNeeded,
  reloadLibraryFromStorage,
  sweepOrphanBookFiles,
} from './libraryPersistence';
import { createLocalFolderFs, isLocalFolderAvailable, restoreSyncRoot } from './localFolderFs';
import { connectSftp, createSftpFs, isSftpAvailable } from './sftpFs';
import { finishStartupRun, markStartup } from './startupTrace';
import { createSqlSyncStore, getOrCreateDeviceId } from './syncStore';

export type ProviderKind = 'webdav' | 'local-folder' | 's3' | 'dropbox' | 'sftp' | 'hamesh-server';

export interface SyncProviderConfig {
  id: string;
  kind: ProviderKind;
  label: string;
  enabled: boolean;
  /** WebDAV */
  baseUrl: string;
  username: string;
  /** Runtime only; persisted to the OS keychain (web: localStorage caveat). */
  password: string;
  hasPassword: boolean;
  /** Desktop local folder */
  localFolder: string;
  /** SFTP (desktop): host lives in baseUrl, credentials in username/password */
  sftpPort: number;
  sftpKeyPath: string;
  /** Runtime-only private key text from a picked file (ADR-0019 note: SFTP). */
  sftpKeyData: string;
  hasSftpKeyData: boolean;
  sftpRemoteBase: string;
  /** S3-compatible */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  /** Runtime only; persisted to the OS keychain like WebDAV passwords. */
  secretAccessKey: string;
  hasSecretKey: boolean;
  /** Named setup preset (e.g. 'syncthing'), empty for a plain provider. */
  preset: string;
  /** Dropbox (a user-owned scoped app; no vendor backend) */
  appKey: string;
  appSecret: string;
  hasAppSecret: boolean;
  refreshToken: string;
  hasRefreshToken: boolean;
  /** Optional HTTP/SOCKS5 proxy for remote providers (empty = direct). */
  proxy: string;
  /** Hāmesh server (ADR-0031): device identity and encrypted library key. */
  deviceName: string;
  serverDeviceId: string;
  hasToken: boolean;
  /** Runtime only; persisted to the OS keychain (web: localStorage caveat). */
  token: string;
  hasLibraryKey: boolean;
  /** Runtime only; base64url of the 32-byte library key, never localStorage. */
  libraryKey: string;
}

export interface SyncConfig {
  providers: SyncProviderConfig[];
}

export interface SyncStatus {
  lastSyncAt: number | null;
  lastReport: SyncReport | null;
}

const CONFIG_KEY = 'hamesh.sync.config';
const STATUS_KEY = 'hamesh.sync.status';
/** Fired after a round persists its status, so an open panel can refresh. */
const STATUS_EVENT = 'hamesh:sync-status';

const providerLabel = (kind: ProviderKind): string => {
  switch (kind) {
    case 'webdav':
      return 'WebDAV';
    case 's3':
      return 'S3';
    case 'dropbox':
      return 'Dropbox';
    case 'sftp':
      return 'SFTP';
    case 'hamesh-server':
      return 'Hāmesh server';
    default:
      return 'Local folder';
  }
};

export const newProvider = (
  kind: ProviderKind,
  overrides: Partial<SyncProviderConfig> = {},
): SyncProviderConfig => ({
  id: crypto.randomUUID(),
  kind,
  label: providerLabel(kind),
  enabled: true,
  baseUrl: '',
  username: '',
  password: '',
  hasPassword: false,
  localFolder: '',
  sftpPort: 22,
  sftpKeyPath: '',
  sftpKeyData: '',
  hasSftpKeyData: false,
  sftpRemoteBase: '/',
  endpoint: '',
  region: kind === 's3' ? 'us-east-1' : '',
  bucket: '',
  accessKeyId: '',
  secretAccessKey: '',
  hasSecretKey: false,
  preset: '',
  appKey: '',
  appSecret: '',
  hasAppSecret: false,
  refreshToken: '',
  hasRefreshToken: false,
  proxy: '',
  deviceName: '',
  serverDeviceId: '',
  hasToken: false,
  token: '',
  hasLibraryKey: false,
  libraryKey: '',
  ...overrides,
});

/**
 * WebDAV setups that only need a URL pattern: users still fill their own
 * server/user, but the shape is right. Syncthing is the local-folder preset:
 * Syncthing syncs a folder on disk, and Hāmesh syncs inside that folder.
 */
export interface WebdavPreset {
  id: string;
  label: string;
  baseUrl: string;
}

export const WEBDAV_PRESETS: readonly WebdavPreset[] = [
  {
    id: 'nextcloud',
    label: 'Nextcloud',
    baseUrl: 'https://your-server/remote.php/dav/files/username/',
  },
  {
    id: 'owncloud',
    label: 'ownCloud',
    baseUrl: 'https://your-server/remote.php/dav/files/username/',
  },
  { id: 'koofr', label: 'Koofr', baseUrl: 'https://app.koofr.net/dav/Koofr' },
  { id: 'pcloud', label: 'pCloud', baseUrl: 'https://webdav.pcloud.com' },
  { id: 'infinicloud', label: 'InfiniCLOUD', baseUrl: 'https://your-server.teracloud.jp/dav/' },
];

export const SYNCTHING_PRESET = 'syncthing';

const passwordKey = (providerId: string): string => `sync.webdav.password.${providerId}`;
const sftpKeyDataKey = (providerId: string): string => `sync.sftp.key.${providerId}`;
const secretKey = (providerId: string): string => `sync.s3.secret.${providerId}`;
const appSecretKey = (providerId: string): string => `sync.dropbox.appSecret.${providerId}`;
const refreshTokenKey = (providerId: string): string => `sync.dropbox.refreshToken.${providerId}`;
const serverTokenKey = (providerId: string): string => `sync.server.token.${providerId}`;
const serverLibraryKeyKey = (providerId: string): string => `sync.server.libraryKey.${providerId}`;

/** Base64url encoding of the 32-byte library key for keychain storage. */
export const encodeLibraryKey = (bytes: Uint8Array): string => {
  let binary = '';
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Decode a stored library key; rejects anything that is not 32 bytes. */
export const decodeLibraryKey = (text: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('Invalid library key');
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('Invalid library key');
  }
  if (binary.length !== 32) throw new Error('Invalid library key');
  const out = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) out[index] = binary.charCodeAt(index);
  return out;
};

/**
 * Android has no secure OS keychain yet, so the server provider (which stores
 * a bearer token and the library key) is not offered there until the Android
 * keystore work lands.
 */
export const isAndroidPlatform = (): boolean =>
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);

/** Legacy single-provider shape (pre-mirroring) — migrated on load. */
interface LegacyConfig {
  provider?: 'none' | 'webdav' | 'local-folder';
  baseUrl?: string;
  username?: string;
  password?: string;
  localFolder?: string;
  hasPassword?: boolean;
}

const migrateLegacy = (legacy: LegacyConfig): SyncConfig => {
  if (!legacy.provider || legacy.provider === 'none') return { providers: [] };
  return {
    providers: [
      {
        id: 'legacy',
        kind: legacy.provider,
        label: legacy.provider === 'webdav' ? 'WebDAV' : 'Local folder',
        enabled: true,
        baseUrl: legacy.baseUrl ?? '',
        username: legacy.username ?? '',
        password: legacy.password ?? '',
        hasPassword: legacy.hasPassword ?? false,
        localFolder: legacy.localFolder ?? '',
        sftpPort: 22,
        sftpKeyPath: '',
        sftpKeyData: '',
        hasSftpKeyData: false,
        sftpRemoteBase: '/',
        endpoint: '',
        region: '',
        bucket: '',
        accessKeyId: '',
        secretAccessKey: '',
        hasSecretKey: false,
        preset: '',
        appKey: '',
        appSecret: '',
        hasAppSecret: false,
        refreshToken: '',
        hasRefreshToken: false,
        proxy: '',
        deviceName: '',
        serverDeviceId: '',
        hasToken: false,
        token: '',
        hasLibraryKey: false,
        libraryKey: '',
      },
    ],
  };
};

export const loadSyncConfig = (): SyncConfig => {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { providers: [] };
    const parsed = JSON.parse(raw) as Partial<SyncConfig> & LegacyConfig;
    if (Array.isArray(parsed.providers)) {
      return { providers: parsed.providers };
    }
    return migrateLegacy(parsed);
  } catch {
    return { providers: [] };
  }
};

/**
 * Persist config. Remote secrets never go to localStorage on desktop: WebDAV
 * passwords and S3 secret keys are written to the OS keychain under the
 * provider id, leaving only a `hasPassword`/`hasSecretKey` marker. On web
 * there is no OS keychain, so the fallback keeps them in localStorage
 * (documented caveat in the sync settings).
 */
/**
 * Keychain writes are serialized so rapid edits cannot interleave and store a
 * partial password out of order.
 */
let secretQueue: Promise<void> = Promise.resolve();
const queueSecret = (operation: () => Promise<void>): void => {
  secretQueue = secretQueue.then(operation, operation);
};

/** Forget every stored secret belonging to a removed provider. */
export const removeProviderSecrets = (providerId: string): void => {
  queueSecret(async () => {
    await keychainDelete(passwordKey(providerId));
    await keychainDelete(secretKey(providerId));
    await keychainDelete(appSecretKey(providerId));
    await keychainDelete(refreshTokenKey(providerId));
    await keychainDelete(sftpKeyDataKey(providerId));
    await keychainDelete(serverTokenKey(providerId));
    await keychainDelete(serverLibraryKeyKey(providerId));
  });
};

export const saveSyncConfig = (config: SyncConfig): void => {
  if (!isTauriRuntime()) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    return;
  }
  const stored: SyncConfig = {
    providers: config.providers.map((provider) => {
      if (provider.kind === 'dropbox') {
        if (provider.appSecret) {
          queueSecret(() => keychainSet(appSecretKey(provider.id), provider.appSecret));
        } else if (!provider.hasAppSecret) {
          queueSecret(() => keychainDelete(appSecretKey(provider.id)));
        }
        if (provider.refreshToken) {
          queueSecret(() => keychainSet(refreshTokenKey(provider.id), provider.refreshToken));
        } else if (!provider.hasRefreshToken) {
          queueSecret(() => keychainDelete(refreshTokenKey(provider.id)));
        }
        return {
          ...provider,
          appSecret: '',
          hasAppSecret: provider.hasAppSecret || Boolean(provider.appSecret),
          refreshToken: '',
          hasRefreshToken: provider.hasRefreshToken || Boolean(provider.refreshToken),
        };
      }
      if (provider.kind === 'hamesh-server') {
        if (provider.token) {
          queueSecret(() => keychainSet(serverTokenKey(provider.id), provider.token));
        } else if (!provider.hasToken) {
          queueSecret(() => keychainDelete(serverTokenKey(provider.id)));
        }
        if (provider.libraryKey) {
          queueSecret(() => keychainSet(serverLibraryKeyKey(provider.id), provider.libraryKey));
        } else if (!provider.hasLibraryKey) {
          queueSecret(() => keychainDelete(serverLibraryKeyKey(provider.id)));
        }
        return {
          ...provider,
          token: '',
          hasToken: provider.hasToken || Boolean(provider.token),
          libraryKey: '',
          hasLibraryKey: provider.hasLibraryKey || Boolean(provider.libraryKey),
          password: '',
          hasPassword: false,
        };
      }
      if (provider.kind === 's3') {
        if (provider.secretAccessKey) {
          queueSecret(() => keychainSet(secretKey(provider.id), provider.secretAccessKey));
        } else if (!provider.hasSecretKey) {
          queueSecret(() => keychainDelete(secretKey(provider.id)));
        }
        return {
          ...provider,
          secretAccessKey: '',
          hasSecretKey: provider.hasSecretKey || Boolean(provider.secretAccessKey),
        };
      }
      if (provider.password) {
        queueSecret(() => keychainSet(passwordKey(provider.id), provider.password));
      } else if (!provider.hasPassword) {
        queueSecret(() => keychainDelete(passwordKey(provider.id)));
      }
      if (provider.kind === 'sftp' && provider.sftpKeyData) {
        queueSecret(() => keychainSet(sftpKeyDataKey(provider.id), provider.sftpKeyData));
      } else if (provider.kind === 'sftp' && !provider.hasSftpKeyData) {
        queueSecret(() => keychainDelete(sftpKeyDataKey(provider.id)));
      }
      return {
        ...provider,
        password: '',
        hasPassword: provider.hasPassword || Boolean(provider.password),
        ...(provider.kind === 'sftp'
          ? {
              sftpKeyData: '',
              hasSftpKeyData: provider.hasSftpKeyData || Boolean(provider.sftpKeyData),
            }
          : {}),
      };
    }),
  };
  localStorage.setItem(CONFIG_KEY, JSON.stringify(stored));
};

const resolveSecrets = async (provider: SyncProviderConfig): Promise<SyncProviderConfig> => {
  if (provider.kind === 'hamesh-server') {
    if (
      (provider.token || !provider.hasToken) &&
      (provider.libraryKey || !provider.hasLibraryKey)
    ) {
      return provider;
    }
    const token = provider.token || ((await keychainGet(serverTokenKey(provider.id))) ?? '');
    const libraryKey =
      provider.libraryKey || ((await keychainGet(serverLibraryKeyKey(provider.id))) ?? '');
    return { ...provider, token, libraryKey };
  }
  if (provider.kind === 'dropbox') {
    if (
      (provider.appSecret || !provider.hasAppSecret) &&
      (provider.refreshToken || !provider.hasRefreshToken)
    ) {
      return provider;
    }
    const appSecret = provider.appSecret || ((await keychainGet(appSecretKey(provider.id))) ?? '');
    const refreshToken =
      provider.refreshToken || ((await keychainGet(refreshTokenKey(provider.id))) ?? '');
    return { ...provider, appSecret, refreshToken };
  }
  if (provider.kind === 's3') {
    if (provider.secretAccessKey || !provider.hasSecretKey) return provider;
    const secret = (await keychainGet(secretKey(provider.id))) ?? '';
    return { ...provider, secretAccessKey: secret };
  }
  if (provider.kind === 'sftp') {
    const withPassword =
      provider.password || !provider.hasPassword
        ? provider
        : { ...provider, password: (await keychainGet(passwordKey(provider.id))) ?? '' };
    if (withPassword.sftpKeyData || !withPassword.hasSftpKeyData) return withPassword;
    return { ...withPassword, sftpKeyData: (await keychainGet(sftpKeyDataKey(provider.id))) ?? '' };
  }
  if (provider.password || !provider.hasPassword) return provider;
  const password = (await keychainGet(passwordKey(provider.id))) ?? '';
  return { ...provider, password };
};

/** Resolve keychain-backed secrets (used by sync rounds, tests, and the server UI). */
export const resolveProviderSecrets = (provider: SyncProviderConfig): Promise<SyncProviderConfig> =>
  resolveSecrets(provider);

/** One-way migrations: legacy plaintext password → OS keychain. */
export const initSyncSecurity = async (): Promise<void> => {
  if (!isTauriRuntime()) return;
  // Android now has a real keystore; move any fallback secrets into it first.
  await migrateFallbackSecrets();
  const raw = localStorage.getItem(CONFIG_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Partial<SyncConfig> & LegacyConfig;
    if (parsed.provider && parsed.password) {
      // Legacy flat config: move the single password to the migrated provider.
      await keychainSet(passwordKey('legacy'), parsed.password);
      const migrated = migrateLegacy(parsed);
      saveSyncConfig({
        providers: migrated.providers.map((provider) => ({ ...provider, password: '' })),
      });
    }
  } catch {
    // Malformed config is ignored; the next save rewrites it.
  }
};

const loadStatus = (): SyncStatus => {
  try {
    const raw = localStorage.getItem(STATUS_KEY);
    return raw ? (JSON.parse(raw) as SyncStatus) : { lastSyncAt: null, lastReport: null };
  } catch {
    return { lastSyncAt: null, lastReport: null };
  }
};

export const syncStatus = (): SyncStatus => loadStatus();

/** Subscribe to finished rounds (manual or automatic). Returns an unsubscribe. */
export const onSyncStatusChange = (listener: () => void): (() => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(STATUS_EVENT, listener);
  return () => window.removeEventListener(STATUS_EVENT, listener);
};

/** A provider can sync once it has the minimum details its kind needs. */
export const isProviderConfigured = (provider: SyncProviderConfig): boolean => {
  switch (provider.kind) {
    case 'webdav':
      return Boolean(provider.baseUrl);
    case 'local-folder':
      return Boolean(provider.localFolder);
    case 's3':
      return Boolean(
        provider.endpoint &&
          provider.bucket &&
          provider.accessKeyId &&
          (provider.hasSecretKey || provider.secretAccessKey),
      );
    case 'dropbox':
      return Boolean(
        provider.appKey &&
          (provider.hasAppSecret || provider.appSecret) &&
          (provider.hasRefreshToken || provider.refreshToken),
      );
    case 'sftp':
      return Boolean(
        provider.baseUrl &&
          provider.username &&
          (provider.password ||
            provider.hasPassword ||
            provider.sftpKeyPath ||
            provider.sftpKeyData ||
            provider.hasSftpKeyData),
      );
    case 'hamesh-server':
      return Boolean(
        provider.baseUrl &&
          (provider.hasToken || provider.token) &&
          (provider.hasLibraryKey || provider.libraryKey),
      );
    default:
      return false;
  }
};

/**
 * Desktop-only SFTP providers, rebuilt when their connection settings change.
 * The adapter keeps one session and reconnects when the server closes it.
 */
const sftpProviders = new Map<string, { signature: string; provider: StorageProvider }>();

const buildSftpProvider = async (provider: SyncProviderConfig): Promise<StorageProvider | null> => {
  if (!isSftpAvailable()) return null;
  const signature = JSON.stringify([
    provider.baseUrl.trim(),
    provider.sftpPort || 22,
    provider.username,
    provider.password,
    provider.sftpKeyPath,
    provider.sftpKeyData,
    provider.sftpRemoteBase || '/',
  ]);
  const cached = sftpProviders.get(provider.id);
  if (cached && cached.signature === signature) return cached.provider;

  const fs = createSftpFs({
    host: provider.baseUrl.trim(),
    port: provider.sftpPort || 22,
    username: provider.username,
    password: provider.password,
    keyPath: provider.sftpKeyPath,
    keyData: provider.sftpKeyData,
    keyPassphrase: '',
    base: provider.sftpRemoteBase || '/',
  });
  // Connect eagerly so a bad key, closed port, or missing base folder surfaces
  // in Test connection instead of the first sync operation. The empty relative
  // path resolves to the base folder itself.
  if (!(await fs.exists(''))) {
    throw new Error(`remote folder not found: ${provider.sftpRemoteBase || '/'}`);
  }
  const built = createLocalFolderProvider(fs, '', provider.id);
  sftpProviders.set(provider.id, { signature, provider: built });
  return built;
};

export const providerFromConfig = async (
  provider: SyncProviderConfig,
): Promise<StorageProvider | null> => {
  switch (provider.kind) {
    case 'sftp':
      return buildSftpProvider(provider);
    case 'local-folder':
      return isLocalFolderAvailable()
        ? createLocalFolderProvider(createLocalFolderFs(), '', provider.id)
        : null;
    case 'webdav':
      return provider.baseUrl
        ? createWebDavProvider(
            {
              baseUrl: provider.baseUrl,
              username: provider.username || undefined,
              password: provider.password || undefined,
              id: provider.id,
            },
            providerFetch(provider.proxy),
          )
        : null;
    case 'dropbox':
      return provider.appKey && provider.appSecret && provider.refreshToken
        ? createDropboxProvider(
            {
              appKey: provider.appKey,
              appSecret: provider.appSecret,
              refreshToken: provider.refreshToken,
              id: provider.id,
            },
            providerFetch(provider.proxy),
          )
        : null;
    case 's3':
      return provider.endpoint &&
        provider.bucket &&
        provider.accessKeyId &&
        provider.secretAccessKey
        ? createS3Provider(
            {
              endpoint: provider.endpoint,
              region: provider.region || 'us-east-1',
              bucket: provider.bucket,
              accessKeyId: provider.accessKeyId,
              secretAccessKey: provider.secretAccessKey,
              id: provider.id,
            },
            providerFetch(provider.proxy),
          )
        : null;
    case 'hamesh-server': {
      if (!provider.baseUrl || !provider.token || !provider.libraryKey) return null;
      const transport = createHameshServerProvider(
        { baseUrl: provider.baseUrl, token: provider.token, id: provider.id },
        providerFetch(provider.proxy),
      );
      return createEncryptedProvider(transport, decodeLibraryKey(provider.libraryKey));
    }
    default:
      return null;
  }
};

/** Build providers for every enabled, fully-configured replica. */
interface ProviderBuild {
  providers: StorageProvider[];
  failures: Array<{ providerId: string; error: string }>;
}

const providersFromConfig = async (config: SyncConfig): Promise<ProviderBuild> => {
  const providers: StorageProvider[] = [];
  const failures: Array<{ providerId: string; error: string }> = [];
  for (const entry of config.providers) {
    if (!entry.enabled || !isProviderConfigured(entry)) continue;
    if (entry.kind === 'local-folder') {
      await restoreSyncRoot();
    }
    try {
      const provider = await providerFromConfig(await resolveSecrets(entry));
      if (provider) providers.push(provider);
      else if (entry.kind === 'hamesh-server') {
        failures.push({
          providerId: entry.id,
          error: 'Hāmesh server credentials are unavailable; unlock the library again',
        });
      }
    } catch (error) {
      failures.push({
        providerId: entry.label || entry.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { providers, failures };
};

/** Basic reachability + credentials check for one provider. */
export type SyncTestResult =
  | { ok: true }
  | { ok: false; code: 'not-configured' }
  | { ok: false; code: 'failed'; detail: string };

/**
 * Finish a Dropbox connection: exchange the pasted authorization code for a
 * refresh token using the user's own app credentials. Returns the token; the
 * caller stores it (keychain on desktop).
 */
export const completeDropboxConnect = async (
  provider: SyncProviderConfig,
  code: string,
): Promise<string> => {
  const secrets = await resolveSecrets(provider);
  return exchangeDropboxCode(
    { appKey: secrets.appKey, appSecret: secrets.appSecret },
    code,
    providerFetch(secrets.proxy),
  );
};

export const testSyncConnection = async (provider: SyncProviderConfig): Promise<SyncTestResult> => {
  if (provider.kind === 'local-folder' && provider.localFolder) {
    await restoreSyncRoot();
  }
  let built: StorageProvider | null;
  try {
    built = await providerFromConfig(await resolveSecrets(provider));
  } catch (error) {
    return {
      ok: false,
      code: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!built) return { ok: false, code: 'not-configured' };
  try {
    await built.ensureDir(['Hamesh']);
    const raw = await built.readText('Hamesh/index.json');
    if (raw && raw.trim() !== '') {
      try {
        JSON.parse(raw);
      } catch {
        return {
          ok: false,
          code: 'failed',
          detail:
            'Hamesh/index.json is not valid JSON; move it aside on the server so the next sync can rebuild it.',
        };
      }
    }
    // Sync needs write access, not just reads: a read-only account or folder
    // passes a read test and then fails on the first upload.
    const probe = `Hamesh/.hamesh-connection-${crypto.randomUUID()}.json`;
    await built.writeText(probe, 'ok');
    const echo = await built.readText(probe);
    await built.deleteFile(probe).catch(() => {});
    if (echo !== 'ok') throw new Error('the storage did not return the test file');
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

/** Interval for background sync rounds while the app stays open. */
const AUTO_SYNC_INTERVAL_MS = 5 * 60_000;

/** Fire-and-forget sync when at least one provider is configured. */
const autoSync = async (): Promise<void> => {
  const config = loadSyncConfig();
  if (!config.providers.some((provider) => provider.enabled)) return;
  try {
    await runSync(config);
  } catch {
    // Auto-sync is best-effort; the manual button surfaces real errors.
  }
};

/**
 * ADR-0006 convergence points: app open, page-hide (best-effort; the webview
 * can be torn down before a request completes — local SQLite keeps the data
 * and the next round catches up), a 5-minute timer while the app stays open
 * and visible, and the manual button.
 */
export const initAutoSync = (): (() => void) => {
  // Give the first paint and the library hydration room before a sync round
  // starts; the round is network + merge work and used to land mid-startup.
  const firstRound = setTimeout(() => void autoSync(), 10_000);
  const interval = setInterval(() => {
    if (document.visibilityState === 'visible') void autoSync();
  }, AUTO_SYNC_INTERVAL_MS);
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeTimer: ReturnType<typeof setTimeout> | null = null;
  const onHide = () => {
    if (document.visibilityState === 'hidden') {
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => void autoSync(), 2000);
      return;
    }
    // ADR-0030 D4: a round on resume (visible/online), debounced 1.5 s and
    // skipped when the last successful round is under 30 s old.
    const status = syncStatus();
    const lastSuccess = status.lastReport?.ok ? (status.lastSyncAt ?? 0) : 0;
    if (Date.now() - lastSuccess < 30_000) return;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => void autoSync(), 1500);
  };
  const onOnline = () => {
    const status = syncStatus();
    const lastSuccess = status.lastReport?.ok ? (status.lastSyncAt ?? 0) : 0;
    if (Date.now() - lastSuccess < 30_000) return;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => void autoSync(), 1500);
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('online', onOnline);
  const onPageHide = () => void autoSync();
  window.addEventListener('pagehide', onPageHide);
  return () => {
    clearTimeout(firstRound);
    clearInterval(interval);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('pagehide', onPageHide);
    if (hideTimer) clearTimeout(hideTimer);
    if (resumeTimer) clearTimeout(resumeTimer);
  };
};

/**
 * ADR-0030 D4 open gate: opening a book awaits a metadata round for at most
 * 3 s when sync is configured and the last successful round is over 60 s old,
 * so the reader resolves its first locator from fresh state.
 */
export const waitForFreshSyncForOpen = async (maxWaitMs = 3000): Promise<void> => {
  const config = loadSyncConfig();
  if (!config.providers.some((provider) => provider.enabled && isProviderConfigured(provider))) {
    return;
  }
  const status = syncStatus();
  const lastSuccess = status.lastReport?.ok ? (status.lastSyncAt ?? 0) : 0;
  if (Date.now() - lastSuccess < 60_000) return;
  await Promise.race([
    runSync(config, { blobs: 'metadata' }).then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      setTimeout(resolve, maxWaitMs);
    }),
  ]);
};

// One round at a time per install: manual clicks, the timer, and page-hide
// all share the in-flight promise instead of racing the engine.
let syncInFlight: Promise<SyncReport> | null = null;

export interface SyncRoundOptions {
  /**
   * `'metadata'` (default, ADR-0020): rounds merge records and covers but
   * never pull book bytes; books are fetched explicitly per book. `'all'`
   * keeps the historical transfer-everything behavior.
   */
  blobs?: 'all' | 'metadata';
}

/** Run one sync round across all enabled providers (deduped while running). */
export const runSync = (
  config: SyncConfig,
  options: SyncRoundOptions = {},
): Promise<SyncReport> => {
  syncInFlight ??= runSyncRound(config, options).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
};

const runSyncRound = async (config: SyncConfig, options: SyncRoundOptions): Promise<SyncReport> => {
  const roundStarted = performance.now();
  const { providers, failures } = await providersFromConfig(config);
  if (providers.length === 0 && failures.length === 0) {
    throw new Error('No sync provider configured.');
  }
  // Sync rounds are the one thing that runs tens of seconds after launch
  // (the first auto round fires at 10 s), so they carry trace milestones.
  const roundLabel =
    config.providers
      .filter((entry) => entry.enabled)
      .map((entry) => entry.label)
      .join(',') || 'config-errors';
  markStartup('sync-round-start', roundLabel);
  const storage = getActiveStorage();
  const clock = getSyncClock();
  const dataStore = await createDataStore();
  if (!storage || !clock || !dataStore) throw new Error('Storage is not initialized.');

  const deviceId = await getOrCreateDeviceId(dataStore);
  const store = createSqlSyncStore(storage, dataStore);
  // URL-sourced books (ADR-0019) download through this port; the engine
  // verifies every download against the record's hash.
  const fetchUrl = sourceUrlFetch;
  const engine = createSyncEngine({
    deviceId,
    clock,
    store,
    providers,
    fetchUrl,
    blobs: options.blobs ?? 'metadata',
  });
  const report = await engine.sync();
  for (const failure of failures) {
    report.ok = false;
    report.providers.push({
      providerId: failure.providerId,
      ok: false,
      error: failure.error,
      code: 'CONFIGURATION',
      pulledRecords: 0,
      uploadedBlobs: 0,
      downloadedBlobs: 0,
    });
  }
  localStorage.setItem(
    STATUS_KEY,
    JSON.stringify({ lastSyncAt: Date.now(), lastReport: report } satisfies SyncStatus),
  );
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(STATUS_EVENT));
  const pulled = report.providers.reduce((total, item) => total + item.pulledRecords, 0);
  const blobs = report.providers.reduce((total, item) => total + item.downloadedBlobs, 0);
  markStartup(
    'sync-round-done',
    `${roundLabel} — pulled ${pulled}, blobs ${blobs}, ok=${report.ok}, ` +
      `${Math.round(performance.now() - roundStarted)}ms`,
  );
  finishStartupRun();
  // Local SQL writes from the pull are invisible to the running UI until the
  // stores rehydrate; do both only when the round actually changed something.
  const changed = report.providers.some(
    (item) => item.pulledRecords > 0 || item.downloadedBlobs > 0,
  );
  if (changed) {
    await reloadLibraryFromStorage();
    if (
      report.providers.some((item) => item.downloadedBlobs > 0 || (item.downloadedCovers ?? 0) > 0)
    ) {
      await extractMissingBookTexts();
    }
  }
  // ADR-0030 D7: sweep app-managed files whose book row is gone.
  await sweepOrphanBookFiles().catch(() => undefined);
  return report;
};

export interface BookDownloadOutcome {
  ok: boolean;
  /** Machine-readable failure kind (INTEGRITY/NETWORK/NOT_FOUND/CONFIGURATION). */
  code?: string;
}

/**
 * Fetch one book's file on demand (ADR-0020): try every configured provider
 * (the blob is content-addressed, so any replica works), falling back to the
 * book's source link for URL-synced books. File presence stays device-local.
 */
/**
 * Source-link downloads (ADR-0019/0026): the URL policy runs first, then the
 * proxy-aware bridge on desktop or a capped stream on the web, under the
 * engine's blob ceiling.
 */
const sourceUrlFetch = async (url: string): Promise<ArrayBuffer> => {
  const bytes = await fetchSourceBytes(url, MAX_BLOB_BYTES);
  return bytes.buffer as ArrayBuffer;
};

export const downloadBook = async (book: BookRecord): Promise<BookDownloadOutcome> => {
  // ADR-0030 D6: audio downloads like any blob; video stays device-local.
  if (book.format === 'video') {
    return { ok: false, code: 'UNSUPPORTED' };
  }
  const { providers } = await providersFromConfig(loadSyncConfig());
  const storage = getActiveStorage();
  const dataStore = await createDataStore();
  if (providers.length === 0 || !storage || !dataStore) {
    return { ok: false, code: 'CONFIGURATION' };
  }
  const store = createSqlSyncStore(storage, dataStore);
  const fetchUrl = sourceUrlFetch;
  const sourceUrl = book.identifiers.sourceUrl ?? null;
  let lastCode: BookDownloadOutcome['code'] = 'NOT_FOUND';
  for (const provider of providers) {
    const result = await downloadBookBlobs({
      provider,
      store,
      sha256: book.hash,
      ext: book.format,
      sourceUrl,
      fetchUrl,
    });
    if (result.ok) {
      await reloadLibraryFromStorage();
      const refreshed = getActiveStorage();
      if (refreshed) {
        const current = (await refreshed.storage.books.get(book.id)) ?? book;
        await clearBookBlobNeeded(current);
      }
      await extractMissingBookTexts();
      return { ok: true };
    }
    lastCode = result.code;
  }
  if (lastCode === 'NETWORK') {
    // A rot-able source link (ADR-0026): ask the fleet for the bytes.
    await markBookBlobNeeded(book);
    await reloadLibraryFromStorage();
  }
  return { ok: false, code: lastCode };
};
