// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// build-toolchain.ts - the Core-BUNDLED native-addon build toolchain (Linux).
// When a user-added dependency compiles at install (node-gyp), the app's
// Apply-time `npm ci` must never reach the HOST compiler: the bundled Node is
// musl-linked, so a host-built (glibc) addon only loads by accident - the musl
// loader aliases `libc.so.6` to itself and ignores glibc symbol versions, so it
// works while every symbol and struct layout happens to match and breaks (or
// segfaults at load) when one does not. Instead the Core ships, hash-pinned
// under native/toolchain/ (see its BUILD.md) and extracted at core-build time:
//   - zig       - `zig cc -target <arch>-linux-musl` is the C/C++ compiler +
//                 `zig ar` the archiver;
//   - python    - python-build-standalone (musl, self-contained) for node-gyp /
//                 gyp-next, run through the bundled musl loader exactly like
//                 node itself;
//   - make      - a static GNU make (node-gyp's build step drives make on
//                 Linux, never ninja);
//   - the bundled node's HEADERS (native/node/headers) so node-gyp never
//     contacts nodejs.org.
// The Apply env then carries CC/CXX/AR/MAKE/PYTHON +
// npm_config_{python,nodedir} pointing at shim scripts in the core-only build
// shim dir (already first on PATH for the `node` shim), so every compiler name
// a build might invoke (cc/gcc/clang/c++/g++/clang++) resolves to zig - or,
// when this Core has no toolchain extracted (a dev checkout whose native
// binaries are not fetched - `npm run native:fetch`), to a shim that fails with
// an explanation. Either way the host gcc is
// never consulted: a dev box with gcc fails deterministically instead of
// silently producing the glibc mix.
// Windows/macOS are untouched: there the bundled Node is the official build, so
// an addon built with VS Build Tools / Xcode CLT links the runtime's own C
// library (the host toolchain is fine there).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import type { NodeRuntime } from './node-runtime';

export interface ToolchainTarget {
  /**
   * subfolder under native/toolchain/ (and native/node/) for this machine
   */
  dir: string;
  /**
   * the -target triple zig compiles + links for
   */
  zigTarget: string;
}

/**
 * Linux x64 / arm64 only - the platforms whose bundled node is musl
 * (native/node/BUILD.md).
 */
export function toolchainTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ToolchainTarget | null {
  if (platform !== 'linux') return null;
  if (arch === 'x64') return { dir: 'linux-x86_64', zigTarget: 'x86_64-linux-musl' };
  if (arch === 'arm64') return { dir: 'linux-arm64', zigTarget: 'aarch64-linux-musl' };
  return null;
}

export interface BuildToolchain {
  /**
   * <installDir>/native/toolchain/<dir>
   */
  dir: string;
  /**
   * the zig executable
   */
  zig: string;
  zigTarget: string;
  /**
   * the CPython executable (musl-linked: launched THROUGH the bundled loader)
   */
  python: string;
  /**
   * the static GNU make
   */
  make: string;
  /**
   * node-gyp's --nodedir: holds include/node/{common.gypi,node.h,...}
   */
  nodeHeadersDir: string;
}

/**
 * Where the pieces live once build-core.mjs has extracted them. Every path is
 * checked so a partial extraction (or a non-Linux machine) yields null and the
 * callers fall back to the fail-with-explanation shim rather than a cryptic
 * compiler error.
 */
export function resolveBuildToolchain(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): BuildToolchain | null {
  const t = toolchainTarget(platform, arch);
  if (!t) return null;
  const p = toolchainPaths(installDir, t);
  if (missingToolchainPieces(installDir, platform, arch).length > 0) return null;
  return {
    dir: p.dir,
    zig: p.zig,
    zigTarget: t.zigTarget,
    python: p.python,
    make: p.make,
    nodeHeadersDir: p.nodeHeadersDir,
  };
}

/**
 * The four pieces resolveBuildToolchain requires, as absolute paths (the same
 * four build-linux-kit.mjs's assertToolchainComplete guards at package time).
 */
function toolchainPaths(installDir: string, t: ToolchainTarget) {
  const dir = path.join(installDir, 'native', 'toolchain', t.dir);
  const nodeHeadersDir = path.join(installDir, 'native', 'node', 'headers');
  return {
    dir,
    zig: path.join(dir, 'zig', 'zig'),
    python: path.join(dir, 'python', 'bin', 'python3'),
    make: path.join(installDir, 'native', 'toolchain', 'make', t.dir, 'make'),
    nodeHeadersDir,
    commonGypi: path.join(nodeHeadersDir, 'include', 'node', 'common.gypi'),
  };
}

/**
 * WHY the toolchain does not resolve: every required piece that is absent under
 * `installDir` (absolute paths, so a log line names exactly what to look for),
 * or a single "<platform>/<arch> unsupported" entry off Linux x64/arm64. Empty
 * = the toolchain resolves. Diagnostic only - without it, a "no bundled build
 * toolchain" verdict does not say what is missing.
 */
export function missingToolchainPieces(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const t = toolchainTarget(platform, arch);
  if (!t) return [`no bundled toolchain for ${platform}/${arch} (Linux x64/arm64 only)`];
  const p = toolchainPaths(installDir, t);
  return [p.zig, p.python, p.make, p.commonGypi].filter((f) => !fs.existsSync(f));
}

/**
 * The compiler command names a build might invoke directly or through
 * node-gyp's CC/CXX. All of them are shadowed so nothing under /usr/bin is ever
 * picked up by an install script.
 */
