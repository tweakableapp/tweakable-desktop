// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// App-process supervision and marker routing (app-process.ts). app-process.ts
// spawns + supervises the app's OWN process (the load-bearing airgap link: the
// core launches the approved dist tree, never the work tree). We drive it with
// a stub "app" - plain node running a generated script that prints the real
// marker lines the starter app's electron/main.cjs prints and echoes the
// core->app stdin commands - so the whole supervisor (marker routing, restart,
// soft-reload fallback, exit classification, stop-suppresses-onExit) is
// exercised with no Electron and no display.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLineSplitter,
  bookmarksJson,
  changedLine,
  officialLine,
  officialNameLine,
  startAppProcess,
  killAppTree,
  SUMMON_DRAFT_MAX,
  parseSummonChat,
  APP_CONTEXT_MAX,
  type AppProcessDeps,
  type AppWindowBounds,
} from '../src/app-process.ts';

/**
 * The stub app. STUB_MODE (inherited via the child env) picks its behaviour:
 *   alive            - print the window/summon/open-review markers, then stay
 *                      up echoing each stdin line back as "STDIN:<line>" (so we
 *                      can assert core->app commands).
 *   exit-after-show  - print the window marker, then exit(3) (a crash AFTER
 *                      showing a window).
 *   exit-before-show - exit(4) immediately (an early failure, never showed a
 *                      window).
 *   quit-nonzero     - print the window marker + the quit marker, then exit(7)
 *                      (a deliberate quit whose exit code came back nonzero -
 *                      the Windows wedge aftermath).
 *   quit-wedge       - print the window marker + the quit marker, then NEVER
 *                      exit (a fully wedged shutdown; the supervisor's deadline
 *                      must kill it).
 *   polite           - like alive, but prints the quit marker on SIGTERM before
 *                      exiting - mimicking the real app's before-quit handler,
 *                      which runs on a core-initiated kill (restart/stop) just
 *                      like on a user quit.
 *   stubborn         - like alive, but IGNORES SIGTERM - only the supervisor's
 *                      SIGKILL fallback can end it (a fallback gated on
 *                      proc.killed would never fire: that flag is true the
 *                      moment SIGTERM is sent).
 *   draft            - prints summon markers carrying a `draft` (with + without
 *                      window bounds), then a non-string draft, which must be a
 *                      plain summon.
 *   supports         - like alive, but first announces the optional
 *                      reload-page + open-files commands.
 *   reload-done      - announces reload-page + reload-done, and answers a
 *                      soft-reload / reload-page with the reload-done marker
 *                      400ms later (the backend restart + page load).
 *   reload-done-mute - announces reload-done but never answers (the core must
 *                      not wait forever).
 *   stopping         - like alive, but announces `stopping`, answers
 *                      `tweakable:stopping` with the ack marker, and on SIGTERM
 *                      reports (synchronously) whether the ack went first.
 *   stopping-mute    - announces `stopping` but never answers it (the core must
 *                      not wait forever).
 *   default-handler  - asks the default-handler question, announces
 *                      open-system-page, asks again (and echoes stdin).
 *   context          - prints context markers: a text on several lines, an
 *                      over-long one, a non-string (ignored), an empty one
 *                      (cleared), then a log line.
 *   deaf             - like alive, but closes its stdin at once: what the core
 *                      writes there fails (EPIPE), as it does for an app that
 *                      died a moment before a command.
 *   chunky           - like alive, but writes its log lines + markers in ONE
 *                      chunk, with the open-license marker cut in two (its tail
 *                      comes in a second chunk).
 *   capture          - like alive, and answers the core's channel (fd 3,
 *                      app-capture.ts): a 1x1 PNG for the first capture request
 *                      (echoing what it was asked), "minimized" after that.
 */
