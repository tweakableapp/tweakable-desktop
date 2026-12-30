// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sandbox.ts - the per-OS process-tree sandbox MECHANISM (the agent's cage).
// One shell-side abstraction over the native sandboxes - Landlock (Linux),
// sandbox-exec / Seatbelt (macOS), AppContainer (Windows) - chosen because each
// confines the whole process tree (the executor AND every dev tool it spawns)
// with no VM, and needs nothing installed by the user.
//
// Split of concerns: containment.ts is the POLICY (a level -> a scope); this
// module is the MECHANISM that enforces a scope before any editable app code
// runs. Its callers: the agent's `run` tool (agent-run.ts), the terminal agents
// (terminal-agents.ts) and the throwaway app copy (app-repro.ts). The agent's
// file tools run in-process, path-gated by the same scope (agent-tools.ts).
//
// The backends:
//   - Linux: spawnConfined() execs the Landlock helper
//     (../native/sandbox-helper/sandbox-helper.c); the stripped static-musl
//     prebuilts for x86_64 + aarch64 ship under
//     ../native/sandbox-helper/prebuilt (see native/sandbox-helper/BUILD.md).
//     The helper is part of the CORE install dir, shipped ONCE per machine and
//     reused by every app.
//   - macOS: NO compiled helper. It generates a Seatbelt profile (SBPL, see
//     macProfile) from the scope and runs the command under the OS-provided
//     /usr/bin/sandbox-exec, which confines the whole process tree
//     (deny-by-default; only the scoped user paths are readable/writable and
//     only the egress broker's loopback port is reachable).
//   - Windows: spawnConfined() execs the AppContainer helper
//     (../native/sandbox-helper/sandbox-helper-win.c) - an AppContainer scoped
//     by per-path ACL grants + a kill-on-close job object. NETWORK: an
//     AppContainer cannot reach loopback TCP, so the egress broker is fronted
//     by the helper's --pipe-bridge (startPipeBridge below): an ACL'd named
//     pipe relayed to the broker's port. The caged child's node-proxy preload
//     redials the broker's host:port to the pipe. The prebuilt
//     sandbox-helper.exe ships under ../native/sandbox-helper/prebuilt/win-*.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { ContainmentScope } from './containment';
import type { Translate } from './i18n';

export interface OsMechanism {
  id: 'landlock' | 'sandbox-exec' | 'appcontainer' | 'none';
  label: string;
}

function osMechanism(): OsMechanism {
  switch (process.platform) {
    case 'linux':
      return { id: 'landlock', label: 'Landlock' };
    case 'darwin':
      return { id: 'sandbox-exec', label: 'macOS App Sandbox' };
    case 'win32':
      return { id: 'appcontainer', label: 'Windows AppContainer' };
    default:
      return { id: 'none', label: process.platform };
  }
}

/**
 * node's process.arch -> the folder the prebuilt Linux helper ships under. Kept
 * in sync with native/sandbox-helper/prebuilt/<os-arch>/ (see
 * native/sandbox-helper/BUILD.md). The prebuilt arches are x86_64 + aarch64;
 * other arches build the helper themselves.
 */
const LINUX_ARCH_DIR: Record<string, string> = { x64: 'linux-x86_64', arm64: 'linux-arm64' };

/**
 * Absolute path where a prebuilt Landlock helper would live for this arch, or
 * null if we ship none for it. `installDir` is the CORE install dir; the helper
 * is shipped once there and reused by every app.
 */
function linuxHelperPath(installDir: string): string | null {
  const dir = LINUX_ARCH_DIR[process.arch];
  return dir
    ? path.join(installDir, 'native', 'sandbox-helper', 'prebuilt', dir, 'sandbox-helper')
    : null;
}

/**
 * Can the helper's --netns work on this machine (unprivileged user namespaces -
 * some distros turn them off or gate them by AppArmor)? Probed once per helper
 * with `--probe-netns`, fail-safe false.
 */
const helperNetnsCache = new Map<string, boolean>();

export function helperNetnsAvailable(helper: string): boolean {
  const cached = helperNetnsCache.get(helper);
  if (cached !== undefined) return cached;
  let ok: boolean;
  try {
    ok = spawnSync(helper, ['--probe-netns'], { timeout: 5000, stdio: 'ignore' }).status === 0;
  } catch {
    ok = false;
  }
  helperNetnsCache.set(helper, ok);
  return ok;
}

/**
 * Linux: whether linuxConfinedArgv can take a `netns` option on this machine
 * (helper present + --probe-netns passes).
 */
export function helperNetnsUsable(installDir: string): boolean {
  if (process.platform !== 'linux') return false;
  const helper = linuxHelperPath(installDir);
  return !!helper && fs.existsSync(helper) && helperNetnsAvailable(helper);
}

/**
 * Can the helper's --pidns + --private-proc work here? Probed once per helper
 * with `--probe-pidns`, fail-safe false. A PID namespace alone ("pidns ok
 * shared-proc": a container's masked /proc refuses a new procfs) counts as NO:
 * the caged program's own pids (2, 3...) would not match the /proc it reads
 * (the host's), and programs that look up /proc/<getpid()> - Chromium does -
 * would read another process.
 */
const helperPidnsCache = new Map<string, boolean>();

export function helperPrivateProcAvailable(helper: string): boolean {
  const cached = helperPidnsCache.get(helper);
  if (cached !== undefined) return cached;
  let ok: boolean;
  try {
    const r = spawnSync(helper, ['--probe-pidns'], { timeout: 5000, encoding: 'utf8' });
    ok = r.status === 0 && /\bprivate-proc\b/.test(r.stdout || '');
  } catch {
    ok = false;
  }
  helperPidnsCache.set(helper, ok);
  return ok;
}

/**
 * Authoritative "does this kernel support Landlock?" - ask the helper
 * (`--check`), which runs Landlock's own ABI probe. Far more reliable than
 * reading /sys (which can be absent or omit landlock even when the syscalls
 * work). Cached per helper path: the kernel's answer does not change during a
 * run.
 */
const kernelCache = new Map<string, number>();

function landlockAbi(helper: string): number {
  const cached = kernelCache.get(helper);
  if (cached !== undefined) return cached;
  let abi = 0;
  try {
    const r = spawnSync(helper, ['--check'], { timeout: 3000, encoding: 'utf8' });
    if (r.status === 0) {
      const m = /abi (\d+)/.exec(r.stdout || '');
      abi = m ? Number(m[1]) : 1;
    }
  } catch {
    abi = 0; // treat any failure as "not available" (fail safe)
  }
  kernelCache.set(helper, abi);
  return abi;
}

/**
 * node's process.arch -> the folder the prebuilt Windows helper ships under.
 * Kept in sync with native/sandbox-helper/prebuilt/<os-arch>/ (see
 * native/sandbox-helper/BUILD.md).
 */
const WIN_ARCH_DIR: Record<string, string> = { x64: 'win-x64', arm64: 'win-arm64' };

/**
 * Absolute path where the prebuilt AppContainer helper would live for this
 * arch, or null if we ship none for it. `installDir` is the CORE install dir;
 * the helper ships once there and is reused by every app (like the Landlock
 * helper).
 */
function winHelperPath(installDir: string): string | null {
  const dir = WIN_ARCH_DIR[process.arch];
  return dir
    ? path.join(installDir, 'native', 'sandbox-helper', 'prebuilt', dir, 'sandbox-helper.exe')
    : null;
}

/**
 * The cage-pipe-shim DLL the helper's --shim injects (native/cage-pipe-shim),
 * shipped BESIDE the helper (so the install-time core grant covers it). Inside
 * an AppContainer it moves the program's named pipes into the container's own
 * namespace - Chromium's Mojo pipes, libuv's child_process pipes (without it a
 * caged node HANGS at its first spawn with piped stdio) - and answers a
 * read-only look at a denied parent folder of the cage from an empty stand-in
 * (esbuild aborts on the denial). It widens nothing
 * (native/sandbox-helper/BUILD.md "The cage-pipe-shim"). On win-arm64 an x64
 * sibling ships beside it, which the helper and the shim pick for the x64
 * programs Windows emulates (native/cage-pipe-shim/shim-pick.h). Null when not
 * shipped for this arch.
 */
export function winShimPath(installDir: string): string | null {
  const helper = winHelperPath(installDir);
  if (!helper) return null;
  const dll = path.join(path.dirname(helper), 'cage-pipe-shim.dll');
  return fs.existsSync(dll) ? dll : null;
}

/**
 * Windows: can a GUI program (the throwaway app copy) run caged here - the
 * helper + the shim present and an AppContainer creatable?
 */
export function winGuiCageUsable(installDir: string): boolean {
  if (process.platform !== 'win32') return false;
  const helper = winHelperPath(installDir);
  return !!helper && fs.existsSync(helper) && !!winShimPath(installDir) && appContainerOk(helper);
}

