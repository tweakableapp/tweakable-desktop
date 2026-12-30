// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// context.svelte.ts - the assistant panel's Context object.
//
// A single object, passed around, that carries the current language and the
// `t()` inline-translation helper. The panel builds ONE Context and threads it
// everywhere, so every label goes through `context.t(en, fr, de, es, ja)` and
// switching the language re-renders the whole panel reactively.
//
// This is the ASSISTANT's context (and its own language), deliberately separate
// from the app's context/language - the two never share a setting (the
// assistant's Settings and the app's own settings are two separate surfaces).
// The SvelteKit starter app has its own Context in
// src/lib/common/context.svelte.ts.
//==============================================================================

import { getContext, setContext } from 'svelte';
import { DEFAULT_LANG, type Lang, normalizeLang, translate } from '../../src/i18n';

export type { Translate } from '../../src/i18n';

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

  /**
   * Set the current language (from the stored assistant setting). Coerced to an
   * offered Lang.
   */
  public setLang(value: unknown): void {
    this._lang = normalizeLang(value);
  }

  /**
   * Inline translation, one text per language - English, French, German,
   * Spanish, Japanese:
   *   context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')
   * A value is inline in each text (`${n}`).
   */
  public t(
    enLabel: string,
    frLabel: string,
    deLabel: string,
    esLabel: string,
    jaLabel: string,
  ): string {
    return translate(this._lang, enLabel, frLabel, deLabel, esLabel, jaLabel);
  }
}

const CONTEXT_KEY = Symbol('ASSISTANT_CONTEXT');

/**
 * Get (or lazily create) the assistant Context for the current component tree.
 * A single instance is shared via Svelte's own context, so every component of
 * the panel gets the same language + `t()`.
 */
export function getAssistantContext(): Context {
  let context = getContext<Context>(CONTEXT_KEY);
  if (!context) {
    context = new Context();
    setContext(CONTEXT_KEY, context);
  }
  return context;
}
