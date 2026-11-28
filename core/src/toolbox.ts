// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// toolbox.ts - resolve the bundled toolbox the confined `run` executor runs
// real shell tools from (ls / grep / sed / find / cat / tar / ...). One toolbox
// ships in the CORE install dir and is reused by every app; the model names a
// bare command and we exec the matching bundled binary (applet) inside the cage
// (agent-run.ts).
//
// Two platform shapes, one resolver - see native/toolbox/BUILD.md:
//   - Linux: ONE static-musl `toybox` (0BSD) multicall binary - every applet is
//     `toybox <cmd>`. Read+execute in the Confined scope, one file with no
//     loader/`/usr/lib` to also grant, so it runs inside the Landlock cage with
//     only its own file in scope.
//   - Windows: the uutils family (all MIT) - `coreutils.exe` (multicall) for
//     the coreutils bulk, plus single-tool `find.exe`, `xargs.exe`, `grep.exe`,
//     `sed.exe`, and `bsdtar.exe` (libarchive, BSD-2) for tar. Each is a
//     self-contained PE that loads only System32 DLLs an AppContainer can
//     already read (like node.exe), so it runs in the win32 cage with no loader
//     to bundle.
//
// macOS uses the SAME uutils shape as Windows (coreutils/find/xargs/grep/sed +
// bsdtar), shipped as Mach-O binaries that link only the OS libSystem - so they
// run inside the macOS cage exactly as the bundled darwin node does (no
// loader/extra dylib to also grant). Keeping the whole toolchain permissive
// (0BSD/MIT/BSD, never GPLv2) is the reason for this split rather than one
// busybox everywhere - see native/toolbox/BUILD.md.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * A bundled binary + how a bare command maps onto it. A `multicall` box takes
 * the applet name as its first arg (`toybox ls`, `coreutils.exe ls`); a
 * single-tool binary IS the command (`grep.exe ...`), so it takes no
 * applet-name prefix.
 */
interface Provider {
  /**
   * filename under native/toolbox/<arch-dir>/
   */
  bin: string;
  multicall: boolean;
  /**
   * The command names this provider serves. 'all' is a catch-all (the Linux
   * toybox box: any bare name is a toybox applet and toybox itself is the
   * authority on an unknown one).
   */
  applets: ReadonlySet<string> | 'all';
}

/**
 * The coreutils applets uutils/coreutils provides that we expose - the shell
 * tools the agent reaches for that live in coreutils. find/xargs, grep, sed and
 * tar come from their own providers below; which/strings/patch/wget have no
 * permissive uutils tool, so on Windows they simply do not route (the agent
 * uses the bundled node for those). On Linux the toybox catch-all still serves
 * them.
 */
const COREUTILS_APPLETS: ReadonlySet<string> = new Set([
  'basename',
  'cat',
  'chmod',
  'cksum',
  'cp',
  'cut',
  'date',
  'dirname',
  'du',
  'echo',
  'env',
  'expand',
  'false',
  'head',
  'ln',
  'ls',
  'md5sum',
  'mkdir',
  'mktemp',
  'mv',
  'od',
  'paste',
  'printf',
  'pwd',
  'readlink',
  'realpath',
  'rm',
  'rmdir',
  'seq',
  'sha1sum',
  'sha256sum',
  'sleep',
  'sort',
  'split',
  'stat',
  'tac',
  'tail',
  'tee',
  'test',
  'touch',
  'true',
  'uniq',
  'wc',
]);

/**
 * The Windows toolbox: the uutils family (MIT) for the coreutils/find/grep/sed
 * set, plus bsdtar (libarchive, BSD-2) for tar. `coreutils.exe` is the one
 * multicall box (`coreutils.exe <cmd>`); everything else is a single-tool
 * binary that IS its command - uutils/findutils builds SEPARATE find.exe +
 * xargs.exe (not a multicall findutils), so they are single-tool too. Ordered
 * most-specific first. Kept in sync with native/toolbox/win-*\/ + BUILD.md.
 */
const WIN_PROVIDERS: Provider[] = [
  { bin: 'grep.exe', multicall: false, applets: new Set(['grep']) },
  { bin: 'sed.exe', multicall: false, applets: new Set(['sed']) },
  { bin: 'bsdtar.exe', multicall: false, applets: new Set(['tar']) },
  { bin: 'find.exe', multicall: false, applets: new Set(['find']) },
  { bin: 'xargs.exe', multicall: false, applets: new Set(['xargs']) },
  { bin: 'coreutils.exe', multicall: true, applets: COREUTILS_APPLETS },
];

/**
 * The macOS toolbox: the SAME uutils family + bsdtar as Windows, minus the
 * `.exe` suffix (Mach-O binaries). `coreutils` is the one multicall box
 * (`coreutils <cmd>`); everything else IS its command. Kept in sync with
 * native/toolbox/darwin-*\/ + BUILD.md. Ordered most-specific first.
 */
const DARWIN_PROVIDERS: Provider[] = [
  { bin: 'grep', multicall: false, applets: new Set(['grep']) },
  { bin: 'sed', multicall: false, applets: new Set(['sed']) },
  { bin: 'bsdtar', multicall: false, applets: new Set(['tar']) },
  { bin: 'find', multicall: false, applets: new Set(['find']) },
  { bin: 'xargs', multicall: false, applets: new Set(['xargs']) },
  { bin: 'coreutils', multicall: true, applets: COREUTILS_APPLETS },
];

