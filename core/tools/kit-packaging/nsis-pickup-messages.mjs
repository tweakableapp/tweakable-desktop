// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nsis-pickup-messages.mjs - the Windows Kit installer's own messages about an
// app file beside it (an app exported "with the Kit", win-installer.nsh
// customInit + customInstall step g), in English, French, German, Spanish and
// Japanese.
//
// One LangString per message and per language the installer has: its own text
// for those, the English one for every other language (as
// electron-builder does for its own messages). In the installer only: the
// uninstaller never shows them.
//==============================================================================

import {
  electronBuilderLanguages,
  nsisQuoted,
  ownMessageLangStrings,
} from './nsis-running-messages.mjs';

/**
 * The messages, `{KIT}` = the Kit's name; `{INSTALLED}` = the installed Kit's
 * version and `{VERSION}` = this installer's, both filled in when the message
 * shows ($R0, ${VERSION}).
 */
export const PICKUP_MESSAGES = {
  tweakableKitKept: {
    en: '{KIT} {INSTALLED} is already installed on this computer: it is kept as it is.\n\nThe app that came with this installer is installed now.',
    fr: "{KIT} {INSTALLED} est déjà installé sur cet ordinateur : il est gardé tel quel.\n\nL'application venue avec cet installateur s'installe maintenant.",
    de: '{KIT} {INSTALLED} ist auf diesem Computer bereits installiert: Es bleibt, wie es ist.\n\nDie App, die mit diesem Installationsprogramm kam, wird jetzt installiert.',
    es: '{KIT} {INSTALLED} ya está instalado en este equipo: se mantiene tal como está.\n\nAhora se instala la app que vino con este instalador.',
    ja: '{KIT} {INSTALLED}はこのコンピューターに既にインストールされています。そのまま残します。\n\nこのインストーラーに付属するアプリを今からインストールします。',
  },
  tweakableKitNewer: {
    en: "{KIT} {INSTALLED} is already installed on this computer. It is newer than this installer's version ({VERSION}).\n\nKeep the installed version?\n\nYes: nothing is changed.\nNo: version {VERSION} is installed in its place.",
    fr: "{KIT} {INSTALLED} est déjà installé sur cet ordinateur. Il est plus récent que la version de cet installateur ({VERSION}).\n\nGarder la version installée ?\n\nOui : rien n'est changé.\nNon : la version {VERSION} est installée à sa place.",
    de: '{KIT} {INSTALLED} ist auf diesem Computer bereits installiert. Es ist neuer als die Version dieses Installationsprogramms ({VERSION}).\n\nDie installierte Version behalten?\n\nJa: Nichts wird geändert.\nNein: Version {VERSION} wird an ihrer Stelle installiert.',
    es: '{KIT} {INSTALLED} ya está instalado en este equipo. Es más reciente que la versión de este instalador ({VERSION}).\n\n¿Mantener la versión instalada?\n\nSí: no se cambia nada.\nNo: se instala la versión {VERSION} en su lugar.',
    ja: '{KIT} {INSTALLED}はこのコンピューターに既にインストールされています。このインストーラーのバージョン（{VERSION}）より新しいバージョンです。\n\nインストール済みのバージョンを残しますか？\n\nはい：何も変更しません。\nいいえ：代わりにバージョン{VERSION}をインストールします。',
  },
  tweakableAppComing: {
    en: 'Tweakable: an app came with this installer - it installs when this window closes.',
    fr: "Tweakable : une application est venue avec cet installateur - elle s'installe quand cette fenêtre se ferme.",
    de: 'Tweakable: Mit diesem Installationsprogramm kam eine App - sie wird installiert, wenn dieses Fenster geschlossen wird.',
    es: 'Tweakable: con este instalador vino una app; se instala cuando se cierre esta ventana.',
    ja: 'Tweakable：このインストーラーにはアプリが付属しています。このウィンドウを閉じるとインストールされます。',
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
 * `xx_YY`): French for fr_FR, German for de_DE, Spanish for es_ES, Japanese
 * for ja_JP, English for the others.
 */
export function pickupMessageLangStrings({ langs, lcid, kitName }) {
  const quote = (text) => pickupQuoted(text, kitName);
  return ownMessageLangStrings({ messages: PICKUP_MESSAGES, langs, lcid, quote });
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
