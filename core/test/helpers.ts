// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Shared fixtures for the unit tests. Pure Node - no Electron, no display - so
// they run with plain node via `npm test`.
//==============================================================================

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RepoRef } from '../src/agent-git.ts';

/**
 * A throwaway app work tree + a core-owned gitdir OUTSIDE it (the core's
 * layout: history never lives inside the agent-writable work tree). Returns the
 * RepoRef plus the temp base dir. Registers an after-hook on the current test
 * so the tree is removed when the test finishes (pass the test's `t` context).
 */
export function makeRepo(t: { after: (fn: () => void) => void }): RepoRef & { base: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-airgap-'));
  const dir = path.join(base, 'app'); // the movable work tree
  const gitdir = path.join(base, 'history.git'); // core-owned, outside the work tree
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { dir, gitdir, base };
}

/**
 * A strictly-increasing, whole-second-apart mtime for every write.
 * isomorphic-git's statusMatrix trusts the index's cached (mtime, size) and
 * skips re-hashing a file whose stat looks unchanged ("racy git"): two writes
 * to one file within the same mtime tick would be seen as identical. Real agent
 * edits are seconds apart so this never bites in production; the tests write in
 * microseconds, so we stamp each write a couple of seconds later than the last
 * to keep the fixture faithful to a real edit sequence. Base is a fixed past
 * instant (not the wall clock) so runs are deterministic.
 */
let mtimeCounter = 0;
/**
 * 2020-09-13, safely in the past
 */
const MTIME_BASE_S = 1_600_000_000;

/**
 * Write a file (creating parent dirs) inside the work tree, with a fresh
 * increasing mtime.
 */
export function writeFile(repo: RepoRef, rel: string, contents: string): void {
  const abs = path.join(repo.dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  const t = MTIME_BASE_S + mtimeCounter++ * 2;
  fs.utimesSync(abs, t, t);
}

/**
 * Read a file's text, or null if it does not exist.
 */
export function readFileOrNull(dir: string, rel: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, rel), 'utf8');
  } catch {
    return null;
  }
}

export function exists(dir: string, rel: string): boolean {
  return fs.existsSync(path.join(dir, rel));
}

/**
 * Whether this OS user can create a FILE symlink: an unprivileged Windows user
 * cannot (EPERM - it needs Developer Mode or elevation), Linux/macOS always
 * can. Probed once, for the `{ skip }` option of the tests that must plant one.
 * DIRECTORY links do not need it: a Windows junction needs no privilege, so
 * those tests plant `fs.symlinkSync(target, link, 'junction')` (a plain symlink
 * on POSIX) and run on every OS - and the junction is exactly the link a caged
 * process could plant on Windows.
 */
function probeFileSymlinks(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'target'), '');
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const CAN_SYMLINK = probeFileSymlinks();

/**
 * The `node:test` options for a test that needs a file symlink: skipped, with
 * the reason, where the OS user cannot create one.
 */
export const SYMLINK_TEST = {
  skip: CAN_SYMLINK
    ? false
    : 'this OS user cannot create file symlinks (Windows: needs Developer Mode or elevation); the junction tests cover directory links',
};

/**
 * Remove a test folder, retrying for up to 5 s: on Windows, the folder of a
 * command just killed, or just run in the cage, stays held for a moment
 * (measured under the whole unit suite: 0.7 - 0.9 s), and Node 24's fs.rmSync
 * does not retry that EPERM itself, `maxRetries` or not.
 */
export async function removeDir(dir: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (i >= 50) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

let plainDir: string | null = null;

/**
 * A core program that runs on its own (`src/<name>.ts`, Node built-ins only)
 * as plain JavaScript, for a test to start with node: its types stripped into
 * a temp `<name>.js` (an ES module there), once per test process, removed on
 * exit. The Kit runs it as plain JavaScript too; node 24 running the `.ts`
 * itself on Windows sometimes crashes in `process.exit` (a libuv assertion,
 * exit code 0xC0000409, about 1 run in 100), which the program never does in
 * the Kit.
 */
export function plainProgram(name: string): string {
  if (!plainDir) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-plain-'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }\n');
    process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
    plainDir = dir;
  }
  const file = path.join(plainDir, `${name}.js`);
  if (!fs.existsSync(file)) {
    const source = fs.readFileSync(
      path.join(import.meta.dirname, '..', 'src', `${name}.ts`),
      'utf8',
    );
    if (/\bfrom\s+['"]\./.test(source)) {
      throw new Error(`plainProgram: src/${name}.ts imports a relative module`);
    }
    fs.writeFileSync(file, stripTypeScriptTypes(source));
  }
  return file;
}

/**
 * Run a hook program (plainProgram) the way an agent does: `args` after it,
 * the hook JSON on stdin, our env over a bare PATH. Its exit code, what it
 * printed and how long it took.
 */
export function runHookProgram(
  program: string,
  args: string[],
  env: Record<string, string>,
  stdin: string,
): Promise<{ code: number | null; stdout: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', program, ...args],
      {
        env: { PATH: process.env.PATH ?? '', ...env },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    let stdout = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    child.on('close', (code) => resolve({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

/**
 * A loopback port forwarding every connection to `port` (the Windows in-cage
 * forwarder's role in an agent check), and how many it forwarded. With
 * `listenOn` (a socket or pipe path), it listens there instead (its `port`
 * is then 0).
 */
export function forwardTo(
  port: number,
  listenOn: string | null = null,
): Promise<{ port: number; count: () => number; close: () => void }> {
  let count = 0;
  const server = net.createServer((sock) => {
    count++;
    const up = net.connect(port, '127.0.0.1');
    sock.pipe(up).pipe(sock);
    sock.on('error', () => up.destroy());
    up.on('error', () => sock.destroy());
  });
  return new Promise((resolve) => {
    const done = () =>
      resolve({
        port: listenOn ? 0 : (server.address() as net.AddressInfo).port,
        count: () => count,
        close: () => server.close(),
      });
    if (listenOn) server.listen(listenOn, done);
    else server.listen(0, '127.0.0.1', done);
  });
}

// Re-export so test files import fixtures + the runner from one place.
export { test, fs, path, os };
