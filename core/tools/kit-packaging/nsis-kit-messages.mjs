// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// nsis-kit-messages.mjs - the Windows Kit installer's and uninstaller's own
// texts (win-installer.nsh: the payload check, the shortcuts' description, the
// "Show details" lines, the uninstall warnings), in English, French, German,
// Spanish and Japanese; and the stock wizard texts we word ourselves (the
// "du" / "tú" of our German / Spanish, titles that fit).
//
// One LangString per message and per language the installer has, as
// nsis-pickup-messages.mjs does: its own text for those 5, the English one for
// every other language. The installer's messages in the installer only, the
// uninstaller's in the uninstaller only (BUILD_UNINSTALLER).
//==============================================================================

import {
  electronBuilderLanguages,
  LANGSTRING_SET_TWICE,
  nsisQuoted,
  ownMessageLangStrings,
} from './nsis-running-messages.mjs';

/**
 * The installer's messages. `{$1}` = an NSIS variable, filled in when the
 * message shows; `{${PRODUCT_NAME}}` = the installer's define.
 */
export const INSTALLER_MESSAGES = {
  tweakablePayloadMissing: {
    en: 'This installer could not unpack the program files (tweakable.exe is missing).\n\nThe installer file is broken - please download it again. If it keeps happening, report it to Tweakable.',
    fr: "Cet installateur n'a pas pu décompresser les fichiers du programme (tweakable.exe est absent).\n\nLe fichier de l'installateur est endommagé - veuillez le télécharger à nouveau. Si cela se reproduit, signalez-le à Tweakable.",
    de: 'Dieses Installationsprogramm konnte die Programmdateien nicht entpacken (tweakable.exe fehlt).\n\nDie Datei des Installationsprogramms ist beschädigt - bitte lade sie erneut herunter. Wenn das immer wieder passiert, melde es Tweakable.',
    es: 'Este instalador no pudo descomprimir los archivos del programa (falta tweakable.exe).\n\nEl archivo del instalador está dañado: vuelve a descargarlo. Si sigue pasando, comunícaselo a Tweakable.',
    ja: 'このインストーラーはプログラムファイルを展開できませんでした（tweakable.exeがありません）。\n\nインストーラーのファイルが壊れています。もう一度ダウンロードしてください。繰り返し起こる場合は、Tweakableに報告してください。',
  },
  tweakablePayloadAbort: {
    en: 'Installation failed: the program files could not be unpacked.',
    fr: "Échec de l'installation : les fichiers du programme n'ont pas pu être décompressés.",
    de: 'Installation fehlgeschlagen: Die Programmdateien konnten nicht entpackt werden.',
    es: 'La instalación falló: no se pudieron descomprimir los archivos del programa.',
    ja: 'インストールに失敗しました：プログラムファイルを展開できませんでした。',
  },
  tweakableShortcutDescription: {
    en: 'Malleable applications development',
    fr: "Développement d'applications malléables",
    de: 'Entwicklung formbarer Apps',
    es: 'Desarrollo de apps maleables',
    ja: '可変アプリの開発',
  },
  tweakableAppFileType: {
    en: '{${PRODUCT_NAME}} app',
    fr: 'Application {${PRODUCT_NAME}}',
    de: '{${PRODUCT_NAME}}-App',
    es: 'App de {${PRODUCT_NAME}}',
    ja: '{${PRODUCT_NAME}}アプリ',
  },
  tweakableMarkerFailed: {
    en: 'Tweakable: could not place the licensing marker (exit {$1}) - this Kit may run as a trial.',
    fr: "Tweakable : impossible de placer le marqueur de licence (code {$1}) - ce Kit risque de fonctionner en période d'essai.",
    de: 'Tweakable: Die Lizenzmarkierung konnte nicht abgelegt werden (Code {$1}) - dieses Kit läuft eventuell in der Testphase.',
    es: 'Tweakable: no se pudo colocar la marca de licencia (código {$1}); puede que este Kit funcione en período de prueba.',
    ja: 'Tweakable：ライセンスマーカーを配置できませんでした（コード{$1}）。このKitが試用期間中の状態で動作する場合があります。',
  },
  tweakableLicenseFailed: {
    en: 'Tweakable: could not place the Kit license (exit {$1}) - the app will ask for it at its next launch.',
    fr: "Tweakable : impossible de placer la licence du Kit (code {$1}) - l'application la demandera à son prochain lancement.",
    de: 'Tweakable: Die Kit-Lizenz konnte nicht abgelegt werden (Code {$1}) - die App fragt beim nächsten Start danach.',
    es: 'Tweakable: no se pudo colocar la licencia del Kit (código {$1}); la app la pedirá en su próximo inicio.',
    ja: 'Tweakable：Kitのライセンスを配置できませんでした（コード{$1}）。アプリの次回の起動時に、ライセンスへの同意を求められます。',
  },
  tweakableOpenWithFailed: {
    en: 'Tweakable: could not register the apps for Open with (exit {$1}) - each app registers at its next launch.',
    fr: "Tweakable : impossible d'inscrire les applications dans « Ouvrir avec » (code {$1}) - chaque application s'inscrira à son prochain lancement.",
    de: 'Tweakable: Die Apps konnten nicht unter „Öffnen mit“ eingetragen werden (Code {$1}) - jede App trägt sich beim nächsten Start ein.',
    es: 'Tweakable: no se pudieron registrar las apps en “Abrir con” (código {$1}); cada app se registrará en su próximo inicio.',
    ja: 'Tweakable：アプリを「プログラムから開く」に登録できませんでした（コード{$1}）。各アプリは次回の起動時に登録されます。',
  },
};