const STUB = `
const MODE = process.env.STUB_MODE;
if (MODE === 'capture') {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const sock = new (require('net').Socket)({ fd: 3, readable: true, writable: true });
  let b = '';
  let n = 0;
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    b += d;
    let i;
    while ((i = b.indexOf('\\n')) >= 0) {
      const cmd = JSON.parse(b.slice(0, i));
      b = b.slice(i + 1);
      n++;
      const reply = n === 1
        ? { ok: true, png: PNG, title: 'Stub ' + cmd.cmd + ' ' + cmd.maxEdge, width: 1, height: 1 }
        : { ok: false, reason: 'minimized' };
      sock.write(JSON.stringify({ ...reply, id: cmd.id }) + '\\n');
    }
  });
  sock.on('error', () => {});
}
let acked = false;
if (MODE === 'stopping' || MODE === 'stopping-mute') {
  process.on('SIGTERM', () => {
    require('fs').writeSync(1, '[stub] sigterm acked=' + acked + '\\n');
    process.exit(0);
  });
}
if (MODE === 'exit-before-show') { process.exit(4); }
if (MODE === 'deaf') { require('fs').closeSync(0); }
if (MODE === 'polite') {
  process.on('SIGTERM', () => { console.log('[app] quitting'); process.exit(0); });
}
if (MODE === 'stubborn') { process.on('SIGTERM', () => {}); }
if (MODE === 'draft') {
  console.log('[app] summon assistant ' + JSON.stringify({ x: 1, y: 2, width: 3, height: 4, draft: 'Add a due date\\nplease' }));
  console.log('[app] summon assistant ' + JSON.stringify({ draft: 'x'.repeat(5000) }));
  console.log('[app] summon assistant ' + JSON.stringify({ draft: 42 }));
  setInterval(() => {}, 1000);
} else if (MODE === 'settings') {
  console.log('[app] open settings ' + JSON.stringify({ x: 1, y: 2, width: 3, height: 4, section: 'ai' }));
  console.log('[app] open settings');
  console.log('[app] open settings ' + JSON.stringify({ section: 'Not/A-Section' }));
  setInterval(() => {}, 1000);
} else if (MODE === 'default-handler') {
  console.log('[app] default handler ' + JSON.stringify({ id: '1', scheme: 'mailto', action: 'set' }));
  console.log('[app] supports: open-system-page');
  console.log('[app] default handler ' + JSON.stringify({ id: '2', scheme: 'mailto', action: 'set' }));
  process.stdin.on('data', (d) => process.stdout.write('STDIN:' + d));
  setInterval(() => {}, 1000);
} else if (MODE === 'start-at-login') {
  console.log('[app] start at login ' + JSON.stringify({ id: '1', action: 'status' }));
  console.log('[app] start at login ' + JSON.stringify({ id: '2', action: 'sideways' }));
  console.log('[app] start at login ' + JSON.stringify({ id: '3', action: 'off' }));
  process.stdin.on('data', (d) => process.stdout.write('STDIN:' + d));
  setInterval(() => {}, 1000);
} else if (MODE === 'context') {
  console.log('[app] context ' + JSON.stringify({ text: '  The player is in room 3,\\n\\tThe high ledge ' }));
  console.log('[app] context ' + JSON.stringify({ text: 'y'.repeat(3000) }));
  console.log('[app] context ' + JSON.stringify({ text: 42 }));
  console.log('[app] context ' + JSON.stringify({ text: '' }));
  console.log('[stub] after context');
  setInterval(() => {}, 1000);
} else if (MODE === 'chunky') {
  process.stdout.write('[stub] before\\n[app] window shown\\n' +
    '[app] summon assistant {"x":1,"y":2,"width":3,"height":4}\\n[app] open review\\n[app] open lic');
  setTimeout(() => process.stdout.write('ense {"x":10,"y":20,"width":800,"height":600}\\n[stub] after\\n'), 100);
} else {
  console.log('[stub] default lang=' + process.env.TWEAKABLE_DEFAULT_LANG);
  console.log('[stub] data dir=' + process.env.TWEAKABLE_APP_DIR);
  console.log('[stub] source dir=' + process.env.TWEAKABLE_APP_SOURCE_DIR);
  console.log('[stub] start hidden=' + (process.env.TWEAKABLE_START_HIDDEN || ''));
  if (MODE === 'supports') console.log('[app] supports: reload-page open-files');
  if (MODE === 'reload-done' || MODE === 'reload-done-mute') {
    console.log('[app] supports: reload-page reload-done');
  }
  if (MODE === 'stopping' || MODE === 'stopping-mute') console.log('[app] supports: stopping');
  console.log('[app] window shown');
  if (MODE === 'exit-after-show') { process.exit(3); }
  if (MODE === 'quit-nonzero') { console.log('[app] quitting'); process.exit(7); }
  if (MODE === 'quit-wedge') { console.log('[app] quitting'); setInterval(() => {}, 1000); }
  if (MODE === 'exit-wedge') {
    console.log('[app] quitting');
    setTimeout(() => { console.log('[app] exiting'); setInterval(() => {}, 1000); }, 100);
  }
  console.log('[app] summon assistant');
  console.log('[app] open review');
  console.log('[app] open license ' + JSON.stringify({ x: 10, y: 20, width: 800, height: 600 }));
}
let buf = '';
(MODE === 'deaf' ? new (require('events'))() : process.stdin).on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line) console.log('STDIN:' + line);
    if (MODE === 'reload-done' && (line === 'tweakable:soft-reload' || line === 'tweakable:reload-page')) {
      setTimeout(() => console.log('[app] reload done'), 400);
    }
    if (line === 'tweakable:stopping') {
      acked = true;
      if (MODE === 'stopping') console.log('[app] stopping ok');
    }
    // Mimic the real app announcing the server it brought up in response to a runtime switch,
    // so awaitServer()/effectiveServer can be exercised (the '[app] serving:' marker).
    const m = line.match(/^tweakable:set-runtime (\\w+)/);
    if (m) console.log('[app] serving: ' + (m[1] === 'dev' ? 'vite-dev' : 'adapter-node'));
  }
});
setInterval(() => {}, 1000); // stay alive until the supervisor kills us
`;

/**
 * Windows has no catchable SIGTERM: child.kill() terminates the process
 * outright, so the stub's "[stub] sigterm acked=" line exists on POSIX only.
 * There the stop's timing is the evidence (the ack ended its wait, then it
 * killed).
 */
const SIGTERM_HANDLED = process.platform !== 'win32';

function makeStub(t: { after: (fn: () => void) => void }, mode: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-appproc-'));
  fs.writeFileSync(path.join(dir, 'index.js'), STUB);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: 'index.js' }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.STUB_MODE = mode; // inherited by the spawned child (deps.env spreads process.env)
  return dir;
}

/**
 * The shape app-process reports for an unexpected exit (matches
 * AppProcessDeps.onExit).
 */
type ExitInfo = { code: number | null; signal: NodeJS.Signals | null; showedWindow: boolean };

/**
 * Start a supervisor AND register a t.after stop, so the stub child dies even
 * when the test throws before its own stop() (e.g. a waitFor timeout under
 * load). Without this net a leaked alive stub keeps this file's node:test
 * process from ever exiting - node --test runs with process isolation and no
 * test timeout, so the WHOLE suite hangs with zero output. stop() is
 * idempotent; tests still call it explicitly where the stop is the point.
 */
function supervise(
  t: { after: (fn: () => void | Promise<void>) => void },
  deps: AppProcessDeps,
): ReturnType<typeof startAppProcess> {
  const app = startAppProcess(deps);
  t.after(() => app.stop());
  return app;
}

/**
 * A collector over the supervisor's callbacks, with waitFor(predicate) polling.
 */