/**
 * The AppContainer profile name for this app: a stable, valid (<=64 chars,
 * alphanumerics
 * + '.') name derived from the app's own folder, so every app gets a DISTINCT
 *   AppContainer
 * SID and its ACL grants never leak to a sibling - the Windows analog to
 * Landlock caging each app to its own directory. Every caller derives the same
 * name, so their grants agree. scope.write[0] is the app folder (see
 * computeScope); a scope with its own winProfile (the throwaway app copy) uses
 * that instead.
 */
export function winProfileName(scope: ContainmentScope): string {
  return scope.winProfile ?? winCageProfileFor(scope.write[0] ?? scope.read[0] ?? 'tweakable');
}

/**
 * The profile name for an app folder (= computeScope's appLocationDir,
 * scope.write[0]), so code that has no scope at hand (the launch-time grant
 * reconcile, a deleted copy) names the SAME AppContainer SID as that app's
 * runs.
 */
export function winCageProfileFor(appLocationDir: string): string {
  const h = crypto.createHash('sha256').update(appLocationDir).digest('hex').slice(0, 16);
  return `Tweakable.Cage.${h}`;
}

/**
 * Authoritative "can this system make an AppContainer?" - ask the helper
 * (`--check`), which creates + deletes a throwaway profile. Cached per helper
 * path (the answer does not change during a run), matching the Landlock
 * `--check` probe.
 */
const winCheckCache = new Map<string, boolean>();

function appContainerOk(helper: string): boolean {
  const cached = winCheckCache.get(helper);
  if (cached !== undefined) return cached;
  let ok = false; // fail safe: stays false if the probe throws
  try {
    ok = spawnSync(helper, ['--check'], { timeout: 5000, encoding: 'utf8' }).status === 0;
  } catch {
    // any failure => not available (ok stays false)
  }
  winCheckCache.set(helper, ok);
  return ok;
}

export interface SandboxProbe {
  os: string;
  mechanism: OsMechanism;
  built: boolean;
  available: boolean;
  helper: string | null;
  abi?: number;
  /**
   * Why the cage is not available here (absent when it is).
   */
  problem?: CageProblem;
}

/**
 * Why the cage cannot be applied on this machine: no cage for this OS, no
 * prebuilt helper for this processor architecture, the helper missing from this
 * install, a kernel without Landlock, macOS without sandbox-exec, or an
 * AppContainer Windows refused to create.
 */
export type CageProblem =
  | 'no-cage-os'
  | 'no-prebuilt-arch'
  | 'helper-not-built'
  | 'kernel-unsupported'
  | 'sandbox-exec-missing'
  | 'appcontainer-failed';

/**
 * The OS-provided Seatbelt driver every modern macOS ships. No compiled helper
 * of ours: we hand it a generated SBPL profile (macProfile) + the command to
 * run confined.
 */
const MAC_SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/**
 * Can the macOS cage be applied here (the OS Seatbelt driver is present)?
 */
export function macSandboxUsable(): boolean {
  return fs.existsSync(MAC_SANDBOX_EXEC);
}

/**
 * What can this machine actually enforce right now? Drives the honest UI
 * status.
 */
export function probe(installDir: string): SandboxProbe {
  const mechanism = osMechanism();
  if (process.platform === 'darwin') return probeMac(mechanism);
  if (process.platform === 'win32') return probeWindows(installDir, mechanism);
  if (process.platform !== 'linux') {
    return {
      os: process.platform,
      mechanism,
      built: false,
      available: false,
      helper: null,
      problem: 'no-cage-os',
    };
  }
  const helper = linuxHelperPath(installDir);
  const built = !!(helper && fs.existsSync(helper));
  const abi = built && helper ? landlockAbi(helper) : 0;
  let problem: CageProblem | undefined;
  if (!LINUX_ARCH_DIR[process.arch]) problem = 'no-prebuilt-arch';
  else if (!built) problem = 'helper-not-built';
  else if (abi < 1) problem = 'kernel-unsupported';
  return { os: 'linux', mechanism, built, available: built && abi >= 1, helper, abi, problem };
}

/**
 * macOS availability = the OS Seatbelt driver is present (it is, on every
 * supported macOS). No arch-specific prebuilt of ours to find - the profile is
 * generated at spawn time - so "built" and "available" both track
 * /usr/bin/sandbox-exec existing.
 */
function probeMac(mechanism: OsMechanism): SandboxProbe {
  const built = fs.existsSync(MAC_SANDBOX_EXEC);
  return {
    os: 'darwin',
    mechanism,
    built,
    available: built,
    helper: built ? MAC_SANDBOX_EXEC : null,
    problem: built ? undefined : 'sandbox-exec-missing',
  };
}

/**
 * Windows availability = the prebuilt helper for this arch is present AND it
 * can actually create an AppContainer here (`--check`). The generated profile
 * is per-app, so there is no static prebuilt beyond the helper itself.
 */
function probeWindows(installDir: string, mechanism: OsMechanism): SandboxProbe {
  const helper = winHelperPath(installDir);
  const built = !!(helper && fs.existsSync(helper));
  const ok = built && helper ? appContainerOk(helper) : false;
  let problem: CageProblem | undefined;
  if (!WIN_ARCH_DIR[process.arch]) problem = 'no-prebuilt-arch';
  else if (!built) problem = 'helper-not-built';
  else if (!ok) problem = 'appcontainer-failed';
  return { os: 'win32', mechanism, built, available: built && ok, helper, problem };
}

/**
 * SBPL string-literal escaping: a path is emitted inside "..." in the profile,
 * so only backslash and double-quote need escaping (macOS paths may legally
 * contain either).
 */
function sbplPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * System locations kept READABLE so our bundled Mach-O tools + node can
 * dynamically link the OS libraries they need. On modern macOS these mostly
 * resolve from the dyld SHARED CACHE, which `(import "system.sb")` below
 * already grants - so this is a conservative FLOOR covering any real file read
 * of a system dylib.
 *
 * Deliberately TIGHT - the whole point is "the app files only" (like Linux's
 * static-musl toybox, which needs NO system read at all):
 *   - only /usr/lib, NOT /usr wholesale -> excludes /usr/bin, /usr/local,
 *     /usr/share;
 *   - NO /bin, /sbin - the run tool only starts our own bundled toolbox + node
 *     (agent-run.ts), so nothing reads them. Starting a program is NOT gated,
 *     though (`process-exec*` in macProfile): a started program can exec a
 *     system one (`xargs sh`, `find -exec bash`), inside this same cage;
 *   - NO /private/etc (i.e. /etc) - our tools never read it, the loopback
 *     egress broker needs no resolv.conf/DNS, and macOS TLS roots come from the
 *     keychain, not /etc. So a caged `cat /etc/hosts` is refused.
 *   - NO /System/Library: it is explicitly DENIED in macProfile (after
 *     MAC_SYSTEM_DENY). Framework CODE loads from the dyld shared cache
 *     (granted by system.sb), so denying the /System/Library FILE paths does
 *     NOT stop frameworks loading - it only blocks real on-disk resource files
 *     under it (e.g. CoreServices/SystemVersion.plist). Every bundled tool AND
 *     node/npm run with it denied (node links CoreFoundation+Security but needs
 *     none of its files).
 * /usr/lib is the ONLY explicit system-read grant: it holds libSystem, which
 * every Mach-O links (irreducible: macOS has no static libc, so denying it is a
 * universal abort before main()).
 * User data under /Users (its ~/.ssh, ~/Library/Keychains, browser profiles)
 * stays kernel-refused by deny-default - never granted.
 */
const MAC_SYSTEM_READ = ['/usr/lib'];

/**
 * System locations we explicitly DENY read of, overriding the grants that
 * `(import "system.sb")` itself hands out (SBPL is last-match-wins, so a deny
 * appended AFTER the import wins over the base profile - narrowing our own
 * MAC_SYSTEM_READ can never close these). system.sb grants read of a handful of
 * specific account/config files - notably /private/etc/passwd +
 * /private/etc/group (the libc getpwuid/getgrgid user/group lookups) and
 * /private/etc/localtime - so without this deny a caged `cat /etc/passwd`
 * succeeds, which contradicts "app files only". These paths are safe to deny
 * because our bundled tools + node/npm never need them:
 *   - HOME/TMPDIR are set in the child env (agent-run.ts childEnv), so node's
 *     os.homedir() reads $HOME, NOT getpwuid -> /private/etc/passwd;
 *     coreutils/grep/sed/find/tar never touch /etc;
 *   - /private/var/db/dslocal is the local OpenDirectory account store (the
 *     REAL user records, and where any ShadowHash lives) - nothing we run reads
 *     it.
 * One caveat: denying /private/etc also denies /private/etc/localtime, so
 * timezone-aware output (ls -l, date) degrades to UTC - a display change, not a
 * failure. If a tool genuinely BREAKS on it, re-allow just that one literal
 * (e.g. `(allow file-read* (literal "/private/etc/localtime"))`) rather than
 * widening the deny back out. /Users stays kernel-refused by deny-default
 * regardless.
 */
const MAC_SYSTEM_DENY = ['/private/etc', '/private/var/db/dslocal'];

