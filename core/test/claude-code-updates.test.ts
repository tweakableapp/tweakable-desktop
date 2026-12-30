// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-updates.ts + claude-code-updates.ts - keeping the private Claude Code
// copy on Anthropic's stable channel (the update machinery is shared with
// Codex: agent-updates.ts).
// Pure logic: version order, the state file (a corrupt / hand-edited one never
// breaks a start), which version a start uses, what to install next (never a
// skipped one), recording a run's result (a stale failure of the version in use
// never is), the machine-wide update lock, the once-a-day check, pruning old
// installs (never a live process's staging), npm's error lines, and reading
// npm's `stable` tag.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireUpdateLock,
  activeVersion,
  CHECK_INTERVAL_MS,
  dueForCheck,
  emptyUpdateState,
  isVersion,
  pruneInstalls,
  readUpdateState,
  recordUpdateResult,
  shownLastTest,
  UPDATE_LOCK_FILE,
  UPDATE_LOCK_MAX_MS,
  updateTarget,
  writeUpdateState,
} from '../src/agent-updates.ts';
import { npmErrorSummary } from '../src/agent-cli.ts';
import {
  DIST_TAGS_URL,
  fetchStableVersion,
  forgetRetiredPreloadSkips,
  RETIRED_PRELOAD_FAILURE,
} from '../src/claude-code-updates.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tw-ccu-'));

test('versions: x.y.z only', () => {
  assert.ok(isVersion('2.1.289'));
  for (const v of ['2.1', 'v2.1.0', '2.1.0-beta', '', 2]) assert.equal(isVersion(v), false);
});

