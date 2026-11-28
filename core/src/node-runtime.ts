// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// node-runtime.ts - resolve the bundled node runtime the core runs on: the
// confined `run` tool's `node` / `npm` / `npx`, AND the app's own full-stack
// Node backend (spawned by the app's main process from the node contract
// app-process.ts hands it) + its vite build (app-build.ts). One runtime,
// shipped once in the shared core and reused by every app.
//
// Per-platform launch model (musl is a Linux concept only - see
// native/node/BUILD.md):
//   - Linux: node is dynamically linked against musl libc + libstdc++/libgcc.
//     To run inside the Landlock cage (read only to the core + app folders) it
//     must depend on NO system library, so we ship node WITH its musl loader +
//     the two gcc libs and launch it THROUGH the loader with an explicit
//     --library-path (the way Electron ships its own libs). It then resolves
//     only the bundled libs, touching nothing under /usr.
//   - Windows: the official node.exe is a self-contained PE that loads only
//     System32 DLLs, which an AppContainer can already read (they carry the
//     ALL_APPLICATION_PACKAGES ACE).
//     No loader to bundle: we launch node.exe DIRECTLY.
//   - macOS: same shape as Windows - the official darwin node is a
//     self-contained Mach-O (links only the OS libSystem), launched DIRECTLY.
//     x64 + arm64 (see platformTarget).
//
// The bundle for every platform is assembled into the SAME layout so the paths
// below are shared: bin/<node binary> (+ the Linux loader/libs) and
// lib/node_modules/npm. See native/node/BUILD.md for how each platform's
// tarball is assembled + pinned.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-file';

/**
 * How the bundled node is launched on this platform.
 *   - 'loader': exec the musl loader with --library-path <binDir> <node>
 *     [cli.js] (Linux).
 *   - 'direct': exec the node binary itself with [cli.js] (Windows / macOS).
 */
type LaunchKind = 'loader' | 'direct';

/**
 * (platform, arch) -> the bundle folder, the node binary name, and the launch
 * model.
 * Kept in sync with native/node/<dir>/ (see native/node/BUILD.md). Only these
 * combos are bundled; anything else has no runtime (the `run` node/npm
 * commands, and the app backend, report unavailable rather than failing
 * cryptically).
 */
interface PlatformTarget {
  /**
   * subfolder under native/node/
   */
  dir: string;
  /**
   * the node executable name inside bin/
   */
  nodeBin: string;
  launch: LaunchKind;
  /**
   * Linux only: the musl loader filename we exec node through
   */
  loader?: string;
}

function platformTarget(): PlatformTarget | null {
  if (process.platform === 'linux') {
    if (process.arch === 'x64')
      return {
        dir: 'linux-x86_64',
        nodeBin: 'node',
        launch: 'loader',
        loader: 'ld-musl-x86_64.so.1',
      };
    if (process.arch === 'arm64')
      return {
        dir: 'linux-arm64',
        nodeBin: 'node',
        launch: 'loader',
        loader: 'ld-musl-aarch64.so.1',
      };
    return null;
  }
  if (process.platform === 'win32') {
    if (process.arch === 'x64') return { dir: 'win-x64', nodeBin: 'node.exe', launch: 'direct' };
    if (process.arch === 'arm64')
      return { dir: 'win-arm64', nodeBin: 'node.exe', launch: 'direct' };
    return null;
  }
  if (process.platform === 'darwin') {
    // Official darwin node is a self-contained Mach-O launched DIRECTLY (like
    // Windows' node.exe) - no musl loader (that is a Linux-only concept). See
    // native/node/BUILD.md.
    if (process.arch === 'x64') return { dir: 'darwin-x64', nodeBin: 'node', launch: 'direct' };
    if (process.arch === 'arm64') return { dir: 'darwin-arm64', nodeBin: 'node', launch: 'direct' };
    return null;
  }
  return null;
}