function collector() {
  const logs: string[] = [];
  const state = {
    windowShownCount: 0,
    summons: 0,
    openReviews: 0,
    openLicenses: 0,
    lastLicenseBounds: undefined as AppWindowBounds | undefined,
    quitStarts: 0,
    exits: [] as ExitInfo[],
  };
  const deps = (distDir: string, extra: Partial<AppProcessDeps> = {}): AppProcessDeps => ({
    electronBinary: process.execPath, // run the stub with plain node in place of Electron
    // dev-path spawn: `node <distDir>` (the stub); packaged --run-app-dist
    // needs the real core
    packaged: false,
    distDir,
    dataDir: distDir,
    sourceDir: distDir,
    nodeFile: 'node',
    nodeArgs: [],
    nodeEnv: {},
    coreVersion: '0.0.0-test',
    license: '',
    onLog: (_l, m) => logs.push(m),
    onWindowShown: () => state.windowShownCount++,
    onSummon: () => state.summons++,
    onOpenReview: () => state.openReviews++,
    onOpenLicense: (b) => {
      state.openLicenses++;
      state.lastLicenseBounds = b;
    },
    onQuitStarted: () => state.quitStarts++,
    onExit: (info) => state.exits.push(info),
    ...extra,
  });
  // A generous default: under heavy load a stub spawn can take >5s. A timeout
  // throw would leak the child without supervise()'s t.after net.
  const waitFor = async (pred: () => boolean, ms = 15000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('waitFor timed out; logs=' + JSON.stringify(logs));
  };
  return { logs, state, deps, waitFor };
}

/**
 * The stub's "STDIN:<line>" echoes, one per LINE. onLog receives raw stdout
 * CHUNKS, and one chunk can hold several lines - e.g. "[app] serving: vite-dev"
 * (the stub's reply to set-runtime) followed by the next echoes - so filtering
 * whole messages on startsWith('STDIN:') would intermittently drop them.
 */
function stdinEchoes(logs: string[]): string[] {
  return logs
    .flatMap((m) => m.split('\n'))
    .map((l) => l.trim())
    .filter((l) => l.startsWith('STDIN:'));
}

test('routes the app->core markers: window shown, summon, open review, open license', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(
    () =>
      c.state.windowShownCount >= 1 &&
      c.state.summons >= 1 &&
      c.state.openReviews >= 1 &&
      c.state.openLicenses >= 1,
  );
  assert.equal(c.state.summons, 1);
  assert.equal(c.state.openReviews, 1);
  assert.equal(c.state.openLicenses, 1);
  // The open-license marker carries the app window bounds (like summon) so the
  // assistant can center over the app - they must be parsed off the marker
  // line.
  assert.deepEqual(c.state.lastLicenseBounds, { x: 10, y: 20, width: 800, height: 600 });
  // Pure signal markers are not echoed into the core's log.
  assert.equal(
    c.logs.some((m) => m.trim() === '[app] summon assistant'),
    false,
  );
  assert.equal(
    c.logs.some((m) => m.includes('[app] open license')),
    false,
  );
  await app.stop();
});

test('capture: a screenshot over the app process private channel (fd 3), and what it reports', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'capture')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  const shot = await app.capture();
  assert.equal(shot.ok, true);
  if (shot.ok) {
    // The request: a capture, at the models' size.
    assert.equal(shot.title, 'Stub capture 1568');
    assert.deepEqual([shot.width, shot.height], [1, 1]);
    assert.deepEqual([...shot.png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  }
  assert.deepEqual(await app.capture(), { ok: false, reason: 'minimized' });
  await app.stop();
  assert.deepEqual(await app.capture(), { ok: false, reason: 'not-running' });
});

test('a summon marker can ask for the chat itself (a literal true only)', () => {
  const m = '[app] summon assistant';
  assert.equal(parseSummonChat(`${m} {"x":1,"y":2,"width":3,"height":4,"chat":true}`), true);
  assert.equal(parseSummonChat(`${m} {"chat":true}`), true);
  // A plain summon: the bare marker, no flag, a non-true value, a cut chunk.
  assert.equal(parseSummonChat(m), false);
  assert.equal(parseSummonChat(`${m} {"x":1,"y":2,"width":3,"height":4}`), false);
  assert.equal(parseSummonChat(`${m} {"chat":"yes"}`), false);
  assert.equal(parseSummonChat(`${m} {"chat":tr`), false);
});

test('a summon marker can carry a draft for the message box (capped, strings only)', async (t) => {
  const c = collector();
  const calls: { bounds?: unknown; draft?: string }[] = [];
  const app = supervise(
    t,
    c.deps(makeStub(t, 'draft'), {
      onSummon: (bounds, draft) => calls.push({ bounds, draft }),
    }),
  );
  await c.waitFor(() => calls.length >= 3);
  // With window bounds: both are parsed off the one line, the newline survives
  // the JSON escape.
  assert.deepEqual(calls[0], {
    bounds: { x: 1, y: 2, width: 3, height: 4 },
    draft: 'Add a due date\nplease',
  });
  // Without bounds (no window yet): the draft alone, cut to SUMMON_DRAFT_MAX.
  assert.equal(calls[1].bounds, undefined);
  assert.equal(calls[1].draft, 'x'.repeat(SUMMON_DRAFT_MAX));
  // Not a string: a plain summon.
  assert.deepEqual(calls[2], { bounds: undefined, draft: undefined });
  // A marker carrying a draft is a signal, never echoed into the core's log.
  assert.equal(
    c.logs.some((m) => m.includes('Add a due date') || m.includes('xxxxxxxxxx')),
    false,
  );
  await app.stop();
});

