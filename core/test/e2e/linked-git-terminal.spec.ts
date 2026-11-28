// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: "Commit and push" in the Claude Code TERMINAL mode.
// The terminal replaces the chat, so the chat's "Commit and push…" link can't
// show there; a toolbar button above the terminal does instead, while the
// linked Git folder holds approved code to commit. Checked here:
//   - with the terminal mode on (Settings > AI, the Claude provider's "Claude
//     Code terminal" - no agent needs to run), linking a Git folder (exported
//     at once) shows the button;
//   - it opens the commit dialog; "Commit and push" commits the folder and
//     pushes it to the remote, the result replaces the button for a few
//     seconds, then nothing is left to offer;
//   - a change committed in the folder outside the Core (git status clean)
//     brings it back once the assistant is reopened; its dialog lists the file
//     to import, and Import brings it into the app;
//   - the assistant then editing that same file: the next Apply's export
//     updates the folder (no conflict);
//   - after the user commits that with their own git and edits README.md, the
//     drafted commit message is "Update README.md" (not the title of the
//     version they committed already);
//   - the next Apply brings it back;
//   - "Offer Commit and push after each approved change" off hides it.
// Needs a `git` on the machine (skipped otherwise).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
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
  stagedAppDir,
  snapshotAppEdits,
  devProSerial,
  chooseAiProvider,
} from './core-harness';
import { findGit, macDeveloperDir } from '../../src/linked-git';

const EDITED = path.join('src', 'lib', 'common', 'context.svelte.ts');

