// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: Settings > Version control, the copy's LINKED FOLDER.
// The user links a folder they own; the Core writes the APPLIED code into it
// after every Apply so they version it with any tool, and Import brings the
// folder back as a change to review. Checked here:
//   - "Link a folder…" (the native picker, stubbed in main) refuses a protected
//     folder (the app's own) with the reason, and links + fills an empty one,
//     leaving its VCS metadata (.git) alone;
//   - "Update the folder now" restores files deleted from the folder (emptied
//     to run `git init` first);
//   - an Apply updates the folder by itself;
//   - the folder moved away then back: the open pane follows when the window
//     comes back into view;
//   - a file the user changed in the folder stops the next export (nothing
//     written); "Import first" brings back only that file (a delta - the copy's
//     newer code elsewhere is kept), and "Overwrite the folder" resolves it;
//   - Import turns a folder edit into a PENDING change (nothing applied);
//   - a linked folder can't be shared read-only with the assistant (it would
//     read the VCS credentials);
//   - "Git" commits the folder with the user's own git and pushes it (when git
//     is installed); the dialog stays open and shows "Everything is in sync".
// Boots the core like shared-folders.spec (throwaway HOME, the app's assistant
// button over CDP).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { findGit, macDeveloperDir } from '../../src/linked-git';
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
} from './core-harness';

const EDITED = path.join('src', 'lib', 'common', 'context.svelte.ts');