test('an open-settings marker can name the Settings section (short lowercase ids only)', async (t) => {
  const c = collector();
  const calls: { bounds?: unknown; section?: string }[] = [];
  const app = supervise(
    t,
    c.deps(makeStub(t, 'settings'), {
      onOpenSettings: (bounds, section) => calls.push({ bounds, section }),
    }),
  );
  await c.waitFor(() => calls.length >= 3);
  // Bounds + section, both parsed off the one line.
  assert.deepEqual(calls[0], { bounds: { x: 1, y: 2, width: 3, height: 4 }, section: 'ai' });
  // The bare marker: open Settings on its first section.
  assert.deepEqual(calls[1], { bounds: undefined, section: undefined });
  // Not a short lowercase id: dropped (the panel opens its first section).
  assert.deepEqual(calls[2], { bounds: undefined, section: undefined });
  // A pure signal, never echoed into the core's log.
  assert.equal(
    c.logs.some((m) => m.includes('open settings')),
    false,
  );
  await app.stop();
});

test('a default-handler request says whether the app opens the system page itself', async (t) => {
  const c = collector();
  const calls: { id: string; appOpensPage: boolean }[] = [];
  const app = supervise(
    t,
    c.deps(makeStub(t, 'default-handler'), {
      onDefaultHandler: (req, reply, appOpensPage) => {
        calls.push({ id: req.id, appOpensPage });
        reply({ id: req.id, scheme: req.scheme, state: 'not-default', opened: true });
      },
    }),
  );
  await c.waitFor(() => calls.length >= 2);
  // Before the app announced open-system-page, the core opens the page itself;
  // after it, the page goes back to the app.
  assert.deepEqual(calls, [
    { id: '1', appOpensPage: false },
    { id: '2', appOpensPage: true },
  ]);
  // The replies reach the app's stdin.
  await c.waitFor(() =>
    c.logs.some((m) => m.includes('STDIN:tweakable:default-handler {"id":"2"')),
  );
  await app.stop();
});

test('a start-at-login request reaches the core, its reply the app; a bad one is dropped', async (t) => {
  const c = collector();
  const calls: { id: string; action: string }[] = [];
  const app = supervise(
    t,
    c.deps(makeStub(t, 'start-at-login'), {
      onStartAtLogin: (req, reply) => {
        calls.push({ id: req.id, action: req.action });
        reply({ id: req.id, state: req.action === 'off' ? 'off' : 'on' });
      },
    }),
  );
  await c.waitFor(() => calls.length >= 2);
  assert.deepEqual(calls, [
    { id: '1', action: 'status' },
    { id: '3', action: 'off' },
  ]);
  await c.waitFor(() =>
    c.logs.some((m) => m.includes('STDIN:tweakable:start-at-login {"id":"3","state":"off"}')),
  );
  // A request is not a log line.
  assert.ok(!c.logs.some((m) => m.startsWith('[app] start at login')));
  await app.stop();
});

test('a context marker reports what the user is looking at (one line, capped, cleared)', async (t) => {
  const c = collector();
  const calls: string[] = [];
  const app = supervise(
    t,
    c.deps(makeStub(t, 'context'), { onContext: (text) => calls.push(text) }),
  );
  await c.waitFor(() => c.logs.some((m) => m.includes('[stub] after context')));
  // '' first: a new app process drops the previous one's context. Then the text
  // on one line, the over-long one cut, the non-string ignored, the empty one =
  // cleared.
  assert.deepEqual(calls, [
    '',
    'The player is in room 3, The high ledge',
    'y'.repeat(APP_CONTEXT_MAX),
    '',
  ]);
  // A pure signal, never echoed into the core's log.
  assert.equal(
    c.logs.some((m) => m.includes('[app] context')),
    false,
  );
  await app.stop();
});

test('a command written to an app that no longer reads its stdin is dropped, never an uncaught error', async (t) => {
  // An app killed a moment before a command: the write fails later, as an
  // 'error' on the pipe. With no listener there, Node throws it as an uncaught
  // exception - in the core, Electron's blocking error box, which freezes it.
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'deaf')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => void uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => void process.off('uncaughtException', onUncaught));
  // Several writes over a moment: the first can still land in the pipe's
  // buffer, a later one meets the closed end.
  for (let i = 0; i < 10; i++) {
    app.setPending(i);
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(uncaught, []);
  assert.deepEqual(c.state.exits, []); // the app itself is still up
  await app.stop();
});

test('core->app stdin commands reach the running app (pending/busy/ai/devtools/soft-reload)', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);

  app.setPending(5);
  app.setBusy(true);
  app.setAiConnected(true);
  app.setChanged(true, 'Update to version 1.0.2');
  app.setBookmarks([{ row: 'before the show' }, { base: true }]);
  app.setOfficial('1.0.2', 'Tweakable Alarms');
  app.setOfficial('1.0.4', 'Bad\ntweakable:focus');
  app.setOfficial('1.0.3\ntweakable:focus');
  app.toggleDevTools();
  app.refreshIdentity();
  app.setRuntime('dev');
  app.signalApplying();
  await app.softReload(); // app alive -> writes the command over stdin, no respawn

  await c.waitFor(() => c.logs.some((m) => m.includes('STDIN:tweakable:soft-reload')));
  const echoed = stdinEchoes(c.logs).join('\n');
  assert.match(echoed, /STDIN:tweakable:pending 5/);
  assert.match(echoed, /STDIN:tweakable:busy 1/);
  assert.match(echoed, /STDIN:tweakable:ai 1/);
  assert.match(echoed, /STDIN:tweakable:changed 1 \{"row":"Update to version 1.0.2"\}/);
  assert.match(echoed, /STDIN:tweakable:bookmarks \[\{"row":"before the show"\},\{"base":true\}\]/);
  assert.match(
    echoed,
    /STDIN:tweakable:official-name Tweakable Alarms\nSTDIN:tweakable:official 1\.0\.2/,
  );
  // A name never carries a second command: its line break is a space.
  assert.match(echoed, /STDIN:tweakable:official-name Bad tweakable:focus\n/);
  assert.doesNotMatch(echoed, /STDIN:tweakable:focus/);
  // A version that is not a plain version string is never written.
  assert.doesNotMatch(echoed, /1\.0\.3/);
  assert.match(echoed, /STDIN:tweakable:toggle-devtools/);
  assert.match(echoed, /STDIN:tweakable:refresh-identity/);
  // The edit-mode vs stable-mode toggle: the core sends the target runtime over
  // the same channel, so the running app swaps its server in place (no full
  // relaunch).
  assert.match(echoed, /STDIN:tweakable:set-runtime dev/);
  assert.match(echoed, /STDIN:tweakable:applying/);
  assert.equal(c.state.windowShownCount, 1, 'soft reload did NOT respawn the process');
  await app.stop();
});

