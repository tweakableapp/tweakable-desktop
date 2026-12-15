// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the per-copy single-instance lock (instance-lock.ts).
//
// Without it, a second launch of a copy that is ALREADY running spawns a second
// app process, which loses the app's own Electron single-instance lock and
// quits with no window - and the second core reads that as "The app failed to
// start" and raises the recovery dialog over a visibly running app. The core
// claims a per-copy lock before doing anything: a newcomer finds a LIVE holder,
// asks it to focus, and gets `running`; a STALE record (dead pid / dead port /
// corrupt file) is reclaimed; a wrong token is refused; release removes only
// our own record.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  acquireInstanceLock,
  probeInstanceReply,
  readInstanceLock,
  instanceLockPath,
  INSTANCE_FOCUS_COMMAND,
  INSTANCE_OPEN_FILES_COMMAND,
  INSTANCE_LOCK_FILE,
  INSTANCE_PING_COMMAND,
  isInstanceRunning,
} from '../src/instance-lock.ts';
import { decodeOpenFiles, encodeOpenFiles, OPEN_FILES_MAX } from '../src/open-files.ts';

function tmpStore(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-instance-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A loopback port nothing listens on (bind, read, close).
 */
function deadPort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

test('first launch acquires the lock and writes a live record', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  assert.equal(path.basename(file), INSTANCE_LOCK_FILE);
  const held = await acquireInstanceLock(file, () => {});
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  const rec = readInstanceLock(file);
  assert.ok(rec, 'the lock file must be written');
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.port, held.record.port);
  assert.equal(rec.token, held.record.token);
  held.release();
  assert.equal(fs.existsSync(file), false, 'release removes our record');
});

test('the record names the app folder the holder runs, when it was given one', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const held = await acquireInstanceLock(file, () => {}, { appDir: '/apps/mine/user-apps/main' });
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  assert.equal(held.record.appDir, '/apps/mine/user-apps/main');
  assert.equal(readInstanceLock(file)?.appDir, '/apps/mine/user-apps/main');
  held.release();

  // Without one (a core older than the fast hand-over): no such field, and a
  // junk value in the file is not read as one.
  const plain = await acquireInstanceLock(file, () => {});
  assert.equal(plain.kind, 'acquired');
  if (plain.kind !== 'acquired') return;
  t.after(() => plain.release());
  assert.equal('appDir' in plain.record, false);
  fs.writeFileSync(file, JSON.stringify({ ...plain.record, appDir: 42 }));
  assert.equal(readInstanceLock(file)?.appDir, undefined);
  fs.writeFileSync(file, JSON.stringify(plain.record));
});

test('a second launch of the same copy is told "running" and the holder receives the focus command', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const commands: string[] = [];
  const held = await acquireInstanceLock(file, (cmd) => {
    commands.push(cmd);
  });
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  t.after(() => held.release());

  // The newcomer (same process here - the lock is keyed on the file, not the
  // pid).
  const second = await acquireInstanceLock(file, () => {
    throw new Error('the newcomer must never become the holder');
  });
  assert.deepEqual(second, { kind: 'running', pid: process.pid });
  assert.deepEqual(commands, [INSTANCE_FOCUS_COMMAND]);
  // The holder's record is untouched by the failed newcomer.
  assert.deepEqual(readInstanceLock(file), held.record);
});

test('"Open with" on a running copy: the holder receives the whole file list (beyond 4 KB)', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const commands: string[] = [];
  const held = await acquireInstanceLock(file, (cmd) => {
    commands.push(cmd);
  });
  if (held.kind !== 'acquired') return assert.fail('first launch must hold the lock');
  t.after(() => held.release());
  // A big selection: long paths, the most files a launch forwards.
  const files = Array.from(
    { length: OPEN_FILES_MAX },
    (_, i) => `/home/u/Music/A rather long artist name/Album ${i}/Track ${i}.flac`,
  );
  const command = `${INSTANCE_OPEN_FILES_COMMAND} ${encodeOpenFiles(files)}`;
  assert.ok(command.length > 4096);
  const second = await acquireInstanceLock(file, () => {}, { command });
  assert.equal(second.kind, 'running');
  assert.equal(commands.length, 1);
  assert.ok(commands[0].startsWith(`${INSTANCE_OPEN_FILES_COMMAND} `));
  assert.deepEqual(
    decodeOpenFiles(commands[0].slice(INSTANCE_OPEN_FILES_COMMAND.length + 1)),
    files,
  );
});