/**
 * The ANCESTOR directories of every scoped path, from each path's parent up to
 * "/", de-duplicated in nearest-first order. They get `stat`
 * (file-read-metadata) ALONG the path so that tools which canonicalize a path
 * before opening it - notably node:sqlite / SQLite's VFS, via realpath - can
 * resolve it. WHY macOS-only (this helper feeds macProfile): SQLite stats each
 * ancestor of a db file at open; Linux/Landlock does not mediate `stat`, so an
 * in-scope database (a test's, the agent's own) opens fine there, but macOS
 * Seatbelt with `(deny default)` refuses stat of the scoped paths' ancestors
 * (/Users, /Users/<user>, ...), so `new DatabaseSync(appDir + '/test.db')`
 * fails with SQLITE_CANTOPEN(14) even though the db file itself is readable
 * (`/` + the app dir stat OK, every ancestor in between = EPERM). Granting
 * file-read-METADATA on just these literals fixes it.
 */
function macAncestorDirs(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    let cur = path.dirname(p);
    for (;;) {
      if (!seen.has(cur)) {
        seen.add(cur);
        out.push(cur);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break; // reached "/" (dirname("/") === "/")
      cur = parent;
    }
  }
  return out;
}

/**
 * The symlink-free form of `p`: realpath of its deepest EXISTING ancestor + the
 * not-yet-existing tail. Seatbelt matches rules against the RESOLVED path of
 * the vnode, so a scope path that goes through a symlink (macOS's own /tmp ->
 * /private/tmp and /var -> /private/var, os.tmpdir(), or a user whose home /
 * app location is symlinked) never matches as written - everything under it
 * would be silently denied. Falls back to `p` itself when nothing resolves.
 */
export function macCanonicalPath(p: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let head = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return abs;
      tail.push(path.basename(head));
      head = parent;
    }
  }
}

/**
 * Each path as written AND in its canonical form when that differs
 * (de-duplicated, order kept).
 * The canonical form is the one Seatbelt matches; the written one keeps its
 * ancestor chain (the symlink itself, e.g. /var) stat-able for tools that
 * canonicalize the path they were given.
 */
function withCanonical(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    for (const q of [p, macCanonicalPath(p)]) if (!out.includes(q)) out.push(q);
  }
  return out;
}

/**
 * The macOS version file: what HelperNetOpts.macOsVersionFile lets a caged
 * tree read.
 */
export const MAC_OS_VERSION_FILE = '/System/Library/CoreServices/SystemVersion.plist';

/**
 * Build the Seatbelt profile (SBPL) that enforces `scope` for macOS.
 * Deny-by-default, then: import the OS base profile (system.sb - the dyld
 * shared cache, frameworks, sysctls and mach services a process needs,
 * version-robustly, and NOT user data); allow read of the system library dir
 * (MAC_SYSTEM_READ); allow the scoped read/write paths; and apply the same
 * network shape as the Landlock helper (deny all TCP, punch a hole per broker
 * port). The profile is inherited by every child of sandbox-exec and can only
 * narrow, exactly like the Landlock ruleset. Exported for the unit tests.
 */
export function macProfile(scope: ContainmentScope, opts: HelperNetOpts = {}): string {
  const lines: string[] = ['(version 1)', '(deny default)', '(import "system.sb")'];
  // Running a process + its children (fork/exec) and signalling ourselves. Exec
  // is NOT limited to the scope: the terminal agents (agent-cli.ts) run
  // /bin/zsh + the system tools under this same profile.
  // So a toolbox program can also exec a system binary (`xargs sh`, `find -exec
  // bash`) - it stays in this cage: measured still refused = reads outside the
  // scope (/etc/hosts, /Users), the network, `open` / LaunchServices,
  // `launchctl`, the clipboard, the keychain, osascript. The real walls are
  // files, network and services, not "which programs may start" - the caged
  // node can start programs too. Windows is the same (AppContainer always lets
  // the cage run System32, cmd.exe included); only Linux (Landlock: execute
  // only inside the scope) refuses a system shell.
  lines.push('(allow process-fork)');
  lines.push('(allow process-exec*)');
  lines.push('(allow signal (target self))');
  // A program that must stop the commands it started - every terminal agent
  // (see HelperNetOpts.signalSameSandbox): `self` alone refuses a kill of its
  // own child.
  if (opts.signalSameSandbox) lines.push('(allow signal (target same-sandbox))');
  lines.push('(allow sysctl-read)');
  // Read-only system libraries (no user secrets live here).
  lines.push('(allow file-read*');
  for (const p of MAC_SYSTEM_READ) lines.push(`  (subpath "${sbplPath(p)}")`);
  lines.push(')');
  // The /dev nodes tools expect (writing to /dev/null must not be a cage
  // escape).
  lines.push('(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))');
  lines.push('(allow file-read* file-write-data (literal "/dev/null"))');
  // A program on a pseudo-terminal (the terminal agent) must switch it to raw
  // mode: tcsetattr is an ioctl on the pty it already holds. Without this
  // Claude Code stays in cooked mode - the kernel echoes its mouse reports as
  // `^[[<35;x;yM` text. ioctl only - opening another terminal still needs a
  // read/write grant on it, which no rule gives; /dev/tty is always the
  // process's OWN controlling terminal (git / ssh prompts open it).
  lines.push('(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))');
  lines.push('(allow file-read* file-write-data file-ioctl (literal "/dev/tty"))');
  // The scoped user paths: read-only ones, then read+write ones (write implies
  // read). Each also in its symlink-free form, the one Seatbelt actually
  // matches (macCanonicalPath).
  const readPaths = withCanonical(scope.read);
  const writePaths = withCanonical(scope.write);
  for (const p of readPaths) lines.push(`(allow file-read* (subpath "${sbplPath(p)}"))`);
  for (const p of writePaths)
    lines.push(`(allow file-write* file-read* (subpath "${sbplPath(p)}"))`);
  // Ancestor stat: let path canonicalization (realpath) traverse the scoped
  // paths so tools that resolve a file's path before opening it work - notably
  // node:sqlite (SQLITE_CANTOPEN(14) on an in-scope database otherwise;
  // Linux/Landlock doesn't gate stat, so it needs no such rule). METADATA ONLY
  // on the exact ancestor literals: this grants `stat`, NOT contents and NOT
  // directory listing (`ls`/read of these dirs stays denied - that needs
  // file-read-data). See macAncestorDirs.
  for (const dir of macAncestorDirs([...readPaths, ...writePaths])) {
    lines.push(`(allow file-read-metadata (literal "${sbplPath(dir)}"))`);
  }
  // Override the residual account/config reads that `(import "system.sb")`
  // grants (passwd, group, localtime, the dslocal account store). Emitted LAST
  // among the file rules so last-match-wins makes the deny stick over the base
  // profile; no later rule re-allows these paths. Closes the caged `cat
  // /etc/passwd` leak. See MAC_SYSTEM_DENY.
  // A scope that grants one of these paths EXPLICITLY keeps it (the terminal
  // agent's cage reads /private/etc like the Linux one reads /etc -
  // agent-cli.ts AGENT_MAC_SYSTEM_READ).
  for (const p of MAC_SYSTEM_DENY) {
    if (readPaths.includes(p)) continue;
    lines.push(`(deny file-read* (subpath "${sbplPath(p)}"))`);
  }
  // Nothing we run needs /System/Library as FILES. Framework code loads from
  // the dyld shared cache (granted by system.sb), so this deny only blocks real
  // on-disk resources under /System/Library (e.g.
  // CoreServices/SystemVersion.plist, read by CoreFoundation __CFInitialize) -
  // every tool + node + npm still run with it denied. We re-allow the
  // pre-Ventura in-place dyld cache dir right after (last-match-wins), so this
  // can NEVER cut the shared cache itself - and on Ventura+ the cache lives in
  // /System/Volumes/Preboot/Cryptexes, outside this subpath (the re-allow is
  // then a harmless no-op, kept for older macOS).
  lines.push('(deny file-read* (subpath "/System/Library"))');
  lines.push('(allow file-read* (subpath "/System/Library/dyld"))');
  // The OS version file alone (HelperNetOpts.macOsVersionFile), after the
  // deny above (last-match-wins).
  if (opts.macOsVersionFile) lines.push(`(allow file-read* (literal "${MAC_OS_VERSION_FILE}"))`);
  // The app copy's GUI needs (HelperNetOpts.macGui): AppKit reads its
  // appearance bundle + the OS version from /System/Library as files
  // (last-match-wins: this re-allow follows the deny above), the WindowServer
  // connection, Chromium's power-monitor IOKit client, and the Mach rendezvous
  // port it registers for its helper processes - the copy's OWN bundle id only.
  // Every LaunchServices service stays denied (none is granted anywhere in this
  // profile).
  if (opts.macGui) {
    const id = opts.macGui.bundleId;
    if (!/^[A-Za-z0-9.-]+$/.test(id))
      throw new Error(`macGui: unusable bundle id ${JSON.stringify(id)}`);
    const rendezvous = `^${id.replace(/[.-]/g, '\\$&')}\\.MachPortRendezvousServer\\.[0-9]+$`;
    lines.push('(allow file-read* (subpath "/System/Library"))');
    lines.push('(allow mach-lookup (global-name "com.apple.windowserver.active"))');
    lines.push('(allow iokit-open-user-client (iokit-user-client-class "RootDomainUserClient"))');
    lines.push(`(allow mach-register (global-name-regex #"${rendezvous}"))`);
    lines.push(`(allow mach-lookup (global-name-regex #"${rendezvous}"))`);
    lines.push('(allow signal (target children))');
  }
  // Network: same policy the Landlock helper enforces. denyTcp -> deny
  // everything, then re-allow outbound to the egress broker's loopback port(s)
  // only (its sole web path; direct :80/:443, LAN and metadata all stay
  // denied). Otherwise leave network open.
  if (opts.denyTcp) {
    lines.push('(deny network*)');
    for (const port of opts.allowTcpPorts ?? []) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
      }
    }
    // The ports the tree listens on (HelperNetOpts.listenTcpPorts): its own
    // backend.
    for (const port of opts.listenTcpPorts ?? []) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        lines.push(`(allow network-bind network-inbound (local ip "localhost:${port}"))`);
        lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
      }
    }
  } else {
    lines.push('(allow network*)');
  }
  // The core's own unix sockets (allowUnix folders): Seatbelt matches the
  // socket's canonical path.
  for (const dir of withCanonical(opts.allowUnix ?? []).filter((p) => path.isAbsolute(p))) {
    lines.push(`(allow network-outbound (remote unix-socket (subpath "${sbplPath(dir)}")))`);
  }
  // The tree's own unix sockets (HelperNetOpts.localUnix): made and reached
  // inside these folders.
  for (const dir of withCanonical(opts.localUnix ?? []).filter((p) => path.isAbsolute(p))) {
    lines.push(
      `(allow network-bind network-inbound (local unix-socket (subpath "${sbplPath(dir)}")))`,
    );
    lines.push(`(allow network-outbound (remote unix-socket (subpath "${sbplPath(dir)}")))`);
  }
  // A signed-out Claude Code's sign-in, and Antigravity (see
  // HelperNetOpts.allowLoopbackListen): listening needs bind AND inbound.
  if (opts.allowLoopbackListen) {
    lines.push('(allow network-bind network-inbound (local ip "localhost:*"))');
  }
  return lines.join('\n') + '\n';
}