const C_NAMES = ['cc', 'gcc', 'clang'];
const CXX_NAMES = ['c++', 'g++', 'clang++'];

/**
 * English, verbatim in the build log (the structured explanation the panel
 * renders comes from app-build.ts explainNativeInstallFailure - this is what
 * the failing shim prints to stderr).
 */
export const MISSING_TOOLCHAIN_MESSAGE =
  'tweakable: this Core has no bundled build toolchain (native/toolchain is not extracted - see ' +
  "native/toolchain/BUILD.md), and the system compiler is never used for an app's native addons " +
  '(the bundled Node is musl-linked). Use a pure-JavaScript package or one that ships musl prebuilds.';

function writeShim(dir: string, name: string, script: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return file;
}

function q(s: string): string {
  return `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * Write the toolchain shims into `shimDir` (the core-only dir already first on
 * the build's PATH) and return the env the build must carry. Linux only - on
 * other platforms returns {} and writes nothing. `cacheDir` receives zig's
 * global/local caches (zig builds musl + libc++ from source on first use, ~140
 * MB, reused by every later build): a per-user core-owned dir, never the user's
 * ~/.cache and never the app folder. Rewritten every build (cheap) so a moved
 * install can't leave stale absolute paths behind.
 */
export function writeToolchainShims(opts: {
  toolchain: BuildToolchain | null;
  runtime: NodeRuntime;
  shimDir: string;
  cacheDir: string;
  platform?: NodeJS.Platform;
}): Record<string, string> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return {};
  const { toolchain: tc, runtime: rt, shimDir } = opts;
  fs.mkdirSync(shimDir, { recursive: true });
  const env: Record<string, string> = {};

  if (!tc) {
    // No toolchain in this Core: every compiler name fails loudly, with the
    // explanation on stderr (npm relays it into the install output the user and
    // the assistant see).
    const fail = `#!/bin/sh\necho ${q(MISSING_TOOLCHAIN_MESSAGE)} >&2\nexit 1\n`;
    for (const n of [...C_NAMES, ...CXX_NAMES]) writeShim(shimDir, n, fail);
    env.CC = path.join(shimDir, 'cc');
    env.CXX = path.join(shimDir, 'c++');
    return env;
  }

  const zig = q(tc.zig);
  const cc = `#!/bin/sh\nexec ${zig} cc -target ${tc.zigTarget} "$@"\n`;
  const cxx = `#!/bin/sh\nexec ${zig} c++ -target ${tc.zigTarget} "$@"\n`;
  for (const n of C_NAMES) writeShim(shimDir, n, cc);
  for (const n of CXX_NAMES) writeShim(shimDir, n, cxx);
  writeShim(shimDir, 'ar', `#!/bin/sh\nexec ${zig} ar "$@"\n`);
  writeShim(shimDir, 'make', `#!/bin/sh\nexec ${q(tc.make)} "$@"\n`);
  // python-build-standalone's musl CPython NEEDs `libc.so` (the musl loader) -
  // a glibc host has no /lib/ld-musl-*, so run it through the bundled loader
  // with the bundle's lib dir, exactly as node itself is launched
  // (node-runtime.ts). On a musl host the direct exec would also work; the
  // loader form works on both.
  const py =
    rt.launch === 'loader' && rt.loader
      ? `#!/bin/sh\nexec ${q(rt.loader)} --library-path ${q(rt.binDir)} ${q(tc.python)} "$@"\n`
      : `#!/bin/sh\nexec ${q(tc.python)} "$@"\n`;
  writeShim(shimDir, 'python3', py);
  writeShim(shimDir, 'python', py);
  // node-gyp asks Python for `sys.executable` and then runs THAT path directly
  // (find-python.js checkCommand -> checkExecPath); gyp re-invokes
  // sys.executable too. Bare, that is the musl binary, which a glibc host
  // cannot start (no /lib/ld-musl-*). So a generated sitecustomize (imported by
  // site.py at startup; first on sys.path via PYTHONPATH - node-gyp keeps an
  // existing PYTHONPATH when it prepends gyp's own) reports the shim as
  // sys.executable.
  const siteDir = path.join(shimDir, 'python-site');
  fs.mkdirSync(siteDir, { recursive: true });
  const pyShim = path.join(shimDir, 'python3');
  fs.writeFileSync(
    path.join(siteDir, 'sitecustomize.py'),
    '# Generated by Tweakable (build-toolchain.ts) - the bundled CPython runs through the musl\n' +
      '# loader via a shim script; report the shim as sys.executable so node-gyp / gyp re-invoke\n' +
      '# Python the same way (the bare binary cannot start on a glibc host).\n' +
      'import sys\n' +
      `sys.executable = ${JSON.stringify(pyShim)}\n`,
  );

  const cacheDir = opts.cacheDir;
  fs.mkdirSync(cacheDir, { recursive: true });
  env.CC = path.join(shimDir, 'cc');
  env.CXX = path.join(shimDir, 'c++');
  env.AR = path.join(shimDir, 'ar');
  env.MAKE = path.join(shimDir, 'make');
  env.PYTHON = pyShim;
  env.npm_config_python = env.PYTHON;
  env.PYTHONPATH = siteDir;
  env.PYTHONNOUSERSITE = '1'; // never the host user's site-packages
  env.npm_config_nodedir = tc.nodeHeadersDir;
  env.ZIG_GLOBAL_CACHE_DIR = path.join(cacheDir, 'zig-global');
  env.ZIG_LOCAL_CACHE_DIR = path.join(cacheDir, 'zig-local');
  return env;
}
