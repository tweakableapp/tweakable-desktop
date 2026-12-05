// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agent's turn tracker (agent-turn.ts). Claude Code's hooks raise
// busy on a prompt and clear it on Stop / StopFailure; a user interrupt fires
// NO hook, so an Esc / Ctrl+C typed while busy followed by silence ends the
// turn - while a stray key the agent keeps drawing through does not. An exit
// always ends the turn. (Fake timers: the quiet / window delays are real time.)
//==============================================================================

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDeferredTurnContext, createTurnTracker, isInterruptKey } from '../src/agent-turn.ts';

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const busyLog: boolean[] = [];
  let turnEnds = 0;
  const tracker = createTurnTracker({
    onBusy: (b) => busyLog.push(b),
    onTurnEnd: () => turnEnds++,
    quietMs: 1000,
    interruptWindowMs: 4000,
  });
  return {
    tracker,
    busyLog,
    turnEnds: () => turnEnds,
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
}

test('isInterruptKey: Esc and Ctrl+C, raw or kitty CSI-u; nothing else', () => {
  for (const k of ['\x1b', '\x03', '\x1b[27u', '\x1b[99;5u']) assert.equal(isInterruptKey(k), true);
  for (const k of ['a', '\r', '\x1b[A', '\x1b\x1b', 'hello', '\x04'])
    assert.equal(isInterruptKey(k), false);
});

test('hooks: a prompt raises busy, Stop clears it and ends the turn', (t) => {
  const { tracker, busyLog, turnEnds } = setup(t);
  tracker.signal('turn-start');
  assert.equal(tracker.busy, true);
  tracker.signal('turn-start'); // a queued prompt: still one busy edge
  tracker.signal('turn-end');
  assert.equal(tracker.busy, false);
  assert.deepEqual(busyLog, [true, false]);
  assert.equal(turnEnds(), 1);
  // A turn-end while idle (e.g. after an interrupt was detected) still
  // refreshes pending.
  tracker.signal('turn-end');
  assert.deepEqual(busyLog, [true, false]);
  assert.equal(turnEnds(), 2);
});

test('an interrupt key followed by silence ends the turn', (t) => {
  const { tracker, busyLog, turnEnds, tick } = setup(t);
  tracker.signal('turn-start');
  tracker.input('\x1b');
  tracker.output(); // the TUI redraws once after the interrupt...
  tick(999);
  assert.equal(tracker.busy, true);
  tick(1); // ...then stays quiet
  assert.equal(tracker.busy, false);
  assert.deepEqual(busyLog, [true, false]);
  assert.equal(turnEnds(), 1);
});

test('a key the agent keeps drawing through (no interrupt) keeps the turn busy', (t) => {
  const { tracker, turnEnds, tick } = setup(t);
  tracker.signal('turn-start');
  tracker.input('\x03');
  // The spinner keeps animating past the window: never quiet long enough.
  for (let i = 0; i < 30; i++) {
    tick(300);
    tracker.output();
  }
  tick(5000); // the window is over: a later silence is not an interrupt
  assert.equal(tracker.busy, true);
  assert.equal(turnEnds(), 0);
});

test('keys while idle, and ordinary keys while busy, arm nothing', (t) => {
  const { tracker, busyLog, tick } = setup(t);
  tracker.input('\x1b');
  tick(5000);
  tracker.signal('turn-start');
  tracker.input('h');
  tracker.input('\r');
  tick(5000);
  assert.equal(tracker.busy, true);
  assert.deepEqual(busyLog, [true]);
});

test('a new prompt disarms a pending interrupt check', (t) => {
  const { tracker, tick } = setup(t);
  tracker.signal('turn-start');
  tracker.input('\x1b');
  tracker.signal('turn-start');
  tick(5000);
  assert.equal(tracker.busy, true);
});

test('exit ends the turn once and ignores everything after', (t) => {
  const { tracker, busyLog, turnEnds, tick } = setup(t);
  tracker.signal('turn-start');
  tracker.input('\x1b');
  tracker.exit();
  assert.deepEqual(busyLog, [true, false]);
  assert.equal(turnEnds(), 1);
  tick(5000); // the armed check was cancelled
  tracker.exit();
  tracker.signal('turn-start');
  assert.equal(tracker.busy, false);
  assert.equal(turnEnds(), 1);
});

test('exit while idle still refreshes pending (edits right before the exit)', (t) => {
  const { tracker, busyLog, turnEnds } = setup(t);
  tracker.exit();
  assert.deepEqual(busyLog, []);
  assert.equal(turnEnds(), 1);
});

test('deferred turn context (Grok): built at the first tool call, handed out once', () => {
  const ctx = createDeferredTurnContext();
  assert.equal(ctx.toolUse(), undefined, 'nothing before a prompt');
  let builds = 0;
  ctx.prompt(() => {
    builds++;
    return 'note 1';
  });
  assert.equal(builds, 0, 'not built at the prompt');
  assert.equal(ctx.toolUse(), 'note 1');
  assert.equal(ctx.toolUse(), undefined, 'once per turn');
  assert.equal(builds, 1);
  ctx.prompt(() => '');
  assert.equal(ctx.toolUse(), undefined, 'an empty note is no context');
});

test('deferred turn context: a turn without a tool call never builds it; the next prompt replaces it', () => {
  const ctx = createDeferredTurnContext();
  let told = false;
  ctx.prompt(() => {
    told = true;
    return 'apply mode changed';
  });
  ctx.turnEnd();
  assert.equal(ctx.toolUse(), undefined);
  assert.equal(told, false, 'still untold: the next prompt builds it again');
  ctx.prompt(() => 'first');
  ctx.prompt(() => 'second');
  assert.equal(ctx.toolUse(), 'second');
});
