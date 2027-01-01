import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';
import fa from './locales/fa.json';

/** Where the library remembers an explicit language choice (see `stores/uiStore`). */
const LOCALE_KEY = 'hamesh.ui.locale';

/**
 * The locale to start in: the user's explicit choice when they made one,
 * otherwise the device language. A Persian phone must not land in English on
 * first run; an explicit choice is never overridden by the device.
 */
export const initialLocale = (): 'en' | 'fa' => {
  try {
    const stored = localStorage.getItem(LOCALE_KEY);
    if (stored === 'fa' || stored === 'en') return stored;
  } catch {
    // Storage unavailable: fall through to the device language.
  }
  const languages =
    typeof navigator === 'undefined'
      ? []
      : navigator.languages?.length
        ? navigator.languages
        : [navigator.language];
  return languages.some((language) => language.toLowerCase().startsWith('fa')) ? 'fa' : 'en';
};

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    fa: { translation: fa },
  },
  lng: initialLocale(),
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false,
  },
});

export default i18n;