/**
 * macOS: the argv that runs `command` inside a Seatbelt profile (sandbox-exec
 * applies it, then execs the command) - for callers that spawn it themselves
 * through a pseudo-terminal (the terminal agent).
 * FAIL-CLOSED like spawnConfined.
 */
export function macConfinedArgv(
  scope: ContainmentScope,
  command: string,
  args: string[] = [],
  helperOpts: HelperNetOpts = {},
): { file: string; args: string[] } {
  if (!scope || scope.unconfined) {
    throw new Error('the scope is unconfined (the caller must handle Unconfined explicitly).');
  }
  if (!fs.existsSync(MAC_SANDBOX_EXEC)) {
    throw new Error(`macOS sandbox-exec is missing (${MAC_SANDBOX_EXEC}).`);
  }
  return {
    file: MAC_SANDBOX_EXEC,
    args: ['-p', macProfile(scope, helperOpts), command, ...args],
  };
}

/**
 * The Landlock ABI at which network (TCP bind/connect) rules exist. Below this
 * the helper can enforce the FILE cage but NOT deny TCP - see
 * sandbox-helper.c's ABI masking (net bits are cleared for ABI 1-3). macOS
 * Seatbelt + Windows AppContainer enforce network regardless.
 */
export const LANDLOCK_NET_ABI = 4;

/**
 * Can this backend actually ENFORCE a scope's network policy (deny-TCP + the
 * single broker hole)? This is a real security question, not cosmetic: if
 * network confinement is REQUESTED (denyTcp, i.e. the `run` tool) but cannot be
 * enforced, a "confined" child would still have UNRESTRICTED direct network -
 * the egress broker (host allow-list, metadata/loopback/LAN block, DNS-pin)
 * would be silently bypassed. On Linux that needs Landlock ABI >= 4 (kernel
 * 6.7+); mac/win enforce it in their profile/AppContainer at any version.
 * Callers fail closed when this is false (spawnConfined throws rather than run
 * with an unenforceable net policy).
 */
export function networkConfinable(platform: string, linuxAbi: number): boolean {
  if (platform === 'darwin' || platform === 'win32') return true;
  if (platform === 'linux') return linuxAbi >= LANDLOCK_NET_ABI;
  return false;
}

/**
 * The Landlock ABI at which the helper can deny connecting to the user's own
 * unix sockets (LANDLOCK_ACCESS_FS_RESOLVE_UNIX, kernel 7.x): the session D-Bus
 * (ask systemd for an UNCAGED process), ssh-agent, X11 / Wayland, docker. Below
 * it neither file rules, TCP rules nor an empty netns stop a caged process from
 * connecting to them - a known residual, shown as a warning in Settings >
 * Containment.
 */
export const LANDLOCK_UNIX_ABI = 9;

/**
 * Are the user's unix sockets out of a confined agent's reach on this machine?
 * macOS Seatbelt (deny default) and Windows AppContainer (ACL'd socket files)
 * refuse them regardless of version.
 */
export function localSocketsConfinable(platform: string, linuxAbi: number): boolean {
  if (platform === 'linux') return linuxAbi >= LANDLOCK_UNIX_ABI;
  return true;
}

/**
 * The network mode the confined `run` tool should use, given the machine + the
 * user's choice.
 * When Landlock CAN confine TCP (ABI >= 4 / mac / win) the answer is always the
 * egress broker.
 * Below that (old Linux kernel) there is a real choice the USER owns:
 *   'broker' - confine to the egress broker (deny-TCP + the single broker
 *              hole). The normal case.
 *   'none'   - NO network at all: the confined command runs in an empty network
 *              namespace. The DEFAULT on ABI < 4 (safe), used while the user
 *              has not approved unconfined network.
 *   'open'   - unconfined network (host network, no broker). ABI < 4 AFTER the
 *              user APPROVED it, accepting that the agent's `run` can reach any
 *              host (the file cage still holds).
 *   'refuse' - ABI < 4, not approved, AND the "no network" mode is unavailable
 *              (no unprivileged user namespaces): refuse to run rather than
 *              expose the machine or fake confinement.
 */
export type RunNetMode = 'broker' | 'none' | 'open' | 'refuse';

export function resolveRunNetMode(opts: {
  platform: string;
  linuxAbi: number;
  approvedUnconfined: boolean;
  netnsAvailable: boolean;
}): RunNetMode {
  if (networkConfinable(opts.platform, opts.linuxAbi)) return 'broker';
  if (opts.approvedUnconfined) return 'open';
  if (opts.netnsAvailable) return 'none';
  return 'refuse';
}

/**
 * Can this host create an unprivileged user+network namespace? That is the
 * mechanism the "no network" mode relies on (an empty netns) when Landlock
 * cannot confine TCP. Some hardened kernels disable unprivileged user
 * namespaces (sysctl user.max_user_namespaces=0, a Debian/ AppArmor toggle,
 * ...), so we PROBE rather than assume: `toybox unshare -n -r <toolbox> true`
 * exits 0 only when it actually works. Cached per toolbox path (a stable
 * machine property).
 */
const netnsCache = new Map<string, boolean>();

export function netnsAvailable(toolboxFile: string): boolean {
  const cached = netnsCache.get(toolboxFile);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    if (toolboxFile && fs.existsSync(toolboxFile)) {
      const r = spawnSync(toolboxFile, ['unshare', '-n', '-r', toolboxFile, 'true'], {
        timeout: 4000,
      });
      ok = r.status === 0;
    }
  } catch {
    ok = false; // any failure => treat as unavailable (fail safe: leads to 'refuse', not 'open')
  }
  netnsCache.set(toolboxFile, ok);
  return ok;
}

export interface EnforcementStatus {
  ready: boolean;
  kind: 'ok' | 'info' | 'danger';
  mechanism: string;
  /**
   * What the shell says (it words it in the user's language): 'unconfined' = no
   * sandbox at all; 'files-only' = the Linux cage confines files but this
   * kernel's Landlock cannot deny TCP; 'ok' = the cage works; 'unavailable' =
   * no cage here (`problem` says why).
   */
  state: 'unconfined' | 'files-only' | 'ok' | 'unavailable';
  /**
   * 'files-only': this kernel's Landlock ABI and the one network confinement
   * needs.
   */
  abi?: number;
  netAbi?: number;
  problem?: CageProblem;
}

/**
 * The state for the UI (Settings > Containment) given the ACTIVE level + this
 * machine. `ready` means the cage MECHANISM is present and usable here.
 */