test('reloadPage: sent to an app that announced it, else the soft reload every app knows', async (t) => {
  // An app whose main.cjs never announced the command: the dev-server soft
  // reload.
  const old = collector();
  const oldApp = supervise(t, old.deps(makeStub(t, 'alive')));
  await old.waitFor(() => old.state.windowShownCount >= 1);
  await oldApp.reloadPage();
  await old.waitFor(() => stdinEchoes(old.logs).length > 0);
  assert.deepEqual(stdinEchoes(old.logs), ['STDIN:tweakable:soft-reload']);
  await oldApp.stop();
  // An app that announced `[app] supports: reload-page`: the page reload
  // itself.
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'supports')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await app.reloadPage();
  await c.waitFor(() => stdinEchoes(c.logs).length > 0);
  assert.deepEqual(stdinEchoes(c.logs), ['STDIN:tweakable:reload-page']);
  assert.equal(c.state.windowShownCount, 1, 'no respawn');
  await app.stop();
});

test('softReload / reloadPage: wait for the reloaded page of an app that announced reload-done', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'reload-done')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  // The Apply must not finish (and the assistant's indicator stop) while the
  // app is still reloading.
  for (const reload of [() => app.softReload(), () => app.reloadPage()]) {
    const t0 = Date.now();
    await reload();
    assert.ok(Date.now() - t0 >= 350, 'resolved only once the app reported the reload done');
  }
  assert.deepEqual(stdinEchoes(c.logs), [
    'STDIN:tweakable:soft-reload',
    'STDIN:tweakable:reload-page',
  ]);
  assert.ok(!c.logs.includes('[app] reload done'), 'the marker is a signal, not a log line');
  assert.equal(c.state.windowShownCount, 1, 'no respawn');
  await app.stop();
});

test('softReload: an app that never reports the reload done holds it only until the cap', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'reload-done-mute'), { reloadDoneMs: 300 }));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  const t0 = Date.now();
  await app.softReload();
  assert.ok(Date.now() - t0 >= 250, 'waited for the marker');
  assert.ok(c.logs.some((m) => m.includes('did not report its reload as done')));
  await app.stop();
  // An app that dies mid-reload releases the wait at once (no cap to sit out).
  const d = collector();
  const dying = supervise(t, d.deps(makeStub(t, 'reload-done-mute'), { reloadDoneMs: 30_000 }));
  await d.waitFor(() => d.state.windowShownCount >= 1);
  const pending = dying.softReload();
  await d.waitFor(() => stdinEchoes(d.logs).length >= 1);
  const t1 = Date.now();
  await dying.stop();
  await pending;
  assert.ok(Date.now() - t1 < 10_000, 'released by the exit, not the 30s cap');
});

test('openFiles: held until the app announces open-files, then sent as one command line', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'supports')));
  // Called right after spawn - before the app could announce anything: held,
  // then delivered.
  app.openFiles(['/music/a.mp3', '/music/b c.flac']);
  await c.waitFor(() => stdinEchoes(c.logs).length > 0);
  assert.deepEqual(stdinEchoes(c.logs), [
    'STDIN:tweakable:open-files ["/music/a.mp3","/music/b c.flac"]',
  ]);
  await app.stop();
});

test('openFiles: an app that never announced open-files gets nothing, and the log says why', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  app.openFiles(['/music/a.mp3']);
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await c.waitFor(() => c.logs.some((m) => m.includes('cannot receive opened files')));
  app.refreshIdentity(); // a later command still flows - and no open-files line went before it
  await c.waitFor(() => stdinEchoes(c.logs).length > 0);
  assert.deepEqual(stdinEchoes(c.logs), ['STDIN:tweakable:refresh-identity']);
  await app.stop();
});

test('setRuntime normalizes an unknown mode to stable (prod)', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  app.setRuntime('edit' as never); // anything not 'dev' -> 'prod'
  await c.waitFor(() =>
    stdinEchoes(c.logs).some((l) => l.startsWith('STDIN:tweakable:set-runtime')),
  );
  const echoed = stdinEchoes(c.logs)
    .filter((l) => l.startsWith('STDIN:tweakable:set-runtime'))
    .join('\n');
  assert.match(echoed, /STDIN:tweakable:set-runtime prod/);
  await app.stop();
});

test('parses the [app] serving marker: effectiveServer + awaitServer confirm a runtime switch', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  // Nothing announced yet - the core must treat the effective server as
  // unknown, not assume dev.
  assert.equal(app.effectiveServer, null);

  // Ask for edit-mode; the stub (like the real app) announces the server it
  // actually brought up. awaitServer must resolve with THAT next announcement -
  // this is what setRuntimeMode gates on.
  const confirm = app.awaitServer(5000);
  app.setRuntime('dev');
  assert.equal(await confirm, 'vite-dev');
  assert.equal(app.effectiveServer, 'vite-dev');

  // Switching to stable announces the built server.
  const confirmProd = app.awaitServer(5000);
  app.setRuntime('prod');
  assert.equal(await confirmProd, 'adapter-node');
  assert.equal(app.effectiveServer, 'adapter-node');

  // A switch the app never confirms (no new marker) resolves null within the
  // timeout, so the core rolls back instead of silently committing to a runtime
  // the app is not running.
  assert.equal(await app.awaitServer(200), null);
  // effectiveServer keeps its last known value after a timeout (it is not
  // cleared).
  assert.equal(app.effectiveServer, 'adapter-node');
  await app.stop();
});