test('a stale record (dead port) is reclaimed by the newcomer', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const port = await deadPort();
  // Our own pid so the fast dead-pid path is NOT taken - the probe itself must
  // detect the dead port.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, token: 'stale', startedAt: 1 }));
  const res = await acquireInstanceLock(file, () => {});
  assert.equal(res.kind, 'acquired');
  if (res.kind !== 'acquired') return;
  t.after(() => res.release());
  const rec = readInstanceLock(file);
  assert.ok(rec);
  assert.notEqual(rec.token, 'stale');
  assert.equal(rec.port, res.record.port);
});

test('a record whose pid is gone is reclaimed without a probe', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  // A pid that cannot be running (PID_MAX on Linux is far lower; on other OSes
  // it is equally absurd).
  fs.writeFileSync(
    file,
    JSON.stringify({ pid: 2_000_000_000, port: 1, token: 'gone', startedAt: 1 }),
  );
  const res = await acquireInstanceLock(file, () => {});
  assert.equal(res.kind, 'acquired');
  if (res.kind === 'acquired') res.release();
});

// isInstanceRunning: an uninstall leaves a running copy's grants alone.
test('isInstanceRunning: true for a live holder (pinged, never focused), false once released', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const commands: string[] = [];
  const held = await acquireInstanceLock(file, (cmd) => {
    commands.push(cmd);
  });
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  assert.equal(await isInstanceRunning(file), true);
  assert.deepEqual(commands, [INSTANCE_PING_COMMAND]);
  held.release();
  assert.equal(await isInstanceRunning(file), false);
});

test('isInstanceRunning: false for no record, a gone pid, or a stale record (dead port)', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  assert.equal(await isInstanceRunning(file), false);
  fs.writeFileSync(
    file,
    JSON.stringify({ pid: 2_000_000_000, port: 1, token: 'gone', startedAt: 1 }),
  );
  assert.equal(await isInstanceRunning(file), false);
  // Our own (live) pid, as a reused pid would be: only the failed probe tells
  // it is stale.
  const port = await deadPort();
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, token: 'stale', startedAt: 1 }));
  assert.equal(await isInstanceRunning(file), false);
});

test('a corrupt or missing lock file is not a holder', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  assert.equal(readInstanceLock(file), null);
  fs.writeFileSync(file, '{ not json');
  assert.equal(readInstanceLock(file), null);
  fs.writeFileSync(file, JSON.stringify({ pid: 'x', port: 1 }));
  assert.equal(readInstanceLock(file), null);
  const res = await acquireInstanceLock(file, () => {});
  assert.equal(res.kind, 'acquired');
  if (res.kind === 'acquired') res.release();
});

test('the control channel refuses a wrong token and never runs the command', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  let ran = 0;
  const held = await acquireInstanceLock(file, () => {
    ran++;
  });
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  t.after(() => held.release());
  const ok =
    'ok' === (await probeInstanceReply({ ...held.record, token: 'wrong' }, INSTANCE_FOCUS_COMMAND));
  assert.equal(ok, false);
  assert.equal(ran, 0);
  const good = 'ok' === (await probeInstanceReply(held.record, INSTANCE_FOCUS_COMMAND));
  assert.equal(good, true);
  assert.equal(ran, 1);
});

