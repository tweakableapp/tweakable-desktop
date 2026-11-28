// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the Claude Code terminal's free trial (pro-features.ts
// `claudeCode`, PRO_FEATURE_TRIALS; license-gate.ts evaluateFeatureTrial) in a
// real core + assistant, without Tweakable Pro.
// Day 0: the "Connect an AI" screen and Settings > AI offer it as a free 14-day
// trial; picking it switches at once (no Pro dialog); its first start starts
// the clock (never the choice alone) and the panel then counts the days left.
// Day 15: the trial reads as over and the core refuses to start it
// ('pro-required'), so the panel leaves terminal mode. Past the trial, with
// the store SEALED in place (no clock trick, so the app runs too): the "Connect
// an AI" card, the panel banner, Settings > AI's locked notice and the Pro
// dialog all name the ended trial; and a session running when it ends goes on,
// only the next start is refused. Every other Pro AI choice keeps having no
// trial (ai-pro.spec.ts).
//
// The trial is real: the hardened license store under the test's own home, and
// the date moved for the second launch's core only with libfaketime
// (LD_PRELOAD + FAKETIME "+15d") - never the machine's clock. A tiny FAKE
// `claude` script stands in for the real Claude Code at the path the core
// resolves (as terminal-preview.spec.ts). Linux only (libfaketime + a script
// for the binary); skipped where libfaketime is not installed (apt: faketime,
// pacman: libfaketime).
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  killStrays,
  closeCore,
  assistantPage,
  CORE_DIR,
  KIT_SLUG,
  LIBFAKETIME,
} from './core-harness';
import type { Browser, Page } from '@playwright/test';
import { licenseShadowPath, tweakableDataRoot } from '../../src/app-location';
import { claudeBinaryPath, claudeCodePaths, currentClaudePlatform } from '../../src/claude-code';
import { featureTrialKey } from '../../src/license-gate';
import { emptyLicenseStore, makeStoreCodec } from '../../src/license-store';

/**
 * The fake agent: shows a line, then waits; a number typed in exits with it.
 */
const FAKE_CLAUDE = `#!/bin/sh
printf 'fake claude ready\\n'
while read line; do
  case "$line" in
    ''|*[!0-9]*) ;;
    *) exit "$line" ;;
  esac
done
`;

/**
 * The slice of the bridges (src/shell-preload.ts) this spec calls.
 */
type Bridges = {
  shell: {
    terminal: {
      available(): Promise<boolean>;
      start(cols: number, rows: number, agent: 'claude-code' | 'codex'): Promise<unknown>;
    };
  };
  assistant: {
    getConfig(): Promise<{
      claudeCode: { state: string; daysLeft?: number; started?: boolean };
    }>;
  };
};

const claudeAccess = (assistant: Page) =>
  assistant.evaluate(
    async () => (await (window as unknown as Bridges).assistant.getConfig()).claudeCode,
  );

/**
 * Boot the core on `home` (its store, config and data persist between calls),
 * open the assistant, run `run`, tear the core down (the home stays).
 */
async function withAssistant(
  home: string,
  env: Record<string, string>,
  run: (h: {
    app: ElectronApplication;
    appPage: Page;
    assistant: Page;
    dump: () => string;
  }) => Promise<void>,
): Promise<void> {
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort, env });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const appPage = conn.page;
    // The welcome dialog shows on the app's first run only.
    const welcome = appPage.getByRole('dialog');
    if (await welcome.isVisible({ timeout: 10_000 }).catch(() => false)) {
      await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
      await expect(welcome).toHaveCount(0);
    }
    await appPage.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    await run({ app, appPage, assistant: await assistantPage(app), dump: () => dump() });
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
  }
}

/**
 * seconds
 */
const DAY = 24 * 60 * 60;

/**
 * Whether dist/ is a DEV core build (its license store sealed with the dev
 * secret below, in the dev files): build-core.mjs writes the mode.
 */
function devCoreBuild(): boolean {
  try {
    return (
      fs.readFileSync(path.join(CORE_DIR, 'dist', 'license-store-mode'), 'utf8').trim() === 'dev'
    );
  } catch {
    return false;
  }
}

