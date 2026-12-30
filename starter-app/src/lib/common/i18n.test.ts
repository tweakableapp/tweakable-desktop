//==============================================================================
// Unit test for the app's languages and its translation function (i18n.ts):
// one text per language in the call, the {name} placeholders.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { LANGS, labelParts, langFromLocale, langName, normalizeLang, translate } from './i18n';

describe('i18n', () => {
  const SETTINGS = ['Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定'] as const;

  it("takes each language's own text from the call", () => {
    expect(translate('en', ...SETTINGS)).toBe('Settings');
    expect(translate('fr', ...SETTINGS)).toBe('Paramètres');
    expect(translate('de', ...SETTINGS)).toBe('Einstellungen');
    expect(translate('es', ...SETTINGS)).toBe('Ajustes');
    expect(translate('ja', ...SETTINGS)).toBe('設定');
  });

  it('shows a language the app does not have in English', () => {
    expect(translate('it', ...SETTINGS)).toBe('Settings');
  });

  it('shows a {name} slot as written, for labelParts() to cut', () => {
    expect(
      translate(
        'en',
        'Use {folder}',
        'Utiliser {folder}',
        '{folder} verwenden',
        'Usar {folder}',
        '{folder}を使用',
      ),
    ).toBe('Use {folder}');
  });

  it('knows English, French, German, Spanish and Japanese', () => {
    expect(LANGS).toEqual(['en', 'fr', 'de', 'es', 'ja']);
    expect(normalizeLang('ja')).toBe('ja');
    expect(normalizeLang('xx')).toBe('en');
    expect(normalizeLang(undefined)).toBe('en');
    expect(langFromLocale('fr-CA')).toBe('fr');
    expect(langFromLocale('es_MX.UTF-8')).toBe('es');
    expect(langFromLocale('ja-JP')).toBe('ja');
    expect(langFromLocale('xx-YY')).toBe('en');
    expect(langFromLocale(null)).toBe('en');
  });

  it('cuts a label at its placeholders, where markup goes', () => {
    expect(labelParts('Read the {docs} first.')).toEqual([
      { text: 'Read the ', slot: null },
      { text: '', slot: 'docs' },
      { text: ' first.', slot: null },
    ]);
    expect(labelParts('{docs}をお読みください。')).toEqual([
      { text: '', slot: 'docs' },
      { text: 'をお読みください。', slot: null },
    ]);
  });

  it('names each language in itself', () => {
    expect(langName('en')).toBe('English');
    expect(langName('fr')).toBe('Français');
    expect(langName('de')).toBe('Deutsch');
    expect(langName('ja')).toBe('日本語');
  });
});
