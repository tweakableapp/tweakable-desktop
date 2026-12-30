// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant in German, Spanish and Japanese (each label's own text,
// src/i18n.ts): longer words fit, the page's lang follows (Japanese glyphs and
// line breaking). For each language the panel is switched to it, then the chat
// and every Settings section are shown; on each, no button, tab or heading may
// be wider than its box (text cut or spilling out). Screenshots of each screen
// go to test/e2e/artifacts/<lang>-*.png for a look. Japanese needs a CJK font
// installed (Noto CJK on Linux).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
} from './core-harness';

type Bridge = { shell: { setAssistantLang: (lang: string) => Promise<string> } };

const ARTIFACTS = path.join(__dirname, 'artifacts');

/**
 * The texts on screen wider than their box: a button, tab, label or heading
 * whose content is cut (scrollWidth over clientWidth) or that ends past the
 * window's right edge.
 */
function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const width = document.documentElement.clientWidth;
    const sel = 'button, a, label, h1, h2, h3, h4, .a-set-nav-item, [role="tab"], select, .ui-btn';
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden') continue;
      const text = (el.innerText || el.getAttribute('aria-label') || '').trim();
      if (!text) continue;
      const cut = el.scrollWidth > el.clientWidth + 1 && style.overflowX !== 'auto';
      const past = r.right > width + 1;
      if (cut || past) out.push(`${cut ? 'cut' : 'past the edge'}: ${text.slice(0, 80)}`);
    }
    return out;
  });
}

/**
 * Each language checked: its Settings button's name and two of its Settings
 * sections.
 */
const LANGS = [
  {
    code: 'de',
    name: 'German',
    settings: 'Einstellungen',
    sections: ['Darstellung', 'Isolierung'],
  },
  { code: 'es', name: 'Spanish', settings: 'Ajustes', sections: ['Apariencia', 'Aislamiento'] },
  { code: 'ja', name: 'Japanese', settings: '設定', sections: ['外観', '隔離'] },
];

for (const lang of LANGS) {
  test(`the assistant in ${lang.name}: every screen in it, no text wider than its box`, async () => {
    test.setTimeout(240_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `tw-${lang.code}-e2e-`));
    const debugPort = await freePort();
    const app: ElectronApplication = await launchCore(home, { debugPort });
    const { sawMarker, dump } = collectOutput(app);
    let userData = '';
    let appBrowser: Browser | null = null;

    try {
      expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
      userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
      const conn = await connectAppPage(debugPort);
      appBrowser = conn.browser;
      await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
      expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(
        true,
      );
      const a = await assistantPage(app);

      // The language, as the Appearance picker sets it, then a fresh load of
      // the panel.
      expect(
        await a.evaluate(
          (code) => (window as unknown as Bridge).shell.setAssistantLang(code),
          lang.code,
        ),
      ).toBe(lang.code);
      await a.reload();
      const settingsButton = a.locator(`button.a-icon[aria-label="${lang.settings}"]`);
      await expect(settingsButton).toBeVisible({ timeout: 20_000 });
      expect(await a.evaluate(() => document.documentElement.lang)).toBe(lang.code);
      fs.mkdirSync(ARTIFACTS, { recursive: true });

      const problems: string[] = [];
      const look = async (name: string) => {
        await a.waitForTimeout(300);
        await a.screenshot({ path: path.join(ARTIFACTS, `${lang.code}-${name}.png`) });
        for (const p of await overflowing(a)) problems.push(`${name}: ${p}`);
      };

      await look('chat');

      await settingsButton.click();
      const items = a.locator('.a-set-nav-item');
      await expect(items.first()).toBeVisible({ timeout: 15_000 });
      const names = (await items.allInnerTexts()).map((t) => t.trim());
      for (const section of lang.sections) {
        expect(names, `the Settings sections in ${lang.name}`).toContain(section);
      }
      for (const i of names.keys()) {
        await items.nth(i).click();
        await look(`settings-${i}`);
      }

      expect(problems, `${lang.name} text that does not fit its box`).toEqual([]);
    } finally {
      if (appBrowser) await appBrowser.close().catch(() => {});
      await closeCore(app);
      if (userData) killStrays(userData);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}