/**
 * The single Linux toybox box - a multicall catch-all (any applet is `toybox
 * <cmd>`).
 */
const LINUX_PROVIDERS: Provider[] = [{ bin: 'toybox', multicall: true, applets: 'all' }];

/**
 * process.arch -> the folder the prebuilt toolbox ships under, per OS. Kept in
 * sync with native/toolbox/<os-arch>/ (see native/toolbox/BUILD.md). The
 * prebuilt arches are x86_64 + aarch64; other arches build it themselves.
 */
const LINUX_ARCH_DIR: Record<string, string> = { x64: 'linux-x86_64', arm64: 'linux-arm64' };
const WIN_ARCH_DIR: Record<string, string> = { x64: 'win-x64', arm64: 'win-arm64' };
/**
 * macOS: both arches, matching the bundled darwin node. The binaries are built
 * ON a Mac per arch (native or cross-arch - see
 * native/toolbox/build-darwin-toolbox.sh); when an arch's binaries are missing,
 * resolveToolboxCommand's fs check reports "not built" and the agent falls
 * back.
 */
const DARWIN_ARCH_DIR: Record<string, string> = { x64: 'darwin-x64', arm64: 'darwin-arm64' };

interface PlatformToolbox {
  /**
   * the arch subdir under native/toolbox/
   */
  dir: string;
  /**
   * first whose applets match the command wins
   */
  providers: Provider[];
}

/**
 * The toolbox layout for a (platform, arch), or null if we ship none for it.
 * Pure (no fs) so the routing contract is testable off the host;
 * resolveToolboxCommand adds the fs check.
 * Defaults to this machine.
 */
function toolboxLayout(
  platform: string = process.platform,
  arch: string = process.arch,
): PlatformToolbox | null {
  if (platform === 'linux') {
    const dir = LINUX_ARCH_DIR[arch];
    return dir ? { dir, providers: LINUX_PROVIDERS } : null;
  }
  if (platform === 'win32') {
    const dir = WIN_ARCH_DIR[arch];
    return dir ? { dir, providers: WIN_PROVIDERS } : null;
  }
  if (platform === 'darwin') {
    const dir = DARWIN_ARCH_DIR[arch];
    return dir ? { dir, providers: DARWIN_PROVIDERS } : null;
  }
  return null;
}

export interface ToolboxRoute {
  /**
   * the arch subdir the binary lives in
   */
  dir: string;
  /**
   * the bundled binary filename
   */
  bin: string;
  /**
   * [] for a single-tool binary, [command] for a multicall box
   */
  prefixArgs: string[];
}

/**
 * Which bundled binary + applet-prefix a (platform, arch, command) maps to,
 * independent of whether the binary is actually built on this machine. null =
 * no toolbox for this OS/arch, or no provider serves this command. Pure - the
 * routing contract the tests pin down.
 */
export function toolboxRouteFor(
  platform: string,
  arch: string,
  command: string,
): ToolboxRoute | null {
  const tb = toolboxLayout(platform, arch);
  if (!tb) return null;
  const provider = tb.providers.find((p) => p.applets === 'all' || p.applets.has(command));
  if (!provider) return null;
  return { dir: tb.dir, bin: provider.bin, prefixArgs: provider.multicall ? [command] : [] };
}

/**
 * What to exec for one bare command, resolved to a bundled binary inside the
 * cage.
 */
export interface ToolboxTarget {
  /**
   * absolute path to the bundled binary
   */
  file: string;
  /**
   * [] for a single-tool binary, [command] for a multicall box
   */
  prefixArgs: string[];
}

/**
 * The folder holding THIS machine's toolbox binaries, or null when none ships
 * for it.
 */
export function toolboxDir(installDir: string): string | null {
  const tb = toolboxLayout();
  return tb ? path.join(installDir, 'native', 'toolbox', tb.dir) : null;
}

/**
 * Resolve a bare command to the bundled toolbox binary that serves it on THIS
 * machine, or an error reason. Drives the `run` tool (agent-run.ts): the
 * matching binary is exec'd through spawnConfined with `prefixArgs` before the
 * user's args. A missing toolbox does not fail open - the command just has
 * nothing to exec, reported honestly so the model can react.
 */
export function resolveToolboxCommand(
  installDir: string,
  command: string,
): ToolboxTarget | { error: string } {
  const route = toolboxRouteFor(process.platform, process.arch, command);
  if (!route) {
    if (!toolboxLayout()) {
      return {
        error: `no bundled toolbox for ${process.platform}/${process.arch} yet (see native/toolbox/BUILD.md).`,
      };
    }
    return {
      error: `"${command}" is not a bundled toolbox command on ${process.platform} - use node, or a bundled tool (ls, grep, sed, find, tar, ...).`,
    };
  }
  const file = path.join(installDir, 'native', 'toolbox', route.dir, route.bin);
  if (!fs.existsSync(file)) {
    return {
      error: `the toolbox binary "${route.bin}" is not built for ${route.dir} (see native/toolbox/BUILD.md).`,
    };
  }
  return { file, prefixArgs: route.prefixArgs };
}