/**
 * The uninstaller's messages. `{$0}`, `{$3}`, `{$4}` = NSIS variables, filled
 * in when the message shows (`{$3}` = the added apps' list, each on its own
 * line).
 */
export const UNINSTALLER_MESSAGES = {
  tweakableUninstallWarnMany: {
    en: 'Removing this Kit uninstalls its shared Core.\n\nThe apps you built with this Kit will STOP WORKING until you reinstall it - including the initial app and the {$0} apps you added onto this Kit:{$3}\n\nYour apps and all their data are KEPT - this uninstaller never deletes them. They stay here:\n    {$4}\n\nContinue with the uninstall?',
    fr: "Retirer ce Kit désinstalle son Core partagé.\n\nLes applications que vous avez créées avec ce Kit CESSERONT DE FONCTIONNER jusqu'à ce que vous le réinstalliez - y compris l'application initiale et les {$0} applications que vous avez ajoutées à ce Kit :{$3}\n\nVos applications et toutes leurs données sont GARDÉES - ce désinstallateur ne les supprime jamais. Elles restent ici :\n    {$4}\n\nContinuer la désinstallation ?",
    de: 'Das Entfernen dieses Kits deinstalliert seinen gemeinsamen Kern.\n\nDie Apps, die du mit diesem Kit gebaut hast, FUNKTIONIEREN NICHT MEHR, bis du es neu installierst - auch die erste App und die {$0} Apps, die du diesem Kit hinzugefügt hast:{$3}\n\nDeine Apps und alle ihre Daten BLEIBEN ERHALTEN - dieses Deinstallationsprogramm löscht sie nie. Sie bleiben hier:\n    {$4}\n\nMit der Deinstallation fortfahren?',
    es: 'Quitar este Kit desinstala su núcleo compartido.\n\nLas apps que creaste con este Kit DEJARÁN DE FUNCIONAR hasta que lo reinstales, incluidas la app inicial y las {$0} apps que añadiste a este Kit:{$3}\n\nTus apps y todos sus datos se CONSERVAN: este desinstalador nunca los borra. Se quedan aquí:\n    {$4}\n\n¿Continuar con la desinstalación?',
    ja: 'このKitを削除すると、共有のコアがアンインストールされます。\n\n再インストールするまで、このKitで作ったアプリは動かなくなります。最初のアプリと、このKitに追加した{$0}個のアプリも含みます：{$3}\n\nアプリとそのすべてのデータは残ります。このアンインストーラーがそれらを削除することはありません。保存場所：\n    {$4}\n\nアンインストールを続けますか？',
  },
  tweakableUninstallWarnOne: {
    en: 'Removing this Kit uninstalls its shared Core.\n\nThe apps you built with this Kit will STOP WORKING until you reinstall it - including the initial app and the app you added onto this Kit:{$3}\n\nYour apps and all their data are KEPT - this uninstaller never deletes them. They stay here:\n    {$4}\n\nContinue with the uninstall?',
    fr: "Retirer ce Kit désinstalle son Core partagé.\n\nLes applications que vous avez créées avec ce Kit CESSERONT DE FONCTIONNER jusqu'à ce que vous le réinstalliez - y compris l'application initiale et l'application que vous avez ajoutée à ce Kit :{$3}\n\nVos applications et toutes leurs données sont GARDÉES - ce désinstallateur ne les supprime jamais. Elles restent ici :\n    {$4}\n\nContinuer la désinstallation ?",
    de: 'Das Entfernen dieses Kits deinstalliert seinen gemeinsamen Kern.\n\nDie Apps, die du mit diesem Kit gebaut hast, FUNKTIONIEREN NICHT MEHR, bis du es neu installierst - auch die erste App und die App, die du diesem Kit hinzugefügt hast:{$3}\n\nDeine Apps und alle ihre Daten BLEIBEN ERHALTEN - dieses Deinstallationsprogramm löscht sie nie. Sie bleiben hier:\n    {$4}\n\nMit der Deinstallation fortfahren?',
    es: 'Quitar este Kit desinstala su núcleo compartido.\n\nLas apps que creaste con este Kit DEJARÁN DE FUNCIONAR hasta que lo reinstales, incluidas la app inicial y la app que añadiste a este Kit:{$3}\n\nTus apps y todos sus datos se CONSERVAN: este desinstalador nunca los borra. Se quedan aquí:\n    {$4}\n\n¿Continuar con la desinstalación?',
    ja: 'このKitを削除すると、共有のコアがアンインストールされます。\n\n再インストールするまで、このKitで作ったアプリは動かなくなります。最初のアプリと、このKitに追加したアプリも含みます：{$3}\n\nアプリとそのすべてのデータは残ります。このアンインストーラーがそれらを削除することはありません。保存場所：\n    {$4}\n\nアンインストールを続けますか？',
  },
  tweakableUninstallWarn: {
    en: 'Removing this Kit uninstalls its shared Core.\n\nThe apps you built with this Kit will STOP WORKING until you reinstall it - including the initial app and any app you made from it.\n\nYour apps and all their data are KEPT - this uninstaller never deletes them. They stay here:\n    {$4}\n\nContinue with the uninstall?',
    fr: "Retirer ce Kit désinstalle son Core partagé.\n\nLes applications que vous avez créées avec ce Kit CESSERONT DE FONCTIONNER jusqu'à ce que vous le réinstalliez - y compris l'application initiale et toute application que vous avez créée à partir d'elle.\n\nVos applications et toutes leurs données sont GARDÉES - ce désinstallateur ne les supprime jamais. Elles restent ici :\n    {$4}\n\nContinuer la désinstallation ?",
    de: 'Das Entfernen dieses Kits deinstalliert seinen gemeinsamen Kern.\n\nDie Apps, die du mit diesem Kit gebaut hast, FUNKTIONIEREN NICHT MEHR, bis du es neu installierst - auch die erste App und jede App, die du daraus gemacht hast.\n\nDeine Apps und alle ihre Daten BLEIBEN ERHALTEN - dieses Deinstallationsprogramm löscht sie nie. Sie bleiben hier:\n    {$4}\n\nMit der Deinstallation fortfahren?',
    es: 'Quitar este Kit desinstala su núcleo compartido.\n\nLas apps que creaste con este Kit DEJARÁN DE FUNCIONAR hasta que lo reinstales, incluidas la app inicial y cualquier app que hayas hecho a partir de ella.\n\nTus apps y todos sus datos se CONSERVAN: este desinstalador nunca los borra. Se quedan aquí:\n    {$4}\n\n¿Continuar con la desinstalación?',
    ja: 'このKitを削除すると、共有のコアがアンインストールされます。\n\n再インストールするまで、このKitで作ったアプリは動かなくなります。最初のアプリと、そこから作ったアプリも含みます。\n\nアプリとそのすべてのデータは残ります。このアンインストーラーがそれらを削除することはありません。保存場所：\n    {$4}\n\nアンインストールを続けますか？',
  },
  tweakableRevokeFailed: {
    en: 'Tweakable: could not revoke the shared-folder grants (exit {$0}) - kept copies revoke them at their next launch.',
    fr: 'Tweakable : impossible de retirer les accès aux dossiers partagés (code {$0}) - les copies gardées les retireront à leur prochain lancement.',
    de: 'Tweakable: Die Zugriffe auf die freigegebenen Ordner konnten nicht entzogen werden (Code {$0}) - die behaltenen Kopien entziehen sie beim nächsten Start.',
    es: 'Tweakable: no se pudieron retirar los accesos a las carpetas compartidas (código {$0}); las copias conservadas los retirarán en su próximo inicio.',
    ja: 'Tweakable：共有フォルダーへのアクセス許可を取り消せませんでした（コード{$0}）。残したコピーが次回の起動時に取り消します。',
  },
  tweakableOpenWithRemoveFailed: {
    en: "Tweakable: could not remove the apps' Open with entries (exit {$0}).",
    fr: 'Tweakable : impossible de retirer les entrées « Ouvrir avec » des applications (code {$0}).',
    de: 'Tweakable: Die „Öffnen mit“-Einträge der Apps konnten nicht entfernt werden (Code {$0}).',
    es: 'Tweakable: no se pudieron quitar las entradas “Abrir con” de las apps (código {$0}).',
    ja: 'Tweakable：アプリの「プログラムから開く」の項目を削除できませんでした（コード{$0}）。',
  },
  tweakableAppsKept: {
    en: 'Your Tweakable apps and all their data are KEPT here:\n\n    {$0}\n\nReinstall this Kit to use them again; to remove an app, delete its folder here manually.\n\nOpen this folder now?',
    fr: 'Vos applications Tweakable et toutes leurs données sont GARDÉES ici :\n\n    {$0}\n\nRéinstallez ce Kit pour les utiliser à nouveau ; pour retirer une application, supprimez son dossier ici à la main.\n\nOuvrir ce dossier maintenant ?',
    de: 'Deine Tweakable-Apps und alle ihre Daten BLEIBEN hier ERHALTEN:\n\n    {$0}\n\nInstalliere dieses Kit neu, um sie wieder zu nutzen; um eine App zu entfernen, lösche ihren Ordner hier von Hand.\n\nDiesen Ordner jetzt öffnen?',
    es: 'Tus apps de Tweakable y todos sus datos se CONSERVAN aquí:\n\n    {$0}\n\nReinstala este Kit para volver a usarlas; para quitar una app, borra su carpeta aquí a mano.\n\n¿Abrir esta carpeta ahora?',
    ja: 'Tweakableアプリとそのすべてのデータは、ここに残ります：\n\n    {$0}\n\nもう一度使うには、このKitを再インストールしてください。アプリを削除するには、ここにあるそのアプリのフォルダーを手動で削除してください。\n\n今すぐこのフォルダーを開きますか？',
  },
};

