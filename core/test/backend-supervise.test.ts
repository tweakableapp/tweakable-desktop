// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The pure backend-supervision helpers: free-port allocation, health-gate
// timeout, crash-retry/backoff.
//
// Tests APP-TEMPLATE code (starter-app/electron/backend-supervise.cjs) from
// the CORE side - see backend-guard.test.ts for why the provided suite
// deliberately lives here and not in the malleable app payload. The helpers
// live apart from starter-app/electron/main.cjs so they run with no Electron
// and no real backend: the health loop takes its clock + delay + probe
// injected, so the timeout case is deterministic and instant instead of a real
// 20s (or 120s, for the dev server) wait.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import net from 'node:net';
// core/test -> ../../starter-app/electron: the app template's supervision
// helpers we ship.
import {
  DEFAULTS,
  freeLoopbackPort,
  waitUntilHealthy,
  healthGate,
  crashRetriesExhausted,
  crashBackoffMs,
} from '../../starter-app/electron/backend-supervise.cjs';

/**
 * A deterministic fake clock: now() reads a counter that only advances when
 * delay() is awaited.
 */
function fakeClock(): { now: () => number; delay: (ms: number) => Promise<void> } {
  let t = 0;
  return {
    now: () => t,
    delay: async (ms: number) => {
      t += ms;
    },
  };
}

// --- free-port allocation ----------------------------------------------------

test('freeLoopbackPort returns a usable, actually-free loopback port', async () => {
  const port = await freeLoopbackPort();
  assert.equal(typeof port, 'number');
  assert.ok(port > 0 && port < 65536, `port in range: ${port}`);
  // It must really be bindable (the whole point - the backend then listens on
  // it).
  await new Promise<void>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()));
  });
});

// --- health-gate loop --------------------------------------------------------

test('waitUntilHealthy resolves true the moment the probe first succeeds', async () => {
  const clock = fakeClock();
  let calls = 0;
  const probe = async (): Promise<boolean> => ++calls >= 3; // false, false, true
  const ok = await waitUntilHealthy(probe, { timeoutMs: 10_000, pollMs: 200, ...clock });
  assert.equal(ok, true);
  assert.equal(calls, 3, 'stops probing as soon as it is healthy');
});

test('waitUntilHealthy resolves true immediately without ever delaying', async () => {
  const clock = fakeClock();
  let delays = 0;
  const ok = await waitUntilHealthy(async () => true, {
    timeoutMs: 10_000,
    pollMs: 200,
    now: clock.now,
    delay: async () => {
      delays++;
    },
  });
  assert.equal(ok, true);
  assert.equal(delays, 0, 'a healthy-on-first-probe backend is never made to wait');
});

test('waitUntilHealthy gives up (false) once the timeout elapses', async () => {
  const clock = fakeClock();
  let calls = 0;
  const probe = async (): Promise<boolean> => {
    calls++;
    return false; // never becomes healthy
  };
  const ok = await waitUntilHealthy(probe, { timeoutMs: 1000, pollMs: 200, ...clock });
  assert.equal(ok, false);
  // deadline = 1000; probes at t = 0,200,400,600,800 then t hits 1000 and the
  // loop exits.
  assert.equal(calls, 5, 'polls at the interval until the deadline, then stops');
});

test('waitUntilHealthy hands each probe the time left before the deadline', async () => {
  const clock = fakeClock();
  const left: number[] = [];
  const ok = await waitUntilHealthy(
    async (leftMs: number): Promise<boolean> => {
      left.push(leftMs);
      return false;
    },
    { timeoutMs: 1000, pollMs: 400, ...clock },
  );
  assert.equal(ok, false);
  assert.deepEqual(left, [1000, 600, 200]);
});

test('healthGate: the built server retries short tries within 20s', () => {
  const gate = healthGate('adapter-node');
  assert.equal(gate.timeoutMs, 20_000);
  assert.equal(gate.tryMs(19_000), 1_500, 'one try stays short, whatever is left');
  assert.deepEqual(healthGate(null).timeoutMs, 20_000, 'not started yet = the built gate');
});

test('healthGate: the dev server may spend the whole time left on one try', () => {
  const gate = healthGate('vite-dev');
  assert.equal(gate.timeoutMs, 120_000);
  // The measured case (Tweak Quest's copy, ARM64 Windows): Vite listens ~8s
  // after the spawn, its first GET / answers 17-26s later - a 1.5s try never
  // saw it, a try with the time left does.
  assert.equal(gate.tryMs(112_000), 112_000);
  assert.equal(gate.tryMs(0), 1, 'never a zero (= no) socket timeout');
});

test('the dev gate lets a slow first render through, the old 1.5s tries never did', async () => {
  // A dev server listening at t = 8s whose first answer takes 26s: a try
  // started before 8s is refused at once, the first try after it answers
  // 26s later - unless its own timeout cuts it first.
  const run = async (servingKind: string): Promise<{ ok: boolean; at: number }> => {
    const clock = fakeClock();
    const gate = healthGate(servingKind);
    const probe = async (leftMs: number): Promise<boolean> => {
      if (clock.now() < 8_000) return false; // refused: nothing listens yet
      const tryMs = gate.tryMs(leftMs);
      if (tryMs < 26_000) {
        await clock.delay(tryMs); // timed out before the render answered
        return false;
      }
      await clock.delay(26_000);
      return true;
    };
    const ok = await waitUntilHealthy(probe, {
      timeoutMs: gate.timeoutMs,
      pollMs: 200,
      ...clock,
    });
    return { ok, at: clock.now() };
  };
  // (its last 1.5s try may end past the 20s deadline, as it always could)
  assert.equal((await run('adapter-node')).ok, false);
  assert.deepEqual(await run('vite-dev'), { ok: true, at: 34_000 });
});

// --- crash-retry / backoff policy --------------------------------------------

test('crashBackoffMs escalates linearly with the attempt number', () => {
  assert.equal(crashBackoffMs(1, 500), 500);
  assert.equal(crashBackoffMs(2, 500), 1000);
  assert.equal(crashBackoffMs(3, 500), 1500);
  // Uses the default base when none is passed.
  assert.equal(crashBackoffMs(2), 2 * DEFAULTS.crashBackoffMs);
});

test('crashRetriesExhausted caps retries at crashMaxRetries', () => {
  assert.equal(crashRetriesExhausted(1, 3), false);
  assert.equal(crashRetriesExhausted(3, 3), false, 'the 3rd retry is still allowed');
  assert.equal(crashRetriesExhausted(4, 3), true, 'the 4th crash gives up');
  // Uses the default cap when none is passed.
  assert.equal(crashRetriesExhausted(DEFAULTS.crashMaxRetries + 1), true);
});

test('DEFAULTS carry the supervision tunables main.cjs runs with', () => {
  assert.deepEqual(DEFAULTS, {
    healthTimeoutMs: 20_000,
    devHealthTimeoutMs: 120_000,
    healthTryMs: 1_500,
    healthPollMs: 200,
    crashMaxRetries: 3,
    crashBackoffMs: 500,
  });
});
