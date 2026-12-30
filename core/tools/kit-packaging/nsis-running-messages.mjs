// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nsis-running-messages.mjs - the Windows Kit installer's messages about the
// RUNNING Kit, naming it without the new version.
//
// electron-builder's messages name the program `${PRODUCT_NAME}`, and our
// productName carries the FULL version (`<Kit name> v1.0.463`: the installer
// title + the Installed apps row). In an update the Kit that is running is the
// OLD one, so "Tweakable Desktop v1.0.463 is running" named the wrong version.
// These three messages are defined again (the later LangString wins) with the
// Kit's name + its major only - what the shortcuts carry, right in the
// installer and the uninstaller alike, in every language the installer has.
//
// Also what the installer's own messages share (nsis-kit-messages.mjs,
// nsis-pickup-messages.mjs): the quoting, the languages, their LangString
// lines.
//==============================================================================

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * The messages about the running Kit (electron-builder's
 * templates/nsis/messages.yml ids).
 */
export const RUNNING_MESSAGE_IDS = ['appRunning', 'appCannotBeClosed', 'appClosing'];

/**
 * NSIS's warning for a LangString defined twice, disabled around ours.
 */
export const LANGSTRING_SET_TWICE = 6030;

/**
 * `text` as the inside of an NSIS "..." string: `$` doubled, `"` and line
 * breaks escaped.
 */
export function nsisQuoted(text) {
  return text.replace(/\$/g, '$$$$').replace(/"/g, '$\\"').replace(/\r?\n/g, '$\\r$\\n');
}

/**
 * The LangString lines redefining RUNNING_MESSAGE_IDS with `name` in place of
 * `${PRODUCT_NAME}`, for every language in `langs` (as `xx_YY`): its own
 * translation, else the English one - as electron-builder builds them.
 * `messages` = the parsed messages.yml, `lcid` = language -> Windows LANGID,
 * `toLangWithRegion` = a messages.yml key (`fr`, `zh_CN`) -> `xx_YY`. Throws
 * when a message is gone from `messages` (electron-builder renamed it).
 */
export function runningMessageLangStrings({ messages, langs, lcid, toLangWithRegion, name }) {
  const lines = [];
  for (const id of RUNNING_MESSAGE_IDS) {
    const byKey = messages[id];
    if (!byKey || typeof byKey.en !== 'string' || !byKey.en.includes('${PRODUCT_NAME}')) {
      throw new Error(`electron-builder's messages.yml has no "${id}" naming \${PRODUCT_NAME}`);
    }
    const byLang = new Map(Object.entries(byKey).map(([k, v]) => [toLangWithRegion(k), v]));
    for (const lang of langs) {
      if (lcid[lang] === undefined) throw new Error(`no Windows LANGID for ${lang}`);
      const text = String(byLang.get(lang) ?? byKey.en);
      const quoted = text.split('${PRODUCT_NAME}').map(nsisQuoted).join(nsisQuoted(name));
      lines.push(`LangString ${id} ${lcid[lang]} "${quoted}"`);
    }
  }
  return lines;
}

/**
 * The installer languages (`xx_YY`) our own messages have a text of their own
 * for (the others show the English).
 */
const OWN_TEXT = { fr_FR: 'fr', de_DE: 'de', es_ES: 'es', ja_JP: 'ja' };

/**
 * The LangString lines of our own `messages` ({ id: { en, fr, de, es, ja } })
 * for every language in `langs` (as `xx_YY`): French for fr_FR, German for
 * de_DE, Spanish for es_ES, Japanese for ja_JP, English for the others (as
 * electron-builder does for its own). `quote` = a text as the inside of its
 * NSIS "..." string.
 */
export function ownMessageLangStrings({ messages, langs, lcid, quote }) {
  const lines = [];
  for (const [id, text] of Object.entries(messages)) {
    for (const lang of langs) {
      if (lcid[lang] === undefined) throw new Error(`no Windows LANGID for ${lang}`);
      const own = text[OWN_TEXT[lang]] ?? text.en;
      lines.push(`LangString ${id} ${lcid[lang]} "${quote(own)}"`);
    }
  }
  return lines;
}

/**
 * The installed electron-builder's folder, and a require from it.
 */
function electronBuilderLib() {
  const require = createRequire(import.meta.url);
  const libRoot = path.dirname(require.resolve('app-builder-lib/package.json'));
  return { libRoot, libRequire: createRequire(path.join(libRoot, 'package.json')) };
}

/**
 * The languages the installer has (all of electron-builder's bundled ones:
 * the Kit's win config sets no installerLanguages), as `xx_YY`, with their
 * Windows LANGIDs.
 */
export function electronBuilderLanguages() {
  const { bundledLanguages, lcid } = electronBuilderLib().libRequire('./out/util/langs.js');
  return { langs: bundledLanguages, lcid };
}

/**
 * The NSIS block for the installer's customHeader macro: the LangStrings from
 * the installed electron-builder's own messages.yml and language list.
 */
export function runningMessagesNsh(name) {
  const { libRoot, libRequire } = electronBuilderLib();
  const yaml = libRequire('js-yaml');
  const { bundledLanguages, lcid, toLangWithRegion } = libRequire('./out/util/langs.js');
  const messages = yaml.load(
    fs.readFileSync(path.join(libRoot, 'templates', 'nsis', 'messages.yml'), 'utf8'),
  );
  const lines = runningMessageLangStrings({
    messages,
    langs: bundledLanguages,
    lcid,
    toLangWithRegion,
    name,
  });
  return [
    '  !pragma warning push',
    `  !pragma warning disable ${LANGSTRING_SET_TWICE}`,
    ...lines.map((l) => `  ${l}`),
    '  !pragma warning pop',
  ].join('\n');
}