/**
 * The programs `run` exposes from the bundle, mapped to the JS entry the
 * bundled node executes for each. `node` runs the binary directly; `npm`/`npx`
 * run their cli.js under node (the bundle's npm/npx shims - shell scripts on
 * Linux, .cmd on Windows - are deliberately NOT used: we invoke node on the
 * cli.js directly, so no shell is needed).
 */
const NPM = 'lib/node_modules/npm/bin/npm-cli.js';
const NPX = 'lib/node_modules/npm/bin/npx-cli.js';
export const NODE_PROGRAMS: ReadonlySet<string> = new Set(['node', 'npm', 'npx']);

export interface NodeRuntime {
  /**
   * the bundle root (<installDir>/native/node/<dir>)
   */
  dir: string;
  /**
   * where the node binary (+ the Linux loader/libs) live
   */
  binDir: string;
  /**
   * how node is launched (loader on Linux, direct on Windows/macOS)
   */
  launch: LaunchKind;
  /**
   * absolute path to the musl loader we exec (Linux), else null
   */
  loader: string | null;
  /**
   * absolute path to the node binary
   */
  node: string;
  /**
   * the empty openssl.cnf (OPENSSL_CONF points here - see below)
   */
  opensslConf: string;
}

/**
 * Where the bundle would live for this machine, or null if we ship none for
 * this platform/arch. `installDir` is the shared core install dir; node ships
 * there once.
 */
export function nodeRuntimeDir(installDir: string): string | null {
  const t = platformTarget();
  return t ? path.join(installDir, 'native', 'node', t.dir) : null;
}

/**
 * Resolve the bundle for this machine if it is present + complete, else null.
 * The build step extracts the fetched tarball into this dir (see
 * build-core.mjs); a fresh checkout that has not run the build (or has no
 * platform/arch match) simply gets null -> the callers report the runtime is
 * unavailable rather than failing cryptically.
 */
export function resolveNodeRuntime(installDir: string): NodeRuntime | null {
  const t = platformTarget();
  const dir = nodeRuntimeDir(installDir);
  if (!t || !dir) return null;
  const binDir = path.join(dir, 'bin');
  const node = path.join(binDir, t.nodeBin);
  const loader = t.loader ? path.join(binDir, t.loader) : null;
  const opensslConf = path.join(binDir, 'openssl.cnf');
  // The node binary must exist; on Linux the musl loader we launch through must
  // too.
  if (!fs.existsSync(node)) return null;
  if (loader && !fs.existsSync(loader)) return null;
  return { dir, binDir, launch: t.launch, loader, node, opensslConf };
}

export interface NodeInvocation {
  /**
   * what to exec (the musl loader on Linux, the node binary on Windows / macOS)
   */
  file: string;
  /**
   * args before the user's args
   */
  prefixArgs: string[];
  /**
   * extra env the bundled node needs
   */
  env: Record<string, string>;
}

/**
 * Flags passed to every bundled-node invocation, right after the node binary.
 * The app backend and its vite build use node:sqlite by design, so Node's
 * "SQLite is an experimental feature" ExperimentalWarning is pure, repeated
 * noise on every build + launch; silence it here so the console stays readable.
 * A direct CLI flag (not NODE_OPTIONS), so Node's NODE_OPTIONS allowlist never
 * applies to it. Needs Node 21.3+ (the bundled runtime is Node 22).
 */
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning'];

/**
 * Node flags for the bundled node inside the Windows AppContainer / macOS
 * Seatbelt cage: the module loader's realpath lstats every folder from the root
 * down, and neither cage may stat the drive root (C:\) / `/Users` - so
 * resolving the main module dies with EPERM. Linux needs neither (Landlock does
 * not gate stat). Also valid in NODE_OPTIONS.
 */
export const CAGED_REALPATH_FLAGS: readonly string[] = [
  '--preserve-symlinks',
  '--preserve-symlinks-main',
];

/**
 * A POSIX `node` shim that re-execs the bundled node (through the musl loader
 * on Linux): put first on PATH so a bare `node` (npm lifecycle scripts, a
 * `#!/usr/bin/env node` bin) runs the bundled runtime, and named by execPathEnv
 * as the process.execPath of a loader-launched node. Windows uses a node.cmd
 * batch instead (app-build.ts).
 */
