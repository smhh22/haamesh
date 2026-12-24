import {
  buildPairingLink,
  createLibraryKeyBundle,
  derivePairingKey,
  generatePairingKeyPair,
  LibraryCryptoError,
  normalizeServerUrl,
  PairingCryptoError,
  PairingLinkError,
  pairingSas,
  parsePairingLink,
  recoverLibraryKey,
  rewrapLibraryKey,
  ServerApiError,
  ServerUrlError,
  serverApprovePairing,
  serverCancelPairing,
  serverClaimPairing,
  serverCreatePairing,
  serverGetLibraryKey,
  serverGetPairing,
  serverJoinPairing,
  serverLogin,
  serverMe,
  serverPutLibraryKey,
  serverRedeemInvite,
  unlockLibraryKey,
  unwrapLibraryKeyFromPairing,
  wrapLibraryKeyForPairing,
} from '@hamesh/sync';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { providerFetch } from '../services/httpFetch';
import {
  decodeLibraryKey,
  encodeLibraryKey,
  resolveProviderSecrets,
  type SyncProviderConfig,
} from '../services/syncService';

interface HameshServerFieldsProps {
  provider: SyncProviderConfig;
  patchProvider: (patch: Partial<SyncProviderConfig>) => void;
}

type AuthMode = 'login' | 'invite' | 'pair';
type KeyMode = 'create' | 'unlock' | 'recover';
type KeyPhase = 'idle' | 'loading' | 'create' | 'unlock' | 'failed';

interface JoinState {
  serverUrl: string;
  id: string;
  code: string;
  deviceName: string;
  privateKey: CryptoKey;
  publicKey: string;
  initiatorPublicKey: string;
  sas: string;
}

interface InitiateState {
  id: string;
  link: string;
  privateKey: CryptoKey;
  publicKey: string;
  joiner?: { deviceName: string; publicKey: string };
  sas?: string;
  approved: boolean;
}

/**
 * Sync settings panel for the optional self-hosted Hāmesh server (ADR-0031).
 * Handles account sign-in/invite redemption (or pairing from an unlocked
 * device), library passphrase create/unlock/recovery, and pairing a new
 * device. Tokens and the library key are passed to the parent config, which
 * stores them in the OS keychain; passphrases stay in this component only.
 */
