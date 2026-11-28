//==============================================================================
// context.svelte.ts - the app's CLIENT Context object (the `context.t()` i18n
// pattern).
//
// One object, threaded everywhere, carrying the current language and the `t()`
// inline translator. Every label in the app goes through `context.t(en, fr)`,
// so switching the language re-renders reactively.
//
// This is the APP's own client context and its OWN language, separate from the
// assistant's (the assistant has its own Context in the core). The app owns its
// language: it is persisted in the app's own database and seeded on the server
// (+layout.server.ts), which +layout.svelte hands to this Context; Settings >
// General switches it live. The SERVER counterpart lives in
// lib/server/context.ts (same t(en, fr) shape, used by the backend +
// repositories/services).
//==============================================================================

import { getContext, setContext } from 'svelte';

/**
 * Supported interface languages: English and French.
 */
export const Lang = Object.freeze({ en: 'en', fr: 'fr' });

export const DEFAULT_LANG = Lang.en;

export type LangCode = (typeof Lang)[keyof typeof Lang];

/**
 * Coerce anything to a valid language - default English.
 */
export function normalizeLang(value: unknown): LangCode {
  return value === Lang.fr ? Lang.fr : Lang.en;
}

/**
 * Inline translation, English first then French.
 */
export function tt(langOrContext: Context | string, enLabel: string, frLabel: string) {
  const lang = langOrContext instanceof Context ? langOrContext.getCurrentLang() : langOrContext;
  return lang === Lang.fr ? frLabel : enLabel;
}

/**
 * The app Context. `lang` is reactive ($state), so `context.t(...)` in the
 * markup re-evaluates the instant the language changes - no reload needed.
 */
export class Context {
  #lang: LangCode = $state(DEFAULT_LANG);

  getCurrentLang() {
    return this.#lang;
  }

  getDefaultLang() {
    return DEFAULT_LANG;
  }

  /**
   * Set the current language (the app's own setting, Settings > General).
   */
  setLang(value: unknown) {
    this.#lang = normalizeLang(value);
  }

  /**
   * Inline translation, English first: context.t('Left panel', 'Panneau de
   * gauche').
   */
  t(enLabel: string, frLabel: string) {
    return tt(this.#lang, enLabel, frLabel);
  }

  /**
   * Translate against an explicit language rather than the current one.
   */
  tt(lang: Context | string, enLabel: string, frLabel: string) {
    return tt(lang, enLabel, frLabel);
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
