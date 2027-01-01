import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stored = new Map<string, string>();

const fakeStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
};
vi.mock('i18next', () => ({ default: { use: () => ({ init: () => Promise.resolve() }) } }));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => undefined } }));
vi.mock('./locales/en.json', () => ({ default: {} }));
vi.mock('./locales/fa.json', () => ({ default: {} }));

const agent = (languages: string[]) =>
  Object.defineProperty(navigator, 'languages', { value: languages, configurable: true });

describe('initialLocale', () => {
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('localStorage', fakeStorage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('follows the device language on first run', async () => {
    agent(['fa-IR', 'en-US']);
    expect((await import('./i18n')).initialLocale()).toBe('fa');
    vi.resetModules();
    agent(['en-US']);
    expect((await import('./i18n')).initialLocale()).toBe('en');
    vi.resetModules();
    agent(['de-DE', 'fa']);
    expect((await import('./i18n')).initialLocale()).toBe('fa');
  });

  it('never overrides an explicit choice', async () => {
    agent(['fa-IR']);
    stored.set('hamesh.ui.locale', 'en');
    expect((await import('./i18n')).initialLocale()).toBe('en');
    stored.set('hamesh.ui.locale', 'fa');
    agent(['en-US']);
    expect((await import('./i18n')).initialLocale()).toBe('fa');
  });

  it('ignores an unknown stored value', async () => {
    agent(['en-GB']);
    stored.set('hamesh.ui.locale', 'klingon');
    expect((await import('./i18n')).initialLocale()).toBe('en');
  });
});
