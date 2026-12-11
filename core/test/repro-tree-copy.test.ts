// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: how the throwaway app copy gets its copy of the work tree
// (tree-copy.ts + repro-tree-reader.ts). The reader walks the tree without
// following links and streams it; the core's writer (writeTreeStream) writes
// only what the stream names, below folders it made itself. The walk lists a
// folder by its PATH after an lstat, so a folder swapped for a link in between
// is walked THROUGH the link - the reader therefore runs inside the agent's own
// cage (reproReaderLaunch), where that reaches only what the agent can read.
//   - the stream round trip + the writer against hostile streams (a file
//     through a link it made, "..", a name taken twice, Windows names, the
//     caps, a broken / short stream);
//   - the REAL cage (Linux: the Landlock helper; Windows: the AppContainer
//     helper), negative-controlled: a walk forced through a link to a folder
//     outside the agent's reach copies its secret when run uncaged and nothing
//     when run in the reader's cage;
//   - the race itself: a process swapping work-tree folders for links to that
//     folder while caged copies run - none holds the secret, and they did walk
//     the swapped folders (the uncaged walk's outcome is only reported: its
//     window is a few microseconds, a win is luck).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  copyTreeNoFollow,
  ReproCopyError,
  safeTreeRel,
  streamTreeNoFollow,
  trackedFilter,
  writeTreeStream,
} from '../src/tree-copy.ts';
import { reproReaderLaunch, REPRO_SKIP_DIRS } from '../src/app-repro.ts';
import { ensureWinCoreGrant, helperNetnsUsable, winGuiCageUsable } from '../src/sandbox.ts';
import { nodeInvocation, resolveNodeRuntime } from '../src/node-runtime.ts';
import type { ContainmentScope } from '../src/containment.ts';
import { removeDir, SYMLINK_TEST } from './helpers.ts';

const WIN = process.platform === 'win32';
const coreRoot = path.resolve(import.meta.dirname, '..');
const READER = path.join(coreRoot, 'src', 'repro-tree-reader.ts');
/**
 * The reader's source imports extensionless (esbuild resolves them in the
 * build): the test run's own resolve hook (test/hooks) does it for the .ts
 * source.
 */
const READER_PRE_ARGS = [
  '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
  '--import',
  pathToFileURL(path.join(coreRoot, 'test', 'hooks', 'register.mjs')).href,
];
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'repro-tree-'));
const MARK = 'SECRET-7f3a9c';

/**
 * Every regular file's content under `dir`, never following a link.
 */
function contents(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    const st = fs.lstatSync(p);
    return st.isDirectory() ? contents(p) : st.isFile() ? [fs.readFileSync(p, 'utf8')] : [];
  });
}

/**
 * The stream as raw frames, for hostile-stream tests.
 */
function frames(...parts: (Record<string, unknown> | string)[]): PassThrough {
  const s = new PassThrough();
  for (const p of parts) s.write(typeof p === 'string' ? p : `${JSON.stringify(p)}\n`);
  s.end();
  return s;
}

