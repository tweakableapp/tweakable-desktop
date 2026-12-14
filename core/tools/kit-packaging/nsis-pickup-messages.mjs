// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nsis-pickup-messages.mjs - the Windows Kit installer's own messages about an
// app file beside it (an app exported "with the Kit", win-installer.nsh
// customInit + customInstall step g), in English and French.
//
// One LangString per message and per language the installer has: the French
// text for French, the English one for every other language (as
// electron-builder does for its own messages). In the installer only: the
// uninstaller never shows them.
//==============================================================================

import { electronBuilderLanguages, nsisQuoted } from './nsis-running-messages.mjs';

/**
 * The messages, `{KIT}` = the Kit's name; `{INSTALLED}` = the installed Kit's
 * version and `{VERSION}` = this installer's, both filled in when the message
 * shows ($R0, ${VERSION}).
 */
export const PICKUP_MESSAGES = {
  tweakableKitKept: {
    en: '{KIT} {INSTALLED} is already installed on this computer: it is kept as it is.\n\nThe app that came with this installer is installed now.',
    fr: "{KIT} {INSTALLED} est déjà installé sur cet ordinateur : il est gardé tel quel.\n\nL'application venue avec cet installateur s'installe maintenant.",
  },
  tweakableKitNewer: {
    en: "{KIT} {INSTALLED} is already installed on this computer. It is newer than this installer's version ({VERSION}).\n\nKeep the installed version?\n\nYes: nothing is changed.\nNo: version {VERSION} is installed in its place.",
    fr: "{KIT} {INSTALLED} est déjà installé sur cet ordinateur. Il est plus récent que la version de cet installateur ({VERSION}).\n\nGarder la version installée ?\n\nOui : rien n'est changé.\nNon : la version {VERSION} est installée à sa place.",
  },
  tweakableAppComing: {
    en: 'Tweakable: an app came with this installer - it installs when this window closes.',
    fr: "Tweakable : une application est venue avec cet installateur - elle s'installe quand cette fenêtre se ferme.",
  },
};

/**
 * `text` as an NSIS "..." string, the Kit's name in place and the two
 * versions left to NSIS.
 */
function pickupQuoted(text, kitName) {
  return text
    .split('{KIT}')
    .map((part) =>
      part
        .split('{INSTALLED}')
        .map((p) => p.split('{VERSION}').map(nsisQuoted).join('${VERSION}'))
        .join('$R0'),
    )
    .join(nsisQuoted(kitName));
}

/**
 * The LangString lines of PICKUP_MESSAGES for every language in `langs` (as
 * `xx_YY`): French for fr_FR, English for the others.
 */
export function pickupMessageLangStrings({ langs, lcid, kitName }) {
  const lines = [];
  for (const [id, text] of Object.entries(PICKUP_MESSAGES)) {
    for (const lang of langs) {
      if (lcid[lang] === undefined) throw new Error(`no Windows LANGID for ${lang}`);
      const own = lang === 'fr_FR' ? text.fr : text.en;
      lines.push(`LangString ${id} ${lcid[lang]} "${pickupQuoted(own, kitName)}"`);
    }
  }
  return lines;
}

/**
 * The NSIS block for the installer's customHeader macro (installer only).
 */
export function pickupMessagesNsh(kitName) {
  const { langs, lcid } = electronBuilderLanguages();
  return [
    '  !ifndef BUILD_UNINSTALLER',
    ...pickupMessageLangStrings({ langs, lcid, kitName }).map((l) => `    ${l}`),
    '  !endif',
  ].join('\n');
}