test('a probe against a dead port fails fast and a timeout is honored', async () => {
  const port = await deadPort();
  const t0 = Date.now();
  const ok =
    'ok' ===
    (await probeInstanceReply({ pid: process.pid, port, token: 't', startedAt: 0 }, 'focus'));
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 < 1000, 'a refused loopback connection must not wait for the timeout');
  // A server that accepts but never answers: the probe gives up at the timeout.
  const muteSockets: net.Socket[] = [];
  const mute = net.createServer((s) => {
    s.on('error', () => {});
    muteSockets.push(s);
  });
  await new Promise<void>((r) => mute.listen(0, '127.0.0.1', () => r()));
  const mutePort = (mute.address() as net.AddressInfo).port;
  const t1 = Date.now();
  const silent =
    'ok' ===
    (await probeInstanceReply(
      { pid: process.pid, port: mutePort, token: 't', startedAt: 0 },
      'focus',
      200,
    ));
  assert.equal(silent, false);
  assert.ok(Date.now() - t1 >= 190, 'the probe waited for its timeout');
  for (const s of muteSockets) s.destroy();
  mute.close();
});

test('release leaves a record that is no longer ours alone', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const held = await acquireInstanceLock(file, () => {});
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  // Simulate a newcomer that (after our crash) took the file over.
  const other = { pid: process.pid, port: held.record.port + 1, token: 'other', startedAt: 2 };
  fs.writeFileSync(file, JSON.stringify(other));
  held.release();
  assert.deepEqual(readInstanceLock(file), other, 'release must not remove another holder');
  fs.unlinkSync(file);
});

test('a throwing command handler still answers ok (the newcomer is not left hanging)', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const held = await acquireInstanceLock(file, () => {
    throw new Error('boom');
  });
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  t.after(() => held.release());
  assert.equal('ok' === (await probeInstanceReply(held.record, 'focus')), true);
});

// A holder that is SHUTTING DOWN (the user closed its app; the app can take
// seconds to die and the core waits for it) answers `closing`. A relaunch in
// that gap waits for that core to be gone, then launches (told "running", it
// would quit and nothing would open).
test('a relaunch while the holder is closing waits for it to exit, then acquires', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const lib = pathToFileURL(path.resolve(import.meta.dirname, '../src/instance-lock.ts')).href;
  // The holder, in its own process: answers `closing`, then exits 500ms later
  // (its app dying).
  const script =
    `import { acquireInstanceLock } from ${JSON.stringify(lib)};\n` +
    `const res = await acquireInstanceLock(${JSON.stringify(file)}, () => {\n` +
    `  setTimeout(() => process.exit(0), 500);\n` +
    `  return 'closing';\n` +
    `});\n` +
    `setInterval(() => {}, 1000);\n` +
    `console.log(res.kind);\n`;
  const holder = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => holder.kill());
  await new Promise<void>((resolve, reject) => {
    holder.stdout.on('data', (d: Buffer) => d.toString().includes('acquired') && resolve());
    holder.on('exit', (code) => reject(new Error(`the holder exited early (${code})`)));
  });

  const res = await acquireInstanceLock(file, () => {}, { closingWaitMs: 10_000 });
  assert.equal(res.kind, 'acquired');
  if (res.kind !== 'acquired') return;
  t.after(() => res.release());
  assert.equal(res.waitedForClosing?.pid, holder.pid);
  assert.ok((res.waitedForClosing?.ms ?? 0) >= 300, 'it waited for the closing holder to exit');
  assert.equal(readInstanceLock(file)?.pid, process.pid, 'the newcomer now holds the copy');
});

test('a holder that stays "closing" past the wait is taken over', async (t) => {
  const store = tmpStore(t);
  const file = instanceLockPath(store);
  const held = await acquireInstanceLock(file, () => 'closing');
  assert.equal(held.kind, 'acquired');
  if (held.kind !== 'acquired') return;
  t.after(() => held.release());
  // Same process: the holder's pid never exits, so the wait runs to its
  // timeout.
  const res = await acquireInstanceLock(file, () => {}, { closingWaitMs: 300 });
  assert.equal(res.kind, 'acquired');
  if (res.kind !== 'acquired') return;
  t.after(() => res.release());
  assert.ok((res.waitedForClosing?.ms ?? 0) >= 290);
  assert.equal(readInstanceLock(file)?.port, res.record.port);
});