/**
 * The stock wizard texts (NSIS's MUI language files) the installer shows, in
 * our words where the stock ones do not fit, defined again (the later
 * LangString wins). German and Spanish: the stock pages say "Sie" / "usted",
 * our own messages "du" / "tú". Spanish: the finish title is too long for its
 * two lines once the product name carries the version. A language missing
 * from an entry keeps the stock text. `{$(^NameDA)}` = the product name,
 * filled in by NSIS.
 */
export const INSTALLER_WIZARD_TEXTS = {
  MUI_TEXT_LICENSE_SUBTITLE: {
    de: 'Bitte lies die Lizenzbedingungen durch, bevor du {$(^NameDA)} installierst.',
    es: 'Revisa los términos de la licencia antes de instalar {$(^NameDA)}.',
  },
  MUI_INNERTEXT_LICENSE_TOP: {
    de: 'Drücke die Bild-ab-Taste, um den Rest der Vereinbarung zu sehen.',
    es: 'Pulsa Av Pág para ver el resto del acuerdo.',
  },
  MUI_INNERTEXT_LICENSE_BOTTOM: {
    de: 'Wenn du alle Bedingungen der Vereinbarung akzeptierst, klicke auf Annehmen. Du musst die Vereinbarung annehmen, um {$(^NameDA)} installieren zu können.',
    es: 'Si aceptas los términos del acuerdo, haz clic en Acepto para continuar. Debes aceptar el acuerdo para instalar {$(^NameDA)}.',
  },
  MUI_TEXT_INSTALLING_SUBTITLE: {
    de: 'Bitte warte, während {$(^NameDA)} installiert wird.',
    es: 'Espera mientras se instala {$(^NameDA)}.',
  },
  MUI_TEXT_FINISH_INFO_TITLE: {
    es: 'Instalación de {$(^NameDA)} completada',
  },
  MUI_TEXT_FINISH_INFO_TEXT: {
    de: '{$(^NameDA)} wurde auf deinem Computer installiert.\n\nKlicke auf Fertigstellen, um den Installations-Assistenten zu schließen.',
    es: '{$(^NameDA)} se instaló en tu equipo.\n\nHaz clic en Terminar para cerrar este asistente.',
  },
  MUI_TEXT_FINISH_INFO_REBOOT: {
    de: 'Windows muss neu gestartet werden, um die Installation von {$(^NameDA)} abzuschließen. Möchtest du Windows jetzt neu starten?',
    es: 'Hay que reiniciar el equipo para completar la instalación de {$(^NameDA)}. ¿Quieres reiniciarlo ahora?',
  },
};