export function enforcementStatus(
  level: ContainmentScope['level'],
  installDir: string,
): EnforcementStatus {
  const p = probe(installDir);
  const mechanism = p.mechanism.label;
  if (level === 'unconfined')
    return { ready: false, kind: 'danger', mechanism, state: 'unconfined' };
  // Linux ABI < 4: the FILE cage works, but Landlock cannot deny TCP, so the
  // egress broker can't be enforced. Reported as such (never a false "ok"); how
  // the `run` tool's network is then handled - no network by default, or
  // unconfined if approved - is the Network block's job (netConfinement). The
  // in-process file tools are path-gated regardless.
  if (p.os === 'linux' && p.available && !networkConfinable('linux', p.abi ?? 0)) {
    return {
      ready: false,
      kind: 'info',
      mechanism,
      state: 'files-only',
      abi: p.abi ?? 0,
      netAbi: LANDLOCK_NET_ABI,
    };
  }
  if (p.available) return { ready: true, kind: 'ok', mechanism, state: 'ok' };
  return { ready: false, kind: 'info', mechanism, state: 'unavailable', problem: p.problem };
}

/**
 * Options that shape the network side of the cage.
 *   denyTcp       : deny all TCP bind/connect (Landlock ABI-4+), so the
 *                   confined tree has no direct sockets and the egress broker
 *                   is the ONLY web path.
 *   allowTcpPorts : with denyTcp, punch a single hole per port - allow TCP
 *                   connect to that destination port only. The shell passes the
 *                   egress broker's loopback port here, so the confined tree
 *                   can reach the broker but nothing else (direct :80/:443,
 *                   cloud metadata, LAN all stay denied).
 *   allowTcpBindPorts : with denyTcp (Linux), allow TCP bind to these local
 *                   ports; 0 = only an ephemeral port the kernel picks (every
 *                   fixed port stays denied). The terminal agent gets [0]:
 *                   Claude Code's sign-in listens for the browser's OAuth
 *                   callback.
 *   netns         : Linux - run in the helper's own EMPTY network namespace (no
 *                   route to any host, no UDP), with an in-namespace forwarder
 *                   started before the cage: 127.0.0.1: proxyPort -> the
 *                   broker's unix socket proxySocket (the tree's only way out),
 *                   and optionally inboundSocket (a unix socket the core
 *                   connects to, to reach a port INSIDE the namespace - the
 *                   terminal agent's OAuth callback). Needs
 *                   helperNetnsAvailable(). Closes the two Landlock-only
 *                   residuals: UDP, and the broker-port hole, which Landlock
 *                   opens for that port on EVERY address.
 *   allowUnix     : folders (or socket files) whose unix sockets, created
 *                   OUTSIDE the cage, the confined tree may connect to: the
 *                   core's own sockets (the broker's egress.sock in the
 *                   empty-netns mode, the terminal agent's hook socket). Every
 *                   other outside socket is denied - Linux on Landlock ABI >= 9
 *                   (LANDLOCK_UNIX_ABI), macOS always (Seatbelt deny-default;
 *                   macProfile emits a `remote unix-socket` subpath rule).
 *   allowLoopbackListen : macOS only - let the tree listen on a loopback TCP
 *                   port (Claude Code's sign-in callback). Seatbelt cannot tell
 *                   a 127.0.0.1 bind from any other: `(local ip
 *                   "localhost:*")` admits every local address (0.0.0.0, the
 *                   LAN address itself), and such a listener accepts a LAN
 *                   connection. So an agent session does not get it: only a
 *                   Claude Code that is SIGNED OUT (it cannot reach any
 *                   model: its own sign-in screens only - main.ts restarts it
 *                   in the strict cage once signed in). The ONE exception is
 *                   Antigravity, which exits at every start unless it may
 *                   listen on two loopback ports and has no option for it: its
 *                   sessions get the rule, and the user is warned before using
 *                   it on macOS (antigravity.ts ANTIGRAVITY_PLATFORMS).
 *                   allowTcpBindPorts is not applied on macOS for the same
 *                   reason.
 *   signalSameSandbox : macOS only - let the tree's processes signal each
 *                   other (`(target same-sandbox)`; its parent, any other
 *                   process outside the cage and a process of ANOTHER cage
 *                   built from the same profile stay out of reach). The
 *                   profile's `(target self)` alone refuses a kill of one's
 *                   own child, so a program whose job is to stop the commands
 *                   it started gets this: every terminal agent (agent-cli.ts
 *                   macAgentProfileOpts), Antigravity's command tool
 *                   (antigravity-mcp.ts) included.
 *   privateProc   : Linux - run in the helper's own PID namespace with a fresh
 *                   /proc (--pidns --private-proc): other programs' command
 *                   lines are out of sight, and every process of the caged
 *                   tree - also one that left its process group (setsid) - dies
 *                   when the program ends or the helper is killed. Unset =
 *                   linuxConfinedArgv turns it on wherever
 *                   helperPrivateProcAvailable().
 */
export interface HelperNetOpts {
  denyTcp?: boolean;
  allowTcpPorts?: number[];
  allowTcpBindPorts?: number[];
  netns?: { proxyPort: number; proxySocket: string; inboundSocket?: string };
  /**
   * A new, EMPTY network namespace with no way out at all (no forwarder): the
   * throwaway app copy's work-tree reader. Ignored when `netns` is set.
   */
  emptyNetns?: boolean;
  allowUnix?: string[];
  allowLoopbackListen?: boolean;
  signalSameSandbox?: boolean;
  privateProc?: boolean;
  /**
   * macOS only - the assistant's throwaway app copy (app-repro.ts
   * macReproCage), an Electron that renders offscreen: what it cannot start
   * without - the WindowServer, AppKit's own files under /System/Library (its
   * appearance bundle, the OS version; no user data lives there), the IOKit
   * client of Chromium's power monitor, the rendezvous port it registers for
   * its helpers (named by `bundleId`, the copy's own), and signalling its
   * children (its backend). LaunchServices stays denied: the copy's bundle is
   * background-only (app-repro.ts macReproBundle).
   */
  macGui?: { bundleId: string };
  /**
   * macOS only - let the tree read the OS version file
   * (MAC_OS_VERSION_FILE) and nothing else of /System/Library: Mistral
   * Vibe's back end (a PyInstaller Python) dies at its start without it -
   * `platform.mac_ver()` reads it, measured 3.2.7 (vibe.ts
   * VIBE_MAC_PROFILE_OPTS). It holds the macOS version and build only.
   */
  macOsVersionFile?: boolean;
  /**
   * macOS only - folders where the confined tree CREATES and reaches its own
   * unix sockets (Chromium's single-instance socket under the copy's temp).
   * allowUnix covers sockets made OUTSIDE the cage.
   */
  localUnix?: string[];
  /**
   * macOS only - loopback TCP ports the confined tree may LISTEN on and reach
   * (bind + inbound + outbound): the app copy's backend port, picked by the
   * core and pinned in its env (Seatbelt can only name a port in advance, and a
   * "localhost:*" rule would reach every other loopback service - the user's
   * real app). The same caveat as allowLoopbackListen applies: a 0.0.0.0 bind
   * on such a port is admitted too, and SBPL takes no literal address ("host
   * must be * or localhost") - a known residual of the copy's cage.
   */
  listenTcpPorts?: number[];
}

/**
 * The helper's scope arguments: --ro/--rw per path, in the order the shell
 * hands them, then the network flags. The command to run confined follows a
 * `--` (added by spawnConfined).
 */
export function helperArgv(scope: ContainmentScope, opts: HelperNetOpts = {}): string[] {
  const argv: string[] = [];
  for (const p of scope.read) argv.push('--ro', p);
  for (const p of scope.write) argv.push('--rw', p);
  for (const p of opts.allowUnix ?? []) if (path.isAbsolute(p)) argv.push('--allow-unix', p);
  if (opts.privateProc) argv.push('--pidns', '--private-proc');
  if (opts.netns) {
    const { proxyPort, proxySocket, inboundSocket } = opts.netns;
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
      throw new Error(`helperArgv: bad netns proxy port ${proxyPort}`);
    }
    if (!path.isAbsolute(proxySocket))
      throw new Error('helperArgv: the netns proxy socket must be absolute');
    argv.push('--netns', '--netns-proxy', `${proxyPort}:${proxySocket}`);
    if (inboundSocket) {
      if (!path.isAbsolute(inboundSocket)) {
        throw new Error('helperArgv: the netns inbound socket must be absolute');
      }
      argv.push('--netns-inbound', inboundSocket);
    }
  } else if (opts.emptyNetns) {
    argv.push('--netns');
  }
  if (opts.denyTcp) {
    argv.push('--deny-tcp');
    for (const port of opts.allowTcpPorts ?? []) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        argv.push('--allow-tcp-connect', String(port));
      }
    }
    for (const port of opts.allowTcpBindPorts ?? []) {
      if (Number.isInteger(port) && port >= 0 && port <= 65535) {
        argv.push('--allow-tcp-bind', String(port));
      }
    }
  }
  return argv;
}