test('setPending clamps a negative/NaN count to 0', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  app.setPending(-3);
  app.setPending(Number.NaN);
  // Count LINES, not log entries: two back-to-back stdin echoes can coalesce
  // into a single stdout chunk (one onLog call with an embedded newline),
  // especially under load.
  const pendingLines = (): string[] =>
    c.logs.flatMap((m) => m.split('\n')).filter((l) => l.startsWith('STDIN:tweakable:pending'));
  await c.waitFor(() => pendingLines().length >= 2);
  const pendings = pendingLines();
  assert.ok(
    pendings.every((m) => m.endsWith(' 0')),
    'negative/NaN clamp to 0: ' + pendings.join(),
  );
  await app.stop();
});

test('restart() respawns the app (a fresh window-shown) and is not reported as a crash', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await app.restart();
  await c.waitFor(() => c.state.windowShownCount >= 2);
  assert.equal(c.state.exits.length, 0, 'an intentional restart must not fire onExit');
  await app.stop();
});

// The app's data folder is NOT its app folder (app-data-dir.ts): the app gets
// the data folder as TWEAKABLE_APP_DIR (where every app looks for data.db) and
// the work tree as TWEAKABLE_APP_SOURCE_DIR.
test('passes the data folder as TWEAKABLE_APP_DIR and the app folder as TWEAKABLE_APP_SOURCE_DIR', async (t) => {
  const line = (logs: string[], start: string) =>
    logs.flatMap((m) => m.split('\n')).find((l) => l.startsWith(start));
  const c = collector();
  const dataDir = path.join(os.tmpdir(), 'tw-store', 'data');
  const sourceDir = path.join(os.tmpdir(), 'tw-user-apps', 'main');
  const app = supervise(t, c.deps(makeStub(t, 'alive'), { dataDir, sourceDir }));
  await c.waitFor(() => !!line(c.logs, '[stub] source dir='));
  assert.equal(line(c.logs, '[stub] data dir='), `[stub] data dir=${dataDir}`);
  assert.equal(line(c.logs, '[stub] source dir='), `[stub] source dir=${sourceDir}`);
  await app.stop();
});

// A new app starts in the assistant's language: TWEAKABLE_DEFAULT_LANG is read
// from the Core at EVERY spawn (a restart picks up a changed assistant
// language), only ever 'en' | 'fr', and 'en' when the Core gives none.
test('passes TWEAKABLE_DEFAULT_LANG from defaultLang() at each spawn, en when absent', async (t) => {
  const langs = (logs: string[]) =>
    logs.flatMap((m) => m.split('\n')).filter((l) => l.startsWith('[stub] default lang='));
  let lang: 'en' | 'fr' = 'fr';
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive'), { defaultLang: () => lang }));
  await c.waitFor(() => langs(c.logs).length >= 1);
  assert.deepEqual(langs(c.logs), ['[stub] default lang=fr']);
  lang = 'en';
  await app.restart();
  await c.waitFor(() => langs(c.logs).length >= 2);
  assert.equal(langs(c.logs)[1], '[stub] default lang=en');
  await app.stop();

  const c2 = collector();
  const app2 = supervise(t, c2.deps(makeStub(t, 'alive')));
  await c2.waitFor(() => langs(c2.logs).length >= 1);
  assert.deepEqual(langs(c2.logs), ['[stub] default lang=en']);
  await app2.stop();
});

// A background launch (`--background`): TWEAKABLE_START_HIDDEN=1 reaches the
// app only when startHidden() says so - main.ts consumes it, so only the first
// process starts hidden - and is never set otherwise (not even inherited from
// the Core's own env).
test('passes TWEAKABLE_START_HIDDEN only when startHidden() says so', async (t) => {
  const hidden = (logs: string[]) =>
    logs.flatMap((m) => m.split('\n')).filter((l) => l.startsWith('[stub] start hidden='));
  let first = true;
  const c = collector();
  const app = supervise(
    t,
    c.deps(makeStub(t, 'alive'), {
      startHidden: () => {
        const h = first;
        first = false;
        return h;
      },
    }),
  );
  await c.waitFor(() => hidden(c.logs).length >= 1);
  assert.deepEqual(hidden(c.logs), ['[stub] start hidden=1']);
  await app.restart();
  await c.waitFor(() => hidden(c.logs).length >= 2);
  assert.equal(hidden(c.logs)[1], '[stub] start hidden=');
  await app.stop();

  const prev = process.env.TWEAKABLE_START_HIDDEN;
  process.env.TWEAKABLE_START_HIDDEN = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.TWEAKABLE_START_HIDDEN;
    else process.env.TWEAKABLE_START_HIDDEN = prev;
  });
  const c2 = collector();
  const app2 = supervise(t, c2.deps(makeStub(t, 'alive')));
  await c2.waitFor(() => hidden(c2.logs).length >= 1);
  assert.deepEqual(hidden(c2.logs), ['[stub] start hidden=']);
  await app2.stop();
});

// A pipe hands the core chunks, not lines. Markers are matched line by line, so
// a log line sharing a chunk with a marker is still logged, several markers in
// one chunk each fire, and a marker cut in two still counts.
test('changedLine: the flag, the row when changed, the official version beside it', () => {
  assert.equal(changedLine(false), 'tweakable:changed 0');
  assert.equal(changedLine(false, 'Update to version 1.0.2'), 'tweakable:changed 0');
  assert.equal(changedLine(true), 'tweakable:changed 1');
  assert.equal(
    changedLine(true, '  Update to\nversion 1.0.2 '),
    'tweakable:changed 1 {"row":"Update to version 1.0.2"}',
  );
  assert.equal(
    changedLine(true, 'Official version 1.0.199', '1.0.199'),
    'tweakable:changed 1 {"row":"Official version 1.0.199","official":"1.0.199"}',
  );
  assert.equal(
    changedLine(true, 'x'.repeat(300), ' 1.0.1 '),
    `tweakable:changed 1 {"row":"${'x'.repeat(200)}","official":"1.0.1"}`,
  );
});

