// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Codex terminal's Model + Effort in Settings > AI. The
// model dropdown lists Codex's OWN catalog - the core runs `codex debug models
// --bundled` (codex.ts CODEX_MODELS_ARGS) outside the cage, fixed argv, in a
// fresh throwaway CODEX_HOME - plus "Codex default" and "Other model name...";
// the Effort choice follows the picked model's levels (Codex's Ultra included),
// and a model topping out lower moves Effort down.
//
// The real Codex (a 330-450 MB download) is not used: a FAKE `codex` script at
// the exact path the core resolves for the installed copy (like
// codex-terminal.spec.ts) prints a catalog shaped like the real one (Codex
// 0.162.1's) and records how it was run.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  assistantPage,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  chooseAiProvider,
} from './core-harness';
import { tweakableDataRoot } from '../../src/app-location';
import {
  CODEX_MODELS_ARGS,
  codexBinaryPath,
  codexPaths,
  currentCodexPlatform,
} from '../../src/codex';

const level = (effort: string) => ({ effort, description: `${effort} reasoning` });
const CATALOG = {
  models: [
    {
      slug: 'gpt-5.5',
      display_name: 'GPT-5.5',
      description: 'Legacy coding model.',
      visibility: 'list',
      priority: 13,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map(level),
    },
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1-Sol',
      description: 'Latest workhorse model for coding and everyday work.',
      visibility: 'list',
      priority: 1,
      default_reasoning_level: 'low',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(level),
    },
    {
      slug: 'codex-auto-review',
      display_name: 'Codex Auto Review',
      description: 'Automatic approval review model for Codex.',
      visibility: 'hide',
      priority: 43,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [level('low')],
    },
  ],
};

type Bridge = {
  assistant: { getConfig(): Promise<{ model: string; effort: string; provider: string }> };
};