/**
 * The stock wizard texts the uninstaller shows, as INSTALLER_WIZARD_TEXTS.
 * French, German and Spanish: the stock welcome title (Spanish: the finish
 * title too) does not fit its two lines with the versioned product name: the
 * end of the name is cut.
 */
export const UNINSTALLER_WIZARD_TEXTS = {
  MUI_UNTEXT_WELCOME_INFO_TITLE: {
    fr: 'Désinstallation de {$(^NameDA)}',
    de: 'Deinstallation von {$(^NameDA)}',
    es: 'Desinstalación de {$(^NameDA)}',
  },
  MUI_UNTEXT_WELCOME_INFO_TEXT: {
    de: 'Dieser Assistent begleitet dich durch die Deinstallation von {$(^NameDA)}.\n\nBitte beende {$(^NameDA)}, bevor du mit der Deinstallation fortfährst.\n\nKlicke auf Weiter, um fortzufahren.',
    es: 'Este asistente te guiará en la desinstalación de {$(^NameDA)}.\n\nAntes de empezar, asegúrate de que {$(^NameDA)} no se está ejecutando.\n\nHaz clic en Siguiente para continuar.',
  },
  MUI_UNTEXT_UNINSTALLING_SUBTITLE: {
    de: 'Bitte warte, während {$(^NameDA)} entfernt wird.',
    es: 'Espera mientras se desinstala {$(^NameDA)}.',
  },
  MUI_UNTEXT_FINISH_INFO_TITLE: {
    es: 'Desinstalación de {$(^NameDA)} completada',
  },
  MUI_UNTEXT_FINISH_INFO_TEXT: {
    de: '{$(^NameDA)} wurde von deinem Computer entfernt.\n\nKlicke auf Fertigstellen, um den Assistenten zu schließen.',
    es: '{$(^NameDA)} se desinstaló de tu equipo.\n\nHaz clic en Terminar para cerrar este asistente.',
  },
  MUI_UNTEXT_FINISH_INFO_REBOOT: {
    de: 'Windows muss neu gestartet werden, um die Deinstallation von {$(^NameDA)} abzuschließen. Möchtest du Windows jetzt neu starten?',
    es: 'Hay que reiniciar el equipo para completar la desinstalación de {$(^NameDA)}. ¿Quieres reiniciarlo ahora?',
  },
};

