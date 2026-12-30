// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license-window.ts - what the first-launch license window shows
// (license-actions.ts showLicenseGate, the license:get IPC): the license text
// as placed, and around it the window's own words in the user's language. The
// text has fewer languages than the interface (English, French: the binding
// ones), so a German, Spanish or Japanese user gets the English text inside a
// window in their language, with a note saying so - as the Windows
// installer's license page does.
//==============================================================================

import { ContextServer } from './context-server';
import { normalizeLang, type Lang } from './i18n';

/**
 * The window's own words, in the user's language.
 */
export interface LicenseChrome {
  heading: string;
  intro: string;
  /**
   * Why the text is in another language than the window ('' when it is not).
   */
  note: string;
  agree: string;
  decline: string;
  title: string;
  textLabel: string;
}

/**
 * The license:get answer.
 */
export interface LicenseWindowInfo {
  text: string;
  /**
   * The window's language (its words, the page's `lang`).
   */
  lang: Lang;
  /**
   * The language of the text itself (the text box's `lang`).
   */
  textLang: Lang;
  t: LicenseChrome;
}

/**
 * The window for `text` (in `textLang`, the file licenseFileForLang picked)
 * shown to a user whose language is `uiLang`.
 */
export function licenseWindowInfo(text: string, textLang: string, uiLang: Lang): LicenseWindowInfo {
  const context = ContextServer.createWithLang(uiLang);
  const lang = context.getCurrentLang();
  const shownLang = normalizeLang(textLang);
  // The text is the user's language when it was translated, else English.
  const note =
    shownLang === lang
      ? ''
      : context.t(
          'The license text is in English (it is binding in English and French).',
          'Le texte de la licence est en anglais (il fait foi en anglais et en français).',
          'Der Lizenztext ist auf Englisch (verbindlich ist er auf Englisch und Französisch).',
          'El texto de la licencia está en inglés (es vinculante en inglés y en francés).',
          'ライセンス本文は英語です（法的拘束力があるのは英語版とフランス語版です）。',
        );
  return {
    text,
    lang,
    textLang: shownLang,
    t: {
      heading: context.t(
        'License agreement',
        'Contrat de licence',
        'Lizenzvertrag',
        'Contrato de licencia',
        'ライセンス契約',
      ),
      intro: context.t(
        'Please read and accept the license to continue.',
        'Veuillez lire et accepter la licence pour continuer.',
        'Bitte lies und akzeptiere die Lizenz, um fortzufahren.',
        'Lee y acepta la licencia para continuar.',
        '続行するには、ライセンスを読んで同意してください。',
      ),
      note,
      agree: context.t('I Agree', "J'accepte", 'Zustimmen', 'Acepto', '同意する'),
      decline: context.t('Decline', 'Refuser', 'Ablehnen', 'Rechazar', '同意しない'),
      title: context.t(
        'Tweakable - License',
        'Tweakable - Licence',
        'Tweakable - Lizenz',
        'Tweakable - Licencia',
        'Tweakable：ライセンス',
      ),
      textLabel: context.t(
        'License text',
        'Texte de la licence',
        'Lizenztext',
        'Texto de la licencia',
        'ライセンス本文',
      ),
    },
  };
}
