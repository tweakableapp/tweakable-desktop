// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the embedded agent terminal (terminal-preview.ts). The pure parts
// (size clamping of renderer-supplied numbers, the child env, where it is
// offered, where node-pty loads from) plus real pty round-trips through
// node-pty (with /bin/sh standing in for the agent CLI) - from the checkout and
// from the exact file set the Linux Kit ships beside the asar - so a broken
// native build or a too-narrow packaging filter is caught here rather than in
// the panel.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import {
  clampSize,
  exitCodeOf,
  nodePtyModuleId,
  startTerminal,
  terminalEnv,
  terminalOffered,
  TERMINAL_CLEAR,
  TERMINAL_MODE_RESET,
  withPathFirst,
  MAX_COLS,
  MIN_ROWS,
} from '../src/terminal-preview.ts';

test('withPathFirst: Windows - a `Path` of any case is kept after the dirs, ONE PATH key left', () => {
  const env = withPathFirst(
    { Path: 'C:\\Windows\\System32;C:\\tools', TERM: 'x' },
    ['C:\\hooks\\bin', 'C:\\node'],
    'win32',
  );
  assert.equal(env.PATH, 'C:\\hooks\\bin;C:\\node;C:\\Windows\\System32;C:\\tools');
  assert.deepEqual(
    Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'),
    ['PATH'],
  );
  assert.equal(env.TERM, 'x');
  // No PATH at all: just the dirs.
  assert.equal(withPathFirst({}, ['C:\\a'], 'win32').PATH, 'C:\\a');
  // Nothing to add: the env is returned untouched.
  assert.deepEqual(withPathFirst({ Path: 'C:\\x' }, [], 'win32'), { Path: 'C:\\x' });
});

test('withPathFirst: elsewhere only `PATH` is the PATH (names are case-sensitive)', () => {
  const env = withPathFirst({ PATH: '/usr/bin:/bin', Path: 'other' }, ['/hooks/bin'], 'linux');
  assert.equal(env.PATH, '/hooks/bin:/usr/bin:/bin');
  assert.equal(env.Path, 'other');
});

test('clampSize bounds renderer-supplied sizes and falls back on junk', () => {
  assert.deepEqual(clampSize(120, 40), { cols: 120, rows: 40 });
  assert.deepEqual(clampSize(80.9, 24.2), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(0, 0), { cols: 10, rows: MIN_ROWS });
  assert.deepEqual(clampSize(1e9, -5), { cols: MAX_COLS, rows: MIN_ROWS });
  assert.deepEqual(clampSize('80', null), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(NaN, Infinity), { cols: 80, rows: 24 });
});

test('exitCodeOf: a signal never reads as a clean exit', () => {
  assert.equal(exitCodeOf(0, 0), 0);
  assert.equal(exitCodeOf(3, undefined), 3);
  assert.equal(exitCodeOf(0, 9), 137);
  assert.equal(exitCodeOf(0, 1), 129);
});

test('terminalEnv drops secrets + ELECTRON_RUN_AS_NODE and sets a capable TERM', () => {
  const env = terminalEnv({
    PATH: '/usr/bin',
    HOME: '/home/u',
    ANTHROPIC_API_KEY: 'sk-ant-x',
    GITHUB_TOKEN: 't',
    ELECTRON_RUN_AS_NODE: '1',
    TERM: 'dumb',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.TERM, 'xterm-256color');
  assert.equal(env.COLORTERM, 'truecolor');
});

test(
  'startTerminal runs a real pty: input reaches the shell, output and exit come back',
  {
    skip: process.platform === 'win32' ? 'unix shell round-trip' : false,
    timeout: 15000,
  },
  async () => {
    let out = '';
    const exited = new Promise<number>((resolve) => {
      const session = startTerminal({
        pty,
        command: { file: '/bin/sh', args: [] },
        cwd: os.tmpdir(),
        cols: 100,
        rows: 30,
        onData: (d) => (out += d),
        onExit: (code) => resolve(code),
      });
      assert.ok(session.pid > 0);
      session.resize(0, 0); // clamped, must not throw
      // $((40+2)) becomes 42 only if the shell ran it (the tty echo shows the
      // raw text).
      session.write('echo marker-pty-$((40+2)) && exit 0\r');
    });
    assert.equal(await exited, 0);
    assert.match(out, /marker-pty-42/);
  },
);

test('terminalOffered: a dev launch wherever node-pty loads; a packaged core only where the agent is caged', () => {
  const yes = () => true;
  const no = () => false;
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    assert.equal(terminalOffered({ packaged: false, platform, supported: yes }), true, platform);
    assert.equal(terminalOffered({ packaged: false, platform, supported: no }), false, platform);
  }
  assert.equal(terminalOffered({ packaged: true, platform: 'linux', supported: yes }), true);
  assert.equal(terminalOffered({ packaged: true, platform: 'linux', supported: no }), false);
  assert.equal(terminalOffered({ packaged: true, platform: 'win32', supported: yes }), true);
  assert.equal(terminalOffered({ packaged: true, platform: 'win32', supported: no }), false);
  // macOS: caged by Seatbelt (claudeMacLaunchCommand).
  assert.equal(terminalOffered({ packaged: true, platform: 'darwin', supported: yes }), true);
  assert.equal(terminalOffered({ packaged: true, platform: 'darwin', supported: no }), false);
  // Any other OS has no cage for it: never in a packaged core.
  assert.equal(terminalOffered({ packaged: true, platform: 'freebsd', supported: yes }), false);
});