/**
 * Seal a license store holding only a Claude Code trial record into the
 * SHADOW copy of the core under `home` (license-actions.ts licenseSources; the
 * missing primary is re-made from it on the next save), signed exactly as a
 * DEV core signs it (build-core.mjs licenseStoreSecret: the dev secret is
 * derived from the public slug). So the trial is where the test wants it with
 * no clock trick, and the app (whose musl node cannot load libfaketime) runs.
 */
function sealClaudeTrial(home: string, firstLaunchAt: number, lastSeenAt: number): void {
  const store = emptyLicenseStore();
  store.trials[featureTrialKey('claudeCode')] = { firstLaunchAt, lastSeenAt };
  const codec = makeStoreCodec({ secret: `tweakable-license-v1::${KIT_SLUG}::store-integrity` });
  const shadow = licenseShadowPath(
    KIT_SLUG,
    process.platform,
    { XDG_CONFIG_HOME: path.join(home, '.config') },
    home,
  );
  fs.mkdirSync(path.dirname(shadow), { recursive: true });
  fs.writeFileSync(shadow, `${codec.seal(store)}\n`);
}

/**
 * "Install" the fake Claude Code where the core resolves it for `home`.
 */
function installFakeClaude(home: string, env: Record<string, string>): void {
  const plat = currentClaudePlatform();
  expect(plat).not.toBeNull();
  const cc = claudeCodePaths(tweakableDataRoot(process.platform, env, home));
  const bin = claudeBinaryPath(cc.installDir, plat!);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });
}

/**
 * Save the Claude Code terminal as the AI choice (what a user made before the
 * trial ended), then reload the assistant to read it.
 */
async function chooseClaudeCodeSaved(assistant: Page): Promise<void> {
  await assistant.evaluate(async () => {
    const bridge = (window as unknown as { assistant: { setConfig(p: object): Promise<unknown> } })
      .assistant;
    await bridge.setConfig({ provider: 'anthropic', billing: 'claude-code' });
  });
  await assistant.reload();
  const notNow = assistant.locator('section.cx').getByRole('button', { name: 'Not now' });
  if (await notNow.isVisible({ timeout: 5_000 }).catch(() => false)) await notNow.click();
}

async function openAiSettings(assistant: Page) {
  await assistant.locator('button.a-icon[aria-label="Settings"]').click();
  await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
  return assistant.locator('.a-settings').first();
}