test('terminal mode: a toolbar button commits + pushes the approved change in the linked Git folder', async () => {
  const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
  test.skip(!gitBin, 'no git on this machine');
  test.setTimeout(180_000);
  // Linking a folder is a Pro feature (pro-features.ts `git`): the core runs
  // with a dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-git-term-e2e-')));
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync(gitBin!, args, { cwd, encoding: 'utf8' });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout.trim();
  };
  // The user's setup: an empty repository with a remote (a bare one standing in
  // for GitHub).
  const remote = path.join(home, 'repos', 'remote.git');
  const folder = path.join(home, 'repos', 'my-app');
  fs.mkdirSync(folder, { recursive: true });
  git(home, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  git(folder, 'init', '--quiet', '--initial-branch=main');
  git(folder, 'remote', 'add', 'origin', remote);
  git(folder, 'config', 'user.name', 'E2E User');
  git(folder, 'config', 'user.email', 'e2e@example.com');

  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial! },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    const settings = a.locator('.a-settings');
    const barBtn = a.locator('.a-toolbar').getByRole('button', { name: 'Git', exact: true });
    const barNote = a.locator('.a-toolbar .a-tool-note');

    // ---- The terminal mode: the Claude provider's "Claude Code terminal"
    //      (Claude Code not installed)
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
    await chooseAiProvider(settings, 'Claude (Anthropic)');
    await settings.getByText('Claude Code terminal (allow subscription)').click();

    // ---- Link the Git folder: the applied version is exported into it at once
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, folder);
    await a.getByRole('button', { name: 'Link a folder…' }).click();
    await expect(a.locator('.a-toast[data-kind="ok"]')).toContainText('Linked.');
    await a.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();
    await expect(a.locator('.a-body')).toBeHidden(); // the terminal replaced the chat

    // ---- The toolbar button: commit + push in its dialog; the result replaces
    //      it
    await expect(barBtn).toBeVisible({ timeout: 15_000 });
    await a.screenshot({ path: path.join(__dirname, 'artifacts', 'linked-git-terminal.png') });
    await barBtn.click();
    const dlg = a.locator('.a-gitc');
    const commitPush = dlg.getByRole('button', { name: 'Commit and push', exact: true });
    await expect(commitPush).toBeVisible({ timeout: 15_000 });
    await dlg.locator('textarea').fill('First version from the terminal mode');
    await commitPush.click();
    // The dialog stays open with the result; closing it hands the result to the
    // toolbar.
    await expect(dlg.locator('.a-gitc-done')).toContainText('pushed it to origin/main', {
      timeout: 30_000,
    });
    await expect(dlg.getByText('Everything is in sync')).toBeVisible();
    await dlg.getByRole('button', { name: 'Close' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(barNote).toContainText('pushed it to origin/main');
    expect(git(remote, 'log', '-1', '--format=%s')).toBe('First version from the terminal mode');
    expect(git(folder, 'status', '--porcelain')).toBe('');
    // Nothing left to commit: once the note fades, no button.
    await expect(barNote).toHaveCount(0, { timeout: 10_000 });
    await expect(barBtn).toHaveCount(0);

    // ---- A change committed OUTSIDE the Core (the user's editor + their git,
    //      or a pull): git status is clean, but the folder holds code this app
    //      doesn't have. Closing + reopening the assistant re-checks at once,
    //      and the button offers to import it
    fs.appendFileSync(
      path.join(folder, EDITED),
      '\n// e2e edited and committed outside the Core\n',
    );
    git(folder, 'commit', '--quiet', '-am', 'Edited outside');
    expect(git(folder, 'status', '--porcelain')).toBe('');
    await app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows().filter((x) => x.isVisible())) {
        w.hide();
        w.show();
      }
    });
    await expect(barBtn).toBeVisible({ timeout: 15_000 });
    await barBtn.click();
    const importBtn = dlg.getByRole('button', { name: 'Import 1 change(s)', exact: true });
    await expect(importBtn).toBeVisible({ timeout: 15_000 });
    await expect(commitPush).toHaveCount(0); // committed already: only the import is left
    await importBtn.click();
    // Next: review and apply it (manual apply mode).
    // The import's result shows in the review step's card, as step 1 done.
    await expect(dlg.locator('.a-gitc-prev')).toContainText('Imported 1 file change(s)', {
      timeout: 30_000,
    });
    await expect(
      dlg.getByRole('heading', { name: 'Review and apply the imported changes' }),
    ).toBeVisible();
    await dlg.getByRole('button', { name: 'Close' }).click();
    await expect(dlg).toHaveCount(0);
    await expect(barNote).toContainText('Imported 1 file change(s)');
    expect(fs.readFileSync(path.join(stagedAppDir(home), EDITED), 'utf8')).toContain(
      'committed outside the Core',
    );

    // ---- The next Apply brings it back (the export of the approved change
    //      re-checks). The assistant's edit lands in the very file just
    //      imported: the export knows the folder holds the imported version, so
    //      it updates it - no conflict
    fs.appendFileSync(path.join(stagedAppDir(home), EDITED), '\n// e2e terminal commit v2\n');
    await snapshotAppEdits(home, userData);
    expect((await a.evaluate(() => window.shell.restartApp())).ok, dump()).toBe(true);
    await expect(barBtn).toBeVisible({ timeout: 30_000 });
    const exported = fs.readFileSync(path.join(folder, EDITED), 'utf8');
    expect(exported).toContain('committed outside the Core');
    expect(exported).toContain('terminal commit v2');

    // ---- That version committed with the user's OWN git, then README.md
    //      edited in the folder: Import comes first, then the commit; the
    //      drafted message describes what is left to commit (README.md), not
    //      the version committed already
    git(folder, 'commit', '--quiet', '-am', 'Committed outside the Core');
    fs.appendFileSync(path.join(folder, 'README.md'), '\nEdited outside the Core.\n');
    await app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows().filter((x) => x.isVisible())) {
        w.hide();
        w.show();
      }
    });
    await expect(barBtn).toBeVisible({ timeout: 15_000 });
    await barBtn.click();
    await expect(
      dlg.getByRole('heading', { name: 'Bring your folder’s changes into this app' }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(dlg.locator('.a-gitc-then')).toContainText('Commit and push.');
    const view = await a.evaluate(() => window.shell.getLinkedGit());
    expect(view.ok && view.message).toBe('Update README.md');
    await dlg.getByRole('button', { name: 'Close' }).click();
    await expect(dlg).toHaveCount(0);

    // ---- "Offer Git after each approved change" off: no button ----
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await a
      .locator('.a-toggle-row', { hasText: 'Offer Git after each approved change' })
      .locator('input')
      .setChecked(false, { force: true });
    await a.getByRole('button', { name: 'Close settings' }).click();
    await expect(barBtn).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