/**
 * The Windows helper's scope arguments: the per-app profile name, --no-lpac,
 * then --ro/--rw per path, then --deny-tcp (no network capability - zero
 * sockets). allowTcpPorts is deliberately NOT forwarded: an AppContainer cannot
 * reach loopback TCP at all, so on Windows the egress broker is reached through
 * the pipe bridge (startPipeBridge) instead of a port hole, and passing the
 * flag would only put the helper's parity note on stderr (which the run tool
 * captures into its output).
 *
 * --no-lpac (regular AppContainer, not LPAC): REQUIRED for the real payload.
 * LPAC is deny-by-default even for system resources, which blocks winsock
 * initialization - and the bundled node.exe calls WSAStartup during bootstrap
 * (libuv), so under LPAC it aborts with "WSAStartup: (10107)" before running
 * any JS. (A tiny C client that only CreateFile()s the pipe, like the helper's
 * --try-pipe/--try-bridge probes, does pass under LPAC: it never touches
 * winsock.) A regular AppContainer lets node boot while STILL confining user
 * data (the per-path ACL grants gate it exactly the same, %USERPROFILE% stays
 * write-denied) and STILL granting no network capability (direct TCP stays
 * blocked; the named pipe remains the sole egress). See
 * native/sandbox-helper/BUILD.md.
 *
 * NOTE: running the TOOLBOX (uutils/bsdtar) under a real LPAC would not tighten
 * the System32 read surface: System32 + most of C:\Windows carry the
 * ALL_RESTRICTED_APPLICATION_PACKAGES ACE
 * (RX) by design, so an LPAC is granted read there too. Keep --no-lpac for
 *      every command; a
 * per-command LPAC split buys nothing.
 */
export function winHelperArgv(
  scope: ContainmentScope,
  opts: HelperNetOpts = {},
  installDir?: string,
  // Other read folders granted the same way (ensureWinCoreGrant): the packaged
  // core's exe folder.
  preauth: string[] = [],
): string[] {
  const argv: string[] = ['--profile', winProfileName(scope), '--no-lpac'];
  // The shared, read-only CORE dir is granted read+execute to the AppContainer
  // package groups ONCE at install time (ensureWinCoreGrant / the helper's
  // --grant-install), so mark it --ro-preauth: the child still reads it, but
  // the per-run cage does NOT re-ACL it. Re-ACLing core each run would need
  // WRITE_DAC on it, which the unprivileged app never has once core is
  // installed read-only/machine-wide. Every OTHER read path (the app folder,
  // the agent scratch) is user-owned, so it keeps the normal per-run --ro
  // grant.
  const pre = new Set(
    [...(installDir ? [installDir] : []), ...preauth].map((p) => path.resolve(p).toLowerCase()),
  );
  for (const p of scope.read) {
    if (pre.has(path.resolve(p).toLowerCase())) argv.push('--ro-preauth', p);
    else argv.push('--ro', p);
  }
  for (const p of scope.write) argv.push('--rw', p);
  if (opts.denyTcp) argv.push('--deny-tcp');
  return argv;
}

/**
 * Windows: the argv that runs `command` inside the AppContainer cage, for
 * callers that spawn it themselves (the terminal agent through a
 * pseudo-terminal - node-pty needs a file + args). The agent-CLI extras:
 * `capName` = the capability whose SID the parent folders carry
 * (winGrantAncestors), `loopbackProxy` = the in-cage forwarder 127.0.0.1:port
 * -> a pipe bridge in front of the egress broker (a native program's only way
 * out:
 * HTTPS_PROXY points at that port), `loopbackInbound` = the in-cage pipe the
 * core reaches the program's own loopback listener through (the sign-in
 * callback). The helper exits 8 when the forwarder cannot start (the port space
 * is shared with the host: retry with another port).
 * The throwaway app copy's extras: `desktop` = a fresh private desktop the
 * program starts on (its windows never reach the user's screen), `passFds` =
 * its stdio fd 3+ (the driver's channel), `watchPid` = a process whose end also
 * ends it (the core: a crashed core leaves no copy running), `preauth` = more
 * read folders the install-time grant covers (winHelperArgv).
 * The cage-pipe-shim (winShimPath) is always injected when shipped;
 * `requireShim` makes its absence an error (the copy cannot run without it).
 * FAIL-CLOSED like linuxConfinedArgv: it throws rather than return an argv that
 * would run uncaged.
 */
export function winConfinedArgv(
  installDir: string,
  scope: ContainmentScope,
  command: string,
  args: string[],
  opts: {
    capName?: string;
    loopbackProxy?: { port: number; pipeName: string };
    loopbackInbound?: string;
    desktop?: string;
    passFds?: boolean;
    watchPid?: number;
    requireShim?: boolean;
    preauth?: string[];
  } = {},
): { file: string; args: string[] } {
  if (!scope || scope.unconfined) {
    throw new Error('winConfinedArgv: refusing to build an argv for an unconfined scope.');
  }
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) {
    throw new Error(
      `winConfinedArgv: the AppContainer helper is not present for arch "${process.arch}".`,
    );
  }
  if (!appContainerOk(helper)) {
    throw new Error('winConfinedArgv: this system cannot create an AppContainer.');
  }
  const argv = winHelperArgv(scope, { denyTcp: true }, installDir, opts.preauth);
  if (opts.capName) argv.push('--cap-name', opts.capName);
  if (opts.loopbackProxy) {
    argv.push('--loopback-proxy', `${opts.loopbackProxy.port}:${opts.loopbackProxy.pipeName}`);
  }
  if (opts.loopbackInbound) argv.push('--loopback-inbound', opts.loopbackInbound);
  const shim = winShimPath(installDir);
  if (shim) argv.push('--shim', shim);
  else if (opts.requireShim) {
    throw new Error(
      `winConfinedArgv: the cage-pipe-shim is not present for arch "${process.arch}".`,
    );
  }
  if (opts.desktop) argv.push('--desktop', opts.desktop);
  if (opts.passFds) argv.push('--pass-fds');
  if (opts.watchPid) argv.push('--watch-pid', String(opts.watchPid));
  return { file: helper, args: [...argv, '--', command, ...args] };
}

/**
 * Windows: the argv that runs `command` WITHOUT the AppContainer (the user's
 * acknowledged Unconfined level) but still through the helper: on its own
 * private desktop and in its kill-on-close job, so the whole tree ends with the
 * helper (the throwaway app copy: its windows stay off the user's screen, and
 * nothing of it outlives a stop - Windows has no process group to kill).
 */
export function winUncagedArgv(
  installDir: string,
  command: string,
  args: string[],
  opts: { desktop: string; passFds?: boolean; watchPid?: number },
): { file: string; args: string[] } {
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) {
    throw new Error(`winUncagedArgv: the helper is not present for arch "${process.arch}".`);
  }
  const argv = ['--uncaged', '--desktop', opts.desktop];
  if (opts.passFds) argv.push('--pass-fds');
  if (opts.watchPid) argv.push('--watch-pid', String(opts.watchPid));
  return { file: helper, args: [...argv, '--', command, ...args] };
}

/**
 * Windows: the path the core opens from OUTSIDE to reach a caged program's
 * --loopback-inbound pipe
 * (\\.\pipe\Sessions\<n>\AppContainerNamedObjects\<container SID>\<name>), or
 * null on failure.
 */
export function winInboundPath(
  installDir: string,
  scope: ContainmentScope,
  name: string,
): string | null {
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) return null;
  const r = spawnSync(helper, ['--profile', winProfileName(scope), '--inbound-path', name], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const out = (r.stdout ?? '').trim();
  return r.status === 0 && out.startsWith('\\\\.\\pipe\\') ? out : null;
}

/**
 * Windows only: the install-time step that grants the shared, read-only CORE
 * dir read+execute to the well-known AppContainer package groups, so every
 * app's caged child can read core WITHOUT the per-run cage re-ACLing it (which
 * would need WRITE_DAC on core - unavailable to the unprivileged app once core
 * is installed read-only). Idempotent and fail-soft: it never stacks a
 * duplicate ACE, so it is safe to call at startup as a self-heal for a
 * user-owned dev checkout, and stays a no-op once the installer has already
 * applied the grant. A production installer runs the SAME helper mode at its
 * elevated moment. Returns null off win32.
 */
export function ensureWinCoreGrant(installDir: string): { ok: boolean; detail: string } | null {
  if (process.platform !== 'win32') return null;
  const helper = winHelperPath(installDir);
  if (!helper || !fs.existsSync(helper)) {
    return { ok: false, detail: `AppContainer helper missing for arch "${process.arch}"` };
  }
  const r = spawnSync(helper, ['--grant-install', installDir], { encoding: 'utf8' });
  const detail = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (r.error) return { ok: false, detail: detail || r.error.message };
  return { ok: r.status === 0, detail };
}

// ---- Windows: the standing read grants of the Extended shared folders -------
// The AppContainer cage gates a path ONLY by an ACE for the app's container SID
// on it, and that ACE stays after the run. So the shell grants a shared folder
// up front (--grant-only, once:
// Windows rewrites the inherited ACEs of every file below it - ~1.6s per 19k
// files) and takes it back (--revoke) once the folder leaves the scope, or the
// cage could still read it. Both are no-ops when there is nothing to do. Async
// (spawn, never spawnSync): a big tree takes seconds.

