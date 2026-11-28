// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the apply time-of-check / time-of-use gap. The watcher
// snapshots every work-tree write into HEAD, so an edit landing while the
// Review panel is open (a background command the terminal agent left running, a
// lingering `run` child) would be promoted by Apply WITHOUT ever being shown.
// The panel hands back the commit it reviewed (changes:list `head`), and
// main.ts applyAndUpdateApp applies exactly that commit or nothing:
//   - Apply with a reviewed head that HEAD has moved past -> { ok:false,
//     stale:true }, nothing reaches dist;
//   - Apply with the current head -> applied.
//==============================================================================

import { test, expect, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  distDirFor,
  stagedAppDir,
  assistantPage,
  poll,
  killStrays,
  closeCore,
} from './core-harness';

type ApplyState = { pending: boolean; count: number; applying: boolean };
type Pending = { files: { path: string }[]; head: string | null };
type Result = { ok: boolean; stale?: boolean };

test('apply: a reviewed list that an edit has overtaken is refused, never applied unseen', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apply-reviewed-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const assistant = await assistantPage(app);
    type Shell = {
      getApplyState: () => Promise<ApplyState>;
      getPendingChanges: () => Promise<Pending>;
      restartApp: (reviewedHead?: string) => Promise<Result>;
    };
    const state = () =>
      assistant.evaluate(() => (window as unknown as { shell: Shell }).shell.getApplyState());
    const pending = () =>
      assistant.evaluate(() => (window as unknown as { shell: Shell }).shell.getPendingChanges());
    const apply = (head: string) =>
      assistant.evaluate((h) => (window as unknown as { shell: Shell }).shell.restartApp(h), head);

    // The edit the user reviews (a watched src/ file -> snapshotted ->
    // pending).
    const appDir = stagedAppDir(home);
    const reviewedFile = path.join('src', 'lib', 'common', 'context.svelte.ts');
    fs.appendFileSync(path.join(appDir, reviewedFile), '\n// e2e reviewed edit\n');
    expect(await poll(async () => (await state()).pending, 20_000), dump()).toBe(true);
    const reviewed = await pending();
    expect(reviewed.head, dump()).toBeTruthy();

    // An edit landing while the list is shown: the watcher snapshots it, HEAD
    // moves.
    const lateFile = path.join('src', 'lib', 'common', 'fake-late-edit.ts');
    fs.writeFileSync(path.join(appDir, lateFile), '// e2e late edit, never reviewed\n');
    expect(
      await poll(async () => (await pending()).head !== reviewed.head, 20_000),
      'the late edit must be snapshotted (HEAD moves)' + dump(),
    ).toBe(true);

    // Apply the REVIEWED list: refused, and nothing reaches the dist tree.
    const refused = await apply(reviewed.head!);
    expect(refused, dump()).toMatchObject({ ok: false, stale: true });
    const dist = distDirFor(userData);
    expect(fs.existsSync(path.join(dist, lateFile)), 'the late edit must not go live').toBe(false);
    expect(fs.readFileSync(path.join(dist, reviewedFile), 'utf8')).not.toContain(
      'e2e reviewed edit',
    );
    expect((await state()).pending, 'both edits stay pending').toBe(true);

    // Reviewed again (the new list holds both): Apply goes through.
    const again = await pending();
    expect(again.files.map((f) => f.path).sort()).toEqual(
      [reviewedFile, lateFile].map((p) => p.split(path.sep).join('/')).sort(),
    );
    expect(await apply(again.head!), dump()).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(dist, lateFile))).toBe(true);
    expect(fs.readFileSync(path.join(dist, reviewedFile), 'utf8')).toContain('e2e reviewed edit');
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
