import { createContext, useCallback, useContext } from 'react';
import en from './en.json';
import hu from './hu.json';

const dictionaries = { en, hu };
export const LANGUAGES = ['hu', 'en'];

export function systemLanguage() {
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language || 'en'];
  for (const l of langs) {
    const code = l.toLowerCase().slice(0, 2);
    if (dictionaries[code]) return code;
  }
  return 'en';
}

const I18nContext = createContext('en');

export function I18nProvider({ language, children }) {
  return <I18nContext.Provider value={language}>{children}</I18nContext.Provider>;
}

/** The current UI language code ('hu' | 'en'). */
export function useLanguage() {
  return useContext(I18nContext);
}

/** Returns t(key, vars) for the current language, falling back to English, then the key. */
export function useT() {
  const lang = useContext(I18nContext);
  return useCallback(
    (key, vars) => {
      let s = dictionaries[lang]?.[key] ?? en[key] ?? key;
      if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
      return s;
    },
    [lang],
  );
}

/** Human-readable text for a ProtocolError / Error. */
export function errorText(t, err) {
  if (!err) return '';
  const key = `error.${err.code}`;
  const s = t(key, { message: err.message });
  return s === key ? t('error.generic', { message: err.message }) : s;
}