export function nodeShimScript(rt: NodeRuntime): string {
  return rt.launch === 'loader' && rt.loader
    ? `#!/bin/sh\nexec "${rt.loader}" --library-path "${rt.binDir}" "${rt.node}" "$@"\n`
    : `#!/bin/sh\nexec "${rt.node}" "$@"\n`;
}

/**
 * Write the POSIX shim as <dir>/node (rewritten every call, so a moved install
 * cannot leave a stale one; through a temp file + rename, so a node starting it
 * meanwhile never reads a half-written script) and return its path. `dir` must
 * be one only the core can write: the shim runs unconfined.
 */
export function writeNodeShim(rt: NodeRuntime, dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const shim = path.join(dir, 'node');
  writeFileAtomic(shim, nodeShimScript(rt), 0o755);
  return shim;
}

/**
 * The env that makes a loader-launched node (Linux) report `shim` as its
 * process.execPath, so the node children it forks / spawns by execPath start
 * the bundled node again instead of the bare musl loader
 * (native/node-execpath-preload.cjs explains the failure). `existing` = a
 * NODE_OPTIONS the caller already sets, kept after ours. {} for a direct launch
 * (Windows / macOS: execPath is node).
 */
export const EXEC_PATH_PRELOAD = 'node-execpath-preload.cjs';

export function execPathEnv(
  rt: NodeRuntime,
  installDir: string,
  shim: string,
  existing?: string,
): Record<string, string> {
  if (rt.launch !== 'loader') return {};
  const preload = path.join(installDir, 'native', EXEC_PATH_PRELOAD);
  if (!fs.existsSync(preload)) return {};
  // Quoted so an install dir with spaces still parses in NODE_OPTIONS.
  const ours = `--require ${JSON.stringify(preload)}`;
  return {
    TWEAKABLE_NODE_EXEC: shim,
    NODE_OPTIONS: existing ? `${ours} ${existing}` : ours,
  };
}

/**
 * Build the argv + env to run one bundled program (node/npm/npx). Two launch
 * shapes:
 *   - loader (Linux): <loader> --library-path <binDir> <node> [<cli.js>] <user
 *     args...>.
 *     Running node THROUGH the loader with --library-path is what keeps it
 *     inside the cage (it resolves only the bundled musl/gcc libs, touching
 *     nothing under /usr or /lib).
 *   - direct (Windows/macOS): <node> [<cli.js>] <user args...>. The node binary
 *     loads only OS libraries the cage can already read, so no loader is
 *     needed.
 *
 * OPENSSL_CONF points at the bundle's empty openssl.cnf: OpenSSL otherwise
 * tries to read a system config (/etc/ssl/openssl.cnf) on first crypto use,
 * which is outside the cage and would fail. The CA store is compiled into node,
 * so TLS verification needs no cert files.
 */
export function nodeInvocation(rt: NodeRuntime, program: string): NodeInvocation | null {
  if (!NODE_PROGRAMS.has(program)) return null;
  const cli =
    program === 'npm' ? path.join(rt.dir, NPM) : program === 'npx' ? path.join(rt.dir, NPX) : null;
  const env = { OPENSSL_CONF: rt.opensslConf };
  if (rt.launch === 'loader') {
    if (!rt.loader) return null; // a loader launch with no loader path is a build error
    // <loader> --library-path <binDir> <node> <flags> [<cli.js>] - flags sit
    // after the node binary (node flags) and before any cli.js.
    const base = ['--library-path', rt.binDir, rt.node, ...NODE_FLAGS];
    return { file: rt.loader, prefixArgs: cli ? [...base, cli] : base, env };
  }
  // direct: exec the node binary itself; the node flags, then the cli.js (if
  // any).
  return { file: rt.node, prefixArgs: cli ? [...NODE_FLAGS, cli] : [...NODE_FLAGS], env };
}
