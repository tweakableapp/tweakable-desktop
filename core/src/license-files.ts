// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The license FILE SET: the license is one file per language - `LICENSE`
// (English, the default) plus one `LICENSE.<lang>` translation per language
// (e.g. `LICENSE.fr`), each holding ONE language. A translation is always named
// after its main file (`<main>.<lang>`), so the same rule works for the placed
// `.tweakable/LICENSE` and for any other main path.
//
// - copyLicenseSet: places a payload's whole set core-owned (install-app.ts
//   placeApp, and the export payload buildExportedAppPayload), dropping
//   translations the new set does not ship so a stale text never outlives an
//   update.
// - licenseFileForLang: what the first-launch gate SHOWS - the user's language
//   when that translation exists, else the English main file.
//
// Pure fs (no Electron) so it unit-tests.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * A translation suffix: a lowercase ISO 639 language code (2 or 3 letters),
 * e.g. `fr`.
 */
const LANG_RE = /^[a-z]{2,3}$/;

/**
 * The translations shipped beside a main license file, as { lang, file }
 * (sorted by lang). Empty when the main file's folder does not exist.
 */
export function licenseTranslations(mainPath: string): { lang: string; file: string }[] {
  const dir = path.dirname(mainPath);
  const prefix = `${path.basename(mainPath)}.`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix) && LANG_RE.test(n.slice(prefix.length)))
    .map((n) => ({ lang: n.slice(prefix.length), file: path.join(dir, n) }))
    .filter((t) => fs.statSync(t.file).isFile())
    .sort((a, b) => a.lang.localeCompare(b.lang));
}

/**
 * The primary language subtag of a locale / language tag, lowercased: 'fr-CA'
 * -> 'fr', 'en_US' -> 'en', 'FR' -> 'fr'. '' when it is not a plausible
 * language code.
 */
export function primaryLang(tag: string | null | undefined): string {
  const primary = String(tag ?? '')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  return LANG_RE.test(primary) ? primary : '';
}

/**
 * The file to SHOW for a language: `<main>.<lang>` when it exists, else the
 * main (English) file. `lang` may be a full locale ('fr-CA'); only its primary
 * subtag is used. English always resolves to the main file (there is no
 * `LICENSE.en`).
 */
export function licenseFileForLang(
  mainPath: string,
  lang: string | null | undefined,
): { file: string; lang: string } {
  const primary = primaryLang(lang);
  if (primary && primary !== 'en') {
    const translated = `${mainPath}.${primary}`;
    if (fs.existsSync(translated)) return { file: translated, lang: primary };
  }
  return { file: mainPath, lang: 'en' };
}

/**
 * Copy a license SET: the main file to `destMainPath` plus every
 * `<srcMain>.<lang>` translation to `<destMain>.<lang>`. Translations present
 * at the destination but absent from the source are REMOVED, so the placed set
 * always mirrors exactly what the payload shipped. Returns the languages copied
 * (the main file counts as 'en'). A missing source main file copies nothing and
 * returns [].
 */
export function copyLicenseSet(srcMainPath: string, destMainPath: string): string[] {
  if (!fs.existsSync(srcMainPath)) return [];
  fs.mkdirSync(path.dirname(destMainPath), { recursive: true });
  fs.copyFileSync(srcMainPath, destMainPath);
  const shipped = licenseTranslations(srcMainPath);
  for (const t of shipped) fs.copyFileSync(t.file, `${destMainPath}.${t.lang}`);
  const keep = new Set(shipped.map((t) => t.lang));
  for (const stale of licenseTranslations(destMainPath)) {
    if (!keep.has(stale.lang)) fs.rmSync(stale.file, { force: true });
  }
  return ['en', ...shipped.map((t) => t.lang)];
}
