// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the MANUAL APPROVAL GATE / review-pill acceptance case. In
// the default (manual) apply mode, an edit to the app's source does NOT change
// the running app - it becomes a PENDING change the user must review + approve.
// The app titlebar surfaces this as a "changes to review" pill fed by the core
// (only the core knows the pending set - it is a git diff vs the approved
// baseline). Clicking the pill opens the assistant with its Review panel.
//
// This drives the app's OWN DOM (via the CDP second connection, like summon)
// AND observes the core (its assistant window). The chain: edit staged app src
// -> the core's fs watcher -> snapshot + refreshPending -> setPending(count)
// over the core->app stdin channel -> the app titlebar renders `.tb-pending`.
// Then: click the pill -> window.tweakable.review.open() -> IPC -> main.cjs
// logs "[app] open review" -> the core's onOpenReview ->
// openReviewInAssistant() shows the assistant. (Like summon, that marker is a
// pure signal not echoed to stdout, so we assert the raised assistant window,
// not the marker.)
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  freePort,
  connectAppPage,
  stagedAppDir,
  visibleWindowCount,
  poll,
  killStrays,
  closeCore,
} from './core-harness';

test('review pill: an unapplied edit surfaces a pending pill that opens the assistant', async () => {
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-review-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    // Boot the app (manual apply mode is the default - nothing pending yet, the
    // baseline == the work tree the core snapshotted at launch).
    expect(
      await sawMarker('[app] backend listening on http://127.0.0.1', 90_000),
      'the core must spawn the app and its backend must go healthy' + dump(),
    ).toBe(true);
    expect(await sawMarker('[app] window shown', 15_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));

    // Attach to the app window; the review pill is hidden while nothing is
    // pending.
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    const pill = conn.page.locator('.tb-pending');
    await expect(pill, 'no review pill before any edit').toHaveCount(0);
    expect(await visibleWindowCount(app), 'no core window shown before review').toBe(0);

    // Simulate an agent edit: append a comment to a tracked source file. The
    // core's watcher (on the staged app's src/) picks it up, snapshots it, and
    // recomputes the pending set - WITHOUT rebuilding/relaunching (manual mode
    // holds it for review).
    const edited = path.join(stagedAppDir(home), 'src', 'lib', 'common', 'context.svelte.ts');
    expect(fs.existsSync(edited), 'the file to edit must exist in the staged app').toBe(true);
    fs.appendFileSync(edited, '\n// e2e pending-change marker\n');

    // The pill appears with a count (the core pushed setPending over the app
    // stdin channel).
    await expect(pill, 'the review pill must appear after an unapplied edit').toBeVisible({
      timeout: 30_000,
    });

    // Click it -> the core opens the assistant (with its Review panel). Assert
    // the core effect.
    await pill.click();
    expect(
      await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000),
      'clicking the review pill must raise the assistant window' + dump(),
    ).toBe(true);
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