test('bookmarksJson: one-line labels, the base row kept unnamed, empty rows dropped, at most 20', () => {
  assert.equal(bookmarksJson([]), '[]');
  assert.equal(
    bookmarksJson([{ row: '  before\nthe   show ' }, { base: true }, { row: '' }, {}]),
    '[{"row":"before the show"},{"base":true}]',
  );
  assert.equal(
    bookmarksJson([{ row: 'x'.repeat(300), base: true }]),
    `[{"row":"${'x'.repeat(200)}"}]`,
  );
  const many = Array.from({ length: 30 }, (_, i) => ({ row: `v${i}` }));
  assert.equal((JSON.parse(bookmarksJson(many)) as unknown[]).length, 20);
});

test('officialLine: a plain version only, trimmed, nothing else reaches the app', () => {
  assert.equal(officialLine('1.0.2'), 'tweakable:official 1.0.2');
  assert.equal(officialLine(' 2.1.0-beta.1+b7 '), 'tweakable:official 2.1.0-beta.1+b7');
  assert.equal(officialLine(''), null);
  assert.equal(officialLine('1.0.3\ntweakable:focus'), null);
  assert.equal(officialLine('1.0 2'), null);
  assert.equal(officialLine('1'.repeat(65)), null);
});

test('officialNameLine: one line, control characters as spaces, at most 100 characters', () => {
  assert.equal(officialNameLine('Tweakable Alarms'), 'tweakable:official-name Tweakable Alarms');
  assert.equal(officialNameLine('  A\r\nB\tC\u2028D  '), 'tweakable:official-name A B C D');
  assert.equal(officialNameLine(' \n '), null);
  assert.equal(officialNameLine('x'.repeat(150)), `tweakable:official-name ${'x'.repeat(100)}`);
});

test('createLineSplitter: whole lines out of any chunking, incl. a UTF-8 character cut in two', () => {
  const out: string[] = [];
  const lines = createLineSplitter((l) => out.push(l));
  lines.push('a\nb\r\nc');
  assert.deepEqual(out, ['a', 'b']);
  lines.push('d\n');
  const e = Buffer.from('é\n', 'utf8');
  lines.push(e.subarray(0, 1));
  lines.push(e.subarray(1));
  lines.push('');
  lines.push('tail');
  assert.deepEqual(out, ['a', 'b', 'cd', 'é']);
  lines.flush();
  assert.deepEqual(out, ['a', 'b', 'cd', 'é', 'tail']);
  lines.flush();
  assert.equal(out.length, 5, 'a second flush hands out nothing');
});

test('markers sharing one chunk each fire, and the log lines beside them are kept', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'chunky')));
  await c.waitFor(() => c.state.openLicenses >= 1 && c.logs.includes('[stub] after'));
  assert.equal(c.state.windowShownCount, 1);
  assert.equal(c.state.summons, 1);
  assert.equal(c.state.openReviews, 1, 'a summon with bounds no longer hides the next marker');
  assert.deepEqual(c.state.lastLicenseBounds, { x: 10, y: 20, width: 800, height: 600 });
  assert.ok(c.logs.includes('[stub] before'), 'a log line in a marker chunk is not dropped');
  assert.ok(
    !c.logs.some((m) => m.includes('summon assistant') || m.includes('open license')),
    'the pure signals are still not echoed',
  );
  await app.stop();
});

test('an unexpected exit AFTER showing a window is reported with showedWindow:true', async (t) => {
  const c = collector();
  supervise(t, c.deps(makeStub(t, 'exit-after-show')));
  await c.waitFor(() => c.state.exits.length >= 1);
  assert.equal(c.state.exits[0].code, 3);
  assert.equal(c.state.exits[0].showedWindow, true, 'user-closed-after-show vs early failure');
});

test('an early failure BEFORE any window is reported with showedWindow:false', async (t) => {
  const c = collector();
  supervise(t, c.deps(makeStub(t, 'exit-before-show')));
  await c.waitFor(() => c.state.exits.length >= 1);
  assert.equal(c.state.exits[0].code, 4);
  assert.equal(c.state.exits[0].showedWindow, false, 'never showed a window = a real failure');
});

test('a nonzero exit AFTER the quit marker is reported as a clean user close', async (t) => {
  const c = collector();
  supervise(t, c.deps(makeStub(t, 'quit-nonzero')));
  await c.waitFor(() => c.state.exits.length >= 1);
  // exit(7) after '[app] quitting' - the deliberate quit wins over the nonzero
  // code.
  assert.deepEqual(c.state.exits[0], { code: 0, signal: null, showedWindow: true });
});

test('a wedged quit is force-killed at the deadline and reported as a clean user close', async (t) => {
  const c = collector();
  // The stub prints '[app] quitting' then never exits; a short deadline kills
  // its tree.
  supervise(t, c.deps(makeStub(t, 'quit-wedge'), { quitKillGraceMs: 300 }));
  await c.waitFor(() => c.state.exits.length >= 1);
  assert.deepEqual(c.state.exits[0], { code: 0, signal: null, showedWindow: true });
});

test(
  'a failed taskkill still kills the app: the direct child is killed outright (Windows)',
  {
    skip: process.platform !== 'win32' && 'the taskkill path is Windows-only',
  },
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    await new Promise((r) => child.once('spawn', r));
    const exited = new Promise((r) => child.once('exit', r));
    killAppTree(child, 'tw-no-such-taskkill-command'); // spawn error -> the fallback
    const outcome = await Promise.race([
      exited.then(() => 'exited'),
      new Promise((r) => setTimeout(() => r('still alive'), 10_000)),
    ]);
    if (outcome !== 'exited') child.kill('SIGKILL');
    assert.equal(outcome, 'exited');
  },
);

