// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The assistant's throwaway app copy, core side (app-repro.ts). The request
// parser, the copy that never follows a planted link (nor waits on a FIFO), the
// copy's cage scope, the fd-3 channel, the screenshot file a terminal agent
// reads, the key parser, and the controller end to end against a FAKE driver (a
// node child speaking the fd-3 protocol): start -> act -> stop, the instance
// and its temp folder removed, the process group killed, the dependency choice
// (approved copy vs caged npm ci), the refusals (not Linux, no netns, a blocked
// paid app, no dev server). The real Electron copy is covered by the end-to-end
// test test/e2e/app-repro.spec.ts.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  copyTreeNoFollow,
  createReproChannel,
  createReproController,
  dataCopyTooBig,
  DATA_COPY_REFUSED,
  placeDataCopy,
  REPRO_MAX_COPY_BYTES,
  manifestDevCommand,
  parseKeyCombo,
  parseReproRequest,
  readSmallFileNoFollow,
  reproCageScope,
  reproPrompt,
  reproUnavailableReason,
  ReproCopyError,
  REPRO_CHROMIUM_SWITCHES,
  REPRO_DRIVER_FLAG,
  reproChromiumSwitches,
  reproWinProfile,
  REPRO_SKIP_DIRS,
  saveReproShot,
  sameFileBytes,
  trackedFilter,
  winReproCage,
  PAGE_SETTLE_CAP_MS,
  PAGE_SETTLE_QUIET_MS,
  waitPageSettled,
  type PageSample,
  type ReproDeps,
  type ReproRequest,
} from '../src/app-repro.ts';
import {
  ensureWinCoreGrant,
  startPipeBridgeForProfile,
  winGrantScope,
  winGuiCageUsable,
  type PipeBridge,
} from '../src/sandbox.ts';
import { CAGED_REALPATH_FLAGS, nodeInvocation, resolveNodeRuntime } from '../src/node-runtime.ts';
import type { ContainmentScope } from '../src/containment.ts';
import { claudeCodeSystemPrompt } from '../src/claude-code.ts';
import { SYMLINK_TEST } from './helpers.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'repro-test-'));
const CORE_DIR = path.resolve(import.meta.dirname, '..');

test('parseReproRequest validates the action and coerces the CLI strings', () => {
  assert.deepEqual(parseReproRequest({ action: 'click', text: 'Save' }), {
    action: 'click',
    text: 'Save',
  });
  assert.deepEqual(parseReproRequest({ action: 'click', x: '12', y: '40', count: '2' }), {
    action: 'click',
    x: 12,
    y: 40,
    count: 2,
  });
  assert.deepEqual(parseReproRequest({ action: 'wait', text: 'Saved', gone: 'true' }), {
    action: 'wait',
    text: 'Saved',
    gone: true,
  });
  assert.deepEqual(parseReproRequest({ action: 'start', data: 'empty' }), {
    action: 'start',
    data: 'empty',
  });
  for (const bad of [
    null,
    'click',
    { action: 'rm' },
    { action: 'click' },
    { action: 'click', x: 3 },
    { action: 'click', x: 'abc', y: 1 },
    { action: 'type' },
    { action: 'press' },
    { action: 'eval' },
    { action: 'wait' },
    { action: 'navigate' },
    { action: 'resize', width: 100 },
    { action: 'dialogs' },
    { action: 'start', data: 'all' },
    { action: 'click', text: 'x', button: 'side' },
    { action: 'eval', expression: 'x'.repeat(5000) },
  ]) {
    assert.ok('error' in parseReproRequest(bad), JSON.stringify(bad));
  }
});

