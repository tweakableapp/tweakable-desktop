// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// core-exit.ts - every way the core ends: a fatal exit with a reason, a
// relaunch, and the exit itself, each behind the outside watchdog that kills a
// core wedged in Chromium's teardown (exit-watchdog.ts).
//==============================================================================

import { dialog, app } from 'electron';
import { relaunchArgsForCopy } from './app-location';
import { ozoneArgsForChild } from './display-platform';
import { errorText } from './error-text';
import { takeExitCodeFile, writeExitCode } from './exit-code-file';
import { armHardExitWatchdogOnline, armExternalExitWatchdog } from './exit-watchdog';
import { ASSISTANT_ICON } from './kit-identity';
import { withoutDocumentArgs } from './open-files';
import { session } from './session-state';

/**
 * A BACKGROUND launch: `--background`, which an app's own "start at login"
 * entry adds to its `--app=<appSlug>` launcher command. No launch splash; the
 * app's FIRST process is asked to start with no window
 * (TWEAKABLE_START_HIDDEN=1, set by app-process.ts when its startHidden dep
 * says so); and when the copy already runs, the launch quits WITHOUT bringing
 * it to the front. Never replayed by a core relaunch.
 */
export const BACKGROUND_LAUNCH_FLAG = '--background';

/**
 * What an exit needs from the launch, set once at startup (configureCoreExit):
 * the teardown that stops everything this core started, and the document
 * arguments a relaunch must not replay.
 */
const exitHooks: { teardown: () => Promise<void>; documentArgs: () => readonly string[] } = {
  teardown: async () => {},
  documentArgs: () => [],
};

export function configureCoreExit(hooks: typeof exitHooks): void {
  Object.assign(exitHooks, hooks);
}

/**
 * FATAL exit with a user-visible reason (a failed --install-app, a Core in the
 * wrong folder, no app to launch). Two rules (without them, a failed install
 * receiver can sit at 100% CPU until the user kills it):
 *   1. The dialog is the ASYNC dialog.showMessageBox, never
 *      dialog.showErrorBox: the sync box runs a nested GTK loop on Linux that
 *      busy-polls a whole core for as long as the box is open.
 *   2. The hard-exit watchdog (exit-watchdog.ts) is armed BEFORE the teardown,
 *      so a teardown that wedges the main thread still ends in a SIGKILL a few
 *      seconds later; exitCore then covers a wedge inside app.exit itself (the
 *      Windows copy-switch wedge), which that worker cannot see.
 * Headless callers (CLI / e2e) get console + exit code only. Teardown is
 * best-effort: nothing a fatal path left half-open may block the exit.
 */
export async function fatalExit(
  title: string,
  message: string,
  code: number,
  headless = false,
): Promise<void> {
  if (!headless) {
    try {
      await dialog.showMessageBox({
        type: 'error',
        icon: ASSISTANT_ICON,
        title,
        message,
        buttons: ['OK'],
        noLink: true,
      });
    } catch (err) {
      console.error(`[core] could not show the error dialog (${errorText(err)}) - exiting.`);
    }
  }
  // Online before the exit: app.exit() while the worker still starts crashes
  // Electron (exit-watchdog.ts).
  await armHardExitWatchdogOnline();
  try {
    await exitHooks.teardown();
  } catch (err) {
    console.error(
      `[core] teardown before the fatal exit failed (${errorText(err)}) - exiting anyway.`,
    );
  }
  exitCore(code);
}

/**
 * Relaunch the core process (optionally with a different argument list) and
 * exit this one - AFTER the app child + broker are gone, so the new core finds
 * nothing of this session still running. Every "restart the core" path goes
 * through here; never call app.relaunch() + app.exit() directly.
 */
export async function relaunchCore(args?: string[]): Promise<void> {
  await exitHooks.teardown();
  // Never replay the files this launch was asked to open: they were handed over
  // already. Nor a background launch's flag: a relaunch is the user's, so its
  // app shows its window.
  const relaunchArgs = withoutDocumentArgs(
    args ?? process.argv.slice(1),
    exitHooks.documentArgs(),
  ).filter((a) => a !== BACKGROUND_LAUNCH_FLAG);
  // Linux: a core started without a display switch (a launch that did not pass
  // one) comes back on X11, like everything it starts (display-platform.ts).
  relaunchArgs.push(...ozoneArgsForChild(process.argv, relaunchArgs));
  app.relaunch({ args: relaunchArgs });
  exitCore(0);
}

/**
 * Set when this core was started through `open -n -W` (exit-code-file.ts): its
 * exit code goes to that file.
 */
const exitCodeFile = takeExitCodeFile(process.env);

/**
 * EVERY core exit goes through here (never a bare app.exit): app.exit can wedge
 * inside Chromium's teardown, after Node - and with it every in-process timer
 * and worker - is already stopped. Nothing supervises the core, so it starts
 * its own outside watchdog first (exit-watchdog.ts armExternalExitWatchdog): a
 * separate process that kills this core if it is still alive a few seconds
 * later, and quits the moment the core is gone. The normal quit arms the same
 * watchdog in main.ts's 'will-quit' handler.
 */
export function exitCore(code: number): void {
  armExternalExitWatchdog();
  if (exitCodeFile) writeExitCode(exitCodeFile, code);
  app.exit(code);
}

/**
 * The args a restart of THIS Core replays: an installed copy restarts into
 * exactly its own work tree (relaunchArgsForCopy: `--app-dir=<copy>`, whatever
 * selected it); a dev launch (no copy) replays argv unchanged (undefined =
 * Electron's default). For --reset-app's in-app peer (resetAppApprovalHistory)
 * and containment:apply-restart.
 */
export function sameCopyRelaunchArgs(): string[] | undefined {
  return session.cloneSlug ? relaunchArgsForCopy(process.argv.slice(1), session.appDir) : undefined;
}