test('the exit marker shortens the deadline: a wedged final app.exit is killed fast', async (t) => {
  const c = collector();
  // '[app] quitting', then '[app] exiting' (its cleanup done) and a wedge -
  // like app.exit stuck in Chromium teardown on Windows. The long quit deadline
  // must NOT be what ends it.
  supervise(
    t,
    c.deps(makeStub(t, 'exit-wedge'), { quitKillGraceMs: 20_000, exitKillGraceMs: 300 }),
  );
  const t0 = Date.now();
  await c.waitFor(() => c.state.exits.length >= 1);
  assert.ok(Date.now() - t0 < 10_000, 'killed on the short exit deadline, not the 20s quit one');
  assert.deepEqual(c.state.exits[0], { code: 0, signal: null, showedWindow: true });
});

test('the quit marker fires onQuitStarted immediately, before the process dies', async (t) => {
  const c = collector();
  // A wedged quit with a long deadline: the marker must reach the core right
  // away (so it can hide the assistant window), NOT only once the process
  // finally exits / is force-killed.
  supervise(t, c.deps(makeStub(t, 'quit-wedge'), { quitKillGraceMs: 2000 }));
  await c.waitFor(() => c.state.quitStarts >= 1);
  assert.equal(c.state.quitStarts, 1);
  assert.equal(c.state.exits.length, 0, 'onQuitStarted precedes the (wedged) exit');
  await c.waitFor(() => c.state.exits.length >= 1); // the deadline kill still lands afterwards
});

test('a core-initiated restart/stop does NOT fire onQuitStarted despite the polite quit marker', async (t) => {
  const c = collector();
  // The real app's before-quit prints '[app] quitting' even when the CORE sent
  // the SIGTERM (restart on an electron/** apply, stop before a dev-mode npm
  // ci). That must not read as "the user closed the app": onQuitStarted hides
  // the assistant window, which would blink away under a live session on every
  // relaunch apply.
  const app = supervise(t, c.deps(makeStub(t, 'polite')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await app.restart();
  await c.waitFor(() => c.state.windowShownCount >= 2);
  assert.equal(c.state.quitStarts, 0, 'restart: the polite quit marker is not a user quit');
  await app.stop();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.state.quitStarts, 0, 'stop: same - no user-quit signal');
  assert.equal(c.state.exits.length, 0, 'and no unexpected-exit report either');
});

test('stop() shuts the app down without reporting it as an unexpected exit', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'alive')));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await app.stop();
  assert.equal(app.running, false);
  // Give any stray exit event a chance to (wrongly) fire.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.state.exits.length, 0, 'a core-initiated stop must not fire onExit');
});

test('stop(): an app that announced `stopping` is told first, and acks before the SIGTERM', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'stopping'), { stoppingAckMs: 5000 }));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await c.waitFor(() => c.logs.some((m) => m.includes('[app] supports: stopping')));
  const t0 = Date.now();
  await app.stop();
  // The ack ended the wait - far below the (deliberately long) ack timeout.
  assert.ok(Date.now() - t0 < 4000, `stop waited ${Date.now() - t0}ms despite the ack`);
  if (SIGTERM_HANDLED) {
    await c.waitFor(() => c.logs.some((m) => m.includes('[stub] sigterm acked=')));
    assert.ok(c.logs.some((m) => m.includes('[stub] sigterm acked=true')));
  }
  assert.deepEqual(stdinEchoes(c.logs), ['STDIN:tweakable:stopping']);
  // The ack is a pure signal: never echoed into the core's log.
  assert.equal(
    c.logs.some((m) => m.includes('[app] stopping ok')),
    false,
  );
  assert.equal(c.state.exits.length, 0, 'a core-initiated stop must not fire onExit');
});

test('stop(): an app that never acks `stopping` is still stopped after the ack timeout', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'stopping-mute'), { stoppingAckMs: 300 }));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await c.waitFor(() => c.logs.some((m) => m.includes('[app] supports: stopping')));
  const t0 = Date.now();
  await app.stop();
  assert.ok(Date.now() - t0 >= 250, 'the stop waited for the ack');
  assert.equal(app.running, false);
  if (SIGTERM_HANDLED) {
    await c.waitFor(() => c.logs.some((m) => m.includes('[stub] sigterm acked=true')));
  }
});

test('restart(): an app that announced `stopping` is told before each core restart', async (t) => {
  const c = collector();
  const app = supervise(t, c.deps(makeStub(t, 'stopping'), { stoppingAckMs: 5000 }));
  await c.waitFor(() => c.logs.some((m) => m.includes('[app] supports: stopping')));
  await app.restart();
  await c.waitFor(() => c.state.windowShownCount >= 2);
  if (SIGTERM_HANDLED) {
    await c.waitFor(() => c.logs.some((m) => m.includes('[stub] sigterm acked=true')));
  } else {
    // Told before the restart's kill: the first run echoed the stopping
    // command.
    assert.deepEqual(stdinEchoes(c.logs), ['STDIN:tweakable:stopping']);
  }
  assert.equal(c.state.exits.length, 0, 'a core-initiated restart must not fire onExit');
  await app.stop();
});

test('stop() force-kills a child that ignores SIGTERM (the SIGKILL fallback)', async (t) => {
  const c = collector();
  // The stub swallows SIGTERM; only the grace-deadline SIGKILL can end it. A
  // fallback gated on proc.killed - true the moment SIGTERM is SENT - would
  // never fire, and this stop() would hang forever.
  const app = supervise(t, c.deps(makeStub(t, 'stubborn'), { stopGraceMs: 200 }));
  await c.waitFor(() => c.state.windowShownCount >= 1);
  await app.stop();
  assert.equal(app.running, false);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.state.exits.length, 0, 'a core-initiated stop must not fire onExit');
});