/**
 * A placeholder left to NSIS: `{$1}`, `{$R0}` (a variable), `{${NAME}}` (a
 * define), `{$(^NameDA)}` (a language string).
 */
const NSIS_PLACEHOLDER = /(\{\$(?:R?[0-9]|\{[A-Z_]+\}|\(\^?[A-Za-z_]+\))\})/;

/**
 * `text` as an NSIS "..." string, its placeholders left to NSIS as the
 * variables / defines they name.
 */
export function kitMessageQuoted(text) {
  return text
    .split(NSIS_PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? part.slice(1, -1) : nsisQuoted(part)))
    .join('');
}

/**
 * The LangString lines of `messages` for every language in `langs` (as
 * `xx_YY`): French for fr_FR, German for de_DE, Spanish for es_ES, Japanese
 * for ja_JP, English for the others.
 */
export function kitMessageLangStrings({ messages, langs, lcid }) {
  return ownMessageLangStrings({ messages, langs, lcid, quote: kitMessageQuoted });
}

/**
 * The installer language (`xx_YY`) of each of our wizard texts' languages.
 */
const WIZARD_TEXT_LANG = { fr: 'fr_FR', de: 'de_DE', es: 'es_ES', ja: 'ja_JP' };

/**
 * The LangString lines redefining the stock wizard `texts` ({ id: { de: ...
 * } }), one per language an entry has (the others keep the stock text).
 */
