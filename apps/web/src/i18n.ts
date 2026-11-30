import { bundlesByTag, createSpaI18n } from '@rexezuge/web/i18n';
import en from './locales/en/translation.json';

export const LANGUAGE_STORAGE_KEY = 'agent-router-lng';

/**
The languages the SPA ships a bundle for. The selector offers exactly these; a language with no bundle cannot be
chosen, where the old twelve-entry list offered ten that failed to load.
*/
export const spaI18n = createSpaI18n({
  supported: ['en', 'zh-CN'],
  fallback: 'en',
  resources: { en },
  // Static glob so Vite emits one chunk per locale instead of a variable dynamic import.
  loaders: bundlesByTag(import.meta.glob('./locales/*/translation.json')),
  storageKey: LANGUAGE_STORAGE_KEY,
});

export const SUPPORTED_LANGUAGES = spaI18n.supported;
export const normalizeLanguage = (tag: string | null | undefined): string => spaI18n.normalize(tag);
