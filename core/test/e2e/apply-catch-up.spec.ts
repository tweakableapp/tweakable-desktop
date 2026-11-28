// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: an edit that reaches the work tree WITHOUT a snapshot before
// an Apply must still end up in the review, never vanish. An agent in the
// terminal panel (Claude Code, Codex) writes the files itself, so an edit can
// land outside the watched src/ or after the last snapshot. Two guarantees,
// main.ts applyAndUpdateApp:
//   - the Apply's HEAD read + milestone run on the SAME serial chain as every
//     snapshot, so a snapshot can never be overwritten by the milestone's
//     branch move (unit: serial-chain.test.ts);
//   - after every Apply the core snapshots the work tree once more, so a
//     not-yet-snapshotted edit shows as PENDING right away (and is NOT applied
//     unreviewed).
// Here the edit is a file outside src/ (no watcher event, deterministic): after
// the Apply it must be pending and absent from the built dist tree.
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

test('apply: an edit not yet snapshotted at Apply time shows as pending afterwards', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-apply-catchup-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const assistant = await assistantPage(app);
    const state = () =>
      assistant.evaluate(
        () =>
          (
            window as unknown as { shell: { getApplyState: () => Promise<ApplyState> } }
          ).shell.getApplyState() as Promise<ApplyState>,
      );

    // A watched src/ edit -> snapshotted by the watcher -> pending.
    const appDir = stagedAppDir(home);
    fs.appendFileSync(
      path.join(appDir, 'src', 'lib', 'common', 'context.svelte.ts'),
      '\n// e2e apply catch-up marker\n',
    );
    expect(await poll(async () => (await state()).pending, 20_000), dump()).toBe(true);

    // An edit OUTSIDE src/: no watcher event, so no snapshot - it is not in
    // HEAD at Apply time.
    const outside = 'fake-outside-src.txt';
    fs.writeFileSync(path.join(appDir, outside), 'written by the agent, not yet snapshotted\n');

    const res = await assistant.evaluate(() =>
      (
        window as unknown as { shell: { restartApp: () => Promise<{ ok: boolean }> } }
      ).shell.restartApp(),
    );
    expect(res.ok, dump()).toBe(true);

    // The Apply applied HEAD (the src/ edit) and then caught up: the outside
    // file is pending...
    expect(
      await poll(async () => {
        const s = await state();
        return !s.applying && s.pending && s.count === 1;
      }, 20_000),
      'the not-yet-snapshotted edit must show as pending after the Apply' +
        JSON.stringify(await state()) +
        dump(),
    ).toBe(true);
    // ...and was NOT applied unreviewed.
    const dist = distDirFor(userData);
    expect(fs.existsSync(path.join(dist, outside))).toBe(false);
    expect(
      fs.readFileSync(path.join(dist, 'src', 'lib', 'common', 'context.svelte.ts'), 'utf8'),
    ).toContain('e2e apply catch-up marker');
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