export const HameshServerFields = ({ provider, patchProvider }: HameshServerFieldsProps) => {
  const { t } = useTranslation();
  const fetchImpl = useMemo(() => providerFetch(provider.proxy), [provider.proxy]);
  const baseUrl = provider.baseUrl;

  const [mode, setMode] = useState<AuthMode>('login');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [username, setUsername] = useState(provider.username);
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [pairLink, setPairLink] = useState('');
  const [deviceName, setDeviceName] = useState(provider.deviceName);

  const [token, setToken] = useState(provider.token);
  const [libraryKey, setLibraryKey] = useState(provider.libraryKey);

  const [keyPhase, setKeyPhase] = useState<KeyPhase>('idle');
  const [keyBundle, setKeyBundle] = useState<{ version: number; bundle: unknown } | null>(null);
  const [keyMode, setKeyMode] = useState<KeyMode>('unlock');
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [recoveryInput, setRecoveryInput] = useState('');
  const [newPassphrase, setNewPassphrase] = useState('');

  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [recoverySaved, setRecoverySaved] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<'recovery' | 'link' | null>(null);

  const [joinState, setJoinState] = useState<JoinState | null>(null);
  const [initState, setInitState] = useState<InitiateState | null>(null);

  const errorText = useCallback(
    (cause: unknown): string => {
      if (cause instanceof ServerApiError) {
        const key = `sync.server.errors.${cause.code}`;
        const translated = t(key);
        return translated !== key ? translated : t('sync.server.errors.generic');
      }
      if (cause instanceof ServerUrlError) {
        const key = `sync.server.errors.url_${cause.code}`;
        const translated = t(key);
        return translated !== key ? translated : t('sync.server.errors.generic');
      }
      if (cause instanceof PairingLinkError) {
        const key = `sync.server.errors.link_${cause.code}`;
        const translated = t(key);
        return translated !== key ? translated : t('sync.server.errors.generic');
      }
      if (cause instanceof LibraryCryptoError) {
        const key = `sync.server.errors.${cause.code}`;
        const translated = t(key);
        return translated !== key ? translated : t('sync.server.errors.generic');
      }
      if (cause instanceof PairingCryptoError) {
        return t('sync.server.errors.pairing_crypto');
      }
      return t('sync.server.errors.generic');
    },
    [t],
  );

  // Secrets saved in the keychain are loaded on demand (after a reload the
  // config only carries the `has*` markers).
  useEffect(() => {
    let cancelled = false;
    if ((provider.hasToken && !token) || (provider.hasLibraryKey && !libraryKey)) {
      void resolveProviderSecrets(provider)
        .then((resolved) => {
          if (cancelled) return;
          if (resolved.token) setToken(resolved.token);
          if (resolved.libraryKey) setLibraryKey(resolved.libraryKey);
        })
        .catch(() => {
          if (!cancelled) setError(t('sync.server.errors.unavailable'));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [provider, token, libraryKey, t]);

  // After sign-in, look up whether the account already has a library key.
  useEffect(() => {
    if (!token || libraryKey || recoveryKey || joinState) return;
    let cancelled = false;
    setKeyPhase('loading');
    setError('');
    void serverGetLibraryKey(baseUrl, token, fetchImpl)
      .then((info) => {
        if (cancelled) return;
        if (info) {
          setKeyBundle(info);
          setKeyPhase('unlock');
        } else {
          setKeyBundle(null);
          setKeyPhase('create');
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(errorText(cause));
        setKeyPhase('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [token, libraryKey, recoveryKey, joinState, baseUrl, fetchImpl, errorText]);

  // New-device side: poll claim until the unlocked device approves.
  useEffect(() => {
    if (!joinState) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      if (cancelled) return;
      try {
        const claim = await serverClaimPairing(
          joinState.serverUrl,
          fetchImpl,
          joinState.id,
          joinState.code,
        );
        const pairingKey = await derivePairingKey(
          joinState.privateKey,
          joinState.initiatorPublicKey,
          joinState.id,
          joinState.initiatorPublicKey,
          joinState.publicKey,
        );
        const keyBytes = await unwrapLibraryKeyFromPairing(
          claim.encryptedKey,
          claim.nonce,
          pairingKey,
          joinState.id,
          joinState.initiatorPublicKey,
          joinState.publicKey,
        );
        const me = await serverMe(joinState.serverUrl, claim.token, fetchImpl);
        if (cancelled) return;
        const keyText = encodeLibraryKey(keyBytes);
        setToken(claim.token);
        setLibraryKey(keyText);
        patchProvider({
          baseUrl: joinState.serverUrl,
          token: claim.token,
          hasToken: true,
          libraryKey: keyText,
          hasLibraryKey: true,
          serverDeviceId: claim.deviceId,
          username: me.username,
          deviceName: joinState.deviceName,
        });
        setJoinState(null);
        setBusy(false);
        return;
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ServerApiError) {
          if (cause.code === 'pairing_pending' || cause.code === 'network_error') {
            // Keep waiting; the other device has not approved yet.
          } else if (cause.code === 'pairing_expired' || cause.code === 'not_found') {
            setError(t('sync.server.pairExpired'));
            setJoinState(null);
            setBusy(false);
            return;
          } else {
            setError(errorText(cause));
            setJoinState(null);
            setBusy(false);
            return;
          }
        } else {
          setError(errorText(cause));
          setJoinState(null);
          setBusy(false);
          return;
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), 2000);
    };
    timer = window.setTimeout(() => void tick(), 1200);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [joinState, fetchImpl, patchProvider, t, errorText]);

  // Unlocked-device side: poll until the new device joins the session.
  useEffect(() => {
    if (!initState || initState.joiner || initState.approved) return;
    let cancelled = false;
    let timer: number | undefined;
    const sessionId = initState.id;
    const myPublicKey = initState.publicKey;
    const tick = async () => {
      if (cancelled) return;
      try {
        const status = await serverGetPairing(baseUrl, token, fetchImpl, sessionId);
        if (cancelled) return;
        if (status.state === 'joined' && status.joiner) {
          const joiner = status.joiner;
          const sas = await pairingSas(sessionId, myPublicKey, joiner.publicKey);
          if (cancelled) return;
          setInitState((current) =>
            current && current.id === sessionId && !current.joiner
              ? { ...current, joiner, sas }
              : current,
          );
          return;
        }
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ServerApiError && cause.code === 'network_error') {
          // Transient; keep polling until the session expires.
        } else {
          setError(
            cause instanceof ServerApiError &&
              (cause.code === 'pairing_expired' || cause.code === 'not_found')
              ? t('sync.server.pairExpired')
              : errorText(cause),
          );
          setInitState(null);
          return;
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), 2000);
    };
    timer = window.setTimeout(() => void tick(), 1200);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [initState, baseUrl, token, fetchImpl, t, errorText]);

  const copyText = async (text: string, target: 'recovery' | 'link'): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTarget(target);
    } catch {
      setCopiedTarget(null);
    }
  };

  const signIn = async (): Promise<void> => {
    setError('');
    const name = deviceName.trim();
    if (!name) {
      setError(t('sync.server.deviceNameRequired'));
      return;
    }
    if (!username.trim() || !password) {
      setError(t('sync.server.errors.invalid_credentials'));
      return;
    }
    setBusy(true);
    try {
      const normalized = normalizeServerUrl(baseUrl);
      const result = await serverLogin(normalized, fetchImpl, {
        username: username.trim(),
        password,
        deviceName: name,
      });
      setToken(result.token);
      setPassword('');
      patchProvider({
        baseUrl: normalized,
        token: result.token,
        hasToken: true,
        username: result.username,
        serverDeviceId: result.deviceId,
        deviceName: name,
      });
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const redeemInvite = async (): Promise<void> => {
    setError('');
    const name = deviceName.trim();
    if (!name) {
      setError(t('sync.server.deviceNameRequired'));
      return;
    }
    if (!inviteCode.trim() || !password) {
      setError(t('sync.server.errors.invalid_invite'));
      return;
    }
    setBusy(true);
    try {
      const normalized = normalizeServerUrl(baseUrl);
      const result = await serverRedeemInvite(normalized, fetchImpl, {
        code: inviteCode.trim(),
        username: username.trim(),
        password,
        deviceName: name,
      });
      setToken(result.token);
      setPassword('');
      setInviteCode('');
      patchProvider({
        baseUrl: normalized,
        token: result.token,
        hasToken: true,
        username: result.username,
        serverDeviceId: result.deviceId,
        deviceName: name,
      });
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const pairFromLink = async (): Promise<void> => {
    setError('');
    const name = deviceName.trim();
    if (!name) {
      setError(t('sync.server.deviceNameRequired'));
      return;
    }
    if (!pairLink.trim()) {
      setError(t('sync.server.errors.link_INVALID_LINK'));
      return;
    }
    setBusy(true);
    try {
      const link = parsePairingLink(pairLink);
      const keypair = await generatePairingKeyPair();
      const joined = await serverJoinPairing(link.serverUrl, fetchImpl, link.id, {
        code: link.code,
        deviceName: name,
        publicKey: keypair.publicKey,
      });
      const sas = await pairingSas(link.id, joined.initiatorPublicKey, keypair.publicKey);
      setJoinState({
        serverUrl: link.serverUrl,
        id: link.id,
        code: link.code,
        deviceName: name,
        privateKey: keypair.privateKey,
        publicKey: keypair.publicKey,
        initiatorPublicKey: joined.initiatorPublicKey,
        sas,
      });
      setPairLink('');
      patchProvider({ baseUrl: link.serverUrl, deviceName: name });
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };

  const refreshKeyBundle = async (): Promise<void> => {
    try {
      const info = await serverGetLibraryKey(baseUrl, token, fetchImpl);
      setKeyBundle(info);
      setKeyPhase(info ? 'unlock' : 'create');
    } catch {
      // Keep the current phase; the caller already shows an error.
    }
  };

  const createLibrary = async (): Promise<void> => {
    setError('');
    if (passphrase.length < 10) {
      setError(t('sync.server.keyTooShort'));
      return;
    }
    if (passphrase !== confirm) {
      setError(t('sync.server.keyMismatch'));
      return;
    }
    setBusy(true);
    try {
      const created = await createLibraryKeyBundle(passphrase);
      await serverPutLibraryKey(baseUrl, token, fetchImpl, 0, created.bundle);
      const keyText = encodeLibraryKey(created.key);
      setLibraryKey(keyText);
      patchProvider({ libraryKey: keyText, hasLibraryKey: true });
      setPassphrase('');
      setConfirm('');
      setRecoveryKey(created.recoveryKey);
      setRecoverySaved(false);
      setCopiedTarget(null);
    } catch (cause) {
      if (cause instanceof ServerApiError && cause.code === 'conflict') {
        await refreshKeyBundle();
        setError(t('sync.server.errors.conflict'));
      } else {
        setError(errorText(cause));
      }
    }
    setBusy(false);
  };

  const unlockLibrary = async (): Promise<void> => {
    setError('');
    if (!keyBundle) return;
    setBusy(true);
    try {
      const key = await unlockLibraryKey(keyBundle.bundle, passphrase);
      const keyText = encodeLibraryKey(key);
      setLibraryKey(keyText);
      patchProvider({ libraryKey: keyText, hasLibraryKey: true });
      setPassphrase('');
      setConfirm('');
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const recoverLibrary = async (): Promise<void> => {
    setError('');
    if (!keyBundle) return;
    if (newPassphrase.length < 10) {
      setError(t('sync.server.keyTooShort'));
      return;
    }
    if (newPassphrase !== confirm) {
      setError(t('sync.server.keyMismatch'));
      return;
    }
    setBusy(true);
    try {
      const key = await recoverLibraryKey(keyBundle.bundle, recoveryInput.trim());
      const rewrapped = await rewrapLibraryKey(keyBundle.bundle, key, newPassphrase);
      await serverPutLibraryKey(baseUrl, token, fetchImpl, keyBundle.version, rewrapped);
      const keyText = encodeLibraryKey(key);
      setLibraryKey(keyText);
      patchProvider({ libraryKey: keyText, hasLibraryKey: true });
      setRecoveryInput('');
      setNewPassphrase('');
      setConfirm('');
      setPassphrase('');
    } catch (cause) {
      if (cause instanceof ServerApiError && cause.code === 'conflict') {
        await refreshKeyBundle();
        setError(t('sync.server.errors.conflict'));
      } else {
        setError(errorText(cause));
      }
    }
    setBusy(false);
  };

  const startInitiating = async (): Promise<void> => {
    setError('');
    setCopiedTarget(null);
    if (!token) {
      setError(t('sync.server.errors.unavailable'));
      return;
    }
    setBusy(true);
    try {
      const keypair = await generatePairingKeyPair();
      const created = await serverCreatePairing(baseUrl, token, fetchImpl, keypair.publicKey);
      const link = buildPairingLink(baseUrl, created.id, created.code);
      setInitState({
        id: created.id,
        link,
        privateKey: keypair.privateKey,
        publicKey: keypair.publicKey,
        approved: false,
      });
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const cancelInitiating = async (): Promise<void> => {
    const state = initState;
    if (!state) return;
    setInitState(null);
    setError('');
    if (!state.approved && token) {
      try {
        await serverCancelPairing(baseUrl, token, fetchImpl, state.id);
      } catch {
        // Already expired or consumed; nothing left to cancel.
      }
    }
  };

  const approveInitiating = async (): Promise<void> => {
    setError('');
    if (!initState?.joiner || !libraryKey || !token) return;
    setBusy(true);
    try {
      const pairingKey = await derivePairingKey(
        initState.privateKey,
        initState.joiner.publicKey,
        initState.id,
        initState.publicKey,
        initState.joiner.publicKey,
      );
      const wrapped = await wrapLibraryKeyForPairing(
        decodeLibraryKey(libraryKey),
        pairingKey,
        initState.id,
        initState.publicKey,
        initState.joiner.publicKey,
      );
      await serverApprovePairing(baseUrl, token, fetchImpl, initState.id, wrapped);
      setInitState((current) => (current ? { ...current, approved: true } : current));
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  // --- Recovery key reveal (shown once after creating a library) ---------
  if (recoveryKey) {
    return (
      <div className="server-panel">
        <p className="settings-section-title">{t('sync.server.recoveryTitle')}</p>
        <p className="hint">{t('sync.server.recoveryLede')}</p>
        <div className="setting-row is-field">
          <label htmlFor={`sync-server-recovery-${provider.id}`}>
            {t('sync.server.recoveryKey')}
          </label>
          <div className="server-actions">
            <code className="server-code" id={`sync-server-recovery-${provider.id}`} dir="ltr">
              {recoveryKey}
            </code>
            <button
              type="button"
              className="reader-action"
              onClick={() => void copyText(recoveryKey, 'recovery')}
            >
              {copiedTarget === 'recovery' ? t('sync.server.copied') : t('sync.server.copy')}
            </button>
          </div>
        </div>
        <label className="server-check">
          <input
            type="checkbox"
            checked={recoverySaved}
            onChange={(event) => setRecoverySaved(event.currentTarget.checked)}
          />
          {t('sync.server.recoverySaved')}
        </label>
        <div className="sync-card-footer">
          <button
            type="button"
            className="reader-action is-primary"
            disabled={!recoverySaved}
            onClick={() => {
              setRecoveryKey(null);
              setRecoverySaved(false);
              setCopiedTarget(null);
            }}
          >
            {t('sync.server.recoveryConfirm')}
          </button>
        </div>
        {error ? (
          <p className="sync-test-result is-error" role="status">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  // --- Configured view: encrypted sync is ready; pair more devices -------
  if (provider.hasToken && provider.hasLibraryKey) {
    return (
      <div className="server-panel">
        <p className="sync-test-result is-ok" role="status">
          {t('sync.server.readyTitle')}
        </p>
        <p className="hint">{t('sync.server.readyLede')}</p>
        <div className="setting-row">
          <span>{t('sync.server.summaryServer')}</span>
          <span className="hint" dir="ltr">
            {provider.baseUrl}
          </span>
        </div>
        <div className="setting-row">
          <span>{t('sync.server.summaryAccount')}</span>
          <span dir="auto">{provider.username || '—'}</span>
        </div>
        <div className="setting-row">
          <span>{t('sync.server.summaryDevice')}</span>
          <span dir="auto">{provider.deviceName || '—'}</span>
        </div>

        {initState ? (
          <div className="server-panel">
            <p className="settings-section-title">{t('sync.server.pairTitle')}</p>
            {initState.approved ? (
              <>
                <p className="hint" role="status">
                  {t('sync.server.pairApproved')}
                </p>
                <div className="sync-card-footer">
                  <button
                    type="button"
                    className="reader-action"
                    onClick={() => {
                      setInitState(null);
                      setCopiedTarget(null);
                      setError('');
                    }}
                  >
                    {t('sync.server.done')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="hint">{t('sync.server.pairLede')}</p>
                <div className="setting-row is-field">
                  <label htmlFor={`sync-server-pair-link-${provider.id}`}>
                    {t('sync.server.pairLinkLabel')}
                  </label>
                  <div className="server-actions">
                    <code
                      className="server-code"
                      id={`sync-server-pair-link-${provider.id}`}
                      dir="ltr"
                    >
                      {initState.link}
                    </code>
                    <button
                      type="button"
                      className="reader-action"
                      onClick={() => void copyText(initState.link, 'link')}
                    >
                      {copiedTarget === 'link' ? t('sync.server.copied') : t('sync.server.copy')}
                    </button>
                  </div>
                </div>
                {initState.joiner ? (
                  <>
                    <p className="hint">
                      {t('sync.server.pairJoined', { device: initState.joiner.deviceName })}
                    </p>
                    <div className="setting-row">
                      <span>{t('sync.server.pairSasLabel')}</span>
                      <code className="server-code server-sas" dir="ltr">
                        {initState.sas}
                      </code>
                    </div>
                    <div className="sync-card-footer">
                      <button
                        type="button"
                        className="reader-action"
                        disabled={busy}
                        onClick={() => void cancelInitiating()}
                      >
                        {t('sync.server.pairCancel')}
                      </button>
                      <button
                        type="button"
                        className="reader-action is-primary"
                        disabled={busy || !libraryKey || !token}
                        onClick={() => void approveInitiating()}
                      >
                        {busy ? t('sync.server.working') : t('sync.server.pairApprove')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="hint" role="status">
                      {t('sync.server.pairWaiting')}
                    </p>
                    <div className="sync-card-footer">
                      <button
                        type="button"
                        className="reader-action"
                        disabled={busy}
                        onClick={() => void cancelInitiating()}
                      >
                        {t('sync.server.pairCancel')}
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="sync-card-footer">
            <button
              type="button"
              className="reader-action"
              disabled={busy || !token}
              onClick={() => void startInitiating()}
            >
              {t('sync.server.pairDevice')}
            </button>
          </div>
        )}
        {error ? (
          <p className="sync-test-result is-error" role="status">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  // --- Signed in: library key setup / unlock -----------------------------
  if (provider.hasToken || token) {
    if (joinState) return null;
    return (
      <div className="server-panel">
        {keyPhase === 'loading' || keyPhase === 'idle' ? (
          <p className="hint" role="status">
            {t('sync.server.working')}
          </p>
        ) : null}
        {keyPhase === 'create' ? (
          <>
            <p className="settings-section-title">{t('sync.server.keyTitleCreate')}</p>
            <p className="hint">{t('sync.server.keyLedeCreate')}</p>
            <div className="setting-row is-field">
              <label htmlFor={`sync-server-pass-${provider.id}`}>
                {t('sync.server.keyPassphrase')}
              </label>
              <input
                className="text-input"
                id={`sync-server-pass-${provider.id}`}
                type="password"
                dir="ltr"
                value={passphrase}
                autoComplete="new-password"
                disabled={busy}
                onChange={(event) => setPassphrase(event.currentTarget.value)}
              />
            </div>
            <div className="setting-row is-field">
              <label htmlFor={`sync-server-pass-confirm-${provider.id}`}>
                {t('sync.server.keyConfirm')}
              </label>
              <input
                className="text-input"
                id={`sync-server-pass-confirm-${provider.id}`}
                type="password"
                dir="ltr"
                value={confirm}
                autoComplete="new-password"
                disabled={busy}
                onChange={(event) => setConfirm(event.currentTarget.value)}
              />
            </div>
            <div className="sync-card-footer">
              <button
                type="button"
                className="reader-action is-primary"
                disabled={busy}
                onClick={() => void createLibrary()}
              >
                {busy ? t('sync.server.working') : t('sync.server.createLibrary')}
              </button>
            </div>
          </>
        ) : null}
        {keyPhase === 'unlock' && keyBundle ? (
          <>
            <p className="settings-section-title">
              {keyMode === 'recover'
                ? t('sync.server.keyTitleRecover')
                : t('sync.server.keyTitleUnlock')}
            </p>
            <p className="hint">
              {keyMode === 'recover'
                ? t('sync.server.keyLedeRecover')
                : t('sync.server.keyLedeUnlock')}
            </p>
            {keyMode === 'recover' ? (
              <>
                <div className="setting-row is-field">
                  <label htmlFor={`sync-server-recovery-input-${provider.id}`}>
                    {t('sync.server.recoveryInput')}
                  </label>
                  <input
                    className="text-input"
                    id={`sync-server-recovery-input-${provider.id}`}
                    type="text"
                    dir="ltr"
                    value={recoveryInput}
                    autoComplete="off"
                    disabled={busy}
                    onChange={(event) => setRecoveryInput(event.currentTarget.value)}
                  />
                </div>
                <div className="setting-row is-field">
                  <label htmlFor={`sync-server-new-pass-${provider.id}`}>
                    {t('sync.server.newPassphrase')}
                  </label>
                  <input
                    className="text-input"
                    id={`sync-server-new-pass-${provider.id}`}
                    type="password"
                    dir="ltr"
                    value={newPassphrase}
                    autoComplete="new-password"
                    disabled={busy}
                    onChange={(event) => setNewPassphrase(event.currentTarget.value)}
                  />
                </div>
                <div className="setting-row is-field">
                  <label htmlFor={`sync-server-new-pass-confirm-${provider.id}`}>
                    {t('sync.server.keyConfirm')}
                  </label>
                  <input
                    className="text-input"
                    id={`sync-server-new-pass-confirm-${provider.id}`}
                    type="password"
                    dir="ltr"
                    value={confirm}
                    autoComplete="new-password"
                    disabled={busy}
                    onChange={(event) => setConfirm(event.currentTarget.value)}
                  />
                </div>
              </>
            ) : (
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-unlock-pass-${provider.id}`}>
                  {t('sync.server.keyPassphrase')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-unlock-pass-${provider.id}`}
                  type="password"
                  dir="ltr"
                  value={passphrase}
                  autoComplete="current-password"
                  disabled={busy}
                  onChange={(event) => setPassphrase(event.currentTarget.value)}
                />
              </div>
            )}
            <div className="sync-card-footer">
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => {
                  setKeyMode(keyMode === 'recover' ? 'unlock' : 'recover');
                  setError('');
                  setConfirm('');
                }}
              >
                {keyMode === 'recover'
                  ? t('sync.server.usePassphrase')
                  : t('sync.server.useRecovery')}
              </button>
              <button
                type="button"
                className="reader-action is-primary"
                disabled={busy}
                onClick={() => void (keyMode === 'recover' ? recoverLibrary() : unlockLibrary())}
              >
                {busy
                  ? t('sync.server.working')
                  : keyMode === 'recover'
                    ? t('sync.server.recover')
                    : t('sync.server.unlock')}
              </button>
            </div>
          </>
        ) : null}
        {error ? (
          <p className="sync-test-result is-error" role="status">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  // --- Signed out: server URL, device name, and auth/pairing ------------
  return (
    <div className="server-panel">
      <div className="setting-row is-field">
        <label htmlFor={`sync-server-url-${provider.id}`}>{t('sync.server.url')}</label>
        <input
          className="text-input"
          id={`sync-server-url-${provider.id}`}
          type="url"
          dir="ltr"
          value={provider.baseUrl}
          placeholder="https://sync.example.com"
          autoComplete="off"
          disabled={busy || Boolean(joinState)}
          onChange={(event) => patchProvider({ baseUrl: event.currentTarget.value })}
        />
      </div>
      <p className="hint sync-field-hint">{t('sync.server.urlHint')}</p>
      <div className="setting-row is-field">
        <label htmlFor={`sync-server-device-${provider.id}`}>{t('sync.server.deviceName')}</label>
        <input
          className="text-input"
          id={`sync-server-device-${provider.id}`}
          type="text"
          value={deviceName}
          placeholder={t('sync.server.deviceNamePlaceholder')}
          autoComplete="off"
          disabled={busy || Boolean(joinState)}
          onChange={(event) => setDeviceName(event.currentTarget.value)}
          onBlur={() => patchProvider({ deviceName: deviceName.trim() })}
        />
      </div>

      {joinState ? (
        <div className="server-panel">
          <p className="hint" role="status">
            {t('sync.server.pairJoinerWaiting')}
          </p>
          <div className="setting-row">
            <span>{t('sync.server.pairJoinerSas')}</span>
            <code className="server-code server-sas" dir="ltr">
              {joinState.sas}
            </code>
          </div>
          <div className="sync-card-footer">
            <button
              type="button"
              className="reader-action"
              onClick={() => {
                setJoinState(null);
                setBusy(false);
                setError('');
              }}
            >
              {t('sync.server.pairCancel')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="server-tabs" role="tablist" aria-label={t('sync.providerHameshServer')}>
            {(['login', 'invite', 'pair'] as AuthMode[]).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={mode === tab}
                className={mode === tab ? 'reader-action is-selected' : 'reader-action'}
                disabled={busy}
                onClick={() => {
                  setMode(tab);
                  setError('');
                }}
              >
                {t(
                  tab === 'login'
                    ? 'sync.server.tabLogin'
                    : tab === 'invite'
                      ? 'sync.server.tabInvite'
                      : 'sync.server.tabPair',
                )}
              </button>
            ))}
          </div>

          {mode === 'login' ? (
            <>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-user-${provider.id}`}>
                  {t('sync.server.username')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-user-${provider.id}`}
                  type="text"
                  dir="ltr"
                  value={username}
                  autoComplete="username"
                  disabled={busy}
                  onChange={(event) => setUsername(event.currentTarget.value)}
                />
              </div>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-pass-${provider.id}`}>
                  {t('sync.server.password')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-pass-${provider.id}`}
                  type="password"
                  dir="ltr"
                  value={password}
                  autoComplete="current-password"
                  disabled={busy}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                />
              </div>
              <div className="sync-card-footer">
                <button
                  type="button"
                  className="reader-action is-primary"
                  disabled={busy}
                  onClick={() => void signIn()}
                >
                  {busy ? t('sync.server.working') : t('sync.server.signIn')}
                </button>
              </div>
            </>
          ) : null}

          {mode === 'invite' ? (
            <>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-invite-${provider.id}`}>
                  {t('sync.server.inviteCode')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-invite-${provider.id}`}
                  type="text"
                  dir="ltr"
                  value={inviteCode}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(event) => setInviteCode(event.currentTarget.value)}
                />
              </div>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-user-${provider.id}`}>
                  {t('sync.server.username')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-user-${provider.id}`}
                  type="text"
                  dir="ltr"
                  value={username}
                  autoComplete="username"
                  disabled={busy}
                  onChange={(event) => setUsername(event.currentTarget.value)}
                />
              </div>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-pass-${provider.id}`}>
                  {t('sync.server.password')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-pass-${provider.id}`}
                  type="password"
                  dir="ltr"
                  value={password}
                  autoComplete="new-password"
                  disabled={busy}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                />
              </div>
              <div className="sync-card-footer">
                <button
                  type="button"
                  className="reader-action is-primary"
                  disabled={busy}
                  onClick={() => void redeemInvite()}
                >
                  {busy ? t('sync.server.working') : t('sync.server.redeem')}
                </button>
              </div>
            </>
          ) : null}

          {mode === 'pair' ? (
            <>
              <div className="setting-row is-field">
                <label htmlFor={`sync-server-pair-input-${provider.id}`}>
                  {t('sync.server.pairLink')}
                </label>
                <input
                  className="text-input"
                  id={`sync-server-pair-input-${provider.id}`}
                  type="text"
                  dir="ltr"
                  value={pairLink}
                  placeholder="hamesh://pair?…"
                  autoComplete="off"
                  disabled={busy}
                  onChange={(event) => setPairLink(event.currentTarget.value)}
                />
              </div>
              <p className="hint sync-field-hint">{t('sync.server.pairLinkHint')}</p>
              <div className="sync-card-footer">
                <button
                  type="button"
                  className="reader-action is-primary"
                  disabled={busy}
                  onClick={() => void pairFromLink()}
                >
                  {busy ? t('sync.server.working') : t('sync.server.pairDevice')}
                </button>
              </div>
            </>
          ) : null}
        </>
      )}
      {error ? (
        <p className="sync-test-result is-error" role="status">
          {error}
        </p>
      ) : null}
    </div>
  );
};
