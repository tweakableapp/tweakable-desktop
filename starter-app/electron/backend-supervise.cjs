//==============================================================================
// backend-supervise.cjs - the PURE parts of the app backend's spawn +
// supervision.
// Kept out of main.cjs so the health-gate loop, the free-port allocation, and
// the crash-retry/backoff policy can be unit-tested without booting Electron or
// spawning a real backend. main.cjs keeps the effectful orchestration
// (spawn/kill/wire stdio/reload the window) and calls into these.
//
// Plain CommonJS, like main.cjs. No Electron, no module-level mutable state:
// every function is a pure function of its arguments (the health loop takes its
// clock + delay + probe injected, so tests are deterministic and instant).
//==============================================================================

const net = require('node:net');

/**
 * The supervision tunables, used when a caller passes none: main.cjs relies on
 * them, tests pass their own tiny values instead.
 */
const DEFAULTS = {
  /**
   * give the built server this long to answer before declaring failure
   */
  healthTimeoutMs: 20_000,
  /**
   * the dev server's gate: its FIRST answer renders the whole page through
   * Vite (measured 17-26 s for a big app on a slow machine, after a cold
   * dependency re-optimization), so it gets far longer - still under the
   * core's 150 s wait for a throwaway copy's window
   */
  devHealthTimeoutMs: 120_000,
  /**
   * how long ONE try of the built server may take to answer
   */
  healthTryMs: 1_500,
  /**
   * how often to re-probe while waiting
   */
  healthPollMs: 200,
  /**
   * respawn at most this many times before giving up
   */
  crashMaxRetries: 3,
  /**
   * base backoff; the Nth retry waits N * this
   */
  crashBackoffMs: 500,
};

const realDelay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A free loopback TCP port: bind :0, read the assigned port, release it. A tiny
 * race is acceptable on loopback - the health check catches a failure and the
 * supervisor respawns.
 */
function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('could not get a free port'))));
    });
  });
}

/**
 * Poll `probe` (an async (leftMs) => boolean, given the time left before the
 * deadline) until it succeeds or the deadline passes. Returns true the moment
 * the probe first succeeds, false if the timeout elapses first. The clock
 * (`now`) and `delay` are injected (defaulting to the real ones) so tests drive
 * it with a fake clock and get a deterministic, instant result. main.cjs's
 * waitHealthy wraps it with its ping probe.
 */
async function waitUntilHealthy(probe, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.healthTimeoutMs;
  const pollMs = opts.pollMs ?? DEFAULTS.healthPollMs;
  const delay = opts.delay ?? realDelay;
  const now = opts.now ?? Date.now;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    if (await probe(deadline - now())) return true;
    await delay(pollMs);
  }
  return false;
}

/**
 * The health gate for the server being started ('vite-dev' or
 * 'adapter-node', main.cjs's servingKind): its total time and how long one
 * try may wait for an answer, given the time left. The built server answers
 * in milliseconds, so a short try is retried. The dev server's first answer
 * is a full render: a short try could never see it, so one try may wait for
 * all the time left. A port nobody listens on yet still fails at once, so
 * the gate keeps polling until the dev server is up.
 */
function healthGate(servingKind, defaults = DEFAULTS) {
  if (servingKind === 'vite-dev') {
    return {
      timeoutMs: defaults.devHealthTimeoutMs,
      tryMs: (leftMs) => Math.max(1, leftMs),
    };
  }
  return { timeoutMs: defaults.healthTimeoutMs, tryMs: () => defaults.healthTryMs };
}

/**
 * The crash-retry policy (main.cjs increments a crash counter on each
 * unexpected backend exit).
 *   - crashRetriesExhausted(attempt): give up once we have passed
 *     crashMaxRetries.
 *   - crashBackoffMs(attempt): the escalating wait before the Nth respawn (N *
 *     base).
 * attempt is 1-based (the 1st crash is attempt 1).
 */
function crashRetriesExhausted(attempt, maxRetries = DEFAULTS.crashMaxRetries) {
  return attempt > maxRetries;
}

function crashBackoffMs(attempt, backoffMs = DEFAULTS.crashBackoffMs) {
  return backoffMs * attempt;
}

module.exports = {
  DEFAULTS,
  freeLoopbackPort,
  waitUntilHealthy,
  healthGate,
  crashRetriesExhausted,
  crashBackoffMs,
};
