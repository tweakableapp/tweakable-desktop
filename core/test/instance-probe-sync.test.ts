// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the synchronous probe of a running core's instance lock
// (instance-probe-sync.ts) - what the fast hand-over (launch-forward.ts) uses
// to tell the running core "open these files" without leaving the first tick
// of a launch.
//
// The holder runs in its OWN process (the real acquireInstanceLock): the probe
// blocks this thread while it waits, so a holder in this process could never
// answer it.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import {
  type InstanceLockRecord,
  instanceLockPath,
  readInstanceLock,
} from '../src/instance-lock.ts';
import { probeInstanceReplySync } from '../src/instance-probe-sync.ts';

/**
 * Run `script` (an ES module) in its own node process and resolve once it
 * prints `ready`; the test's teardown kills it.
 */
async function startProcess(t: { after: (fn: () => void) => void }, script: string) {
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill());
  let out = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('ready')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`the process exited early (${code})`)));
  });
  return { child, out: () => out };
}

/**
 * A real lock holder in its own process: answers `closing` to the command
 * `bye`, `ok` to any other, and writes each command it got to `<store>/got`.
 */
async function startHolder(t: { after: (fn: () => void) => void }): Promise<{
  record: InstanceLockRecord;
  got: () => string[];
}> {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-probe-sync-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const file = instanceLockPath(store);
  const gotFile = path.join(store, 'got');
  const lib = pathToFileURL(path.resolve(import.meta.dirname, '../src/instance-lock.ts')).href;
  await startProcess(
    t,
    `import fs from 'node:fs';\n` +
      `import { acquireInstanceLock } from ${JSON.stringify(lib)};\n` +
      `await acquireInstanceLock(${JSON.stringify(file)}, (command) => {\n` +
      `  fs.appendFileSync(${JSON.stringify(gotFile)}, command + '\\n');\n` +
      `  return command === 'bye' ? 'closing' : 'ok';\n` +
      `}, { appDir: '/apps/mine' });\n` +
      `setInterval(() => {}, 1000);\n` +
      `console.log('ready');\n`,
  );
  const record = readInstanceLock(file);
  assert.ok(record, 'the holder wrote its record');
  return {
    record,
    got: () => (fs.existsSync(gotFile) ? fs.readFileSync(gotFile, 'utf8').trim().split('\n') : []),
  };
}

test('the running core gets the command and its answer comes back: ok, closing', async (t) => {
  const holder = await startHolder(t);
  assert.equal(holder.record.appDir, '/apps/mine');
  assert.equal(probeInstanceReplySync(holder.record, 'open-files ["/a b/c.png"]'), 'ok');
  assert.equal(probeInstanceReplySync(holder.record, 'bye'), 'closing');
  assert.deepEqual(holder.got(), ['open-files ["/a b/c.png"]', 'bye']);
});

test('a wrong token is refused and the command never runs', async (t) => {
  const holder = await startHolder(t);
  assert.equal(probeInstanceReplySync({ ...holder.record, token: 'not-it' }, 'focus'), null);
  assert.deepEqual(holder.got(), []);
});

test('nothing listening: null, at once', async (t) => {
  const holder = await startHolder(t);
  // A port of this machine that is not the holder's: closed, or another
  // program's (which answers neither `ok` nor `closing`).
  const t0 = Date.now();
  assert.equal(probeInstanceReplySync({ ...holder.record, port: 1 }, 'focus', 5000), null);
  assert.ok(Date.now() - t0 < 4000, 'a refused connection does not wait for the timeout');
});

test('a holder that never answers: null after the timeout', async (t) => {
  const { out } = await startProcess(
    t,
    `import net from 'node:net';\n` +
      `const server = net.createServer(() => {});\n` +
      `server.listen(0, '127.0.0.1', () => console.log('port=' + server.address().port + ' ready'));\n`,
  );
  const port = Number(/port=(\d+)/.exec(out())?.[1]);
  assert.ok(port > 0);
  const t0 = Date.now();
  const reply = probeInstanceReplySync(
    { pid: process.pid, port, token: 'tok', startedAt: 0 },
    'focus',
    300,
  );
  assert.equal(reply, null);
  const waited = Date.now() - t0;
  assert.ok(waited >= 250 && waited < 3000, `it waited about the timeout (${waited} ms)`);
});