test('nodePtyModuleId: the copy beside a packaged core, else the checkout node_modules', () => {
  const res = path.join('/opt', 'core', 'resources');
  const shipped = path.join(res, 'node-pty');
  assert.equal(
    nodePtyModuleId(res, (p) => p === path.join(shipped, 'package.json')),
    shipped,
  );
  // A dev launch: resources is Electron's own (no node-pty there); a test /
  // plain node: none at all.
  assert.equal(
    nodePtyModuleId(res, () => false),
    'node-pty',
  );
  assert.equal(nodePtyModuleId(undefined), 'node-pty');
});

test(
  'the node-pty file set the Linux Kit ships (electron-builder.yml linux.extraResources) loads and runs a pty',
  { skip: process.platform !== 'linux' ? 'the Linux Kit file set' : false },
  async () => {
    const req = createRequire(import.meta.url);
    const src = path.dirname(req.resolve('node-pty/package.json'));
    // The same filter as electron-builder.yml: package.json, LICENSE,
    // lib/**/*.js minus tests, pty.node.
    const yml = fs.readFileSync(
      path.join(import.meta.dirname, '..', 'electron-builder.yml'),
      'utf8',
    );
    for (const entry of [
      'from: node_modules/node-pty',
      "- 'lib/**/*.js'",
      "- '!lib/**/*.test.js'",
      '- build/Release/pty.node',
    ]) {
      assert.ok(yml.includes(entry), `electron-builder.yml ships node-pty with: ${entry}`);
    }
    const res = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-res-'));
    try {
      const dst = path.join(res, 'node-pty');
      const copy = (rel: string) => {
        fs.mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true });
        fs.copyFileSync(path.join(src, rel), path.join(dst, rel));
      };
      copy('package.json');
      copy('LICENSE');
      copy(path.join('build', 'Release', 'pty.node'));
      const walk = (rel: string): void => {
        for (const e of fs.readdirSync(path.join(src, rel), { withFileTypes: true })) {
          const r = path.join(rel, e.name);
          if (e.isDirectory()) walk(r);
          else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) copy(r);
        }
      };
      walk('lib');

      const id = nodePtyModuleId(res);
      assert.equal(id, dst);
      const shippedPty = req(id) as typeof import('node-pty');
      let out = '';
      const code = await new Promise<number>((resolve) => {
        startTerminal({
          pty: shippedPty,
          command: { file: '/bin/sh', args: [] },
          cwd: os.tmpdir(),
          cols: 80,
          rows: 24,
          onData: (d) => (out += d),
          onExit: resolve,
        }).write('echo marker-shipped-$((40+2)) && exit 0\r');
      });
      assert.equal(code, 0);
      assert.match(out, /marker-shipped-42/);
    } finally {
      fs.rmSync(res, { recursive: true, force: true });
    }
  },
);

test('TERMINAL_MODE_RESET turns off every mouse / focus / paste mode a previous program may leave on', () => {
  for (const mode of [1000, 1002, 1003, 1005, 1006, 1015, 1004, 2004, 1049]) {
    assert.ok(TERMINAL_MODE_RESET.includes(`\x1b[?${mode}l`), `resets ?${mode}`);
  }
  const turnedOn = TERMINAL_MODE_RESET.split('\x1b[?')
    .slice(1)
    .filter((seq) => /^\d+h/.test(seq))
    .map((seq) => seq.slice(0, seq.indexOf('h')));
  assert.deepEqual(turnedOn, ['25'], 'turns nothing on but the cursor');
});

test('TERMINAL_CLEAR (after a sign-in run): cursor home, screen + scrollback cleared, nothing else', () => {
  assert.equal(TERMINAL_CLEAR, '\x1b[H\x1b[2J\x1b[3J');
});
