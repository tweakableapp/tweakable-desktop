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
// 20s wait.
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
    healthPollMs: 200,
    crashMaxRetries: 3,
    crashBackoffMs: 500,
  });
});