test('Codex terminal: the model dropdown lists Codex’s own catalog; Effort follows the model', async () => {
  test.skip(process.platform === 'win32', 'Codex is not offered on Windows yet');
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-codex-models-e2e-'));
  const plat = currentCodexPlatform();
  expect(plat).not.toBeNull();
  // The fake, at the installed copy's path: the catalog run prints the fixture
  // and records its argv, working folder and CODEX_HOME; any other run (the
  // terminal session) waits for its input.
  const cx = codexPaths(tweakableDataRoot(process.platform, process.env, home));
  const bin = codexBinaryPath(cx.installDir, plat!);
  const fixture = path.join(home, 'fake-catalog.json');
  const record = path.join(home, 'fake-models-run.txt');
  fs.writeFileSync(fixture, JSON.stringify(CATALOG));
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(
    bin,
    `#!/bin/sh
if [ "$*" = '${CODEX_MODELS_ARGS.join(' ')}' ]; then
  { printf '%s\\n' "$@"; pwd -P; printf '%s\\n' "$CODEX_HOME"; } > '${record}'
  cat '${fixture}'
  exit 0
fi
printf 'fake codex ready\\n'
while read line; do exit "$line"; done
`,
    { mode: 0o755 },
  );

  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const welcome = conn.page.getByRole('dialog');
    await expect(welcome).toBeVisible({ timeout: 15_000 });
    await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a: Page = await assistantPage(app);
    const getConfig = () => a.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    await a.locator('section.cx').getByRole('button', { name: 'Not now' }).click({
      timeout: 15_000,
    });
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
    const settings = a.locator('.a-settings').first();
    await chooseAiProvider(settings, 'OpenAI');
    await settings.getByText('Codex terminal (allow ChatGPT plan)').click();

    const modelSelect = settings.getByRole('combobox', { name: 'Codex model' });
    const modelInput = settings.getByRole('textbox', { name: 'Model name' });
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    const toast = a.locator('.a-toast');
    const optionTexts = (sel: typeof modelSelect) =>
      sel
        .locator('option')
        .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).text.trim()));
    const optionValues = (sel: typeof modelSelect) =>
      sel.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));

    // Codex's listed models in its order (the hidden one left out), between its
    // default and "Other"; the default (no model) is selected, and the
    // free-text field is closed.
    await expect(modelSelect).toBeVisible({ timeout: 15_000 });
    expect(await optionTexts(modelSelect)).toEqual([
      'Codex default (recommended)',
      'GPT-6.1-Sol - Latest workhorse model for coding and everyday work.',
      'GPT-5.5 - Legacy coding model.',
      'Other model name...',
    ]);
    await expect(modelSelect).toHaveValue('');
    await expect(modelInput).toHaveCount(0);

    // How the core read it: the fixed argv, in a fresh throwaway CODEX_HOME
    // (also its working folder), removed afterwards.
    const [args, cwd, codexHome] = (() => {
      const lines = fs.readFileSync(record, 'utf8').trimEnd().split('\n');
      return [lines.slice(0, -2), lines[lines.length - 2], lines[lines.length - 1]];
    })();
    expect(args).toEqual(CODEX_MODELS_ARGS);
    // (Already removed: compare through its parent's real path - macOS's tmpdir
    // is a symlink.)
    expect(path.join(fs.realpathSync(path.dirname(codexHome)), path.basename(codexHome))).toBe(cwd);
    expect(path.basename(codexHome)).toMatch(/^tweakable-codex-models-/);
    expect(fs.existsSync(codexHome)).toBe(false);

    // Codex's default model: its levels are not known, so the whole scale
    // (Ultra included).
    expect(await optionValues(effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    await effort.selectOption('max');
    expect(await poll(async () => (await getConfig()).effort === 'max', 10_000)).toBe(true);

    // A model topping out at Extra high: saved with Effort moved down to it,
    // and the message says so; Effort then offers that model's levels, marking
    // its own default.
    await modelSelect.selectOption('gpt-5.5');
    await expect(toast).toContainText(
      'Saved. The model is now GPT-5.5. It does not offer that effort, so Effort is now Extra high.',
    );
    expect(await getConfig()).toMatchObject({ model: 'gpt-5.5', effort: 'xhigh' });
    expect(await optionTexts(effort)).toEqual(['Low', 'Medium (default)', 'High', 'Extra high']);
    await expect(settings.getByText('These are the levels GPT-5.5 offers.')).toBeVisible();

    // A model offering more keeps the effort, and offers Ultra.
    await modelSelect.selectOption('gpt-6.1-sol');
    await expect(toast).toContainText('Saved. The model is now gpt-6.1-sol.');
    expect(await getConfig()).toMatchObject({ model: 'gpt-6.1-sol', effort: 'xhigh' });
    expect(await optionTexts(effort)).toEqual([
      'Low (default)',
      'Medium',
      'High',
      'Extra high',
      'Max',
      'Ultra',
    ]);
    await effort.selectOption('ultra');
    expect(await poll(async () => (await getConfig()).effort === 'ultra', 10_000)).toBe(true);

    // "Other": the field opens on the saved name; a name Codex does not list
    // stays "Other".
    await modelSelect.selectOption('__other');
    await expect(modelInput).toHaveValue('gpt-6.1-sol');
    await modelInput.fill('gpt-7-preview');
    await expect(modelInput).toBeVisible();
    await settings.getByRole('button', { name: 'Save model' }).click();
    expect(await poll(async () => (await getConfig()).model === 'gpt-7-preview', 10_000)).toBe(
      true,
    );
    await expect(modelSelect).toHaveValue('__other');
    await expect(modelInput).toHaveValue('gpt-7-preview');

    // Back to Codex's default: no model, the field closed.
    await modelSelect.selectOption('');
    expect(await poll(async () => (await getConfig()).model === '', 10_000)).toBe(true);
    await expect(modelSelect).toHaveValue('');
    await expect(modelInput).toHaveCount(0);

    // Another AI: its scale stops at Max, and the saved Ultra is shown as what
    // it runs as.
    await chooseAiProvider(settings, 'Claude (Anthropic)');
    await expect(effort.locator('option:checked')).toHaveText(
      'Ultra (Codex only - runs as Max here)',
    );
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