export interface WinGrantResult {
  ok: boolean;
  /**
   * false = the grant was already there / there was nothing to remove
   */
  changed: boolean;
  detail: string;
}

function runWinGrantHelper(installDir: string, args: string[]): Promise<WinGrantResult> {
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) {
    return Promise.resolve({
      ok: false,
      changed: false,
      detail: `AppContainer helper missing for ${process.platform}/${process.arch}`,
    });
  }
  return new Promise((resolve) => {
    const cp = spawn(helper, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    cp.stdout?.on('data', (d: Buffer) => (out += d));
    cp.stderr?.on('data', (d: Buffer) => (out += d));
    cp.on('error', (e) => resolve({ ok: false, changed: false, detail: e.message }));
    cp.on('exit', (code) => {
      const detail = out.trim();
      resolve({
        ok: code === 0,
        changed: code === 0 && !/\((already granted|nothing to remove)\)/.test(detail),
        detail,
      });
    });
  });
}

export function winGrantRead(
  installDir: string,
  profile: string,
  dir: string,
): Promise<WinGrantResult> {
  return runWinGrantHelper(installDir, ['--profile', profile, '--ro', dir, '--grant-only']);
}

export function winRevokeRead(
  installDir: string,
  profile: string,
  dir: string,
): Promise<WinGrantResult> {
  return runWinGrantHelper(installDir, ['--profile', profile, '--revoke', dir]);
}

/**
 * ensureWinCoreGrant for another folder of the core, without blocking (a first
 * grant rewrites the ACL of every file below): the packaged core's exe folder,
 * which the throwaway app copy runs from.
 */
export function winGrantCoreDirAsync(installDir: string, dir: string): Promise<WinGrantResult> {
  return runWinGrantHelper(installDir, ['--grant-install', dir]);
}

/**
 * A whole scope's --ro / --rw grants up front (--grant-only), e.g. on folders
 * that are still EMPTY: what is created in them afterwards inherits the ACE at
 * creation, so the run that follows pays no tree-wide ACL rewrite (the
 * throwaway app copy's instance, before its node_modules are copied in).
 */
export function winGrantScope(
  installDir: string,
  scope: ContainmentScope,
  preauth: string[] = [],
): Promise<WinGrantResult> {
  return runWinGrantHelper(installDir, [
    ...winHelperArgv(scope, {}, installDir, preauth),
    '--grant-only',
  ]);
}

// ---- Windows: the agent CLI's parent-folder grants --------------------------
/**
 * Windows PowerShell (the terminal agent's shell) cannot Set-Location into a
 * folder unless the cage may read the attributes of every folder above it. The
 * helper's --grant-ancestors puts ONE non-inheritable read-attributes ACE for
 * the capability `capName` (the cage carries it: --cap-name) on each ancestor
 * of `dir`; already-granted folders are left alone. Folders the user owns need
 * no admin; C:\Users does (once per machine) - the result then lists it under
 * needsAdmin, and the same command must be re-run elevated
 * (winGrantAncestorsElevated).
 */
export interface WinAncestorGrant {
  status: 'ok' | 'needs-admin' | 'failed';
  needsAdmin: string[];
  detail: string;
}

/**
 * The Windows PowerShell command that runs `file args` and exits with its exit
 * code - with `elevate`, through UAC (verb runas: one consent prompt); a
 * declined prompt exits 1223 (ERROR_CANCELLED). It calls Process.Start, NOT
 * Start-Process: Windows PowerShell 5.1's Start-Process rethrows a failed start
 * as a bare InvalidOperationException (its message only, no inner
 * Win32Exception), so a declined prompt could not be told from a real failure.
 * The arguments become one command line, each pre-quoted for Windows (a path
 * cannot contain `"`; a trailing backslash would escape the closing quote -
 * callers pass resolved paths, which have none).
 */
export function winRunScript(file: string, args: string[], elevate: boolean): string {
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const cmdline = args.map((a) => (a === '' || /[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  $si = New-Object System.Diagnostics.ProcessStartInfo',
    `  $si.FileName = ${ps(file)}`,
    `  $si.Arguments = ${ps(cmdline)}`,
    '  $si.UseShellExecute = $true',
    "  $si.WindowStyle = 'Hidden'",
    ...(elevate ? ["  $si.Verb = 'runas'"] : []),
    '  $p = [System.Diagnostics.Process]::Start($si)',
    '  if (-not $p) { [Console]::Error.WriteLine("no process was started"); exit 1 }',
    '  $p.WaitForExit()',
    '  exit $p.ExitCode',
    '} catch {',
    '  $e = $_.Exception',
    '  while ($e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }',
    '  if ($e -and $e.NativeErrorCode -eq 1223) { exit 1223 }',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1',
    '}',
  ].join('\n');
}

/**
 * Windows PowerShell 5.1 (part of every Windows install).
 */
export function windowsPowerShellPath(): string {
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/**
 * Run `file args` through Windows PowerShell (winRunScript). Resolves the exit
 * code + stderr.
 */
export function winRunViaPowerShell(
  file: string,
  args: string[],
  elevate: boolean,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const cp = spawn(
      windowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', winRunScript(file, args, elevate)],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    cp.stderr?.on('data', (d: Buffer) => (stderr += d));
    cp.on('error', (e) => resolve({ code: null, stderr: e.message }));
    cp.on('exit', (code) => resolve({ code, stderr: stderr.trim() }));
  });
}

/**
 * "the AppContainer helper is missing" (a grant's failure detail, shown by
 * the Claude Code terminal's admin card and a terminal start).
 */
function winHelperMissing(tr: Translate): string {
  return tr.t(
    'the AppContainer helper is missing',
    'le programme d’aide AppContainer est introuvable',
    'das AppContainer-Hilfsprogramm fehlt',
    'falta el programa auxiliar de AppContainer',
    'AppContainerのヘルパーが見つかりません',
  );
}

/**
 * The one-time ELEVATED part of winGrantAncestors: for the folders it reported
 * under needsAdmin (C:\Users), re-run the helper's --grant-ancestors as
 * administrator - one UAC prompt per folder of `dirs` that lies below one of
 * them (normally just one). 'cancelled' = the user declined. A failure's
 * detail is worded by `tr` when it is ours (the helper's own text as it is).
 */
export async function winGrantAncestorsElevated(
  installDir: string,
  dirs: string[],
  needsAdmin: string[],
  capName: string,
  tr: Translate,
): Promise<{ status: 'ok' | 'cancelled' | 'failed'; detail: string }> {
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) {
    return { status: 'failed', detail: winHelperMissing(tr) };
  }
  const below = (dir: string, folder: string) =>
    dir.toLowerCase().startsWith(folder.toLowerCase().replace(/\\+$/, '') + '\\');
  const targets = [
    ...new Set(
      needsAdmin
        .map((f) => dirs.find((d) => below(path.resolve(d), f)))
        .filter((d): d is string => !!d)
        .map((d) => path.resolve(d)),
    ),
  ];
  for (const dir of targets) {
    const r = await winRunViaPowerShell(helper, winAncestorsArgs(dir, capName), true);
    if (r.code === 1223) return { status: 'cancelled', detail: '' };
    if (r.code !== 0) {
      const code = r.code;
      return {
        status: 'failed',
        detail:
          r.stderr ||
          tr.t(
            `the grant ended with code ${code}`,
            `l’attribution de l’autorisation s’est terminée avec le code ${code}`,
            `die Berechtigungsvergabe wurde mit Code ${code} beendet`,
            `la concesión del permiso terminó con el código ${code}`,
            `権限の付与が終了コード${code}で終了しました`,
          ),
      };
    }
  }
  return { status: 'ok', detail: '' };
}

export function winAncestorsArgs(dir: string, capName: string): string[] {
  return ['--grant-ancestors', dir, '--cap-name', capName];
}

export async function winGrantAncestors(
  installDir: string,
  dirs: string[],
  capName: string,
  tr: Translate,
): Promise<WinAncestorGrant> {
  const helper = winHelperPath(installDir);
  if (process.platform !== 'win32' || !helper || !fs.existsSync(helper)) {
    return { status: 'failed', needsAdmin: [], detail: winHelperMissing(tr) };
  }
  const needsAdmin = new Set<string>();
  const details: string[] = [];
  let failed = false;
  for (const dir of dirs) {
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const cp = spawn(helper, winAncestorsArgs(dir, capName), {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      cp.stdout?.on('data', (d: Buffer) => (out += d));
      cp.stderr?.on('data', (d: Buffer) => (out += d));
      cp.on('error', (e) => resolve({ code: null, out: e.message }));
      cp.on('exit', (code) => resolve({ code, out }));
    });
    details.push(r.out.trim());
    for (const m of r.out.matchAll(/^needs admin: (.+?)\r?$/gm)) needsAdmin.add(m[1]);
    if (r.code !== 0 && r.code !== 7) failed = true;
  }
  return {
    status: failed ? 'failed' : needsAdmin.size ? 'needs-admin' : 'ok',
    needsAdmin: [...needsAdmin],
    detail: details.filter(Boolean).join('\n'),
  };
}

// ---- The Windows pipe bridge (the egress channel of an AppContainer) --------
// AppContainers cannot reach loopback TCP (Windows blocks it by design, and the
// exemption tool is dev-only), so on win32 the confined child reaches the
// egress broker over a NAMED PIPE: the helper's --pipe-bridge mode (running
// OUTSIDE the cage, as our child) creates \\.\pipe\<name> with a DACL of
// exactly {launching user, this app's container SID} - what the two-gate
// AppContainer access check needs - and relays raw bytes to the broker's
// loopback port. All policy stays in the broker; the child's node-proxy preload
// redials the broker's host:port to this pipe path.

export interface PipeBridge {
  /**
   * the short name (after \\.\pipe\)
   */
  pipeName: string;
  /**
   * the full \\.\pipe\<name> path a client dials
   */
  pipePath: string;
  close(): void;
}

export function startPipeBridge(
  installDir: string,
  scope: ContainmentScope,
  forwardPort: number,
): Promise<PipeBridge> {
  if (!scope || scope.unconfined) {
    return Promise.reject(new Error('startPipeBridge: no bridge for an unconfined scope.'));
  }
  return startPipeBridgeForProfile(installDir, winProfileName(scope), forwardPort);
}

/**
 * The same bridge for an AppContainer profile name (winCageProfileFor). Its
 * DACL also admits the launching user's UNCAGED processes (the two-gate check
 * only applies to AppContainer tokens), so the terminal agent's hook pipe works
 * at the Unconfined level too.
 */
export function startPipeBridgeForProfile(
  installDir: string,
  profile: string,
  forwardPort: number,
): Promise<PipeBridge> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('startPipeBridge: win32 only.'));
  }
  const helper = winHelperPath(installDir);
  if (!helper || !fs.existsSync(helper)) {
    return Promise.reject(
      new Error(
        `startPipeBridge: the AppContainer helper is not present for arch "${process.arch}".`,
      ),
    );
  }
  // Random per-launch name (like the broker's port + token): the DACL is the
  // real gate, the unguessable name is defense in depth.
  const pipeName = `tweakable-egress-${crypto.randomBytes(8).toString('hex')}`;
  const args = ['--profile', profile, '--pipe-bridge', pipeName, '--forward', String(forwardPort)];
  return new Promise((resolve, reject) => {
    const child = spawn(helper, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    let out = '';
    const fail = (why: string): void => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      reject(new Error(`startPipeBridge: ${why}`));
    };
    const timer = setTimeout(() => fail('timed out waiting for the bridge ready line'), 5000);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      if (!settled && out.includes('pipe-bridge ready')) {
        settled = true;
        clearTimeout(timer);
        resolve({
          pipeName,
          pipePath: `\\\\.\\pipe\\${pipeName}`,
          close(): void {
            try {
              child.kill();
            } catch {
              /* already gone */
            }
          },
        });
      }
    });
    child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', (e) => fail(e.message));
    child.on('exit', (code) => fail(`bridge exited early (code ${code}): ${out.trim()}`));
  });
}

