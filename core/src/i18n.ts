// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// i18n.ts - the core's interface languages and its one translation function,
// shared by the main process (context-server.ts) and the assistant panel
// (shell/src/context.svelte.ts, which bundles this file). Pure: no Node or
// Electron API, so the panel can import it.
//
// Every label is written with one text per language, in this order: English,
// French, German, Spanish, Japanese: `context.t('Settings', 'Paramètres',
// 'Einstellungen', 'Ajustes', '設定')`. Every text is required, so a label cannot
// lack a language (`npm run i18n -- check` and the `i18n/labels` lint rule
// check the texts themselves).
//
// A value is inline in each text, each language with its own logic:
// context.t(`Saved ${count} files`, `${count} fichiers enregistrés`, ...). A
// `{name}` slot (markup in the middle of a sentence) is cut by labelParts();
// nothing fills it from an argument.
//==============================================================================

/**
 * Every interface language the core knows. A language listed here is offered
 * (the pickers, the OS language) only once it is in OFFERED_LANGS.
 */
export type Lang = 'en' | 'fr' | 'de' | 'es' | 'ja';

/**
 * One language: its code, its name in itself (what a picker shows) and the
 * locale its dates and numbers are written in.
 */
export interface LangInfo {
  /**
   * The language code (a stored setting, TWEAKABLE_DEFAULT_LANG).
   */
  code: Lang;
  /**
   * Its own name for itself: "Deutsch", "日本語".
   */
  name: string;
  /**
   * Its name in English, for an instruction to an AI ("Write in German").
   */
  englishName: string;
  /**
   * The Intl locale of its dates and numbers.
   */
  dateLocale: string;
  /**
   * Its "yes" answers to a terminal question ("[O/n]"), lowercase.
   */
  yes: readonly string[];
  /**
   * Its "no" answers, lowercase.
   */
  no: readonly string[];
}

/**
 * The languages, in the pickers' order.
 */
export const LANGS: readonly LangInfo[] = [
  {
    code: 'en',
    name: 'English',
    englishName: 'English',
    dateLocale: 'en-CA',
    yes: ['y', 'yes'],
    no: ['n', 'no'],
  },
  {
    code: 'fr',
    name: 'Français',
    englishName: 'French',
    dateLocale: 'fr-CA',
    yes: ['o', 'oui'],
    no: ['n', 'non'],
  },
  {
    code: 'de',
    name: 'Deutsch',
    englishName: 'German',
    dateLocale: 'de-DE',
    yes: ['j', 'ja'],
    no: ['n', 'nein'],
  },
  {
    code: 'es',
    name: 'Español',
    englishName: 'Spanish',
    dateLocale: 'es-ES',
    yes: ['s', 'si', 'sí'],
    no: ['n', 'no'],
  },
  {
    code: 'ja',
    name: '日本語',
    englishName: 'Japanese',
    dateLocale: 'ja-JP',
    yes: ['はい'],
    no: ['いいえ'],
  },
];

/**
 * The languages the user can pick: the ones every label has.
 */
export const OFFERED_LANGS: readonly Lang[] = ['en', 'fr', 'de', 'es', 'ja'];

export const DEFAULT_LANG: Lang = 'en';

/**
 * A label in every offered language, as a label table's item holds it: `{ id:
 * 'red', en: 'Red', fr: 'Rouge', de: 'Rot', es: 'Rojo', ja: '赤' }`, shown with
 * t(item.en, item.fr, item.de, item.es, item.ja).
 */
export interface Label {
  en: string;
  fr: string;
  de: string;
  es: string;
  ja: string;
}

/**
 * Coerce anything (a stored value, an IPC payload, an environment variable) to
 * an offered language - English otherwise.
 */
export function normalizeLang(value: unknown): Lang {
  return OFFERED_LANGS.find((l) => l === value) ?? DEFAULT_LANG;
}

/**
 * The offered language of an OS locale or language tag ('fr-CA', 'de_DE.UTF-8',
 * 'ja') - English when it is none of them.
 */
export function langFromLocale(locale: string | null | undefined): Lang {
  const primary = /^[a-z]{2,3}/i.exec(locale ?? '')?.[0].toLowerCase();
  return normalizeLang(primary);
}

/**
 * The description of a language (English's when `lang` is not one).
 */
export function langInfo(lang: Lang): LangInfo {
  return LANGS.find((l) => l.code === lang) ?? LANGS[0];
}

/**
 * The offered languages, in the pickers' order.
 */
