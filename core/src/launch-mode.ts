// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// launch-mode.ts - what KIND of launch an argv asks for, told from the
// arguments alone.
//
// The core's startup dispatch (the bottom of main.ts) runs one of several
// mutually exclusive modes: an app's own process, a headless command (verify,
// uninstall, install an App file...), or the normal launch of an app. The fast
// hand-over (launch-forward.ts) runs BEFORE main.ts is loaded and applies to
// the normal launch only, so it needs to recognize the others without loading
// them. Pure (no imports), so it stays free to load.
//
// A new mode added to main.ts's dispatch must be listed in CLI_MODE_FLAGS:
// test/launch-mode.test.ts reads the dispatch and fails when one is missing.
//==============================================================================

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
 * The flags of every launch that is NOT the normal launch of an app (main.ts's
 * startup dispatch, plus the two that only come with `--run-app-dist`). Each
 * may be written `--flag` or `--flag=<value>`.
 */
export const CLI_MODE_FLAGS: readonly string[] = [
  '--run-app-dist',
  '--repro-driver',
  '--core-channel',
  '--verify-artifact',
  '--extract-kit-json',
  '--place-kit-license',
  '--reset-app',
  '--uninstall-app',
  '--remove-app',
  '--revoke-cage-grants',
  '--sync-open-with',
  '--unregister-open-with',
  '--install-app',
];

/**
 * A file name that looks like an App file of some Tweakable Kit
 * (`.tweakable-<...>`, or the earlier `.twk-<...>`): a bare one on the command
 * line is an install (install-flow.ts installAppTarget), never a document.
 * Wider than this Kit's own extension on purpose - when in doubt, the launch
 * is not a plain one.
 */
const APP_FILE_RE = /\.(tweakable|twk)-[^./\\]+$/i;

/**
 * True when `argv` (the whole process.argv) asks for the normal launch of an
 * app: none of the other modes' flags, no App file to install.
 */
export function isPlainAppLaunch(argv: readonly string[]): boolean {
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) {
      if (CLI_MODE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return false;
    } else if (APP_FILE_RE.test(arg)) {
      return false;
    }
  }
  return true;
}
