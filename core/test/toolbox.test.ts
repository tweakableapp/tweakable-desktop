// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the bundled-toolbox routing contract (toolbox.ts). Which bundled
// binary + applet prefix a bare command maps to, per OS - pure resolution, no
// child spawned. The confined `run` tool (agent-run.ts) depends on this
// mapping: Linux -> one `toybox` multicall box; Windows -> the uutils family
// (coreutils/findutils multicall) + single-tool grep/sed/bsdtar.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolboxRouteFor, resolveToolboxCommand } from '../src/toolbox.ts';

test('Linux: every applet is one toybox multicall box', () => {
  for (const cmd of ['ls', 'grep', 'sed', 'find', 'tar', 'xargs', 'wc']) {
    const r = toolboxRouteFor('linux', 'x64', cmd);
    assert.ok(r, `${cmd} routes`);
    assert.equal(r.bin, 'toybox');
    assert.equal(r.dir, 'linux-x86_64');
    assert.deepEqual(r.prefixArgs, [cmd], 'toybox is multicall: the applet name is arg 0');
  }
  assert.equal(toolboxRouteFor('linux', 'arm64', 'ls')?.dir, 'linux-arm64');
});

test('Windows: coreutils is the one multicall box; find/xargs/grep/sed/tar are single-tool', () => {
  // the coreutils bulk -> one multicall coreutils.exe (uutils, MIT): applet
  // name is arg 0.
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'ls'), {
    dir: 'win-x64',
    bin: 'coreutils.exe',
    prefixArgs: ['ls'],
  });
  // uutils/findutils builds SEPARATE find.exe + xargs.exe (not a multicall
  // box), so these are single-tool binaries - the binary IS the command, NO
  // applet-name prefix arg.
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'find'), {
    dir: 'win-x64',
    bin: 'find.exe',
    prefixArgs: [],
  });
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'xargs'), {
    dir: 'win-x64',
    bin: 'xargs.exe',
    prefixArgs: [],
  });
  // likewise grep/sed are single-tool uutils binaries...
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'grep'), {
    dir: 'win-x64',
    bin: 'grep.exe',
    prefixArgs: [],
  });
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'sed'), {
    dir: 'win-x64',
    bin: 'sed.exe',
    prefixArgs: [],
  });
  // ...and tar comes from bsdtar (libarchive, BSD-2), not a uutils box
  // (uutils/tar is early).
  assert.deepEqual(toolboxRouteFor('win32', 'x64', 'tar'), {
    dir: 'win-x64',
    bin: 'bsdtar.exe',
    prefixArgs: [],
  });
  assert.equal(toolboxRouteFor('win32', 'arm64', 'ls')?.dir, 'win-arm64');
});

test('a command with no permissive provider does not route on Windows (agent falls back to node)', () => {
  // which/strings/patch/wget have no MIT uutils tool; on Windows they simply do
  // not route.
  for (const cmd of ['which', 'strings', 'patch', 'wget']) {
    assert.equal(toolboxRouteFor('win32', 'x64', cmd), null, `${cmd} has no Windows provider`);
  }
  // but Linux toybox is a catch-all, so the same names route to toybox (toybox
  // is authority).
  assert.equal(toolboxRouteFor('linux', 'x64', 'which')?.bin, 'toybox');
});

test('macOS: same uutils shape as Windows, Mach-O binaries (no .exe), both arches', () => {
  // coreutils is the one multicall box (uutils, MIT): applet name is arg 0.
  assert.deepEqual(toolboxRouteFor('darwin', 'arm64', 'ls'), {
    dir: 'darwin-arm64',
    bin: 'coreutils',
    prefixArgs: ['ls'],
  });
  // find/xargs/grep/sed are single-tool uutils binaries; the binary IS the
  // command (no prefix).
  for (const cmd of ['find', 'xargs', 'grep', 'sed']) {
    assert.deepEqual(
      toolboxRouteFor('darwin', 'arm64', cmd),
      { dir: 'darwin-arm64', bin: cmd, prefixArgs: [] },
      `${cmd} is a single-tool Mach-O binary`,
    );
  }
  // tar -> bsdtar (libarchive, BSD-2), single-tool.
  assert.deepEqual(toolboxRouteFor('darwin', 'arm64', 'tar'), {
    dir: 'darwin-arm64',
    bin: 'bsdtar',
    prefixArgs: [],
  });
  // no-permissive-provider commands don't route on macOS either (like Windows).
  assert.equal(toolboxRouteFor('darwin', 'arm64', 'which'), null);
  // Intel Mac routes to its own arch dir (binaries cross-built on a Mac -
  // build-darwin-toolbox.sh).
  assert.equal(toolboxRouteFor('darwin', 'x64', 'ls')?.dir, 'darwin-x64');
});

test('an unbundled OS/arch has no toolbox', () => {
  assert.equal(toolboxRouteFor('win32', 'ia32', 'ls'), null, 'unbundled arch');
  assert.equal(toolboxRouteFor('linux', 'ppc64', 'ls'), null, 'unbundled arch');
});

test('resolveToolboxCommand reports a helpful error (never throws) when the binary is absent', () => {
  // An empty install dir has no built binary; a bundled OS/arch names the
  // missing binary, an unbundled one says so - either way an error object, not
  // a crash.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-'));
  const r = resolveToolboxCommand(empty, 'ls');
  assert.ok('error' in r, 'no binary present -> error object, not a throw');
  fs.rmSync(empty, { recursive: true, force: true });
});
