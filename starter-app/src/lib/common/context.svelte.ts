//==============================================================================
// context.svelte.ts - the app's CLIENT Context object (the `context.t()` i18n
// pattern).
//
// One object, threaded everywhere, carrying the current language and the `t()`
// inline translator. Every label in the app goes through `context.t(en, fr, de,
// es, ja)`, so switching the language re-renders reactively. The languages and
// the translation itself ({name} placeholders) live in i18n.ts.
//
// This is the APP's own client context and its OWN language, separate from the
// assistant's (the assistant has its own Context in the core). The app owns its
// language: it is persisted in the app's own database and seeded on the server
// (+layout.server.ts), which +layout.svelte hands to this Context; the Settings
// switch it live. The SERVER counterpart lives in
// lib/server/context.ts (same t(en, fr, de, es, ja) shape, used by the
// backend + repositories/services).
//==============================================================================

import { getContext, setContext } from 'svelte';
import { DEFAULT_LANG, type Lang, normalizeLang, translate } from './i18n';

export { LANGS, langName } from './i18n';

/**
 * The app Context. `lang` is reactive ($state), so `context.t(...)` in the
 * markup re-evaluates the instant the language changes - no reload needed.
 */
export class Context {
  #lang: Lang = $state(DEFAULT_LANG);

  getCurrentLang(): Lang {
    return this.#lang;
  }

  /**
   * Set the current language (the app's own setting, in its Settings).
   */
  setLang(value: unknown) {
    this.#lang = normalizeLang(value);
  }

  /**
   * Inline translation, one text per language: context.t('Left panel',
   * 'Panneau de gauche', 'Linker Bereich', 'Panel izquierdo', '左パネル'),
   * each value inline in its text.
   */
  t(enLabel: string, frLabel: string, deLabel: string, esLabel: string, jaLabel: string): string {
    return translate(this.#lang, enLabel, frLabel, deLabel, esLabel, jaLabel);
  }
}

const CONTEXT_KEY = Symbol('APP_CONTEXT');

/**
 * Get (or lazily create) the app Context for the current component tree. Shared
 * via Svelte's own context so every component gets the same language + `t()`.
 * Pass the server-seeded `initialLang` (from +layout.server.ts, via
 * +layout.svelte) on the FIRST call so the first render is already in the right
 * language; later calls (e.g. in a page) just retrieve the same instance.
 */
export function getAppContext(initialLang?: unknown): Context {
  let context = getContext<Context | undefined>(CONTEXT_KEY);
  if (!context) {
    context = new Context();
    if (initialLang) context.setLang(initialLang);
    setContext(CONTEXT_KEY, context);
  }
  return context;
}
