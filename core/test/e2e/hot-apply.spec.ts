// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the HOT ("Apply automatically") apply mode. In hot mode an
// edit to the app's source is applied to the running app AS SOON AS it lands -
// no review, no Apply button. applyAndUpdateApp promotes HEAD's tree VERBATIM
// (it never re-snapshots the work tree at Apply time), but the agent's edit
// only lands on DISK. So the hot path must commit the work tree into HEAD
// (flushEdits) BEFORE applying, like the manual path does: without it, HEAD
// still equals the applied baseline, applyAndUpdateApp bails with "nothing to
// apply", and the change silently never applies (it only surfaces as pending at
// the next launch snapshot).
//
// The chain under test: set hot mode (assistant shell bridge) -> edit staged
// app src -> the core's fs watcher -> liveRecompile (hot) -> flushEdits +
// applyAndUpdateApp -> a flicker-free SOFT RELOAD in place (renderer-only
// change: window + process stay). The discriminating signal is the "reloading
// the app in place" marker: it is logged only AFTER applyAndUpdateApp gets past
// the HEAD check, so without the flush (HEAD unchanged -> early bail) it NEVER
// appears. We also assert the change actually reached the promoted dist tree
// and that nothing is left pending.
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
  findAppMainPid,
  assistantPage,
  poll,
  killStrays,
  closeCore,
} from './core-harness';

test('hot apply: an edit auto-applies to the running app without a review step', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-hot-apply-e2e-'));
  const app: ElectronApplication = await launchCore(home);
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const distDir = distDirFor(userData);
    const pidBefore = findAppMainPid(distDir);
    expect(pidBefore, 'the app main process must be found before apply' + dump()).toBeTruthy();

    // The promoted dist copy of the file we will edit - it must NOT yet carry
    // our marker (the baseline the running app was launched from).
    const distFile = path.join(distDir, 'src', 'lib', 'common', 'context.svelte.ts');
    const marker = '// e2e hot-apply auto-applied marker';
    expect(
      fs.readFileSync(distFile, 'utf8').includes(marker),
      'the marker must not be in dist before the edit' + dump(),
    ).toBe(false);

    // Turn on "Apply automatically" via the assistant's shell bridge (the gated
    // sender the Apply settings use). Nothing is pending, so this just switches
    // the live mode - no immediate apply.
    const assistant = await assistantPage(app);
    expect(
      await assistant.evaluate(
        () =>
          typeof (window as unknown as { shell?: { setApplyMode?: unknown } }).shell?.setApplyMode,
      ),
      'the assistant shell bridge must expose setApplyMode',
    ).toBe('function');
    const modeAfter = await assistant.evaluate(() =>
      (
        window as unknown as {
          shell: { setApplyMode: (m: 'hot' | 'manual') => Promise<{ mode: string }> };
        }
      ).shell.setApplyMode('hot'),
    );
    expect(modeAfter.mode, 'the mode must switch to hot').toBe('hot');

    // Simulate an agent edit: a renderer-only source change. The core's src/
    // watcher picks it up and (in hot mode) auto-applies it - no manual
    // snapshot/Apply, unlike the manual specs.
    const edited = path.join(stagedAppDir(home), 'src', 'lib', 'common', 'context.svelte.ts');
    expect(fs.existsSync(edited), 'the file to edit must exist in the staged app').toBe(true);
    fs.appendFileSync(edited, `\n${marker}\n`);

    // The core auto-applied it in place: this marker is logged only once
    // applyAndUpdateApp gets PAST the HEAD check (i.e. the work tree was
    // committed into HEAD first). Without that commit it never appears - the
    // apply bails with "nothing to apply".
    expect(
      await sawMarker('reloading the app in place', 60_000),
      'a hot-mode edit must auto-apply (soft reload), not silently no-op' + dump(),
    ).toBe(true);

    // The change actually reached the promoted dist tree the running app builds
    // from.
    expect(
      await poll(async () => fs.readFileSync(distFile, 'utf8').includes(marker), 30_000),
      'the auto-applied edit must be promoted into dist' + dump(),
    ).toBe(true);

    // A renderer-only change is a soft reload, so the app's MAIN process is the
    // SAME one.
    expect(
      findAppMainPid(distDir),
      'a renderer-only hot apply must not respawn the app process' + dump(),
    ).toBe(pidBefore);

    // Nothing is left pending: hot mode applied the change, so the review gate
    // is clean. Polled, not read once: the "reloading the app in place" marker
    // is logged as the reload STARTS, and the core marks the change applied
    // (markApplied -> pending cleared) only once the reload is done, ~0.5 s
    // later here.
    type ApplyState = { mode: string; pending: boolean };
    const readState = () =>
      assistant.evaluate(() =>
        (
          window as unknown as {
            shell: { getApplyState: () => Promise<{ mode: string; pending: boolean }> };
          }
        ).shell.getApplyState(),
      );
    let state: ApplyState = await readState();
    expect(
      await poll(async () => {
        state = await readState();
        return !state.pending;
      }, 10_000),
      'a hot-applied edit leaves nothing pending to review' + dump(),
    ).toBe(true);
    expect(state.mode, 'the mode stays hot').toBe('hot');
  } finally {
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
