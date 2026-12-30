// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant's screen and button names in the user's language, for the
// agents. Their instructions (assets/built-in-agents.md,
// agent-cli-instructions.md) and the tools' refusals name the UI in English;
// an agent cannot know what a German or French interface calls them, so this
// block, built from the same labels the interface shows, is added to them
// when the assistant is not in English.
//==============================================================================

import { type Lang, langInfo, translate } from './i18n';

/**
 * The UI names one language gives the paths the agents tell the user about.
 */
export interface UiNames {
  unconfined: string;
  shareFolder: string;
  restartToApply: string;
  allowedHosts: string;
  screenshot: string;
  screenshotButton: string;
  cleanUp: string;
  runTests: string;
}

/**
 * The paths in `lang`, from the interface's own labels.
 */
export function uiNames(lang: Lang): UiNames {
  const t = (en: string, fr: string, de: string, es: string, ja: string): string =>
    translate(lang, en, fr, de, es, ja);
  const settings = t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定');
  const containment = t('Containment', 'Confinement', 'Isolierung', 'Aislamiento', '隔離');
  const malleability = t('Malleability', 'Malléabilité', 'Formbarkeit', 'Maleabilidad', '可変性');
  return {
    unconfined: `${settings} > ${containment} > ${t('Unconfined', 'Non confiné', 'Nicht isoliert', 'Sin aislar', '隔離なし')}`,
    shareFolder: `${settings} > ${containment} > ${t('Extended', 'Étendu', 'Erweitert', 'Ampliado', '拡張')} > "${t(
      'Share a folder…',
      'Partager un dossier…',
      'Einen Ordner freigeben…',
      'Compartir una carpeta…',
      'フォルダーを共有…',
    )}"`,
    restartToApply: `"${t('Restart to apply', 'Redémarrer pour appliquer', 'Zum Übernehmen neu starten', 'Reiniciar para aplicar', '再起動して適用')}"`,
    allowedHosts: `${settings} > ${containment} > ${t('Network', 'Réseau', 'Netzwerk', 'Red', 'ネットワーク')} > "${t(
      'Allowed hosts',
      'Hôtes autorisés',
      'Erlaubte Hosts',
      'Hosts permitidos',
      '許可されたホスト',
    )}"`,
    screenshot: `"${t('Send a screenshot of the app', "Envoyer une capture d'écran de l'application", 'Einen Screenshot der App senden', 'Enviar una captura de pantalla de la app', 'アプリのスクリーンショットを送信')}"`,
    screenshotButton: `"${t('Screenshot', 'Capture', 'Screenshot', 'Captura', 'スクリーンショット')}"`,
    cleanUp: `${settings} > ${malleability} > "${t('Clean up the code', 'Nettoyer le code', 'Code aufräumen', 'Limpiar el código', 'コードをクリーンアップ')}"`,
    runTests: `"${t('Run tests', 'Lancer les tests', 'Tests ausführen', 'Ejecutar pruebas', 'テストを実行')}"`,
  };
}

/**
 * The block added to an agent's instructions: the UI names in the
 * assistant's language, '' in English (the instructions already use those).
 */
export function uiNamesPrompt(lang: Lang): string {
  if (lang === 'en') return '';
  const en = uiNames('en');
  const here = uiNames(lang);
  const rows = (Object.keys(en) as (keyof UiNames)[]).map((k) => `- ${en[k]} = ${here[k]}`);
  return [
    `# The interface in ${langInfo(lang).englishName}`,
    '',
    `The user's assistant interface is in ${langInfo(lang).englishName}. These instructions ` +
      'name its screens and buttons in English: when you tell the user where to click, use ' +
      'its own names instead:',
    '',
    ...rows,
  ].join('\n');
}

/**
 * The tools' hint on sharing a folder, in English, with the user's own UI
 * names when the assistant is not in English.
 */
export function shareFolderHint(lang: Lang): string {
  const en = uiNames('en');
  const hint = `in the assistant, ${en.shareFolder}, then ${en.restartToApply}`;
  if (lang === 'en') return hint;
  const here = uiNames(lang);
  return (
    `${hint} - the user's interface is in ${langInfo(lang).englishName}, so name them as it ` +
    `does: ${here.shareFolder}, then ${here.restartToApply}`
  );
}