test(
  'copyTreeNoFollow copies files + links verbatim, never follows a link, skips FIFOs and skip dirs',
  SYMLINK_TEST,
  async () => {
    const root = tmp();
    const src = path.join(root, 'src');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(src, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(src, 'node_modules', 'x'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
    fs.writeFileSync(path.join(src, 'lib', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(src, 'node_modules', 'x', 'index.js'), 'dep');
    fs.writeFileSync(path.join(src, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.symlinkSync(outside, path.join(src, 'linkdir'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(src, 'linkfile'));
    const fifo = path.join(src, 'pipe');
    // Windows has no FIFO (Git for Windows' mkfifo writes a pipe.lnk shortcut).
    const mk = process.platform === 'win32' ? { status: null } : spawnSync('mkfifo', [fifo]);
    const dest = path.join(root, 'dest');
    fs.mkdirSync(dest);
    const stats = await copyTreeNoFollow(src, dest, { skipDirs: REPRO_SKIP_DIRS });
    assert.equal(fs.readFileSync(path.join(dest, 'lib', 'a.js'), 'utf8'), 'export const a = 1;\n');
    // (Windows keeps no POSIX mode bits.)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dest, 'run.sh')).mode & 0o777, 0o755);
    }
    // Links are links (the copy's cage decides what they reach), never the
    // content behind them.
    assert.ok(fs.lstatSync(path.join(dest, 'linkdir')).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(dest, 'linkfile')).isSymbolicLink());
    assert.equal(fs.readlinkSync(path.join(dest, 'linkfile')), path.join(outside, 'secret.txt'));
    assert.equal(fs.existsSync(path.join(dest, 'node_modules')), false);
    if (mk.status === 0) assert.equal(fs.existsSync(path.join(dest, 'pipe')), false);
    assert.equal(stats.files, 2);
    // Nothing in the copy holds the secret's bytes.
    const walk = (d: string): string[] =>
      fs.readdirSync(d).flatMap((n) => {
        const p = path.join(d, n);
        const st = fs.lstatSync(p);
        return st.isDirectory() ? walk(p) : st.isFile() ? [fs.readFileSync(p, 'utf8')] : [];
      });
    assert.ok(!walk(dest).some((t) => t.includes('SECRET')));
    fs.rmSync(root, { recursive: true, force: true });
  },
);

test('copyTreeNoFollow refuses a tree over its caps; trackedFilter keeps the tracked files only', async () => {
  const root = tmp();
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a', 'b', 'c.txt'), 'c');
  fs.writeFileSync(path.join(src, 'a', 'd.txt'), 'd');
  fs.writeFileSync(path.join(src, 'data.db'), 'db');
  fs.mkdirSync(path.join(root, 'd1'));
  await assert.rejects(
    () => copyTreeNoFollow(src, path.join(root, 'd1'), { maxFiles: 2 }),
    ReproCopyError,
  );
  fs.mkdirSync(path.join(root, 'd2'));
  await assert.rejects(
    () => copyTreeNoFollow(src, path.join(root, 'd2'), { maxBytes: 2 }),
    ReproCopyError,
  );
  fs.mkdirSync(path.join(root, 'd3'));
  await copyTreeNoFollow(src, path.join(root, 'd3'), {
    include: trackedFilter(new Set(['a/b/c.txt'])),
  });
  assert.ok(fs.existsSync(path.join(root, 'd3', 'a', 'b', 'c.txt')));
  assert.equal(fs.existsSync(path.join(root, 'd3', 'a', 'd.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'd3', 'data.db')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('copyTreeNoFollow never blocks the process: the event loop runs while it copies', async () => {
  // The core copies an app's whole node_modules with it in its main process;
  // a synchronous copy froze its windows ("Not Responding" on Windows).
  const root = tmp();
  const src = path.join(root, 'src');
  for (let d = 0; d < 10; d++) {
    fs.mkdirSync(path.join(src, `pkg${d}`), { recursive: true });
    for (let f = 0; f < 30; f++) {
      fs.writeFileSync(path.join(src, `pkg${d}`, `f${f}.js`), `module.exports = ${f};\n`);
    }
  }
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);
  let done = false;
  const copy = copyTreeNoFollow(src, path.join(root, 'dest')).finally(() => (done = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(done, false, 'the copy is still running after one turn of the event loop');
  const stats = await copy;
  clearInterval(timer);
  assert.equal(stats.files, 300);
  assert.ok(ticks > 0, 'timers fired during the copy');
  assert.equal(
    fs.readFileSync(path.join(root, 'dest', 'pkg9', 'f29.js'), 'utf8'),
    'module.exports = 29;\n',
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('the app copy never copies or removes synchronously in the core (source guard)', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'app-repro.ts'), 'utf8');
  // The one synchronous removal is the core's exit (dispose).
  assert.equal(src.match(/Atomics\.wait/g)?.length, 1);
  assert.match(src, /dispose\(\) \{[^}]*removeInstanceNow\(s\.instance\)/);
  const calls = src.match(/[^\n]*\bcopyTreeNoFollow\(/g) ?? [];
  assert.ok(calls.length >= 2);
  for (const c of calls) assert.match(c, /await copyTreeNoFollow\(/, c);
  assert.match(src, /removeLeftovers = async/);
  assert.match(src, /const removeDir = async/);
});

test('reproCageScope: system + core readable, only the instance + its temp + /dev/null writable', () => {
  const s = reproCageScope({
    installDir: '/opt/core',
    instanceDir: '/store/repro/r-1',
    tmpDir: '/tmp/twk-repro-1',
    hosts: ['registry.npmjs.org'],
    isRealDir: (p) => p === '/lib64',
  });
  assert.equal(s.unconfined, false);
  assert.deepEqual(s.write, ['/store/repro/r-1', '/tmp/twk-repro-1', '/dev/null']);
  for (const p of ['/usr', '/etc', '/proc', '/opt/core', '/store/repro/r-1', '/lib64']) {
    assert.ok(s.read.includes(p), p);
  }
  assert.ok(!s.read.includes('/lib'));
  assert.deepEqual(s.grants, []);
  assert.deepEqual(s.hosts, ['registry.npmjs.org']);
  assert.equal(s.winProfile, undefined);
  // The binary the copy runs, when it sits outside the install (a packaged
  // core's exe folder).
  const packaged = reproCageScope({
    installDir: '/opt/core/resources',
    electronDir: '/opt/core',
    instanceDir: '/store/repro/r-1',
    tmpDir: '/tmp/twk-repro-1',
    hosts: [],
    isRealDir: () => false,
  });
  assert.ok(packaged.read.includes('/opt/core') && packaged.read.includes('/opt/core/resources'));
  const dev = reproCageScope({
    installDir: '/opt/core',
    electronDir: '/opt/core/node_modules/electron/dist',
    instanceDir: '/store/repro/r-1',
    tmpDir: '/tmp/twk-repro-1',
    hosts: [],
    isRealDir: () => false,
  });
  assert.ok(
    !dev.read.includes('/opt/core/node_modules/electron/dist'),
    'inside the install already',
  );
});

test('reproCageScope (Windows): its OWN AppContainer, the core readable, only the instance + its temp writable', () => {
  const root = path.resolve('/store/app/repro');
  const s = reproCageScope({
    platform: 'win32',
    installDir: path.resolve('/core/resources'),
    electronDir: path.resolve('/core'),
    instanceDir: path.join(root, 'r-1'),
    tmpDir: path.resolve('/tmp/twk-repro-1'),
    hosts: ['registry.npmjs.org'],
    isRealDir: () => true,
  });
  assert.deepEqual(s.read, [path.resolve('/core/resources'), path.resolve('/core')]);
  assert.deepEqual(s.write, [path.join(root, 'r-1'), path.resolve('/tmp/twk-repro-1')]);
  // Never the app's container SID (it carries the work tree's grants): one per
  // app, stable.
  assert.equal(s.winProfile, reproWinProfile(root));
  assert.match(String(s.winProfile), /^Tweakable.Repro.[0-9a-f]{16}$/);
  assert.notEqual(reproWinProfile(root), reproWinProfile(path.resolve('/store/other/repro')));
  assert.ok(String(s.winProfile).length <= 64);
});

test('the Chromium switches keep the copy headless and off the machine-wide /dev/shm', () => {
  assert.ok(REPRO_CHROMIUM_SWITCHES.includes('--ozone-platform=headless'));
  assert.ok(REPRO_CHROMIUM_SWITCHES.includes('--disable-dev-shm-usage'));
  assert.ok(REPRO_CHROMIUM_SWITCHES.some((s) => s.startsWith('--ozone-override-screen-size=')));
  assert.equal(reproChromiumSwitches('linux'), REPRO_CHROMIUM_SWITCHES);
  // Windows and macOS have no Ozone: an --ozone-* switch there is unknown
  // (offscreen windows need no display on Windows; on macOS the WindowServer
  // the cage admits does the work).
  for (const platform of ['win32', 'darwin'] as const) {
    const native = reproChromiumSwitches(platform);
    assert.ok(native.includes('--disable-gpu') && native.includes('--no-sandbox'));
    assert.ok(!native.some((s) => s.startsWith('--ozone') || s === '--disable-dev-shm-usage'));
  }
});

test('parseKeyCombo maps names, letters and modifiers to the Input domain fields', () => {
  assert.deepEqual(parseKeyCombo('Enter'), {
    key: 'Enter',
    code: 'Enter',
    vk: 13,
    text: '\r',
    modifiers: 0,
  });
  assert.deepEqual(parseKeyCombo('Ctrl+A'), {
    key: 'a',
    code: 'KeyA',
    vk: 65,
    text: 'a',
    modifiers: 2,
  });
  assert.deepEqual(parseKeyCombo('Shift+Tab'), { key: 'Tab', code: 'Tab', vk: 9, modifiers: 8 });
  assert.deepEqual(parseKeyCombo('F5'), { key: 'F5', code: 'F5', vk: 116, modifiers: 0 });
  assert.equal((parseKeyCombo('Ctrl++') as { key?: string }).key, '+');
  assert.ok('error' in parseKeyCombo('Hyper+X'));
  assert.ok('error' in parseKeyCombo('Banana'));
});

/**
 * A fake clock for waitPageSettled: `sleep` advances it, the samples are played
 * back in order (the last one repeats).
 */
function settleClock(samples: (PageSample | null | Error)[]) {
  let t = 0;
  let i = 0;
  return {
    sample: async () => {
      const s = samples[Math.min(i++, samples.length - 1)];
      if (s instanceof Error) throw s;
      return s;
    },
    opts: { now: () => t, sleep: async (ms: number) => void (t += ms), pollMs: 100 },
  };
}

test('waitPageSettled: ready once loaded and fetching nothing new for the quiet time', async () => {
  // Loading, then modules arriving (a Vite dev page hydrating after its load),
  // then quiet.
  const c = settleClock([
    { loading: true, resources: 0 },
    { loading: true, resources: 0 },
    { loading: false, resources: 3 },
    { loading: false, resources: 40 },
    { loading: false, resources: 99 },
    { loading: false, resources: 99 },
  ]);
  const r = await waitPageSettled(c.sample, c.opts);
  assert.equal(r.settled, true);
  // Quiet from the first 99 (t=400) for PAGE_SETTLE_QUIET_MS: never before the
  // modules are in.
  assert.equal(r.ms, 400 + PAGE_SETTLE_QUIET_MS);
});

test('waitPageSettled: no page to read, or a failing read, is not quiet; a page that never goes quiet hits the cap', async () => {
  const gaps = settleClock([
    { loading: false, resources: 5 },
    null,
    new Error('mid-navigation'),
    { loading: false, resources: 5 },
  ]);
  const r = await waitPageSettled(gaps.sample, gaps.opts);
  // The gap restarted the quiet time: quiet from t=300, not from t=0.
  assert.deepEqual(r, { settled: true, ms: 300 + PAGE_SETTLE_QUIET_MS });

  let n = 0;
  const busy = settleClock([]);
  const polling = await waitPageSettled(
    async () => ({ loading: false, resources: n++ }),
    busy.opts,
  );
  assert.deepEqual(polling, { settled: false, ms: PAGE_SETTLE_CAP_MS });
});

test('the channel matches replies by id, passes events on, and times out', async () => {
  const [a, b] = await socketPair();
  const events: string[] = [];
  const ch = createReproChannel(a, (e) => events.push(e.event));
  b.setEncoding('utf8');
  b.on('data', (chunk: string) => {
    for (const line of chunk.split('\n').filter(Boolean)) {
      const m = JSON.parse(line) as { id: number; cmd: string };
      if (m.cmd === 'silent') continue;
      b.write(JSON.stringify({ event: 'log', line: 'x' }) + '\n');
      b.write(JSON.stringify({ id: m.id, ok: true, text: `did ${m.cmd}` }) + '\n');
    }
  });
  assert.deepEqual(await ch.send({ cmd: 'status' }, 2000), { id: 1, ok: true, text: 'did status' });
  const silent = await ch.send({ cmd: 'silent' }, 100);
  assert.equal(silent.ok, false);
  assert.match(String(silent.error), /no answer/);
  assert.deepEqual(events, ['log']);
  ch.close();
  b.destroy();
});

test(
  'saveReproShot writes in the scratch, keeps the last ones, replaces a planted link',
  SYMLINK_TEST,
  () => {
    const dir = tmp();
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep me');
    // A link planted where the next shot goes: replaced, the file behind it
    // untouched.
    fs.symlinkSync(outside, path.join(dir, 'repro-shot-1.png'));
    fs.unlinkSync(path.join(dir, 'repro-shot-1.png'));
    fs.symlinkSync(outside, path.join(dir, 'repro-shot-3.png'));
    const files: string[] = [];
    for (let i = 0; i < 8; i++) files.push(saveReproShot(dir, Buffer.from(`png${i}`), 3));
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me');
    const shots = fs.readdirSync(dir).filter((n) => n.startsWith('repro-shot-'));
    assert.equal(shots.length, 3);
    assert.deepEqual(fs.readFileSync(files[7]), Buffer.from('png7'));
    assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.tmp')));
    fs.rmSync(dir, { recursive: true, force: true });
  },
);

test('reproUnavailableReason + reproPrompt: Linux with a netns, Windows with the helper + its shim, macOS with sandbox-exec', () => {
  assert.match(String(reproUnavailableReason('freebsd', true)), /not available on this system/);
  assert.match(String(reproUnavailableReason('linux', false)), /network namespace/);
  assert.match(String(reproUnavailableReason('win32', false)), /cage-pipe-shim/);
  assert.match(String(reproUnavailableReason('darwin', false)), /sandbox-exec/);
  assert.equal(reproUnavailableReason('linux', true), null);
  assert.equal(reproUnavailableReason('win32', true), null);
  assert.equal(reproUnavailableReason('darwin', true), null);
  assert.equal(reproPrompt(false), '');
  assert.match(reproPrompt(true), /tweakable-repro start/);
  assert.match(reproPrompt(true), /never touches the user's own app/);
});

test('the agents are told about the copy: the terminal prompt block + both instruction files', () => {
  const block = reproPrompt(true);
  const prompt = claudeCodeSystemPrompt({
    builtIn: 'B',
    applyMode: 'M',
    audience: 'A',
    shared: '',
    appLog: 'LOGBLOCK',
    repro: block,
    appInstructions: 'APP',
  });
  assert.ok(prompt.indexOf(block) > prompt.indexOf('LOGBLOCK'));
  assert.ok(prompt.indexOf(block) < prompt.indexOf('APP'));
  const assets = path.join(import.meta.dirname, '..', 'assets');
  const builtIn = fs.readFileSync(path.join(assets, 'built-in-agents.md'), 'utf8');
  const cli = fs.readFileSync(path.join(assets, 'agent-cli-instructions.md'), 'utf8');
  // Step 2 says what the block + the tool say: reproduce when the code and the
  // log do not show the cause, and ALWAYS check a fix in a copy.
  for (const text of [builtIn, cli]) {
    assert.match(
      text,
      /\*\*Reproduce it yourself\*\* when the code and the log do not show you the cause/,
    );
    assert.match(text, /\*\*Always check a fix this way\*\*, even when the code showed the cause/);
    // The copy's limits (no local service, no keyring) are named, and a limit
    // is never a repro/check.
    assert.match(text, /\*\*Say when the copy cannot show it:\*\*/);
    assert.match(text, /no service on the user's computer or\s+local network/);
    assert.match(text, /never call it reproduced or checked/);
  }
  assert.match(builtIn, /When you have the `app_repro` tool/);
  assert.match(cli, /When "Reproducing a bug yourself" is in your instructions/);
  assert.match(cli, /`tweakable-repro`/);
  assert.match(block, /bug you cannot see from the code and the log, and to check a fix/);
  assert.match(block, /^# Reproducing a bug yourself/);
  assert.match(block, /NO service on the user's computer or local network \(a local database/);
  assert.match(block, /that is the copy's limit, NOT the bug/);
  assert.match(block, /never call it reproduced or checked/);
});

test(
  'the work tree files the core reads itself: no link followed, no FIFO waited on',
  SYMLINK_TEST,
  () => {
    const dir = tmp();
    const outside = path.join(dir, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({ dev: { command: 'vite dev' } }));
    const app = path.join(dir, 'app');
    fs.mkdirSync(app);
    fs.symlinkSync(outside, path.join(app, 'tweakable.json'));
    assert.equal(manifestDevCommand(app), null);
    assert.equal(readSmallFileNoFollow(path.join(app, 'tweakable.json')), null);
    fs.unlinkSync(path.join(app, 'tweakable.json'));
    // Windows has no FIFO (Git for Windows' mkfifo writes a .lnk shortcut).
    const fifoOk =
      process.platform !== 'win32' &&
      spawnSync('mkfifo', [path.join(app, 'tweakable.json')]).status === 0;
    if (fifoOk) {
      // Would block forever with a plain readFileSync.
      assert.equal(manifestDevCommand(app), null);
      fs.writeFileSync(path.join(dir, 'lock'), '{}');
      spawnSync('mkfifo', [path.join(app, 'package-lock.json')]);
      assert.equal(
        sameFileBytes(path.join(dir, 'lock'), path.join(app, 'package-lock.json')),
        false,
      );
    }
    assert.equal(readSmallFileNoFollow(outside, 4), null, 'over the size cap');
    fs.rmSync(dir, { recursive: true, force: true });
  },
);

test('manifestDevCommand reads dev.command', () => {
  const dir = tmp();
  assert.equal(manifestDevCommand(dir), null);
  fs.writeFileSync(
    path.join(dir, 'tweakable.json'),
    JSON.stringify({ dev: { command: 'vite dev' } }),
  );
  assert.equal(manifestDevCommand(dir), 'vite dev');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- The controller against a fake driver -----------------------------------

const FAKE_DRIVER = `
const net = require('node:net');
const s = new net.Socket({ fd: 3, readable: true, writable: true });
console.log('[app] window shown');
const send = (m) => s.write(JSON.stringify(m) + '\\n');
send({ event: 'log', line: '[page warning] hello from the page' });
let buf = '';
s.setEncoding('utf8');
s.on('data', (c) => {
  buf += c;
  for (let nl = buf.indexOf('\\n'); nl >= 0; nl = buf.indexOf('\\n')) {
    const cmd = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (cmd.cmd === 'quit') { send({ id: cmd.id, ok: true, text: 'quitting' }); setTimeout(() => process.exit(0), 20); continue; }
    if (cmd.cmd === 'screenshot') { send({ id: cmd.id, ok: true, text: 'a shot', png: Buffer.from('PNGDATA').toString('base64') }); continue; }
    if (cmd.cmd === 'crash') { process.exit(3); }
    if (cmd.cmd === 'probe') { probe(cmd); continue; }
    // A "<driver>.loading" file beside it = a page that never goes quiet.
    if (cmd.cmd === 'settle') { const settled = !require('node:fs').existsSync(__filename + '.loading'); send({ id: cmd.id, ok: true, text: 'settle', settled }); continue; }
    send({ id: cmd.id, ok: true, text: 'did ' + cmd.cmd + ' ' + JSON.stringify(cmd) });
  }
});
s.on('close', () => process.exit(0));
// What the copy can reach from where it runs (the Windows real-cage test): a file outside its cage,
// the broker through its proxy env, the drive root.
function probe(cmd) {
  const fs = require('node:fs');
  const out = { pid: process.pid };
  try { fs.readFileSync(cmd.secret, 'utf8'); out.secret = 'READ'; } catch (e) { out.secret = e.code; }
  try { out.root = fs.readdirSync(cmd.root).length; } catch (e) { out.root = e.code; }
  const u = new URL(process.env.HTTPS_PROXY || 'http://127.0.0.1:9');
  const c = net.connect(Number(u.port), '127.0.0.1');
  let got = '';
  c.on('connect', () => c.write('hello'));
  c.on('data', (b) => { got += b; c.end(); });
  c.on('error', (e) => { got = 'ERR ' + e.code; });
  c.on('close', () => { out.broker = got; send({ id: cmd.id, ok: true, text: JSON.stringify(out) }); });
}
`;

const WIN = process.platform === 'win32';
/**
 * The copy's temp folder variable on this platform.
 */
const TMP_VAR = WIN ? 'TEMP' : 'TMPDIR';

function fixture(opts: { sameLock?: boolean; devCommand?: boolean } = {}) {
  const root = tmp();
  const work = path.join(root, 'work');
  const dist = path.join(root, 'dist');
  const store = path.join(root, 'store');
  const tmpRoot = path.join(root, 'tmp');
  // The app's data: in the copy's store, never in the work tree
  // (app-data-dir.ts).
  const data = path.join(store, 'data');
  for (const d of [work, dist, store, data, tmpRoot, path.join(dist, 'node_modules', 'dep')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(work, 'tweakable.json'),
    JSON.stringify(opts.devCommand === false ? {} : { dev: { command: 'vite dev' } }),
  );
  fs.writeFileSync(path.join(work, 'package-lock.json'), '{"v":1}');
  fs.writeFileSync(path.join(data, 'data.db'), 'DATA');
  fs.writeFileSync(path.join(data, 'app-prefs.json'), '{"theme":"dark"}');
  fs.writeFileSync(path.join(data, 'window-state.json'), '{"width":900}');
  fs.writeFileSync(path.join(work, 'main.js'), 'code');
  fs.writeFileSync(
    path.join(dist, 'package-lock.json'),
    opts.sameLock === false ? '{"v":2}' : '{"v":1}',
  );
  fs.writeFileSync(path.join(dist, 'node_modules', 'dep', 'index.js'), 'dep');
  const driver = path.join(root, 'fake-driver.cjs');
  fs.writeFileSync(driver, FAKE_DRIVER);
  return { root, work, dist, store, data, tmpRoot, driver };
}

function controllerFor(
  f: ReturnType<typeof fixture>,
  over: Partial<ReproDeps> = {},
): {
  deps: ReproDeps;
  spawned: { file: string; args: string[]; opts: SpawnOptions; child: ChildProcess }[];
  installs: string[];
  confined: ContainmentScope[];
  readers: ContainmentScope[];
  asks: { count: number };
} {
  const spawned: { file: string; args: string[]; opts: SpawnOptions; child: ChildProcess }[] = [];
  const installs: string[] = [];
  const confined: ContainmentScope[] = [];
  const readers: ContainmentScope[] = [];
  const asks = { count: 0 };
  const deps: ReproDeps = {
    // The host's own: the controller's fd 3 + kill differ per platform (WIN
    // below).
    platform: WIN ? 'win32' : 'linux',
    installDir: '/opt/core',
    workTree: () => f.work,
    distDir: () => f.dist,
    storeDir: () => f.store,
    dataDir: () => f.data,
    // The unit stand-in for SQLite's backup.
    snapshotDb: async (src, dest) => fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL),
    // The user says no unless a test says otherwise.
    allowDataCopy: async () => {
      asks.count++;
      return false;
    },
    tmpRoot: () => f.tmpRoot,
    sourceFiles: async () => new Set(['tweakable.json', 'package-lock.json', 'main.js']),
    scope: () => ({
      level: 'confined',
      unconfined: false,
      read: [],
      write: [],
      hosts: ['registry.npmjs.org'],
      grants: [],
    }),
    cageUsable: () => true,
    broker: () => ({
      port: 4242,
      unixPath: '/run/egress.sock',
      proxyEnv: { HTTPS_PROXY: 'http://x@127.0.0.1:4242' },
    }),
    electron: () => ({ file: '/opt/core/tweakable', preArgs: [] }),
    node: () => ({
      file: '/opt/core/node',
      args: ['--x'],
      env: { OPENSSL_CONF: '/dev/null' },
      childEnv: () => ({}),
    }),
    nodeProxyOptions: () => '--require /opt/core/native/node-proxy-preload.cjs',
    cage: async (scope, command, args, broker) => {
      confined.push(scope);
      return {
        file: '/opt/core/sandbox-helper',
        args: ['--', command, ...args],
        proxyEnv: broker.proxyEnv,
      };
    },
    // The work-tree reader, uncaged here (its cage:
    // test/repro-tree-copy.test.ts).
    treeReader: async (scope) => {
      readers.push(scope);
      return {
        file: process.execPath,
        args: [
          '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
          '--import',
          pathToFileURL(path.join(CORE_DIR, 'test', 'hooks', 'register.mjs')).href,
          path.join(CORE_DIR, 'src', 'repro-tree-reader.ts'),
        ],
        env: { ...process.env } as Record<string, string>,
      };
    },
    installDeps: async (appDir) => {
      installs.push(appDir);
      return null;
    },
    licenseBlocked: () => null,
    coreVersion: '1.0.215',
    defaultLang: () => 'en',
    isRealDir: () => false,
    spawn: (file, args, opts) => {
      const child = spawn(process.execPath, [f.driver], { ...opts, env: { ...opts.env } });
      spawned.push({ file, args, opts, child });
      return child;
    },
    ...over,
  };
  return { deps, spawned, installs, confined, readers, asks };
}

test('controller: start copies the work tree + approved deps, runs caged, acts, stops and cleans up', async () => {
  const f = fixture();
  const { deps, spawned, installs, confined, readers, asks } = controllerFor(f);
  const c = createReproController(deps);
  assert.equal(c.unavailable(), null);
  const none = await c.handle({ action: 'click', text: 'x' });
  assert.equal(none.ok, false);
  assert.match(none.text, /No app copy is running/);

  const started = await c.handle({ action: 'start' });
  assert.equal(started.ok, true, started.text);
  assert.match(started.text, /Started a throwaway copy/);
  assert.match(started.text, /inside the sandbox/);
  assert.doesNotMatch(started.text, /still loading/); // its page settled
  assert.equal(c.running, true);
  assert.equal(installs.length, 0); // same lockfile: the approved node_modules were copied
  const s = spawned[0];
  assert.equal(s.file, '/opt/core/sandbox-helper');
  assert.ok(s.args.includes(REPRO_DRIVER_FLAG));
  const env = s.opts.env as Record<string, string>;
  const copy = env.TWEAKABLE_APP_DIR;
  assert.ok(copy.startsWith(path.join(f.store, 'repro', 'r-')));
  assert.ok(s.args.includes(`--run-app-dist=${copy}`));
  // No data by default (a first launch), and the user is not asked anything.
  assert.match(started.text, /no data \(like a first launch\)/);
  assert.equal(fs.existsSync(path.join(copy, 'data.db')), false);
  assert.equal(fs.existsSync(path.join(copy, 'app-prefs.json')), false);
  assert.equal(asks.count, 0);
  assert.equal(fs.readFileSync(path.join(copy, 'node_modules', 'dep', 'index.js'), 'utf8'), 'dep');
  assert.equal(env.TWEAKABLE_RUNTIME, 'dev');
  assert.ok(env[TMP_VAR].startsWith(path.join(f.tmpRoot, 'twk-repro-')));
  assert.equal(env.HTTPS_PROXY, 'http://x@127.0.0.1:4242');
  assert.match(JSON.parse(env.TWEAKABLE_NODE_ENV).NODE_OPTIONS, /node-proxy-preload/);
  // The user's env never reaches the copy (Windows: only System32 on its PATH).
  if (WIN) assert.equal(env.PATH, path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'));
  else assert.equal(env.PATH, undefined);
  // Its cage: the instance + its temp writable, never the work tree.
  assert.ok(confined[0].write.some((p) => copy.startsWith(p)));
  assert.ok(confined[0].write.includes(env[TMP_VAR]));
  assert.ok(!confined[0].read.includes(f.work));
  assert.ok(!confined[0].write.includes(f.work));
  // The work tree was read through the reader, given the AGENT's scope (its
  // cage).
  assert.equal(readers.length, 1);
  assert.deepEqual(readers[0], deps.scope());

  const clicked = await c.handle({ action: 'click', text: 'Save' });
  assert.equal(clicked.ok, true);
  assert.match(clicked.text, /did click/);
  assert.match(clicked.text, /"text":"Save"/);
  // What the copy answers is outside text (outside-text.ts): it quotes the
  // page, and the whole answer is one block.
  assert.match(
    clicked.text,
    /^<outside-text-([0-9a-f]{12}) from="the app copy">\n[^]*\n<\/outside-text-\1>$/,
  );
  assert.match(started.text, /\n\n<outside-text-[0-9a-f]{12} from="the app copy">\n/);
  // A copy with no data holds nothing for the guard (outside-guard.ts): only
  // what the agent itself put in.
  assert.equal(c.holdsData, false);
  assert.ok(!started.text.includes('guard='));
  const shot = await c.handle({ action: 'screenshot' });
  assert.equal(shot.png?.toString(), 'PNGDATA');
  const logs = await c.handle({ action: 'logs' });
  assert.match(logs.text, /hello from the page/);
  assert.match(logs.text, /copied the app/);
  assert.ok(!`${clicked.text}${shot.text}${logs.text}`.includes('guard='));
  // And so is what it printed.
  assert.match(
    logs.text,
    /^The app copy's recent output \(oldest first\):\n<outside-text-([0-9a-f]{12}) from="the app copy's output">\n[^]*\n<\/outside-text-\1>$/,
  );

  const instance = path.dirname(copy);
  const tmpDir = env[TMP_VAR];
  const stopped = await c.handle({ action: 'stop' });
  assert.equal(stopped.ok, true);
  assert.equal(c.running, false);
  assert.equal(fs.existsSync(instance), false);
  assert.equal(fs.existsSync(tmpDir), false);
  // The user's own data is as it was.
  assert.equal(fs.readFileSync(path.join(f.data, 'data.db'), 'utf8'), 'DATA');
  fs.rmSync(f.root, { recursive: true, force: true });
});

// The agent has no access to the app's data (app-data-dir.ts): a copy of it in
// the throwaway copy is the USER's to give, asked at every start.
test('controller: data "copy" asks the user; a yes puts a copy of the data in the instance', async () => {
  const f = fixture();
  // An entry of that name in the work tree (the agent made it): never the data.
  fs.writeFileSync(path.join(f.work, 'data.db'), 'PLANTED');
  const asked = { count: 0 };
  const { deps, spawned } = controllerFor(f, {
    allowDataCopy: async () => {
      asked.count++;
      return true;
    },
  });
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(started.ok, true, started.text);
  assert.equal(asked.count, 1);
  assert.match(started.text, /with a copy of its data/);
  const copy = (spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR;
  assert.equal(fs.readFileSync(path.join(copy, 'data.db'), 'utf8'), 'DATA');
  assert.equal(fs.readFileSync(path.join(copy, 'app-prefs.json'), 'utf8'), '{"theme":"dark"}');
  // The window geometry is per window: not part of a copy of the data.
  assert.equal(fs.existsSync(path.join(copy, 'window-state.json')), false);
  const logs = await c.handle({ action: 'logs' });
  assert.match(
    logs.text,
    /a copy of the app's data, allowed by the user: data\.db, app-prefs\.json/,
  );
  // The outside-text guard (outside-guard.ts): everything a copy run on the
  // user's data answers or printed says the agent now holds their data, with
  // whatever a stranger wrote in it - a screenshot too, which has no text of
  // its own - and the core knows the data is out while it runs.
  const marked = /<outside-text-[0-9a-f]{12} from="the app copy[^"]*" guard="text data">\n/;
  assert.equal(c.holdsData, true);
  assert.match(started.text, marked);
  assert.match(logs.text, marked);
  assert.match((await c.handle({ action: 'click', text: 'Save' })).text, marked);
  const shot = await c.handle({ action: 'screenshot' });
  assert.ok(shot.png);
  assert.match(shot.text, marked);
  await c.stop();
  assert.equal(c.holdsData, false);
  // The user's data: read, never changed.
  assert.equal(fs.readFileSync(path.join(f.data, 'data.db'), 'utf8'), 'DATA');
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: data "copy" the user says no to starts nothing, and the running copy stays', async () => {
  const f = fixture();
  const { deps, spawned, asks } = controllerFor(f);
  const c = createReproController(deps);
  const first = await c.handle({ action: 'start' });
  assert.equal(first.ok, true, first.text);
  const refused = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(refused.ok, false);
  assert.equal(refused.text, DATA_COPY_REFUSED);
  assert.equal(asks.count, 1);
  assert.equal(spawned.length, 1); // no second copy was started
  assert.equal(c.running, true); // the one that ran keeps running
  // Only that one instance exists: nothing of the data was copied anywhere.
  const instances = fs.readdirSync(path.join(f.store, 'repro')).filter((n) => !n.includes('.'));
  assert.equal(instances.length, 1);
  assert.equal(fs.existsSync(path.join(f.store, 'repro', instances[0], 'app', 'data.db')), false);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: at the Unconfined level a copy of the data is not asked for (nothing is kept from the agent)', async () => {
  const f = fixture();
  const { deps, spawned, asks } = controllerFor(f, {
    scope: () => ({
      level: 'unconfined',
      unconfined: true,
      read: [],
      write: [],
      hosts: ['*'],
      grants: [],
    }),
    broker: () => null,
  });
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(started.ok, true, started.text);
  assert.equal(asks.count, 0);
  const copy = (spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR;
  assert.equal(fs.readFileSync(path.join(copy, 'data.db'), 'utf8'), 'DATA');
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: data still in the work tree (an adoption that failed) comes with its copy, as before', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.work, 'data.db'), 'IN THE WORK TREE');
  const { deps, spawned, asks } = controllerFor(f, { dataDir: () => null });
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(started.ok, true, started.text);
  assert.equal(asks.count, 0); // the agent reads that folder already
  const copy = (spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR;
  assert.equal(fs.readFileSync(path.join(copy, 'data.db'), 'utf8'), 'IN THE WORK TREE');
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: a failed copy of the data starts nothing and leaves no instance', async () => {
  const f = fixture();
  const { deps, spawned } = controllerFor(f, {
    allowDataCopy: async () => true,
    snapshotDb: async () => {
      throw new Error('database is locked');
    },
  });
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(started.ok, false);
  assert.match(started.text, /Could not copy the app's data: database is locked/);
  assert.equal(spawned.length, 0);
  const left = fs.readdirSync(path.join(f.store, 'repro'));
  assert.deepEqual(left, []);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: data too big for a copy is refused before the user is asked', async () => {
  const f = fixture();
  // A sparse file: over the cap without writing it.
  fs.truncateSync(path.join(f.data, 'data.db'), REPRO_MAX_COPY_BYTES + 1);
  const { deps, spawned, asks } = controllerFor(f, { allowDataCopy: async () => true });
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'copy' });
  assert.equal(started.ok, false);
  assert.match(started.text, /too big for a copy \(1024 MB, the limit is 1024 MB\)/);
  assert.equal(asks.count, 0);
  assert.equal(spawned.length, 0);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('dataCopyTooBig counts the database, its WAL and the preferences', () => {
  const root = tmp();
  assert.equal(dataCopyTooBig(root), null); // no data yet
  fs.writeFileSync(path.join(root, 'data.db'), 'x');
  assert.equal(dataCopyTooBig(root), null);
  // A sparse WAL: with the database's one byte, just over the cap.
  fs.writeFileSync(path.join(root, 'data.db-wal'), '');
  fs.truncateSync(path.join(root, 'data.db-wal'), REPRO_MAX_COPY_BYTES);
  assert.match(dataCopyTooBig(root) ?? '', /too big/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('placeDataCopy: only what is there, plain files only, replacing an entry of the same name', async () => {
  const root = tmp();
  const data = path.join(root, 'data');
  const inst = path.join(root, 'instance');
  fs.mkdirSync(data);
  fs.mkdirSync(inst);
  const snap = async (src: string, dest: string) =>
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  assert.deepEqual(await placeDataCopy(data, inst, snap), []);
  fs.writeFileSync(path.join(data, 'app-prefs.json'), '{}');
  assert.deepEqual(await placeDataCopy(data, inst, snap), ['app-prefs.json']);
  fs.writeFileSync(path.join(data, 'data.db'), 'REAL');
  // What the work tree's copy left there: a folder of that name, stale
  // sidecars.
  fs.rmSync(path.join(inst, 'app-prefs.json'));
  fs.mkdirSync(path.join(inst, 'data.db'));
  fs.writeFileSync(path.join(inst, 'data.db-wal'), 'stale');
  assert.deepEqual(await placeDataCopy(data, inst, snap), ['data.db', 'app-prefs.json']);
  assert.equal(fs.readFileSync(path.join(inst, 'data.db'), 'utf8'), 'REAL');
  assert.equal(fs.existsSync(path.join(inst, 'data.db-wal')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('controller: data "empty" copies the tracked files only; a changed lockfile installs in the cage', async () => {
  const f = fixture({ sameLock: false });
  const { deps, spawned, installs } = controllerFor(f);
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start', data: 'empty' });
  assert.equal(started.ok, true, started.text);
  const copy = (spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR;
  assert.equal(fs.existsSync(path.join(copy, 'data.db')), false);
  assert.ok(fs.existsSync(path.join(copy, 'main.js')));
  assert.deepEqual(installs, [copy]);
  assert.equal(fs.existsSync(path.join(copy, 'node_modules')), false);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: a page that never settles still starts, and the agent is told before it blames a click', async () => {
  const f = fixture();
  fs.writeFileSync(`${f.driver}.loading`, '');
  const { deps } = controllerFor(f);
  const c = createReproController(deps);
  const started = await c.handle({ action: 'start' });
  assert.equal(started.ok, true, started.text);
  assert.match(started.text, /still loading after 10s/);
  assert.match(started.text, /before calling it a bug/);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: a copy that exits is reported with its output, and a new start replaces the old copy', async () => {
  const f = fixture();
  const { deps, spawned } = controllerFor(f);
  const c = createReproController(deps);
  await c.handle({ action: 'start' });
  const first = path.dirname((spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR);
  await c.handle({ action: 'start' });
  assert.equal(fs.existsSync(first), false);
  assert.equal(spawned.length, 2);
  // The fake driver exits on "crash" (no reply): the next action says so.
  await c.handle({ action: 'crash' as 'status' });
  const after = await c.handle({ action: 'status' });
  assert.match(after.text, /exited/);
  const again = await c.handle({ action: 'click', text: 'x' });
  assert.equal(again.ok, false);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test("controller: a crashed core's leftovers go at the next start; a marker naming another folder is ignored", async () => {
  const f = fixture();
  const root = path.join(f.store, 'repro');
  fs.mkdirSync(path.join(root, 'r-old', 'app'), { recursive: true });
  const oldTmp = fs.mkdtempSync(path.join(f.tmpRoot, 'twk-repro-'));
  fs.writeFileSync(path.join(root, 'r-old.tmpdir'), oldTmp);
  const precious = path.join(f.root, 'precious');
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(root, 'r-evil.tmpdir'), precious);
  const { deps } = controllerFor(f);
  const c = createReproController(deps);
  const r = await c.handle({ action: 'start' });
  assert.equal(r.ok, true, r.text);
  assert.equal(fs.existsSync(path.join(root, 'r-old')), false);
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(precious), true);
  // dispose (the core's exit): the process group killed, the copy + its temp
  // gone, at once.
  const live = fs.readdirSync(root).filter((n) => n.startsWith('r-') && !n.endsWith('.tmpdir'));
  assert.equal(live.length, 1);
  const tmpNow = fs.readFileSync(path.join(root, `${live[0]}.tmpdir`), 'utf8');
  c.dispose();
  assert.equal(c.running, false);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(fs.existsSync(tmpNow), false);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller refuses: an unknown platform, no cage here, a blocked paid app, no dev server, no broker', async () => {
  const f = fixture();
  const cases: [Partial<ReproDeps>, RegExp][] = [
    [{ platform: 'freebsd' }, /not available on this system/],
    [{ platform: 'darwin', cageUsable: () => false }, /sandbox-exec/],
    [{ cageUsable: () => false }, WIN ? /cage-pipe-shim/ : /network namespace/],
    [{ licenseBlocked: () => "This app's trial has ended" }, /trial has ended/],
    [{ broker: () => null }, /egress broker/],
  ];
  for (const [over, re] of cases) {
    const { deps, spawned } = controllerFor(f, over);
    const r = await createReproController(deps).handle({ action: 'start' });
    assert.equal(r.ok, false);
    assert.match(r.text, re);
    assert.equal(spawned.length, 0);
  }
  const g = fixture({ devCommand: false });
  const { deps, spawned } = controllerFor(g);
  const r = await createReproController(deps).handle({ action: 'start' });
  assert.match(r.text, /declares no dev server/);
  assert.equal(spawned.length, 0);
  fs.rmSync(f.root, { recursive: true, force: true });
  fs.rmSync(g.root, { recursive: true, force: true });
});

test('controller: a reader that cannot be caged or fails refuses the start and leaves nothing', async () => {
  const f = fixture();
  const cases: [Partial<ReproDeps>, RegExp][] = [
    [
      {
        treeReader: async () => {
          throw new Error('the Landlock helper is not present');
        },
      },
      /Could not copy the app: the Landlock helper is not present/,
    ],
    [
      {
        treeReader: async () => ({
          file: process.execPath,
          args: ['-e', 'process.stderr.write("reader broke"); process.exit(3)'],
          env: { ...process.env } as Record<string, string>,
        }),
      },
      /Could not copy the app: the copy stream ended early\nreader broke/,
    ],
  ];
  for (const [over, re] of cases) {
    const { deps, spawned } = controllerFor(f, over);
    const r = await createReproController(deps).handle({ action: 'start' });
    assert.equal(r.ok, false);
    assert.match(r.text, re);
    assert.equal(spawned.length, 0);
    assert.deepEqual(fs.readdirSync(path.join(f.store, 'repro')), []);
    assert.deepEqual(fs.readdirSync(f.tmpRoot), []);
  }
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller at the Unconfined level runs the copy without the cage and says so', async () => {
  const f = fixture();
  const { deps, spawned, confined, readers } = controllerFor(f, {
    scope: () => ({
      level: 'unconfined',
      unconfined: true,
      read: [],
      write: [],
      hosts: ['*'],
      grants: [],
    }),
    broker: () => null,
  });
  const c = createReproController(deps);
  const r = await c.handle({ action: 'start' });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /UNCONFINED/);
  assert.equal(spawned[0].file, '/opt/core/tweakable');
  assert.equal(confined.length, 0);
  // Copied in the core (the agent reads everything at this level anyway): no
  // reader.
  assert.equal(readers.length, 0);
  assert.equal(
    fs.readFileSync(
      path.join((spawned[0].opts.env as Record<string, string>).TWEAKABLE_APP_DIR, 'main.js'),
      'utf8',
    ),
    'code',
  );
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: the cage is prepared while the instance is still empty; a lost forwarder port is retried', async () => {
  const f = fixture();
  const prepared: { scope: ContainmentScope; entries: string[] }[] = [];
  let launches = 0;
  const { deps, spawned } = controllerFor(f, {
    prepareCage: async (scope) => {
      prepared.push({ scope, entries: fs.readdirSync(scope.write[0]) });
      return null;
    },
    cage: async (_scope, command, args, broker) => ({
      file: '/opt/core/sandbox-helper',
      args: ['--', command, ...args],
      proxyEnv: broker.proxyEnv,
      retryExitCode: 8,
    }),
    spawn: (file, args, opts) => {
      // The first launch: the helper's forwarder lost its port (exit 8) before
      // the copy ran.
      const script = launches++ === 0 ? ['-e', 'process.exit(8)'] : [f.driver];
      const child = spawn(process.execPath, script, { ...opts, env: { ...opts.env } });
      spawned.push({ file, args, opts, child });
      return child;
    },
  });
  const c = createReproController(deps);
  const r = await c.handle({ action: 'start' });
  assert.equal(r.ok, true, r.text);
  assert.equal(spawned.length, 2);
  assert.equal(prepared.length, 1);
  // Nothing copied in yet when the cage was prepared (Windows: the copied files
  // inherit its grant).
  assert.deepEqual(prepared[0].entries, []);
  assert.match((await c.handle({ action: 'logs' })).text, /lost its port - starting again/);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller: a cage that cannot be prepared refuses the start and leaves nothing', async () => {
  const f = fixture();
  const { deps, spawned } = controllerFor(f, {
    prepareCage: async () => 'the sandbox could not be prepared: no',
  });
  const r = await createReproController(deps).handle({ action: 'start' });
  assert.equal(r.ok, false);
  assert.match(r.text, /could not be prepared/);
  assert.equal(spawned.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(f.store, 'repro')), []);
  assert.deepEqual(fs.readdirSync(f.tmpRoot), []);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller at the Unconfined level starts through the `uncaged` launcher when there is one', async () => {
  const f = fixture();
  const { deps, spawned, confined } = controllerFor(f, {
    scope: () => ({
      level: 'unconfined',
      unconfined: true,
      read: [],
      write: [],
      hosts: ['*'],
      grants: [],
    }),
    broker: () => null,
    uncaged: (command, args) => ({
      file: '/opt/core/helper',
      args: ['--uncaged', '--', command, ...args],
    }),
  });
  const c = createReproController(deps);
  const r = await c.handle({ action: 'start' });
  assert.equal(r.ok, true, r.text);
  assert.equal(spawned[0].file, '/opt/core/helper');
  assert.deepEqual(spawned[0].args.slice(0, 3), ['--uncaged', '--', '/opt/core/tweakable']);
  assert.equal(confined.length, 0);
  await c.stop();
  fs.rmSync(f.root, { recursive: true, force: true });
});

// ---- Windows: the controller through the REAL cage --------------------------
// The real prebuilt helper + cage-pipe-shim, the copy's own AppContainer, its
// folders granted before the copy, fd 3 ('overlapped') through --pass-fds, the
// broker through a pipe bridge + the in-cage forwarder (winReproCage, what
// main.ts runs) - with the fake driver on the bundled node standing in for the
// core's Electron (the real Electron copy: the end-to-end test
// test/e2e/app-repro.spec.ts).

const coreRoot = path.resolve(import.meta.dirname, '..');

function winCageSkip(): string | null {
  if (!WIN) return 'the AppContainer cage is Windows-only';
  if (!winGuiCageUsable(coreRoot)) return 'no prebuilt helper + cage-pipe-shim for this arch';
  if (!resolveNodeRuntime(coreRoot)) return 'no bundled node runtime for this machine/arch';
  const g = ensureWinCoreGrant(coreRoot);
  if (!g?.ok) return `the core install grant failed: ${g?.detail}`;
  return null;
}

test('controller (Windows, the real cage): the copy runs caged, reaches only the broker, and is gone after stop', async (t) => {
  const why = winCageSkip();
  if (why) return t.skip(why);
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10 }));
  // The driver travels with the work tree (the cage reads only the core + the
  // instance), as one of the app's source files: a copy without the user's
  // data holds only those.
  fs.copyFileSync(f.driver, path.join(f.work, 'fake-driver.cjs'));
  const secret = path.join(f.root, 'secret.txt');
  fs.writeFileSync(secret, 'SECRET');
  const broker = net.createServer((c) => c.once('data', (b) => c.end(`BROKER:${b}`)));
  await new Promise<void>((r) => broker.listen(0, '127.0.0.1', () => r()));
  const port = (broker.address() as net.AddressInfo).port;
  const bridges: PipeBridge[] = [];
  t.after(() => {
    for (const b of bridges) b.close();
    broker.close();
  });
  const rt = resolveNodeRuntime(coreRoot)!;
  const node = nodeInvocation(rt, 'node')!;
  const { deps } = controllerFor(f, {
    platform: 'win32',
    installDir: coreRoot,
    sourceFiles: async () =>
      new Set(['tweakable.json', 'package-lock.json', 'main.js', 'fake-driver.cjs']),
    cageUsable: () => winGuiCageUsable(coreRoot),
    broker: () => ({
      port,
      unixPath: null,
      proxyEnv: { HTTPS_PROXY: `http://tok@127.0.0.1:${port}` },
    }),
    electron: () => ({
      file: node.file,
      preArgs: [...CAGED_REALPATH_FLAGS, ...node.prefixArgs, 'fake-driver.cjs'],
    }),
    node: () => ({ file: node.file, args: node.prefixArgs, env: node.env, childEnv: () => ({}) }),
    cage: (scope, command, args, b) =>
      winReproCage({
        installDir: coreRoot,
        scope,
        command,
        args,
        broker: b,
        bridge: async (profile, p) => {
          const bridge = await startPipeBridgeForProfile(coreRoot, profile, p);
          bridges.push(bridge);
          return bridge;
        },
        freePort: async () => {
          const s = net.createServer();
          await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
          const p = (s.address() as net.AddressInfo).port;
          await new Promise<void>((r) => s.close(() => r()));
          return p;
        },
        watchPid: process.pid,
      }),
    prepareCage: async (scope) => {
      const g = await winGrantScope(coreRoot, scope, [path.dirname(node.file)]);
      return g.ok ? null : g.detail;
    },
    spawn: undefined,
  });
  const c = createReproController(deps);
  // A failed assertion must not leave the copy running: it would keep this
  // file's process (and so the whole run) from ever ending.
  try {
    await realCageRun(c, f, secret);
  } finally {
    if (c.running) await c.stop();
  }
});

/**
 * The real-cage test's steps, once its controller is made.
 */
async function realCageRun(
  c: ReturnType<typeof createReproController>,
  f: ReturnType<typeof fixture>,
  secret: string,
): Promise<void> {
  const started = await c.handle({ action: 'start' });
  assert.equal(started.ok, true, started.text);
  assert.match(started.text, /inside the sandbox/);
  const probed = await c.handle({
    action: 'probe',
    secret,
    root: 'C:\\',
  } as unknown as ReproRequest);
  assert.equal(probed.ok, true, probed.text);
  // The driver's answer comes as outside text (outside-text.ts).
  const block =
    /^<outside-text-([0-9a-f]{12}) from="the app copy">\n([^]*)\n<\/outside-text-\1>$/.exec(
      probed.text,
    );
  assert.ok(block, probed.text);
  const out = JSON.parse(block[2]) as {
    pid: number;
    secret: string;
    root: number | string;
    broker: string;
  };
  assert.equal(out.broker, 'BROKER:hello', 'the broker, through the in-cage forwarder');
  assert.notEqual(out.secret, 'READ', 'a file outside the cage stays unreadable');
  assert.equal(out.root, 0, 'the drive root reads as an empty folder (the shim), not as denied');
  const instances = fs.readdirSync(path.join(f.store, 'repro'));
  assert.equal(instances.filter((n) => !n.endsWith('.tmpdir')).length, 1);
  const stopped = await c.handle({ action: 'stop' });
  assert.equal(stopped.ok, true);
  assert.deepEqual(fs.readdirSync(path.join(f.store, 'repro')), []);
  assert.throws(() => process.kill(out.pid, 0), 'the caged driver is gone');
}

function socketPair(): Promise<[net.Socket, net.Socket]> {
  return new Promise((resolve) => {
    const server = net.createServer((b) => {
      server.close();
      resolve([a, b]);
    });
    let a: net.Socket;
    server.listen(0, '127.0.0.1', () => {
      a = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    });
  });
}

test('controller (macOS): the backend port is pinned in the copy env and handed to its cage with its temp + bundle id', async () => {
  if (WIN) return; // a non-Windows copy: fd 3 as a pipe, a process group to kill
  const f = fixture();
  const scopes: ContainmentScope[] = [];
  const extras: { tmpDir: string; loopbackPort: number | null; bundleId: string | null }[] = [];
  const clone = '/Users/u/x/repro/bundle/Electron.app';
  const { deps, spawned } = controllerFor(f, {
    platform: 'darwin',
    freePort: async () => 45678,
    // The clone (app-repro-mac.test.ts covers how it is made), handed over
    // asynchronously.
    electron: async () => ({
      file: `${clone}/Contents/MacOS/Electron`,
      preArgs: ['/Users/u/core'],
      bundleId: 'com.github.Electron.repro',
    }),
    cage: async (scope, command, args, broker, x) => {
      scopes.push(scope);
      extras.push(x);
      return {
        file: '/usr/bin/sandbox-exec',
        args: ['-p', '(version 1)', command, ...args],
        proxyEnv: broker.proxyEnv,
      };
    },
  });
  const c = createReproController(deps);
  const r = await c.handle({ action: 'start' });
  assert.equal(r.ok, true, r.text);
  const env = spawned[0].opts.env as Record<string, string>;
  assert.equal(env.TWEAKABLE_BACKEND_PORT, '45678');
  assert.equal(env.MAC_CHROMIUM_TMPDIR, env.TMPDIR);
  assert.deepEqual(extras, [
    { tmpDir: env.TMPDIR, loopbackPort: 45678, bundleId: 'com.github.Electron.repro' },
  ]);
  // The cage reads the whole bundle clone (its frameworks + helpers), not just
  // its MacOS folder.
  assert.ok(scopes[0].read.includes(clone));
  assert.ok(!scopes[0].read.includes(`${clone}/Contents/MacOS`));
  assert.equal(spawned[0].file, '/usr/bin/sandbox-exec');
  assert.ok(spawned[0].args.includes('--repro-driver'));
  assert.ok(!spawned[0].args.some((a) => a.startsWith('--ozone')));
  await c.handle({ action: 'stop' });
  fs.rmSync(f.root, { recursive: true, force: true });
});

test('controller (macOS): a clone that cannot be made refuses the start', async () => {
  if (WIN) return;
  const f = fixture();
  const { deps, spawned } = controllerFor(f, {
    platform: 'darwin',
    electron: async () => {
      throw new Error('codesign -s failed: no space left');
    },
  });
  const r = await createReproController(deps).handle({ action: 'start' });
  assert.equal(r.ok, false);
  assert.match(r.text, /Could not prepare the app copy's runtime: codesign -s failed/);
  assert.equal(spawned.length, 0);
  // Refused before any instance folder was made.
  assert.ok(!fs.existsSync(path.join(f.store, 'repro')));
  fs.rmSync(f.root, { recursive: true, force: true });
});