test('the Claude Code terminal: a free 14-day trial from its first start, then Pro', async () => {
  test.skip(process.platform !== 'linux', 'libfaketime + the fake claude script: Linux only');
  test.skip(
    !LIBFAKETIME,
    'needs libfaketime (apt: faketime, pacman: libfaketime) to move the core clock',
  );
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-claude-trial-e2e-'));
  // The data root (the license store's primary, the installed Claude Code)
  // inside the test's home, whatever the runner's own XDG_DATA_HOME.
  const env = { XDG_DATA_HOME: path.join(home, 'data') };
  const cc = claudeCodePaths(tweakableDataRoot(process.platform, env, home));
  const plat = currentClaudePlatform();
  expect(plat).not.toBeNull();
  try {
    // ---- Day 0: offered as a trial; the first start starts it ----
    await withAssistant(home, env, async ({ assistant, dump }) => {
      // The "Connect an AI" screen: the recommended Claude subscription is a
      // free trial, not "Needs Pro".
      const subscription = assistant.locator('section.cx button.cx-card').first();
      await expect(subscription).toContainText('A Claude subscription', { timeout: 15_000 });
      await expect(subscription).toContainText('Free 14-day trial');
      await expect(subscription).not.toContainText('Needs Pro');
      await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click();

      // Trying it without the program installed does not start the clock.
      const notInstalled = await assistant.evaluate(async () => {
        const t = (window as unknown as Bridges).shell.terminal;
        return (await t.available()) ? t.start(80, 24, 'claude-code') : null;
      });
      expect(notInstalled, dump()).toEqual({ ok: false, error: 'not-installed' });
      expect(await claudeAccess(assistant)).toEqual({
        state: 'trial',
        daysLeft: 14,
        started: false,
      });

      // "Install" the fake where the core resolves Claude Code.
      const bin = claudeBinaryPath(cc.installDir, plat!);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });

      // Settings > AI: the radio says so, and picking it switches at once.
      const settings = await openAiSettings(assistant);
      const radio = settings.locator('label').filter({
        hasText: 'Claude Code terminal (allow subscription)',
      });
      await expect(radio.locator('.a-pro-pill')).toHaveText('Pro');
      await expect(radio.locator('.a-trial-note')).toHaveText('Free 14-day trial');
      await radio.click();
      await expect(assistant.getByRole('alertdialog')).toHaveCount(0);
      await expect(settings.getByRole('radio', { name: /Claude Code terminal/ })).toBeChecked();
      await expect(settings).toContainText('It is free for 14 days on this computer');
      await assistant.getByRole('button', { name: 'Close settings' }).click();

      // The panel runs it: the trial starts, saved to the store.
      await expect(assistant.locator('.a-term[data-running="true"]')).toHaveCount(1, {
        timeout: 15_000,
      });
      expect(
        await poll(async () => (await claudeAccess(assistant)).started === true, 10_000),
        dump(),
      ).toBe(true);
      expect(dump()).toContain('[license] the "claudeCode" trial started on this computer');
      expect(await claudeAccess(assistant)).toEqual({
        state: 'trial',
        daysLeft: 14,
        started: true,
      });
      const again = await openAiSettings(assistant);
      await expect(again.locator('.a-trial-note')).toHaveText('Trial: 14 days left');
      await expect(again).toContainText('Its free trial ends in 14 days on this computer');
    });

    // ---- Day 15: over - refused by the core ----
    // The app is not driven here: its backend runs on the bundled musl node,
    // which cannot load the glibc libfaketime the core runs under (it exits
    // 127). The assistant view, warmed at boot inside the core, answers on its
    // own.
    const app = await launchCore(home, {
      env: { ...env, LD_PRELOAD: LIBFAKETIME!, FAKETIME: '+15d' },
    });
    const { dump } = collectOutput(app);
    let userData = '';
    try {
      const assistant = await assistantPage(app, 90_000);
      userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
      expect(
        await poll(async () => (await claudeAccess(assistant)).state === 'expired', 30_000),
        dump(),
      ).toBe(true);
      expect(await claudeAccess(assistant)).toEqual({ state: 'expired', clockBehind: false });
      // The authoritative check: the core refuses to start it.
      const started = await assistant.evaluate(() =>
        (window as unknown as Bridges).shell.terminal.start(80, 24, 'claude-code'),
      );
      expect(started, dump()).toEqual({ ok: false, error: 'pro-required' });
      // ...and the panel no longer runs it.
      await expect(assistant.locator('.a-term')).toHaveCount(0);
    } finally {
      await closeCore(app);
      if (userData) killStrays(userData);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the Claude Code trial over: the Connect an AI card, the banner, Settings and the Pro dialog say so', async () => {
  test.skip(process.platform === 'win32', 'the fake claude is a shell script');
  test.skip(!devCoreBuild(), 'needs a dev core build (npm run build) to seal its license store');
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-claude-trial-over-e2e-'));
  const env = { XDG_DATA_HOME: path.join(home, 'data') };
  const now = Math.floor(Date.now() / 1000);
  // Started 15 days ago, last used yesterday. (The seal itself is proven by
  // the next test: a store that failed it would read "over" there too.)
  sealClaudeTrial(home, now - 15 * DAY, now - DAY);
  installFakeClaude(home, env);
  try {
    await withAssistant(home, env, async ({ assistant, dump }) => {
      const errors: string[] = [];
      assistant.on('pageerror', (e) => errors.push(String(e)));
      // The "Connect an AI" card: Pro again, and its steps say why.
      const subscription = assistant.locator('section.cx button.cx-card').first();
      await expect(subscription).toContainText('A Claude subscription', { timeout: 15_000 });
      await expect(subscription).toContainText('Needs Pro');
      await expect(subscription).not.toContainText('trial');
      await subscription.click();
      await expect(assistant.locator('section.cx')).toContainText(
        'The free trial of the Claude Code terminal is over on this computer',
      );
      await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click();
      expect(await claudeAccess(assistant)).toEqual({ state: 'expired', clockBehind: false });

      // The choice was saved before the trial ended: the panel's banner, never
      // the terminal.
      await chooseClaudeCodeSaved(assistant);
      await expect(assistant.locator('.a-setup[role="alert"]')).toContainText(
        'Your Claude Code trial has ended',
        { timeout: 15_000 },
      );
      await expect(assistant.locator('.a-setup[role="alert"]')).toContainText(
        'register your Pro serial in the License settings',
      );
      await expect(assistant.locator('.a-term')).toHaveCount(0);

      // Settings > AI: locked with the trial named, the AI nav entry warns.
      const settings = await openAiSettings(assistant);
      await expect(settings.locator('.a-ai-locked')).toContainText(
        "The Claude Code terminal's free trial has ended on this computer",
      );
      await expect(
        settings.locator('.a-ai-locked').getByRole('button', { name: 'Enter a Pro serial' }),
      ).toBeVisible();
      await expect(settings.locator('.a-trial-note')).toHaveText('Trial ended');
      await expect(
        assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }),
      ).toHaveAttribute('title', /needs Tweakable Pro/);

      // Leaving it is free; picking it again opens the Pro dialog naming the
      // ended trial, and switches nothing.
      await settings.getByRole('radio', { name: 'Use my own API key' }).check();
      await expect(settings.locator('.a-ai-locked')).toHaveCount(0);
      await settings.getByText('Claude Code terminal (allow subscription)').click();
      const dialog = assistant.getByRole('alertdialog');
      await expect(dialog).toContainText(
        'The free trial of the Claude Code terminal is over on this computer',
      );
      await expect(dialog).toContainText('Google Gemini - your API key');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect(settings.getByRole('radio', { name: 'Use my own API key' })).toBeChecked();

      // And the core refuses it, whatever the panel does.
      const started = await assistant.evaluate(() =>
        (window as unknown as Bridges).shell.terminal.start(80, 24, 'claude-code'),
      );
      expect(started, dump()).toEqual({ ok: false, error: 'pro-required' });
      expect(errors).toEqual([]);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a Claude Code session running when the trial ends goes on; the next start is refused', async () => {
  test.skip(process.platform === 'win32', 'the fake claude is a shell script');
  test.skip(!devCoreBuild(), 'needs a dev core build (npm run build) to seal its license store');
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-claude-trial-ends-e2e-'));
  const env = { XDG_DATA_HOME: path.join(home, 'data') };
  const now = Math.floor(Date.now() / 1000);
  // The trial ends 90 s from now: enough to boot and start a session.
  sealClaudeTrial(home, now - 14 * DAY + 90, now - 60);
  installFakeClaude(home, env);
  try {
    await withAssistant(home, env, async ({ appPage, assistant, dump }) => {
      const errors: string[] = [];
      assistant.on('pageerror', (e) => errors.push(String(e)));
      await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click({
        timeout: 15_000,
      });
      await chooseClaudeCodeSaved(assistant);
      // Its last day: the session starts (the sealed record goes on - it is
      // not a fresh trial).
      const running = assistant.locator('.a-term[data-running="true"]');
      await expect(running).toHaveCount(1, { timeout: 15_000 });
      expect(await claudeAccess(assistant), dump()).toEqual({
        state: 'trial',
        daysLeft: 1,
        started: true,
      });

      // The trial ends while it runs: the core says so, nothing stops it.
      expect(
        await poll(async () => (await claudeAccess(assistant)).state === 'expired', 150_000),
        dump(),
      ).toBe(true);
      await expect(running).toHaveCount(1);

      // The panel learns it (re-opening the assistant re-reads the config;
      // Settings > AI shows it), and still keeps the running session.
      await appPage.locator('.tb-assistant').click();
      const settings = await openAiSettings(assistant);
      await expect(settings.locator('.a-trial-note')).toHaveText('Trial ended');
      await expect(settings.locator('.a-ai-locked')).toHaveCount(0);
      await assistant.getByRole('button', { name: 'Close settings' }).click();
      await expect(running).toHaveCount(1);
      await expect(assistant.locator('.a-setup[role="alert"]')).toHaveCount(0);

      // A new conversation restarts it: refused, and the banner says why.
      await assistant.getByRole('button', { name: 'New conversation' }).click();
      await expect(assistant.locator('.a-setup[role="alert"]')).toContainText(
        'Your Claude Code trial has ended',
        { timeout: 15_000 },
      );
      await expect(assistant.locator('.a-term')).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
