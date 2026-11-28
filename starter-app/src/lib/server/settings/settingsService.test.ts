//==============================================================================
// Unit test for the app's interface language (settingsService getLang /
// saveLang), against a THROWAWAY SQLite database (TWEAKABLE_APP_DIR points at a
// temp folder - see notesService.test.ts for how that works).
//
// A new app starts in the language the Core passes (TWEAKABLE_DEFAULT_LANG =
// the assistant's language); once the user picks one in Settings > General,
// that saved choice wins over the Core's.
//==============================================================================

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { defaultLang, getLang, getLayout, saveLang, saveLayout } from './settingsService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tweakable-app-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.TWEAKABLE_DEFAULT_LANG;
});

describe('settingsService language', () => {
  const context = ContextServer.createBasic('en');

  it('defaults to the language the Core passes, else English', async () => {
    expect(defaultLang()).toBe('en');
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(defaultLang()).toBe('fr');
    process.env.TWEAKABLE_DEFAULT_LANG = 'de';
    expect(defaultLang()).toBe('en');
  });

  it('starts in the Core language while no language is saved', async () => {
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(await getLang(context)).toBe('fr');
  });

  it('keeps the saved language over the Core language', async () => {
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(await saveLang(context, 'en')).toBe('en');
    expect(await getLang(context)).toBe('en');
    expect(await saveLang(context, 'fr')).toBe('fr');
    process.env.TWEAKABLE_DEFAULT_LANG = 'en';
    expect(await getLang(context)).toBe('fr');
  });
});

// The layout blob is shared: the page saves its pane sizes + zoom, the Settings
// modal its section list's width - each save must keep the other's fields.
describe('settingsService layout', () => {
  const context = ContextServer.createBasic('en');

  it('merges each save into the saved layout instead of replacing it', async () => {
    await saveLayout(context, { leftW: 300, topH: 200, boardZoom: 1.2 });
    await saveLayout(context, { settingsNavW: 240 });
    expect(await getLayout(context)).toEqual({
      leftW: 300,
      topH: 200,
      boardZoom: 1.2,
      settingsNavW: 240,
    });
    await saveLayout(context, { leftW: 320, topH: 210, boardZoom: 1 });
    expect(await getLayout(context)).toEqual({
      leftW: 320,
      topH: 210,
      boardZoom: 1,
      settingsNavW: 240,
    });
  });

  it('rejects a layout with no known field', async () => {
    await expect(saveLayout(context, { junk: 1 })).rejects.toThrow();
  });
});