export function wizardTextLangStrings({ texts, lcid }) {
  const lines = [];
  for (const [id, byLang] of Object.entries(texts)) {
    for (const [lang, text] of Object.entries(byLang)) {
      const langId = lcid[WIZARD_TEXT_LANG[lang]];
      if (langId === undefined) throw new Error(`no Windows LANGID for ${lang}`);
      lines.push(`LangString ${id} ${langId} "${kitMessageQuoted(text)}"`);
    }
  }
  return lines;
}

/**
 * The NSIS block for the customHeader macro: the installer's messages and
 * wizard texts in the installer, the uninstaller's in the uninstaller (the
 * wizard texts redefine stock ones: NSIS's warning about it is turned off
 * around them).
 */
export function kitMessagesNsh() {
  const { langs, lcid } = electronBuilderLanguages();
  const block = (messages, texts) => [
    ...kitMessageLangStrings({ messages, langs, lcid }).map((l) => `    ${l}`),
    '    !pragma warning push',
    `    !pragma warning disable ${LANGSTRING_SET_TWICE}`,
    ...wizardTextLangStrings({ texts, lcid }).map((l) => `    ${l}`),
    '    !pragma warning pop',
  ];
  return [
    '  !ifdef BUILD_UNINSTALLER',
    ...block(UNINSTALLER_MESSAGES, UNINSTALLER_WIZARD_TEXTS),
    '  !else',
    ...block(INSTALLER_MESSAGES, INSTALLER_WIZARD_TEXTS),
    '  !endif',
  ].join('\n');
}
