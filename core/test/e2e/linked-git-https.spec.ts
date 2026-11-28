// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: "Commit and push" to an HTTPS remote when git has no sign-in
// of its own (no credential helper - a GitHub Desktop-only or a fresh Linux /
// Mac setup). Against a real HTTPS git server that only accepts `ada:<token>`
// (test/git-https-server.ts). Checked here:
//   - the push fails, the commit is kept, and the dialog asks for a username +
//     token;
//   - a wrong token is refused (the fields stay);
//   - the right one pushes and, with "Remember on this computer", is saved in
//     the Core's secret vault - never in the folder's .git/config;
//   - the next commit pushes with the remembered sign-in, no question asked;
//   - once the host refuses it (a revoked token), it is forgotten and the
//     fields come back;
//   - "Forget" drops a remembered sign-in.
// Needs git + openssl (skipped otherwise).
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
} from './core-harness';
import { findGit, macDeveloperDir } from '../../src/linked-git';
import { httpsGitServer, OPENSSL, type GitHttpsServer } from '../git-https-server';

const EDITED = path.join('src', 'lib', 'common', 'context.svelte.ts');

test('settings: Commit and push signs in to an HTTPS remote, remembers it, forgets a refused one', async () => {
  const gitBin = findGit({ macDeveloperDir: macDeveloperDir() });
  test.skip(!gitBin || !OPENSSL, 'needs git + openssl');
  test.setTimeout(240_000);
  // Linking a folder is a Pro feature (pro-features.ts `git`): the core runs
  // with a dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-git-https-e2e-')));
  const repos = path.join(home, 'repos');
  const remote = path.join(repos, 'remote.git');
  const folder = path.join(repos, 'my-app');
  fs.mkdirSync(folder, { recursive: true });
  // No askpass program: nothing may prompt outside the dialog. No system config
  // either: Git for Windows' sets credential.helper=manager (GCM), which would
  // sign in for the dialog.
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync(gitBin!, args, { cwd, env, encoding: 'utf8' });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout.trim();
  };
  git(home, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  const srv: GitHttpsServer = await httpsGitServer({
    git: gitBin!,
    root: repos,
    env,
    user: 'ada',
    token: 'tok-1',
  });
  // The core's git (HOME = this home) trusts the server's certificate, and has
  // no credential helper.
  // Forward slashes: a backslash in a git config value is an escape (a Windows
  // path is "bad config").
  fs.writeFileSync(
    path.join(home, '.gitconfig'),
    `[http]\n\tsslCAInfo = ${srv.caFile.replace(/\\/g, '/')}\n`,
  );
  git(folder, 'init', '--quiet', '--initial-branch=main');
  git(folder, 'remote', 'add', 'origin', `${srv.url}/remote.git`);
  git(folder, 'config', 'user.name', 'E2E User');
  git(folder, 'config', 'user.email', 'e2e@example.com');
  const host = srv.url.replace('https://', '');

  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_CONFIG_NOSYSTEM: '1', TWEAKABLE_SERIAL: serial! },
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
    const pill = a.locator('.a-toast[data-kind="ok"]');
    const dlg = a.locator('.a-gitc');
    const done = dlg.locator('.a-gitc-done');
    const openDialog = async () => {
      await a.locator('.a-settings').getByRole('button', { name: 'Git', exact: true }).click();
      await expect(dlg.locator('.a-gitc-strip')).toBeVisible({ timeout: 15_000 });
    };
    const closeDialog = async () => {
      await dlg.getByRole('button', { name: 'Close' }).click();
      await expect(dlg).toHaveCount(0);
    };
    const applyAChange = async (tag: string) => {
      fs.appendFileSync(path.join(stagedAppDir(home), EDITED), `\n// ${tag}\n`);
      await snapshotAppEdits(home, userData);
      expect((await a.evaluate(() => window.shell.restartApp())).ok, dump()).toBe(true);
      expect(
        await poll(
          async () => fs.readFileSync(path.join(folder, EDITED), 'utf8').includes(tag),
          30_000,
        ),
        dump(),
      ).toBe(true);
    };

    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Version control$/ }).click();
    await app.evaluate(({ dialog }, d) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [d] })) as never;
    }, folder);
    await a.getByRole('button', { name: 'Link a folder…' }).click();
    await expect(pill).toContainText('Linked.');

    // ---- No sign-in: committed, not pushed, the dialog asks for a username +
    //      token
    await openDialog();
    // A first commit: the drafted message is the app's name; the user writes
    // their own.
    await dlg.locator('textarea').fill('First version');
    await dlg.getByRole('button', { name: 'Commit and push', exact: true }).click();
    await expect(dlg.getByText(`Git has no sign-in for ${host} on this computer`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(dlg.getByText(/but it was not pushed/)).toBeVisible();
    await expect(dlg.getByText(`Sign in to ${host}`)).toBeVisible();
    const user = dlg.getByRole('textbox', { name: 'Username' });
    const token = dlg.getByLabel('Token');
    const signInPush = dlg.getByRole('button', { name: 'Sign in and push' });
    await expect(signInPush).toBeVisible();
    await a.screenshot({ path: path.join(__dirname, 'artifacts', 'linked-git-https-sign-in.png') });

    // ---- A wrong token is refused ----
    await user.fill('ada');
    await token.fill('tok-wrong');
    await signInPush.click();
    await expect(dlg.getByText(`${host} refused this username and token`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(token).toHaveValue(''); // cleared, the username kept
    await expect(user).toHaveValue('ada');

    // ---- The right one pushes and is remembered (Remember is on by default)
    await token.fill('tok-1');
    await signInPush.click();
    await expect(done).toContainText(`Pushed to origin/main. Sign-in for ${host} remembered.`, {
      timeout: 30_000,
    });
    await closeDialog();
    await expect(pill).toContainText(`Sign-in for ${host} remembered.`);
    expect(git(remote, 'rev-parse', 'main')).toBe(git(folder, 'rev-parse', 'HEAD'));
    const config = fs.readFileSync(path.join(folder, '.git', 'config'), 'utf8');
    expect(config, 'the token never lands in the repository').not.toMatch(/tok-1|extraHeader/i);

    // ---- The next commit pushes with the remembered sign-in, no question
    //      asked
    await applyAChange('e2e https v2');
    await openDialog();
    await expect(
      dlg.getByText(`Signed in to ${host} as ada (remembered on this computer).`),
    ).toBeVisible();
    await dlg.getByRole('button', { name: 'Commit and push', exact: true }).click();
    await expect(done).toContainText('pushed it to origin/main', { timeout: 30_000 });
    expect(git(remote, 'rev-parse', 'main')).toBe(git(folder, 'rev-parse', 'HEAD'));
    await closeDialog();

    // ---- The host now refuses it (revoked): forgotten, the fields come back;
    //      a new one works
    srv.setToken('tok-2');
    await applyAChange('e2e https v3');
    await openDialog();
    await dlg.getByRole('button', { name: 'Commit and push', exact: true }).click();
    await expect(dlg.getByText(`${host} refused the remembered sign-in`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(dlg.getByText(`Sign in to ${host}`)).toBeVisible();
    await user.fill('ada');
    await token.fill('tok-2');
    await signInPush.click();
    await expect(done).toContainText(`Sign-in for ${host} remembered.`, { timeout: 30_000 });
    await closeDialog();

    // ---- "Forget" drops it ----
    await openDialog();
    const saved = dlg.getByText(`Signed in to ${host} as ada`);
    await expect(saved).toBeVisible();
    await dlg.getByRole('button', { name: 'Forget' }).click();
    await expect(saved).toHaveCount(0);
    await dlg.getByRole('button', { name: 'Close' }).click();
  } finally {
    srv.close();
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
