// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// display-platform.ts - which display backend every Electron process the core
// starts runs on (Linux).
//
// Electron's `--ozone-platform` default is `auto`: in a Wayland session
// Electron runs as a NATIVE Wayland client. Chromium's Wayland backend makes
// several things the core and the apps rely on silent no-ops: placing a window
// (restored position, the assistant beside its app), keep-above, skipTaskbar,
// the global summon shortcut. So on Linux the core, the app it runs and every
// other core process it starts stay on X11 (XWayland under Wayland) unless the
// user chose otherwise.
//
// The switch has to be on the REAL command line:
// `app.commandLine.appendSwitch('ozone-platform', ...)` from main comes too
// late (under a Wayland session the Wayland platform is already initialized and
// the process exits). The installed launcher (install.sh) and `npm start` pass
// it to the core; the core passes it on to the processes it spawns
// (ozoneArgsForChild).
//==============================================================================

export const OZONE_SWITCH = '--ozone-platform';
export const LINUX_DEFAULT_OZONE = 'x11';

/**
 * The `--ozone-platform` value on a command line ('x11', 'wayland', 'auto'
 * ...), or null when absent.
 */
export function ozonePlatformOf(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 0; i--) {
    const a = argv[i];
    if (a.startsWith(`${OZONE_SWITCH}=`)) return a.slice(OZONE_SWITCH.length + 1) || null;
    if (a === OZONE_SWITCH && i + 1 < argv.length) return argv[i + 1] || null;
  }
  return null;
}

/**
 * The display switch for an Electron process the core starts: on Linux the
 * core's own choice (a user who launched it with `--ozone-platform=wayland`
 * keeps that for its children too), else X11. Nothing on Windows / macOS, and
 * nothing when `childArgs` already carry one.
 */
export function ozoneArgsForChild(
  coreArgv: readonly string[],
  childArgs: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'linux') return [];
  if (ozonePlatformOf(childArgs) !== null) return [];
  return [`${OZONE_SWITCH}=${ozonePlatformOf(coreArgv) ?? LINUX_DEFAULT_OZONE}`];
}
