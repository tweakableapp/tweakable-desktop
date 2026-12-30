//==============================================================================
// i18n.ts - the app's languages and its one translation function, shared by the
// page (the client Context) and the backend (ContextServer). Pure: no Node or
// browser API, so both sides import it.
//
// Every label is written with one text per language, in LANGS' order:
//   context.t('Left panel', 'Panneau de gauche', 'Linker Bereich',
//     'Panel izquierdo', '左パネル')
// Every text is required, so a label cannot lack a language (`npm run lint`,
// the i18n/labels rule, checks the texts themselves).
//
// A value is inline in each text, each language with its own logic (its own
// plural rule: French counts 0 as one, Japanese has no plural):
//   context.t(`${n} note${n === 1 ? '' : 's'}`,
//     `${n} note${n > 1 ? 's' : ''}`, `${n} Notiz${n === 1 ? '' : 'en'}`,
//     `${n} nota${n === 1 ? '' : 's'}`, `${n}件のメモ`)
// A {name} slot (markup in the middle of a sentence) is cut by labelParts();
// nothing fills it from an argument.
//==============================================================================

/**
 * A language code: 'en', 'fr', 'de', 'es', 'ja'.
 */
export type Lang = string;

/**
 * A label in every language of the app, as a label table's item holds it: {
 * id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot', es: 'Rojo', ja: '赤' },
 * shown with t(item.en, item.fr, item.de, item.es, item.ja).
 */
export interface Label {
  en: string;
  fr: string;
  de: string;
  es: string;
  ja: string;
}

export const DEFAULT_LANG: Lang = 'en';

/**
 * The app's languages, in the picker's order: the order of a label's texts.
 */
export const LANGS: readonly Lang[] = ['en', 'fr', 'de', 'es', 'ja'];

/**
 * Coerce anything (a saved setting, a request, an environment variable) to one
 * of the app's languages - English otherwise.
 */
export function normalizeLang(value: unknown): Lang {
  return typeof value === 'string' && LANGS.includes(value) ? value : DEFAULT_LANG;
}

/**
 * The app's language for a locale or language tag ('fr-CA', 'de_DE.UTF-8') -
 * English when the app does not have it.
 */
export function langFromLocale(locale: string | null | undefined): Lang {
  return normalizeLang(/^[a-z]{2,3}/i.exec(locale ?? '')?.[0].toLowerCase());
}

/**
 * A language's name in itself, as the picker shows it: "English", "Français",
 * "Deutsch", "日本語" (the code itself when the runtime cannot name it).
 */
export function langName(lang: Lang): string {
  try {
    const name = new Intl.DisplayNames([lang], { type: 'language' }).of(lang) ?? lang;
    return name.charAt(0).toLocaleUpperCase(lang) + name.slice(1);
  } catch {
    return lang;
  }
}

/**
 * The label in `lang` (the English when the app does not have `lang`).
 */
export function translate(
  lang: Lang,
  enLabel: string,
  frLabel: string,
  deLabel: string,
  esLabel: string,
  jaLabel: string,
): string {
  const texts: Record<Lang, string> = {
    en: enLabel,
    fr: frLabel,
    de: deLabel,
    es: esLabel,
    ja: jaLabel,
  };
  return texts[lang] ?? enLabel;
}

/**
 * One piece of a label cut at its {name} placeholders: a text, or the slot
 * where markup goes (`slot` = the placeholder's name, `text` = '').
 */
export interface LabelPart {
  text: string;
  slot: string | null;
}

/**
 * A translated label cut at its {name} placeholders, for markup in the middle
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
