// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the core side of the terminal's PTY HOST (pty-host-client.ts).
// The host is a separate utilityProcess so a native crash in the pty layer only
// stops the terminal, never the core; these lock in that contract with a fake
// host port: the start/data/exit protocol, a start error, a host crash ending
// live sessions (code -1 + a reason) and failing pending starts, a fresh host
// forked on the next start, the start timeout, and dispose.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import {
  createPtyHostClient,
  type HostEvent,
  type HostPort,
  type HostRequest,
  type HostedStartOptions,
} from '../src/pty-host-client.ts';

class FakeHost extends EventEmitter implements HostPort {
  sent: HostRequest[] = [];
  killed = false;
  postMessage(msg: HostRequest): void {
    this.sent.push(msg);
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
  emitEvent(ev: HostEvent): void {
    this.emit('message', ev);
  }
  lastStartId(): number {
    const s = [...this.sent].reverse().find((m) => m.type === 'start');
    assert.ok(s);
    return s.id;
  }
}

function setup(startTimeoutMs?: number) {
  const hosts: FakeHost[] = [];
  const hostExits: number[] = [];
  const client = createPtyHostClient({
    fork: () => {
      const h = new FakeHost();
      hosts.push(h);
      return h;
    },
    onHostExit: (code) => hostExits.push(code),
    startTimeoutMs,
  });
  return { client, hosts, hostExits };
}

function startOpts(log: string[]): HostedStartOptions {
  return {
    file: '/bin/agent',
    args: ['-x'],
    cwd: '/app',
    env: { TERM: 'xterm-256color' },
    cols: 80,
    rows: 24,
    onData: (d) => log.push(`data:${d}`),
    onExit: (code, error) => log.push(`exit:${code}${error ? `:${error}` : ''}`),
  };
}

test('start -> started resolves a session; data and exit reach the handlers', async () => {
  const { client, hosts } = setup();
  const log: string[] = [];
  const p = client.start(startOpts(log));
  assert.equal(hosts.length, 1, 'the host is forked lazily on the first start');
  const h = hosts[0];
  const id = h.lastStartId();
  assert.deepEqual(h.sent[0], {
    type: 'start',
    id,
    file: '/bin/agent',
    args: ['-x'],
    cwd: '/app',
    env: { TERM: 'xterm-256color' },
    cols: 80,
    rows: 24,
  });
  h.emitEvent({ type: 'started', id, pid: 4242 });
  const s = await p;
  assert.equal(s.pid, 4242);
  s.write('hi');
  s.resize(100, 30);
  s.kill();
  assert.deepEqual(h.sent.slice(1), [
    { type: 'input', id, data: 'hi' },
    { type: 'resize', id, cols: 100, rows: 30 },
    { type: 'kill', id },
  ]);
  h.emitEvent({ type: 'data', id, data: 'out' });
  h.emitEvent({ type: 'exit', id, code: 0 });
  h.emitEvent({ type: 'data', id, data: 'late' }); // after exit: dropped
  assert.deepEqual(log, ['data:out', 'exit:0']);
  // The host is reused for the next session.
  const next = client.start(startOpts([]));
  assert.equal(hosts.length, 1);
  client.dispose();
  await assert.rejects(next, /shut down/);
});

test('a start error from the host rejects', async () => {
  const { client, hosts } = setup();
  const p = client.start(startOpts([]));
  hosts[0].emitEvent({ type: 'error', id: hosts[0].lastStartId(), error: 'ENOENT' });
  await assert.rejects(p, /ENOENT/);
});

test('a host crash ends live sessions (-1 + reason), fails pending starts, and re-forks', async () => {
  const { client, hosts, hostExits } = setup();
  const log: string[] = [];
  const running = client.start(startOpts(log));
  const h = hosts[0];
  h.emitEvent({ type: 'started', id: h.lastStartId(), pid: 1 });
  await running;
  const pending = client.start(startOpts([]));
  h.emit('exit', 139);
  await assert.rejects(pending, /stopped unexpectedly \(exit code 139\)/);
  assert.equal(log.length, 1);
  assert.match(log[0], /^exit:-1:the terminal process stopped unexpectedly \(exit code 139\)$/);
  assert.deepEqual(hostExits, [139]);
  // Events from the dead host are ignored; the next start forks a fresh host.
  h.emitEvent({ type: 'data', id: 1, data: 'ghost' });
  assert.equal(log.length, 1);
  const next = client.start(startOpts([]));
  assert.equal(hosts.length, 2);
  client.dispose();
  await assert.rejects(next, /shut down/);
});

test('a start the host never answers times out and is killed', async () => {
  const { client, hosts } = setup(20);
  const p = client.start(startOpts([]));
  await assert.rejects(p, /did not start in time/);
  const h = hosts[0];
  assert.deepEqual(h.sent.at(-1), { type: 'kill', id: h.lastStartId() });
});

test('dispose kills the host quietly and refuses new starts', async () => {
  const { client, hosts, hostExits } = setup();
  const log: string[] = [];
  const p = client.start(startOpts(log));
  const h = hosts[0];
  h.emitEvent({ type: 'started', id: h.lastStartId(), pid: 1 });
  await p;
  client.dispose();
  assert.equal(h.killed, true);
  h.emit('exit', 0);
  assert.deepEqual(log, [], 'no exit callbacks on a deliberate shutdown');
  assert.deepEqual(hostExits, []);
  await assert.rejects(client.start(startOpts([])), /shut down/);
});
