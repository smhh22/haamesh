import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDialogFocus } from '../hooks/useDialogFocus';
import { readAppProxy, saveAppProxy } from '../services/httpFetch';
import { readLinkSizeCapMb, saveLinkSizeCapMb } from '../services/linkImport';
import { formatStartupRun, readLastStartupRun } from '../services/startupTrace';
import {
  checkForUpdate,
  installUpdate,
  supportsInAppUpdate,
  UpdateError,
} from '../services/updater';
import { type PdfSpread, useReaderSettings } from '../stores/readerSettingsStore';
import { type UiTheme, useUiStore } from '../stores/uiStore';
import { MarkdownView } from './MarkdownView';
import { ShortcutsList } from './ShortcutsList';
import { SyncSettings } from './SyncSettings';
import { TranslationSettings } from './TranslationSettings';

interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
}

type SettingsSection =
  | 'general'
  | 'shortcuts'
  | 'translation'
  | 'sync'
  | 'updates'
  | 'advanced'
  | 'about';

const PDF_SPREADS: ReadonlyArray<PdfSpread> = ['auto', 'single', 'double'];

const SECTIONS: ReadonlyArray<{ id: SettingsSection; labelKey: string }> = [
  { id: 'general', labelKey: 'settings.general' },
  { id: 'shortcuts', labelKey: 'shortcuts.title' },
  { id: 'translation', labelKey: 'settings.translation' },
  { id: 'sync', labelKey: 'sync.title' },
  { id: 'updates', labelKey: 'settings.updates' },
  { id: 'advanced', labelKey: 'settings.advanced' },
  { id: 'about', labelKey: 'settings.about' },
];