/**
 * Spawn `command` confined to `scope`, one-way and inherited by every child
 * (the `run` tool's command + any dev tool it runs). Returns a ChildProcess.
 * FAIL-CLOSED: it throws rather than ever spawning unconfined, so a missing
 * helper / unsupported OS / unconfined scope can never silently escape the
 * cage - the caller must handle the throw (refuse the tools, or, for a
 * deliberate Unconfined level, run the command itself and record that it is
 * unconfined).
 *
 * Linux execs the Landlock helper, macOS sandbox-exec with a generated profile,
 * Windows the AppContainer helper; any other OS throws.
 */
export function spawnConfined(
  installDir: string,
  scope: ContainmentScope,
  command: string,
  args: string[] = [],
  options: SpawnOptions = {},
  helperOpts: HelperNetOpts = {},
  // Linux only: the bundled toolbox (toybox) path. When set, the confined
  // command is wrapped in an EMPTY NETWORK NAMESPACE (`toybox unshare -n -r`)
  // so it has NO network at all - the "no network" mode used on a kernel too
  // old for Landlock TCP rules (ABI < 4). The unshare runs OUTSIDE the Landlock
  // cage on purpose: Landlock blocks the /proc/self/uid_map write the userns
  // mapping needs, so the namespaces must be set up before the helper restricts
  // us.
  netnsToolbox: string | null = null,
): ChildProcess {
  if (!scope || scope.unconfined) {
    throw new Error(
      'spawnConfined: refusing to run - the scope is unconfined (the caller must handle Unconfined explicitly).',
    );
  }
  if (process.platform === 'darwin') {
    if (!fs.existsSync(MAC_SANDBOX_EXEC)) {
      throw new Error(`spawnConfined: macOS sandbox-exec is missing (${MAC_SANDBOX_EXEC}).`);
    }
    const profile = macProfile(scope, helperOpts);
    return spawn(MAC_SANDBOX_EXEC, ['-p', profile, command, ...args], options);
  }
  if (process.platform === 'win32') {
    const helper = winHelperPath(installDir);
    if (!helper || !fs.existsSync(helper)) {
      throw new Error(
        `spawnConfined: the AppContainer helper is not present for arch "${process.arch}" (see native/sandbox-helper/BUILD.md).`,
      );
    }
    // The cage-pipe-shim when shipped (winShimPath): without it a caged node
    // hangs at its first spawn with piped stdio (npm scripts, build tools), and
    // esbuild aborts on the denied parent folders.
    const shim = winShimPath(installDir);
    return spawn(
      helper,
      [
        ...winHelperArgv(scope, helperOpts, installDir),
        ...(shim ? ['--shim', shim] : []),
        '--',
        command,
        ...args,
      ],
      options,
    );
  }
  if (process.platform !== 'linux') {
    throw new Error(
      `spawnConfined: there is no cage for this operating system (${process.platform}).`,
    );
  }
  const confined = linuxConfinedArgv(installDir, scope, command, args, helperOpts);
  // "No network" mode: wrap the whole confined invocation in an empty network
  // namespace. unshare is the OUTER process (uncaged) so the userns/netns are
  // established before Landlock applies; the file cage + net isolation then
  // both hold (in-scope read OK, out-of-scope read DENIED, all sockets "Network
  // unreachable"). Needs unprivileged user namespaces on the host.
  if (netnsToolbox) {
    return spawn(netnsToolbox, ['unshare', '-n', '-r', confined.file, ...confined.args], options);
  }
  return spawn(confined.file, confined.args, options);
}

/**
 * Linux: the argv that runs `command` inside the Landlock cage (the helper
 * restricts itself, then execs the command) - for callers that spawn it
 * themselves, e.g. through a pseudo-terminal (the terminal agent: node-pty
 * needs a file + args, not a ChildProcess). FAIL-CLOSED like spawnConfined: it
 * throws rather than return an argv that would run unconfined or with an
 * unenforceable network policy.
 */
export function linuxConfinedArgv(
  installDir: string,
  scope: ContainmentScope,
  command: string,
  args: string[] = [],
  helperOpts: HelperNetOpts = {},
): { file: string; args: string[] } {
  if (!scope || scope.unconfined) {
    throw new Error('the scope is unconfined (the caller must handle Unconfined explicitly).');
  }
  const helper = linuxHelperPath(installDir);
  if (!helper || !fs.existsSync(helper)) {
    throw new Error(
      `the Landlock helper is not present for arch "${process.arch}" (see native/sandbox-helper/BUILD.md).`,
    );
  }
  // Belt-and-suspenders fail-closed: if network confinement was requested via
  // Landlock (denyTcp) but this kernel can't enforce it (ABI < 4), refuse
  // rather than run with a silent network hole (below ABI 4 the helper ignores
  // --deny-tcp). The `run` tool never takes this path on an old kernel - it
  // uses the empty-netns "no network" mode (netnsToolbox) or an approved
  // open-net mode instead (resolveRunNetMode) - but any other denyTcp caller
  // stays protected.
  if (helperOpts.denyTcp) {
    const abi = landlockAbi(helper);
    if (!networkConfinable('linux', abi)) {
      throw new Error(
        `this kernel's Landlock (ABI ${abi}) cannot confine network access ` +
          `(needs ABI ${LANDLOCK_NET_ABI} / Linux 6.7+), so a confined command would have ` +
          `unrestricted direct network and bypass the egress broker. Refusing to run.`,
      );
    }
  }
  const opts: HelperNetOpts = {
    ...helperOpts,
    privateProc: helperOpts.privateProc ?? helperPrivateProcAvailable(helper),
  };
  return { file: helper, args: [...helperArgv(scope, opts), '--', command, ...args] };
}

export { osMechanism, linuxHelperPath, winHelperPath };