test('settings: a linked folder gets every Apply, stops on drift, and imports as a pending change', async () => {
  test.setTimeout(240_000);
  // Linking a folder is a Pro feature (pro-features.ts `git`): the core runs
  // with a dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-folder-e2e-')));
  const folder = path.join(home, 'repos', 'my-app');
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.git', 'config'), '[core]\n');
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial! },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  const nextPick = (dir: string) =>
    app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, dir);
  const inFolder = (rel: string) => {
    try {
      return fs.readFileSync(path.join(folder, rel), 'utf8');
    } catch {
      return null;
    }
  };

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    const linkBtn = a.getByRole('button', { name: 'Link a folder…' });
    const pill = a.locator('.a-toast[data-kind="ok"]');

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await expect(linkBtn).toBeVisible({ timeout: 15_000 });

    // ---- A protected folder is refused with the reason: the app's own folder
    await nextPick(stagedAppDir(home));
    await linkBtn.click();
    await expect(
      a.locator('.a-toast', { hasText: /This is this app’s own folder, which can’t be linked/ }),
    ).toBeVisible();

    // ---- An empty folder (bar its .git) is linked and filled with the applied
    //      version
    await nextPick(folder);
    await linkBtn.click();
    await expect(pill).toContainText('Linked.');
    await expect(a.locator('.a-host-name', { hasText: folder })).toBeVisible();
    expect(inFolder('tweakable.json'), 'the app manifest was exported').toBeTruthy();
    expect(inFolder(EDITED)).toBeTruthy();
    expect(inFolder('.git/config'), 'the user’s VCS metadata is untouched').toBe('[core]\n');
    expect(fs.existsSync(path.join(folder, 'node_modules')), 'never build output').toBe(false);

    // ---- Emptied (e.g. to run `git init` first), "Update the folder now"
    //      restores the app files
    for (const n of fs.readdirSync(folder)) {
      if (n !== '.git') fs.rmSync(path.join(folder, n), { recursive: true });
    }
    await a.getByRole('button', { name: 'Update the folder now' }).click();
    await expect(pill).toContainText('Folder updated');
    expect(inFolder('tweakable.json'), 'restored after the folder was emptied').toBeTruthy();
    expect(inFolder(EDITED)).toBeTruthy();

    // ---- An Apply updates the folder by itself ----
    const apply = () => a.evaluate(() => window.shell.restartApp());
    fs.appendFileSync(path.join(stagedAppDir(home), EDITED), '\n// e2e linked-folder v2\n');
    await snapshotAppEdits(home, userData);
    expect((await apply()).ok, dump()).toBe(true);
    expect(
      await poll(async () => (inFolder(EDITED) ?? '').includes('linked-folder v2'), 30_000),
      'the applied edit reached the linked folder' + dump(),
    ).toBe(true);

    // ---- The folder moved away, then back: the open pane follows each time
    //      the assistant window comes back into view (alt-tab from the file
    //      manager), with no section switch
    const refocus = () =>
      app.evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows().filter((x) => x.isVisible())) {
          w.hide();
          w.show();
        }
      });
    const missing = a.getByText(/This folder can’t be found right now/);
    // Windows refuses to rename a folder that a running process works in, e.g.
    // the core's git (run with the folder as its cwd) right after the Apply's
    // export - often enough to make the spec flaky. Retried briefly: a handle
    // the core never lets go still fails here.
    const renameWhenFree = async (from: string, to: string) => {
      for (const end = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 200))) {
        try {
          return fs.renameSync(from, to);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if ((code !== 'EPERM' && code !== 'EBUSY') || Date.now() > end) throw e;
        }
      }
    };
    await renameWhenFree(folder, `${folder}-moved`);
    await refocus();
    await expect(missing).toBeVisible();
    await renameWhenFree(`${folder}-moved`, folder);
    await refocus();
    await expect(missing).toHaveCount(0);
    await expect(a.getByText(/Up to date - the folder holds the current version/)).toBeVisible();

    // ---- Drift: the user changed that file in the folder; the next Apply
    //      stops the export
    fs.writeFileSync(path.join(folder, EDITED), '// edited by hand in the folder\n');
    fs.appendFileSync(path.join(stagedAppDir(home), EDITED), '// e2e linked-folder v3\n');
    await snapshotAppEdits(home, userData);
    expect((await apply()).ok, dump()).toBe(true);
    await expect(a.getByText('The folder was not updated.')).toBeVisible({ timeout: 30_000 });
    await expect(a.locator('.a-host-name', { hasText: 'context.svelte.ts' })).toBeVisible();
    expect(inFolder(EDITED)).toBe('// edited by hand in the folder\n');
    // "Import first" brings back ONLY the hand-edited file - the folder still
    // holds the previous version everywhere else, and that must not revert the
    // copy's newer applied code (a delta, not a mirror).
    await a.getByRole('button', { name: 'Import first' }).click();
    await expect(pill).toContainText('Imported 1 file change(s)');
    const pendingFiles = await a.evaluate(async () =>
      (await window.shell.getPendingChanges()).files.map((f) => f.path),
    );
    expect(pendingFiles).toEqual([EDITED.split(path.sep).join('/')]);
    expect(fs.readFileSync(path.join(stagedAppDir(home), EDITED), 'utf8')).toBe(
      '// edited by hand in the folder\n',
    );
    // Discard it (back to the applied version), then "Overwrite the folder"
    // resolves the conflict with this copy's version.
    await a.evaluate(() => window.shell.discardChanges());
    await a.getByRole('button', { name: 'Overwrite the folder…' }).click();
    // It asks first: uncommitted edits in those files are lost.
    await expect(a.getByText('you haven’t committed are lost')).toBeVisible();
    await a.getByRole('button', { name: 'Overwrite', exact: true }).click();
    await expect(pill).toContainText('Folder updated');
    expect(inFolder(EDITED)).toContain('linked-folder v3');

    // ---- Import: a folder edit comes back as a PENDING change, nothing
    //      applied
    fs.appendFileSync(path.join(folder, EDITED), '// pulled from the remote\n');
    await a.getByRole('button', { name: 'Import…' }).click();
    await a.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(pill).toContainText('Imported 1 file change(s)');
    expect(fs.readFileSync(path.join(stagedAppDir(home), EDITED), 'utf8')).toContain(
      'pulled from the remote',
    );
    const state = await a.evaluate(() => window.shell.getApplyState());
    expect(state.pending, 'the import waits for review').toBe(true);
    await expect(a.getByRole('button', { name: 'Review changes' })).toBeVisible();
    // A second import is refused while it waits for review.
    const again = await a.evaluate(() => window.shell.importLinkedFolder());
    expect(again).toEqual({ ok: false, reason: 'pending' });
    // Linking with Import is refused the same way BEFORE anything is recorded
    // (the link stays as it was).
    const relink = await a.evaluate((f) => window.shell.linkFolder(f, 'import'), folder);
    expect(relink).toEqual({ ok: false, imported: { ok: false, reason: 'pending' } });
    expect((await a.evaluate(() => window.shell.getLinkedFolder())).linked).toBe(true);

    // ---- A linked folder can never be shared read-only with the assistant
    const shared = await a.evaluate((f) => window.shell.setSharedFolders([f]), folder);
    expect(shared.sharedFolders).toEqual([]);

    // ---- "Git": the user's own git commits the folder and pushes it, in one
    //      click
    const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
    if (gitBin) {
      const git = (cwd: string, ...args: string[]) => {
        const r = spawnSync(gitBin, args, { cwd, encoding: 'utf8' });
        expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
        return r.stdout.trim();
      };
      // Not a Git folder (SVN, Mercurial, none): no Git extras in the pane.
      fs.rmSync(path.join(folder, '.git'), { recursive: true });
      const reopenPane = async () => {
        await a.locator('.a-set-nav-item', { hasText: /^Assistant$/ }).click();
        await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
        await expect(a.getByRole('button', { name: 'Update the folder now' })).toBeVisible();
      };
      const offerToggle = a.locator('.a-toggle-row', {
        hasText: 'Offer Git after each approved change',
      });
      const gitBtn = a.locator('.a-settings').getByRole('button', { name: 'Git', exact: true });
      await reopenPane();
      await expect(gitBtn).toHaveCount(0);
      await expect(offerToggle).toHaveCount(0);
      // A real repository now: they show.
      const remote = path.join(home, 'repos', 'remote.git');
      git(home, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
      git(folder, 'init', '--quiet', '--initial-branch=main');
      await reopenPane();
      await expect(offerToggle).toHaveCount(1);
      git(folder, 'remote', 'add', 'origin', remote);
      git(folder, 'config', 'user.name', 'E2E User');
      git(folder, 'config', 'user.email', 'e2e@example.com');
      await gitBtn.click();
      const dlg = a.locator('.a-gitc');
      await expect(
        dlg.getByRole('heading', { name: 'Commit this app to your repository' }),
      ).toBeVisible({
        timeout: 15_000,
      });
      // The whole app is new to the repository: the list shows its first 6
      // files, then "Show all N"; the drafted message is the app's name.
      await expect(dlg.locator('.a-host-name')).toHaveCount(6);
      await dlg.getByRole('button', { name: /^Show all \d+$/ }).click();
      expect(await dlg.locator('.a-host-name').count()).toBeGreaterThan(6);
      await expect(dlg.locator('textarea')).not.toHaveValue('');
      await dlg.locator('textarea').fill('Version from the e2e\n\n- first commit');
      await dlg.getByRole('button', { name: 'Commit and push', exact: true }).click();
      // The dialog stays open with the result and the next step: here, none
      // left.
      await expect(dlg.locator('.a-gitc-done')).toContainText('pushed it to origin/main', {
        timeout: 30_000,
      });
      await expect(dlg.getByText('Everything is in sync')).toBeVisible();
      await dlg.getByRole('button', { name: 'Close' }).click();
      await expect(dlg).toHaveCount(0);
      await expect(pill).toContainText('pushed it to origin/main');
      expect(git(remote, 'log', '-1', '--format=%B')).toBe(
        'Version from the e2e\n\n- first commit',
      );
      expect(git(folder, 'status', '--porcelain'), 'everything was committed').toBe('');
      expect(git(remote, 'ls-tree', '-r', '--name-only', 'main')).toContain('tweakable.json');
      // Opened again: nothing left to commit or push.
      await gitBtn.click();
      await expect(dlg.getByText('Everything is in sync')).toBeVisible({ timeout: 15_000 });
      await expect(dlg.getByRole('button', { name: 'Push', exact: true })).toHaveCount(0);
      await dlg.getByRole('button', { name: 'Close' }).click();
      // The chat offer after an approved change is on by default, and its
      // toggle saves at once.
      const offer = a
        .locator('.a-toggle-row', { hasText: 'Offer Git after each approved change' })
        .locator('input');
      await expect(offer).toBeChecked();
      await offer.setChecked(false, { force: true });
      expect((await a.evaluate(() => window.shell.getLinkedFolder())).offerCommit).toBe(false);
    }
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