export function offeredLangs(): LangInfo[] {
  return LANGS.filter((l) => OFFERED_LANGS.includes(l.code));
}

/**
 * The Intl locale the dates and numbers of `lang` are written in.
 */
export function dateLocale(lang: Lang): string {
  return langInfo(lang).dateLocale;
}

/**
 * Whether a terminal answer is "yes" in any language (English's "y" always
 * works, whatever the question's language).
 */
export function isYesAnswer(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return LANGS.some((l) => l.yes.includes(a));
}

/**
 * Whether a terminal answer is "no" in any language ("n" always works).
 */
export function isNoAnswer(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return LANGS.some((l) => l.no.includes(a));
}

/**
 * A list of names (flags, files, tools) as each language joins it: `comma` for
 * the languages that write ", ", `ja` with 、 - for a label's texts, e.g.
 * t(`Missing: ${list.comma}`, ..., `不足：${list.ja}`).
 */
export function namesList(names: readonly string[]): { comma: string; ja: string } {
  return { comma: names.join(', '), ja: names.join('、') };
}

/**
 * One name between each language's quotes (“x” in Spanish, 「x」 in
 * Japanese...), for a label's texts.
 */
export function quotedName(name: string): Label {
  return {
    en: `"${name}"`,
    fr: `« ${name} »`,
    de: `„${name}“`,
    es: `“${name}”`,
    ja: `「${name}」`,
  };
}

/**
 * Names in each language's quotes, joined the way it lists them (Japanese
 * with 、), for a label's texts.
 */
export function quotedNames(names: readonly string[]): Label {
  const quoted = names.map(quotedName);
  return {
    en: quoted.map((q) => q.en).join(', '),
    fr: quoted.map((q) => q.fr).join(', '),
    de: quoted.map((q) => q.de).join(', '),
    es: quoted.map((q) => q.es).join(', '),
    ja: quoted.map((q) => q.ja).join('、'),
  };
}

/**
 * What goes between two sentences shown one after the other: a space, none
 * after a Japanese 。.
 */
export function sentenceGap(tr: Translate): string {
  return tr.t(' ', ' ', ' ', ' ', '');
}

/**
 * What goes between an option's name and its description on one line: " - ",
 * a full-width space in Japanese.
 */
export function optionSep(tr: Translate): string {
  return tr.t(' - ', ' - ', ' - ', ' - ', '\u3000');
}

/**
 * The label in `lang` (the English when `lang` is not offered).
 */
export function translate(
  lang: Lang,
  enLabel: string,
  frLabel: string,
  deLabel: string,
  esLabel: string,
  jaLabel: string,
): string {
  return { en: enLabel, fr: frLabel, de: deLabel, es: esLabel, ja: jaLabel }[lang] ?? enLabel;
}

/**
 * What a pure helper needs from a Context to word its texts: a ContextServer
 * fits, and so does translator()'s result (the tests, a separate program).
 */
export interface Translate {
  t: (
    enLabel: string,
    frLabel: string,
    deLabel: string,
    esLabel: string,
    jaLabel: string,
  ) => string;
  getCurrentLang: () => Lang;
}

/**
 * A plain translator fixed to one language: what a pure helper needs from a
 * Context (`{ t, getCurrentLang }`), for the code outside a Context and the
 * tests.
 */
export function translator(lang: Lang): Translate {
  return {
    t: (enLabel, frLabel, deLabel, esLabel, jaLabel) =>
      translate(lang, enLabel, frLabel, deLabel, esLabel, jaLabel),
    getCurrentLang: () => lang,
  };
}

/**
 * One piece of a label cut at its `{name}` placeholders: a text, or the slot
 * where markup goes (`slot` = the placeholder's name, `text` = '').
 */
export interface LabelPart {
  text: string;
  slot: string | null;
}

/**
 * A translated label cut at its `{name}` placeholders, for markup in the middle
 * of a sentence (a link, a highlighted word): each language puts it where its
 * word order needs it, the sentence stays one label.
 *   labelParts(t('Read the {docs} first.', ...)) -> [{ text: 'Read the ' },
 *   { slot: 'docs' }, { text: ' first.' }]
 */
export function labelParts(text: string): LabelPart[] {
  const parts: LabelPart[] = [];
  let last = 0;
  for (const m of text.matchAll(/\{(\w+)\}/g)) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index), slot: null });
    parts.push({ text: '', slot: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), slot: null });
  return parts;
}
