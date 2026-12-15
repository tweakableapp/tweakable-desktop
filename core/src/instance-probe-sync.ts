// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// instance-probe-sync.ts - ask a running core's instance lock a command and
// WAIT for its answer, without yielding to the event loop.
//
// The fast hand-over (launch-forward.ts) runs in the very first tick of a
// launch, before the rest of the core is loaded. Whatever it finds, the launch
// must go on in that same tick when there is nothing to hand over: the core's
// startup sets things up that only count before Electron is ready (switches,
// paths, schemes), and an `await` here could let `ready` pass first. Node has
// no synchronous socket, so the exchange runs in a worker thread while this
// thread blocks on a shared flag (Atomics.wait), at most `timeoutMs`.
//
// Same protocol as probeInstanceReply (instance-lock.ts): one line
// `<token> <command>`, one answer line.
//==============================================================================

import { Worker } from 'node:worker_threads';
import type { InstanceLockRecord, InstanceReply } from './instance-lock';

/**
 * The worker's own code, as text: it runs from a string (`eval`), so it needs
 * no file of its own - nothing to resolve inside a packaged core's archive.
 * It writes the answer into the shared flag: 1 = `ok`, 2 = `closing`, 3 =
 * anything else (refused, a wrong answer, an error).
 */
const WORKER_CODE = `
const { workerData } = require('node:worker_threads');
const net = require('node:net');
const flag = new Int32Array(workerData.flag);
let settled = false;
function done(value) {
  if (settled) return;
  settled = true;
  Atomics.store(flag, 0, value);
  Atomics.notify(flag, 0);
  sock.destroy();
}
let reply = '';
function parsed() {
  const r = reply.trim();
  return r === 'ok' ? 1 : r === 'closing' ? 2 : 3;
}
const sock = net.connect({ host: '127.0.0.1', port: workerData.port });
sock.setEncoding('utf8');
sock.on('connect', () => sock.write(workerData.line));
sock.on('data', (chunk) => {
  reply += chunk;
  if (reply.includes('\\n')) done(parsed());
});
sock.on('end', () => done(parsed()));
sock.on('error', () => done(3));
sock.on('close', () => done(3));
`;

/**
 * How long the synchronous probe waits by default. A loopback answer takes a
 * few milliseconds (most of it the worker's own start); a holder that has not
 * answered by then is left to the normal launch, which probes it again.
 */
const SYNC_PROBE_TIMEOUT_MS = 1000;

/**
 * Send `command` to the holder described by `rec` and block until it answers:
 * `ok` (alive, ours - the token matched - and the command was done), `closing`
 * (shutting down), or null on any failure or after `timeoutMs`.
 */
export function probeInstanceReplySync(
  rec: InstanceLockRecord,
  command: string,
  timeoutMs = SYNC_PROBE_TIMEOUT_MS,
): InstanceReply | null {
  const shared = new SharedArrayBuffer(4);
  const flag = new Int32Array(shared);
  let worker: Worker;
  try {
    worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { flag: shared, port: rec.port, line: `${rec.token} ${command}\n` },
    });
  } catch {
    return null;
  }
  // The worker's errors are its answer "3" at best; never let one surface as
  // an unhandled error of this process.
  worker.on('error', () => {});
  worker.unref();
  Atomics.wait(flag, 0, 0, timeoutMs);
  const answer = Atomics.load(flag, 0);
  void worker.terminate();
  return answer === 1 ? 'ok' : answer === 2 ? 'closing' : null;
}