test('the state file round-trips, and a corrupt or hand-edited one is sanitized', () => {
  const dir = tmp();
  try {
    assert.deepEqual(readUpdateState(dir), emptyUpdateState());
    const s = {
      ...emptyUpdateState(),
      current: '2.1.289',
      previous: '2.1.285',
      lastCheckAt: '2026-10-05T12:00:00.000Z',
      latestStable: '2.1.289',
      lastTest: { version: '2.1.289', ok: true, at: '2026-10-05T12:00:05.000Z', detail: 'ok' },
      skipped: ['2.1.287'],
    };
    writeUpdateState(dir, s);
    assert.deepEqual(readUpdateState(dir), s);
    fs.writeFileSync(path.join(dir, 'state.json'), '{not json');
    assert.deepEqual(readUpdateState(dir), emptyUpdateState());
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({
        current: '../../etc',
        previous: 'latest',
        skipped: ['2.0.0', 'x', '2.0.0'],
        lastTest: { version: 'x' },
      }),
    );
    const r = readUpdateState(dir);
    assert.equal(r.current, null);
    assert.equal(r.previous, null);
    assert.deepEqual(r.skipped, ['2.0.0']);
    assert.equal(r.lastTest, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('activeVersion: the tested current when installed, else the pin; a newer installed pin wins', () => {
  const st = { ...emptyUpdateState(), current: '2.1.289' };
  const all = () => true;
  assert.equal(activeVersion(emptyUpdateState(), '2.1.285', all), '2.1.285');
  assert.equal(activeVersion(st, '2.1.285', all), '2.1.289');
  assert.equal(
    activeVersion(st, '2.1.285', (v) => v !== '2.1.289'),
    '2.1.285',
    'current deleted',
  );
  assert.equal(activeVersion(st, '2.2.0', all), '2.2.0', 'a newer core pins a newer version');
  assert.equal(
    activeVersion(st, '2.2.0', (v) => v !== '2.2.0'),
    '2.1.289',
    'not installed yet',
  );
});

test('updateTarget: the newest of stable and the pin, only when newer than the active one and not skipped', () => {
  const st = emptyUpdateState();
  assert.equal(updateTarget(st, '2.1.289', '2.1.285', '2.1.285'), '2.1.289');
  assert.equal(updateTarget(st, '2.1.285', '2.1.285', '2.1.285'), null, 'up to date');
  assert.equal(
    updateTarget(st, '2.1.280', '2.1.285', '2.1.285'),
    null,
    'stable behind: never down',
  );
  assert.equal(updateTarget(st, null, '2.1.285', '2.1.285'), null, 'registry unreachable');
  assert.equal(updateTarget(st, '2.1.289', '2.2.0', '2.1.285'), '2.2.0', 'a newer pin');
  const skipped = { ...st, skipped: ['2.1.289'] };
  assert.equal(updateTarget(skipped, '2.1.289', '2.1.285', '2.1.285'), null, 'failed before');
  assert.equal(
    updateTarget(skipped, '2.1.290', '2.1.285', '2.1.285'),
    '2.1.290',
    'the next one is tried',
  );
});

test('dueForCheck: once a day (and again if the clock went backwards)', () => {
  const now = Date.parse('2026-10-05T12:00:00Z');
  assert.equal(dueForCheck(emptyUpdateState(), now), true);
  const at = (iso: string) => ({ ...emptyUpdateState(), lastCheckAt: iso });
  assert.equal(dueForCheck(at('2026-10-05T08:00:00Z'), now), false);
  assert.equal(dueForCheck(at(new Date(now - CHECK_INTERVAL_MS).toISOString()), now), true);
  assert.equal(dueForCheck(at('2026-10-06T08:00:00Z'), now), true);
  assert.equal(dueForCheck(at('garbage'), now), true);
});

test('pruneInstalls removes other version folders + leftover staging, nothing else', () => {
  const dir = tmp();
  try {
    for (const d of [
      '2.1.280',
      '2.1.285',
      '2.1.289',
      '2.1.290.partial',
      '2.1.291.partial-111',
      '2.1.291.partial-222',
      '.npm-cache-2.1.290',
      'other',
    ]) {
      fs.mkdirSync(path.join(dir, d));
    }
    fs.writeFileSync(path.join(dir, 'state.json'), '{}');
    // pid 222 is a live process installing: its staging folder stays.
    const removed = pruneInstalls(dir, ['2.1.289', '2.1.285'], (pid) => pid === 222);
    assert.deepEqual(removed.sort(), ['2.1.280', '2.1.290.partial', '2.1.291.partial-111']);
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      '.npm-cache-2.1.290',
      '2.1.285',
      '2.1.289',
      '2.1.291.partial-222',
      'other',
      'state.json',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordUpdateResult: a pass becomes current, a test failure is skipped, a download failure retried', () => {
  const at = '2026-10-24T12:00:00.000Z';
  const base = { ...emptyUpdateState(), current: '2.1.304' };
  const pass = recordUpdateResult(base, {
    version: '2.1.308',
    ok: true,
    detail: 'ok',
    at,
    downloaded: true,
    active: '2.1.304',
  });
  assert.equal(pass.current, '2.1.308');
  assert.equal(pass.previous, '2.1.304');
  assert.deepEqual(pass.lastTest, { version: '2.1.308', ok: true, at, detail: 'ok' });
  const failed = { version: '2.1.308', ok: false, detail: 'x', at, active: '2.1.304' };
  const testFail = recordUpdateResult(base, { ...failed, downloaded: true });
  assert.equal(testFail.current, '2.1.304');
  assert.deepEqual(testFail.skipped, ['2.1.308']);
  assert.equal(testFail.lastTest?.ok, false);
  const downloadFail = recordUpdateResult(base, { ...failed, downloaded: false });
  assert.deepEqual(downloadFail.skipped, []);
  assert.equal(downloadFail.lastTest?.ok, false);
});

test('recordUpdateResult: a failure of a version another process already put in use is dropped', () => {
  // Two cores updating at once: one installs + passes 2.1.308, the other's npm
  // fails (ENOENT, its folders removed under it) - that late failure must not
  // land on the version now in use.
  const inUse = {
    ...emptyUpdateState(),
    current: '2.1.308',
    previous: '2.1.304',
    lastTest: { version: '2.1.308', ok: true, at: 'a', detail: 'ok' },
  };
  const r = { version: '2.1.308', ok: false, detail: 'npm exited with code 254', at: 'b' };
  for (const downloaded of [false, true]) {
    assert.equal(recordUpdateResult(inUse, { ...r, downloaded, active: '2.1.308' }), inUse);
  }
  assert.equal(recordUpdateResult(inUse, { ...r, downloaded: false, active: '2.1.310' }), inUse);
});

test('shownLastTest: a failure of the version in use (or older) is stale and hidden', () => {
  const failed = { version: '2.1.308', ok: false, at: 'a', detail: 'npm exited with code 254' };
  const s = { ...emptyUpdateState(), lastTest: failed };
  assert.equal(shownLastTest(s, '2.1.308'), null);
  assert.equal(shownLastTest(s, '2.1.310'), null);
  assert.equal(shownLastTest(s, '2.1.304'), failed);
  const passed = { ...failed, ok: true };
  assert.equal(shownLastTest({ ...s, lastTest: passed }, '2.1.308'), passed);
  assert.equal(shownLastTest(emptyUpdateState(), '2.1.308'), null);
});

test('acquireUpdateLock: one holder on the machine; a dead, stale or corrupt lock is taken over', () => {
  const dir = path.join(tmp(), 'tools');
  const file = path.join(dir, UPDATE_LOCK_FILE);
  const now = 1_000_000_000;
  try {
    const alive = (pid: number) => pid === 1 || pid === 2;
    const release = acquireUpdateLock(dir, { pid: 1, now, isAlive: alive });
    assert.ok(release);
    assert.equal(acquireUpdateLock(dir, { pid: 2, now, isAlive: alive }), null);
    release();
    assert.equal(fs.existsSync(file), false);
    // The owner died without releasing.
    fs.writeFileSync(file, JSON.stringify({ pid: 3, at: now }));
    const r3 = acquireUpdateLock(dir, { pid: 2, now, isAlive: alive });
    assert.ok(r3);
    // A releaser never removes a lock it no longer holds.
    fs.writeFileSync(file, JSON.stringify({ pid: 1, at: now }));
    r3();
    assert.equal(fs.existsSync(file), true);
    // Older than the cap (the pid may have been reused), or unreadable: stale.
    fs.writeFileSync(file, JSON.stringify({ pid: 1, at: now - UPDATE_LOCK_MAX_MS }));
    assert.ok(acquireUpdateLock(dir, { pid: 2, now, isAlive: alive }));
    fs.writeFileSync(file, '{"pid":');
    assert.ok(acquireUpdateLock(dir, { pid: 2, now, isAlive: alive }));
    // The real process check: this process is alive.
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
    assert.equal(acquireUpdateLock(dir, { pid: process.pid + 1 }), null);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test("npmErrorSummary: npm's error lines on one line, without the debug-log pointer", () => {
  const out = [
    'npm warn deprecated something',
    'npm error code ENOENT',
    'npm error syscall open',
    'npm error path /home/u/.local/share/tweakable/tools/claude-code/2.1.308.partial/package.json',
    'npm error errno -2',
    'npm error A complete log of this run can be found in: /x/.npm-cache/_logs/2026-debug-0.log',
  ].join('\n');
  assert.equal(
    npmErrorSummary(out),
    'code ENOENT / syscall open / path /home/u/.local/share/tweakable/tools/claude-code/2.1.308.partial/package.json / errno -2',
  );
  assert.equal(
    npmErrorSummary('npm ERR! code E404\r\nnpm ERR! 404 Not Found\r\n'),
    'code E404 / 404 Not Found',
  );
  assert.equal(npmErrorSummary('added 3 packages'), '');
  assert.ok(npmErrorSummary(`npm error ${'x'.repeat(1000)}`).length <= 400);
});

test("fetchStableVersion reads npm's stable dist-tag and refuses anything odd", async () => {
  let asked = '';
  const reply = (status: number, body: unknown) =>
    (async (url: string | URL | Request) => {
      asked = String(url);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  assert.equal(
    await fetchStableVersion(en, reply(200, { stable: '2.1.285', latest: '2.1.289' })),
    '2.1.285',
  );
  assert.equal(asked, DIST_TAGS_URL);
  assert.match(
    DIST_TAGS_URL,
    /^https:\/\/registry\.npmjs\.org\/-\/package\/@anthropic-ai\/claude-code\/dist-tags$/,
  );
  await assert.rejects(
    fetchStableVersion(en, reply(200, { latest: '2.1.289' })),
    /no valid "stable"/,
  );
  await assert.rejects(
    fetchStableVersion(en, reply(200, { stable: '2.1.289; x' })),
    /no valid "stable"/,
  );
  await assert.rejects(fetchStableVersion(en, reply(503, {})), /503/);
});

// Core 1.6.1 and older refused every Claude Code version from 2.1.339 on
// Windows (their realpath preload check, BUN_OPTIONS ignored since 2.1.339):
// those skips are forgotten once, the older ones kept.
test('forgetRetiredPreloadSkips: the retired check skips go once, older skips stay', () => {
  const at = '2026-12-17T00:00:00.000Z';
  const st = {
    ...emptyUpdateState(),
    current: '2.1.337',
    skipped: ['2.1.330', '2.1.339', '2.1.341', '2.1.345'],
    lastTest: { version: '2.1.345', ok: false, at, detail: RETIRED_PRELOAD_FAILURE },
  };
  const fixed = forgetRetiredPreloadSkips(st);
  assert.deepEqual(fixed.skipped, ['2.1.330']);
  assert.equal(fixed.lastTest, null);
  assert.equal(fixed.current, '2.1.337');
  // Once: nothing left to forget, the same object back.
  assert.equal(forgetRetiredPreloadSkips(fixed), fixed);
  // Any other last test leaves the state alone.
  for (const lastTest of [
    null,
    { version: '2.1.345', ok: false, at, detail: 'the hooks did not fire' },
    { version: '2.1.345', ok: true, at, detail: RETIRED_PRELOAD_FAILURE },
  ]) {
    const other = { ...st, lastTest };
    assert.equal(forgetRetiredPreloadSkips(other), other);
  }
});
