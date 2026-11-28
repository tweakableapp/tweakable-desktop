// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// context.svelte.ts - the assistant panel's Context object.
//
// A port of the website's `context` pattern: a single object, passed around,
// that carries the current language and the `t()` inline-translation helper.
// The panel builds ONE Context and threads it everywhere, so every label goes
// through `context.t(en, fr)` and switching the language re-renders the whole
// panel reactively.
//
// This is the ASSISTANT's context (and its own language), deliberately separate
// from the app's context/language - the two never share a setting (the
// assistant's Settings and the app's own settings are two separate surfaces).
// The SvelteKit starter app has its own port in
// src/lib/common/context.svelte.ts.
//==============================================================================

import { getContext, setContext } from 'svelte';

/**
 * Supported interface languages. Kept in sync with the website's Lang enum (en,
 * fr).
 */
export enum Lang {
  en = 'en',
  fr = 'fr',
}

export const DEFAULT_LANG: Lang = Lang.en;

/**
 * Coerce anything (a stored value, an IPC payload) to a valid Lang - default
 * English.
 */
export function normalizeLang(value: unknown): Lang {
  return value === 'fr' || value === Lang.fr ? Lang.fr : Lang.en;
}

/**
 * Inline translation, English first then French - the same argument order as
 * the website's `tt` / `context.t`. Given a Lang OR a Context, returns the
 * right string.
 */
export function tt(langOrContext: Lang | Context, enLabel: string, frLabel: string): string {
  const lang = langOrContext instanceof Context ? langOrContext.getCurrentLang() : langOrContext;
  return lang === Lang.fr ? frLabel : enLabel;
}

/**
 * The assistant panel Context. Its `lang` is reactive ($state), so
 * `context.t(...)` calls in the markup re-evaluate the moment the language
 * changes - no reload needed.
 */
export class Context {
  private _lang: Lang = $state(DEFAULT_LANG);

  public getCurrentLang(): Lang {
    return this._lang;
  }

  public getDefaultLang(): Lang {
    return DEFAULT_LANG;
  }

  /**
   * Set the current language (from the stored assistant setting). Coerced to a
   * valid Lang.
   */
  public setLang(value: unknown): void {
    this._lang = normalizeLang(value);
  }

  /**
   * Inline translation. Always English first, then French - matches the
   * website:
   *   context.t('Settings', 'Paramètres')
   */
  public t(enLabel: string, frLabel: string): string {
    return tt(this._lang, enLabel, frLabel);
  }

  /**
   * Translate against an explicit language rather than the current one.
   */
  public tt(lang: Lang, enLabel: string, frLabel: string): string {
    return tt(lang, enLabel, frLabel);
  }
}

/**
 * What a pure helper needs from the Context (format.ts, linked-folder-text.ts,
 * git-dialog.ts): the translation only, so a unit test passes a plain `{ t }`.
 */
export type Translate = Pick<Context, 't'>;

const CONTEXT_KEY = Symbol('ASSISTANT_CONTEXT');

/**
 * Get (or lazily create) the assistant Context for the current component tree,
 * the way the website's getContextClient() does. A single instance is shared
 * via Svelte's own context, so every component of the panel gets the same
 * language + `t()`.
 */
export function getAssistantContext(): Context {
  let context = getContext<Context>(CONTEXT_KEY);
  if (!context) {
    context = new Context();
    setContext(CONTEXT_KEY, context);
  }
  return context;
}