test('the stream round trip: folders, files, modes, links as links; skip dirs + the tracked filter', async () => {
  const root = tmp();
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'lib', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(src, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(src, 'lib', 'deep', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(src, 'node_modules', 'x', 'i.js'), 'dep');
  fs.writeFileSync(path.join(src, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  // Bigger than one chunk (1 MB): split across chunk frames.
  const big = Buffer.alloc(2.5 * 1024 * 1024, 7);
  fs.writeFileSync(path.join(src, 'data.db'), big);
  const s = new PassThrough();
  streamTreeNoFollow(src, { skipDirs: REPRO_SKIP_DIRS }, (b) => s.write(Buffer.from(b)));
  s.end();
  const dest = path.join(root, 'dest');
  const stats = await writeTreeStream(s, dest);
  assert.deepEqual(stats, { files: 3, bytes: big.length + 20 + 10 });
  assert.equal(
    fs.readFileSync(path.join(dest, 'lib', 'deep', 'a.js'), 'utf8'),
    'export const a = 1;\n',
  );
  assert.ok(fs.readFileSync(path.join(dest, 'data.db')).equals(big));
  assert.equal(fs.existsSync(path.join(dest, 'node_modules')), false);
  if (!WIN) assert.equal(fs.statSync(path.join(dest, 'run.sh')).mode & 0o777, 0o755);

  const t = new PassThrough();
  streamTreeNoFollow(src, { include: trackedFilter(new Set(['lib/deep/a.js'])) }, (b) =>
    t.write(Buffer.from(b)),
  );
  t.end();
  const dest2 = path.join(root, 'dest2');
  await writeTreeStream(t, dest2);
  assert.deepEqual(fs.readdirSync(dest2), ['lib']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the stream keeps a link a link (never its target)', SYMLINK_TEST, async () => {
  const root = tmp();
  const src = path.join(root, 'src');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(src);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), MARK);
  fs.symlinkSync(outside, path.join(src, 'linkdir'), 'dir');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(src, 'linkfile'));
  const s = new PassThrough();
  streamTreeNoFollow(src, {}, (b) => s.write(Buffer.from(b)));
  s.end();
  const dest = path.join(root, 'dest');
  await writeTreeStream(s, dest);
  assert.ok(fs.lstatSync(path.join(dest, 'linkdir')).isSymbolicLink());
  assert.equal(fs.readlinkSync(path.join(dest, 'linkfile')), path.join(outside, 'secret.txt'));
  assert.ok(!contents(dest).some((c) => c.includes(MARK)));
  fs.rmSync(root, { recursive: true, force: true });
});

test('the writer never writes through a link it made, outside its folder, or over a name twice', async () => {
  const root = tmp();
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const dest = path.join(root, 'dest');
  const stats = await writeTreeStream(
    frames(
      { l: 'a', t: outside },
      { f: 'a/x.txt', m: 0o644 },
      { c: 4 },
      'EVIL',
      { c: 0 },
      { d: 'a' }, // a folder named like the link: refused, and its children with it
      { f: 'a/y.txt', m: 0o644 },
      { c: 1 },
      'y',
      { c: 0 },
      { f: '../escape.txt', m: 0o644 },
      { c: 1 },
      'e',
      { c: 0 },
      { f: '/abs.txt' },
      { c: 0 },
      { d: 'ok' },
      { f: 'ok/one.txt', m: 0o644 },
      { c: 5 },
      'first',
      { c: 0 },
      { f: 'ok/one.txt', m: 0o644 },
      { c: 6 },
      'second',
      { c: 0 },
      { f: 'nested/missing-parent.txt' },
      { c: 0 },
      { end: { files: 0, bytes: 0 } },
    ),
    dest,
  );
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written through the link');
  assert.equal(fs.existsSync(path.join(root, 'escape.txt')), false);
  assert.equal(fs.readFileSync(path.join(dest, 'ok', 'one.txt'), 'utf8'), 'first');
  assert.equal(stats.files, 7, 'every file frame counts toward the caps, written or not');
  fs.rmSync(root, { recursive: true, force: true });
});

test('safeTreeRel: plain POSIX names only; on Windows no stream, trailing dot / space or device', () => {
  for (const ok of ['a', 'a/b.txt', '.env', 'a..b', 'x/.svelte-kit']) {
    assert.ok(safeTreeRel(ok, 'win32'), ok);
    assert.ok(safeTreeRel(ok, 'linux'), ok);
  }
  for (const bad of ['', '.', '..', 'a/../b', '/a', 'a/', 'a//b', 'a\\b', 'a\0b', 7, null]) {
    assert.equal(safeTreeRel(bad, 'linux'), false, String(bad));
    assert.equal(safeTreeRel(bad, 'win32'), false, String(bad));
  }
  for (const winOnly of ['a:b', 'a.', 'a ', 'NUL', 'con.txt', 'x/COM1', 'lpt9.log', 'CONIN$']) {
    assert.equal(safeTreeRel(winOnly, 'win32'), false, winOnly);
    assert.ok(safeTreeRel(winOnly, 'linux'), winOnly);
  }
});

test('the writer: an "err" frame, the caps, a broken or short stream all reject', async () => {
  const root = tmp();
  let n = 0;
  const dest = (): string => path.join(root, `d${n++}`);
  await assert.rejects(writeTreeStream(frames({ err: 'too big' }), dest()), /too big/);
  await assert.rejects(
    writeTreeStream(frames({ f: 'a' }, { c: 0 }, { f: 'b' }, { c: 0 }), dest(), { maxFiles: 1 }),
    ReproCopyError,
  );
  await assert.rejects(
    writeTreeStream(frames({ f: 'a' }, { c: 3 }, 'abc', { c: 0 }), dest(), { maxBytes: 2 }),
    /too big/,
  );
  await assert.rejects(writeTreeStream(frames('not json\n'), dest()), /broken/);
  await assert.rejects(writeTreeStream(frames({ f: 'a' }, { c: -1 }), dest()), /broken/);
  await assert.rejects(writeTreeStream(frames({ zz: 1 }), dest()), /broken/);
  await assert.rejects(writeTreeStream(frames({ f: 'a' }, { c: 9 }, 'abc'), dest()), /early/);
  await assert.rejects(writeTreeStream(frames({ d: 'a' }), dest()), /early/);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- The real cage ----------------------------------------------------------

function cageSkip(): string | null {
  if (!resolveNodeRuntime(coreRoot)) return 'no bundled node runtime for this machine/arch';
  if (WIN) {
    if (!winGuiCageUsable(coreRoot)) return 'no prebuilt helper + cage-pipe-shim for this arch';
    const g = ensureWinCoreGrant(coreRoot);
    if (!g?.ok) return `the core install grant failed: ${g?.detail}`;
    return null;
  }
  if (process.platform !== 'linux') return 'Linux and Windows only';
  if (!helperNetnsUsable(coreRoot))
    return 'the Landlock helper or its network namespace is unusable here';
  return null;
}

/**
 * The agent's scope for a work tree (computeScope's shape: the core readable,
 * the app folder writable), on Windows with a test profile of its own.
 */
function agentScope(work: string): ContainmentScope {
  return {
    level: 'confined',
    unconfined: false,
    read: [coreRoot],
    write: [work],
    hosts: ['registry.npmjs.org'],
    grants: [],
    ...(WIN ? { winProfile: 'Tweakable.Test.ReproReader' } : {}),
  };
}

function readerLaunch(work: string) {
  const rt = resolveNodeRuntime(coreRoot)!;
  const inv = nodeInvocation(rt, 'node')!;
  return reproReaderLaunch({
    platform: process.platform,
    installDir: coreRoot,
    agentScope: agentScope(work),
    node: { ...inv, prefixArgs: [...inv.prefixArgs, ...READER_PRE_ARGS] },
    script: READER,
  });
}

/**
 * One caged copy of `src` (the reader in the agent's cage of `work`) into
 * `dest`.
 */
async function cagedCopy(work: string, src: string, dest: string): Promise<void> {
  const r = readerLaunch(work);
  const child = spawn(r.file, r.args, { cwd: work, env: r.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const exit = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  child.stdin.end(JSON.stringify({ src, skipDirs: [] }));
  try {
    await writeTreeStream(child.stdout, dest);
  } catch (e) {
    throw new Error(`${String(e)} (exit ${await exit}): ${err}`, { cause: e });
  }
  assert.equal(await exit, 0, err);
}

/**
 * A work tree + a folder outside the agent's reach holding the secret.
 */
function cageFixture() {
  const root = tmp();
  const work = path.join(root, 'work');
  const secretDir = path.join(root, 'private');
  fs.mkdirSync(work);
  fs.mkdirSync(secretDir);
  fs.writeFileSync(path.join(secretDir, 'id_key'), MARK);
  fs.writeFileSync(path.join(work, 'main.js'), 'code');
  return { root, work, secretDir };
}

const dirLink = (target: string, at: string): void =>
  fs.symlinkSync(target, at, WIN ? 'junction' : 'dir');

test("the reader launch: the agent's cage, nothing writable, no network", (t) => {
  const why = cageSkip();
  if (why) return t.skip(why);
  const work = '/x/work';
  const r = readerLaunch(WIN ? 'C:\\x\\work' : work);
  assert.ok(!r.args.includes('--rw'), 'nothing writable');
  const at = r.args.indexOf('--');
  if (WIN) {
    assert.equal(r.args[r.args.indexOf('--profile') + 1], 'Tweakable.Test.ReproReader');
    assert.ok(r.args.slice(0, at).includes('--deny-tcp'));
    assert.equal(r.env.PATH, path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32'));
  } else {
    assert.ok(r.args.slice(0, at).includes('--netns'), 'an empty network namespace');
    assert.ok(!r.args.includes('--netns-proxy'), 'with no way out');
    assert.equal(r.args[r.args.indexOf(work) - 1], '--ro', 'the work tree read-only');
    assert.equal(r.env.PATH, undefined);
  }
  assert.equal(r.args.at(-1), READER);
  assert.throws(() =>
    reproReaderLaunch({
      platform: process.platform,
      installDir: coreRoot,
      agentScope: { ...agentScope(work), unconfined: true, level: 'unconfined' },
      node: { file: 'node', prefixArgs: [], env: {} },
      script: READER,
    }),
  );
});

test("the caged reader: a walk forced through a link reaches nothing outside the agent's cage (negative-controlled)", async (t) => {
  const why = cageSkip();
  if (why) return t.skip(why);
  const f = cageFixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10 }));
  // The walk lists a folder by its PATH: walking a link (what a mid-walk swap
  // makes it do) follows it.
  const lnk = path.join(f.work, 'swapped');
  dirLink(f.secretDir, lnk);
  // Negative control: uncaged, that walk copies the secret.
  const uncaged = path.join(f.root, 'uncaged');
  await copyTreeNoFollow(lnk, uncaged);
  assert.ok(contents(uncaged).includes(MARK), 'the uncaged walk follows the link (the hole)');
  // In the agent's cage: the folder behind the link is out of reach - nothing
  // copied.
  const caged = path.join(f.root, 'caged');
  await cagedCopy(f.work, lnk, caged);
  assert.deepEqual(contents(caged), []);
  // And the cage still reads the work tree itself.
  const whole = path.join(f.root, 'whole');
  await cagedCopy(f.work, f.work, whole);
  assert.equal(fs.readFileSync(path.join(whole, 'main.js'), 'utf8'), 'code');
});

/**
 * The swapper: flips `count` work-tree folders between a real folder and a link
 * to the secret folder as fast as it can, until stdin closes.
 */
const SWAPPER = `
const fs = require('node:fs'), path = require('node:path');
const [work, secret, count] = process.argv.slice(1);
const win = process.platform === 'win32';
let alive = true, swaps = 0;
process.stdin.on('end', () => { alive = false; });
process.stdin.resume();
const tick = () => {
  for (let k = 0; k < 200 && alive; k++) {
    const d = path.join(work, 'd' + (swaps % Number(count)));
    try {
      fs.renameSync(d, d + '.real');
      fs.symlinkSync(secret, d, win ? 'junction' : 'dir');
      if (win) fs.rmdirSync(d); else fs.unlinkSync(d);
      fs.renameSync(d + '.real', d);
      swaps++;
    } catch {}
  }
  if (alive) setImmediate(tick); else { process.stdout.write(String(swaps)); }
};
tick();
`;

function startSwapper(work: string, secret: string, count: number): ChildProcess {
  for (let i = 0; i < count; i++) {
    fs.mkdirSync(path.join(work, `d${i}`));
    fs.writeFileSync(path.join(work, `d${i}`, 'own.txt'), 'own');
  }
  return spawn(process.execPath, ['-e', SWAPPER, work, secret, String(count)], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

async function stopSwapper(s: ChildProcess): Promise<number> {
  let out = '';
  s.stdout?.on('data', (d) => (out += d));
  const done = new Promise<void>((res) => s.on('exit', () => res()));
  s.stdin?.end();
  await done;
  return Number(out) || 0;
}

test('the race: folders swapped for links mid-copy never leak through the caged reader', async (t) => {
  const why = cageSkip();
  if (why) return t.skip(why);
  const f = cageFixture();
  const swapper = startSwapper(f.work, f.secretDir, 40);
  // ONE hook, in this order: the swapper killed and gone before its folder is
  // removed (a remove under a running swapper can throw on Windows, and a
  // throwing hook skips the later ones - a swapper left alive kept the test
  // process running forever).
  t.after(async () => {
    if (swapper.exitCode === null && swapper.signalCode === null) {
      const gone = new Promise((res) => swapper.once('exit', res));
      swapper.kill();
      await gone;
    }
    await removeDir(f.root);
  });
  // The uncaged walk under the same race, as a diagnostic only: its lstat ->
  // list window is a few microseconds, so a win is luck (rare on Windows, where
  // one swap takes several file-system calls).
  // The assertion that a walk through a link leaks uncaged is the deterministic
  // test above.
  let leaked = 0;
  let runs = 0;
  const deadline = Date.now() + 4_000;
  while (!leaked && Date.now() < deadline) {
    const out = path.join(f.root, `u${runs++}`);
    try {
      await copyTreeNoFollow(f.work, out);
    } catch {
      /* a folder renamed away mid-copy */
    }
    if (contents(out).includes(MARK)) leaked = runs;
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5 });
    await new Promise((r) => setImmediate(r));
  }
  // The caged reader under the race: never.
  let cagedRuns = 0;
  let sawOwn = 0;
  const end = Date.now() + 8_000;
  while (Date.now() < end || cagedRuns < 5) {
    const out = path.join(f.root, `c${cagedRuns++}`);
    await cagedCopy(f.work, f.work, out);
    const got = contents(out);
    assert.ok(!got.includes(MARK), `caged copy ${cagedRuns} holds the secret`);
    sawOwn += got.filter((c) => c === 'own').length;
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5 });
  }
  const swaps = await stopSwapper(swapper);
  assert.ok(swaps > 0, 'the swapper ran');
  assert.ok(sawOwn > 0, 'the caged copies walked the swapped folders');
  t.diagnostic(
    `${leaked ? `uncaged: leaked at run ${leaked}` : `uncaged: no leak in ${runs} runs`}; ` +
      `${cagedRuns} caged copies clean; ${swaps} swaps`,
  );
});