const GeneralSection = () => {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const setTheme = useUiStore((state) => state.setTheme);
  const locale = useUiStore((state) => state.locale);
  const setLocale = useUiStore((state) => state.setLocale);
  const pdfSpread = useReaderSettings((state) => state.pdfSpread);
  const setPdfSpread = useReaderSettings((state) => state.setPdfSpread);

  return (
    <>
      <div className="setting-row">
        <span>{t('settings.theme')}</span>
        <div className="setting-controls">
          {(['system', 'light', 'dark'] as UiTheme[]).map((option) => (
            <button
              key={option}
              type="button"
              className={theme === option ? 'reader-action is-selected' : 'reader-action'}
              aria-pressed={theme === option}
              onClick={() => setTheme(option)}
            >
              {t(`settings.themes.${option}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-row">
        <span>{t('settings.language')}</span>
        <button
          type="button"
          className="reader-action"
          onClick={() => setLocale(locale === 'fa' ? 'en' : 'fa')}
        >
          {locale === 'fa' ? 'English' : 'فارسی'}
        </button>
      </div>
      <div className="setting-row">
        <span>{t('settings.pdfSpread')}</span>
        <div className="setting-controls">
          {PDF_SPREADS.map((mode) => (
            <button
              key={mode}
              type="button"
              className={pdfSpread === mode ? 'reader-action is-selected' : 'reader-action'}
              aria-pressed={pdfSpread === mode}
              onClick={() => setPdfSpread(mode)}
            >
              {t(`settings.pdfSpreadOptions.${mode}`)}
            </button>
          ))}
        </div>
      </div>
      <p className="hint">{t('settings.pdfSpreadHint')}</p>
    </>
  );
};

/**
 * Network path and download limits. Most readers never need these, so they
 * sit in their own section below the everyday preferences.
 */
const AdvancedSection = () => {
  const { t } = useTranslation();
  // The app-level proxy backs every sync/translation connection that has no
  // per-provider value; read at each request, so it applies without a restart
  // (the updater's own client is separate and documented as not proxied).
  const [proxyDraft, setProxyDraft] = useState(() => readAppProxy());
  // Link downloads are capped by a device-local limit (ADR-0026); 0 means no
  // cap. Kept as a draft so typing does not rewrite storage per keystroke.
  const [linkCapDraft, setLinkCapDraft] = useState(() => String(readLinkSizeCapMb()));

  return (
    <>
      <div className="setting-row is-field">
        <label htmlFor="app-proxy">{t('settings.networkProxy')}</label>
        <input
          id="app-proxy"
          className="text-input"
          type="text"
          dir="ltr"
          value={proxyDraft}
          placeholder="socks5h://host:port"
          onChange={(event) => {
            setProxyDraft(event.currentTarget.value);
            saveAppProxy(event.currentTarget.value);
          }}
        />
      </div>
      <p className="hint">{t('settings.networkProxyHint')}</p>
      <div className="setting-row is-field">
        <label htmlFor="link-size-cap">{t('settings.linkSizeCap')}</label>
        <input
          id="link-size-cap"
          className="text-input"
          type="number"
          min={0}
          step={256}
          value={linkCapDraft}
          onChange={(event) => {
            setLinkCapDraft(event.currentTarget.value);
            const value = Number(event.currentTarget.value);
            if (Number.isFinite(value) && value >= 0) saveLinkSizeCapMb(value);
          }}
        />
      </div>
      <p className="hint">{t('settings.linkSizeCapHint')}</p>
    </>
  );
};

const UpdatesSection = () => {
  const { t } = useTranslation();
  const [version, setVersion] = useState('');
  const [updateMessage, setUpdateMessage] = useState('');
  const [pendingUpdate, setPendingUpdate] = useState<{
    version: string;
    notes: string | null;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    if (!supportsInAppUpdate()) return;
    void import('@tauri-apps/api/app')
      .then(({ getVersion }) => getVersion())
      .then(setVersion)
      .catch(() => setVersion(''));
  }, []);

  const checkUpdates = async () => {
    setChecking(true);
    setUpdateMessage('');
    setPendingUpdate(null);
    const result = await checkForUpdate();
    if (result.status === 'error') {
      setUpdateMessage(t('settings.checkFailed'));
    } else if (result.status === 'current') {
      setUpdateMessage(t('settings.upToDate'));
    } else {
      setPendingUpdate({ version: result.version, notes: result.notes });
    }
    setChecking(false);
  };

  // A manual check reports availability first; installing is a second click.
  const installPending = async () => {
    if (!pendingUpdate) return;
    setInstalling(true);
    setUpdateMessage('');
    try {
      const outcome = await installUpdate(pendingUpdate.version);
      if (outcome === 'prompt') {
        setUpdateMessage(t('update.installPrompt'));
        setInstalling(false);
      }
    } catch (error) {
      if (error instanceof UpdateError) {
        setUpdateMessage(
          t(`update.errors.${error.code}`, { defaultValue: t('update.errors.install_failed') }),
        );
      } else {
        setUpdateMessage(error instanceof Error ? error.message : String(error));
      }
      setInstalling(false);
    }
  };

  return (
    <>
      <div className="setting-row">
        <span>
          {t('settings.version')} {version || '—'}
        </span>
        <button
          type="button"
          className="reader-action"
          disabled={checking || !supportsInAppUpdate()}
          onClick={() => void checkUpdates()}
        >
          {checking ? t('sync.working') : t('settings.checkUpdates')}
        </button>
      </div>
      {pendingUpdate ? (
        <div className="setting-row">
          <div className="update-summary">
            {t('settings.updateAvailable', { version: pendingUpdate.version })}
            {pendingUpdate.notes ? (
              <div className="update-notes" id="settings-update-notes" role="tooltip">
                <strong>{t('update.notes')}</strong>
                {/* English upstream notes stay LTR in the Persian UI. */}
                <MarkdownView
                  source={pendingUpdate.notes}
                  dir="ltr"
                  className="update-notes-body"
                />
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="reader-action is-primary update-install"
            aria-describedby={pendingUpdate.notes ? 'settings-update-notes' : undefined}
            disabled={installing}
            onClick={() => void installPending()}
          >
            {installing ? t('update.installing') : t('update.install')}
          </button>
        </div>
      ) : null}
      {updateMessage ? <p className="hint">{updateMessage}</p> : null}
    </>
  );
};

const AboutSection = () => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  // Last launch's milestones; the trace is what makes the reported Windows
  // startup freeze diagnosable from a user's paste alone.
  const run = readLastStartupRun();
  const copyTrace = async (): Promise<void> => {
    if (!run) return;
    try {
      await navigator.clipboard.writeText(formatStartupRun(run));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <>
      <p className="hint">{t('settings.aboutText')}</p>
      {run ? (
        <>
          <p className="settings-section-title">{t('settings.startupTrace')}</p>
          <pre className="startup-trace-log" dir="ltr">
            {formatStartupRun(run)}
          </pre>
          <button type="button" className="reader-action" onClick={() => void copyTrace()}>
            {copied ? t('settings.startupTraceCopied') : t('settings.startupTraceCopy')}
          </button>
        </>
      ) : null}
    </>
  );
};

/**
 * App-level settings with sidebar navigation (general, sync, updates, about).
 * Reachable from the library header; Esc and the backdrop close it.
 */
export const SettingsDialog = ({ open, onClose }: SettingsDialogProps) => {
  const { t } = useTranslation();
  const [active, setActive] = useState<SettingsSection>('general');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(open, dialogRef);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    // The backdrop is presentational; clicks outside the dialog close it.
    const onPointerDown = (event: PointerEvent) => {
      const dialog = dialogRef.current;
      if (dialog && !dialog.contains(event.target as Node)) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const title = t(
    SECTIONS.find((section) => section.id === active)?.labelKey ?? 'settings.general',
  );

  return (
    <div className="settings-backdrop settings-page">
      <div
        ref={dialogRef}
        className="settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
      >
        <header className="settings-top">
          <span className="settings-brand">Hāmesh</span>
          <span className="settings-sep" aria-hidden="true">
            /
          </span>
          <h2>{t('settings.title')}</h2>
          {/* The library's own settings page: "Back to reading" promised a book
              underneath that is not there. */}
          <button type="button" className="settings-close" onClick={onClose}>
            {t('settings.close')}
          </button>
        </header>

        <div className="settings-layout">
          <nav className="settings-nav" aria-label={t('settings.title')}>
            <p className="settings-nav-label">{t('settings.preferences')}</p>
            {SECTIONS.map((section) => (
              <button
                key={section.id}
                type="button"
                className={
                  active === section.id ? 'settings-nav-item is-active' : 'settings-nav-item'
                }
                data-shortcuts={section.id === 'shortcuts' ? 'true' : undefined}
                aria-current={active === section.id || undefined}
                onClick={() => setActive(section.id)}
              >
                {t(section.labelKey)}
              </button>
            ))}
          </nav>

          <section className="settings-content" aria-label={title}>
            <h3 className="settings-section-heading">{title}</h3>
            <p className="settings-section-lede">{t(`settings.ledes.${active}`)}</p>
            {active === 'general' ? <GeneralSection /> : null}
            {active === 'shortcuts' ? <ShortcutsList /> : null}
            {active === 'translation' ? <TranslationSettings /> : null}
            {active === 'sync' ? <SyncSettings showHeading={false} showLede={false} /> : null}
            {active === 'updates' ? <UpdatesSection /> : null}
            {active === 'advanced' ? <AdvancedSection /> : null}
            {active === 'about' ? <AboutSection /> : null}
          </section>
        </div>
      </div>
    </div>
  );
};
