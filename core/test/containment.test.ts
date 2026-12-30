// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The containment POLICY (containment.ts), the shell-owned configurable
// containment. This is the layer that turns a level into a concrete SCOPE -
// which dirs are readable/writable, which hosts reachable - that sandbox.ts
// then enforces per-OS. Pure (no Electron, no fs), so it unit-tests directly.
//
// The invariants under test are the heart of "a malicious/buggy agent cannot
// escape its cage":
//   - Confined = the shared core (read-only) + THIS app's folder (read/write),
//     nothing else.
//   - A sibling app's folder is NEVER in scope (each app is caged to core +
//     itself).
//   - Unconfined is the only level that lifts the file cage; nothing else does.
//   - `networkAllowAll` is orthogonal: it lifts the HOST allow-list only,
//     leaving the file cage put.
//   - An untrusted stored record is normalized to safe defaults (never fails
//     open).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { translator } from '../src/i18n.ts';
import {
  LEVELS,
  DEFAULT_LEVEL,
  DEFAULT_HOSTS,
  normalizeLevel,
  getContainment,
  computeScope,
  enforcedLevel,
  normalizeHost,
  suggestWildcard,
  grantProblem,
  sharedFoldersPrompt,
  planWinCageGrants,
  normalizeWinCageGrants,
  winCageGrantKeysToRevoke,
  type ProtectedDir,
} from '../src/containment.ts';

/**
 * Shell-defined dirs used across the scope tests. Absolute (computeScope is
 * pure string ops - the dirs need not exist on disk). appB stands in for a
 * SIBLING app that must never appear.
 */
const INSTALL = '/opt/tweakable/core';
const APP_A = '/home/u/apps/appA';
const APP_B = '/home/u/apps/appB';

test('the level set + default are the safe, expected shape', () => {
  assert.deepEqual(LEVELS, ['confined', 'extended', 'unconfined']);
  assert.equal(DEFAULT_LEVEL, 'confined');
  // The Confined allow-list is provider-neutral: only the package registry the
  // agent needs to npm-install. AI provider calls go directly from the trusted
  // shell, not through the broker, so no provider host is baked in here.
  assert.deepEqual(DEFAULT_HOSTS, ['registry.npmjs.org']);
});

test('enforcedLevel: Extended needs Tweakable Pro (runs Confined without it); Confined + Unconfined stay free', () => {
  assert.equal(enforcedLevel('extended', true), 'extended');
  assert.equal(enforcedLevel('extended', false), 'confined');
  for (const pro of [true, false]) {
    assert.equal(enforcedLevel('confined', pro), 'confined');
    assert.equal(enforcedLevel('unconfined', pro), 'unconfined');
  }
  // Downgraded to Confined, the scope grants none of the saved shared folders.
  const rec = getContainment({ level: 'extended', extraReadPaths: ['/home/me/shared'] });
  const scope = computeScope(
    { ...rec, level: enforcedLevel(rec.level, false) },
    { installDir: '/opt/core', appLocationDir: '/home/me/app' },
  );
  assert.deepEqual(scope.grants, []);
  assert.ok(!scope.read.includes('/home/me/shared'));
});

test('normalizeLevel passes valid levels (case-insensitively) and fails safe to confined', () => {
  assert.equal(normalizeLevel('confined'), 'confined');
  assert.equal(normalizeLevel('extended'), 'extended');
  assert.equal(normalizeLevel('unconfined'), 'unconfined');
  assert.equal(normalizeLevel('UNCONFINED'), 'unconfined');
  for (const bad of ['', 'open', 'none', null, undefined, 0, {}, []]) {
    assert.equal(normalizeLevel(bad), 'confined', `"${String(bad)}" must not widen the cage`);
  }
});

test('getContainment normalizes an untrusted stored record to safe defaults', () => {
  // Empty / garbage -> the confined default, no grants, network locked.
  const empty = getContainment(undefined);
  assert.equal(empty.level, 'confined');
  assert.deepEqual(empty.extraReadPaths, []);
  assert.deepEqual(empty.extraHosts, []);
  assert.equal(empty.networkAllowAll, false);
  assert.deepEqual(getContainment('nonsense'), empty);
  assert.deepEqual(getContainment(42), empty);
});

test('getContainment drops non-absolute paths and non-string hosts (no relative smuggling)', () => {
  const r = getContainment({
    level: 'extended',
    extraReadPaths: ['/data/ro', 'relative/climb', '../up', 42, null],
    extraWritePaths: ['/data/rw'], // a write grant: dropped (shared folders are read-only)
    extraHosts: ['docs.example.com', '', 123, null],
    networkAllowAll: 'yes', // only the boolean true may enable it
  });
  assert.equal(r.level, 'extended');
  assert.deepEqual(r.extraReadPaths, ['/data/ro']);
  assert.equal('extraWritePaths' in r, false, 'no write grant survives normalization');
  assert.deepEqual(r.extraHosts, ['docs.example.com']);
  // networkAllowAll must be STRICTLY === true to open; a truthy string does
  // not.
  assert.equal(r.networkAllowAll, false);
  assert.equal(getContainment({ networkAllowAll: true }).networkAllowAll, true);
});

test('computeScope Confined: core read-only + this app read/write, registry host', () => {
  const s = computeScope('confined', { installDir: INSTALL, appLocationDir: APP_A });
  assert.equal(s.level, 'confined');
  assert.equal(s.unconfined, false);
  assert.deepEqual(s.read, [INSTALL, APP_A]);
  assert.deepEqual(s.write, [APP_A]);
  assert.deepEqual(s.hosts, [...DEFAULT_HOSTS]);
  // The core install dir is readable but NOT writable (immutable, shared per
  // machine).
  assert.ok(!s.write.includes(INSTALL));
});

test('computeScope NEVER puts a sibling app folder in scope', () => {
  const s = computeScope('confined', { installDir: INSTALL, appLocationDir: APP_A });
  assert.ok(!s.read.includes(APP_B), 'sibling app must not be readable');
  assert.ok(!s.write.includes(APP_B), 'sibling app must not be writable');
});

// Template + clone model: the core builds + spawns a CLONE
// (`…/user-apps/<slug>`) and caged writes are scoped to THAT clone's work tree.
// The immutable `template/` seed + a SIBLING clone are never passed to
// computeScope, so they can never enter any scope - the agent can neither
// corrupt the seed future clones copy from nor reach another clone's data.
test('computeScope Confined: agent is caged to the CLONE work tree, never the template or a sibling clone', () => {
  const APP_MAJOR = '/home/u/apps/app.demo/1';
  const CLONE = `${APP_MAJOR}/user-apps/main`;
  const SIBLING_CLONE = `${APP_MAJOR}/user-apps/copy-2`;
  const TEMPLATE = `${APP_MAJOR}/template`;
  const s = computeScope('confined', { installDir: INSTALL, appLocationDir: CLONE });
  // The write cage is exactly the clone work tree.
  assert.deepEqual(s.write, [CLONE]);
  // The immutable template seed is out of scope entirely (never readable, never
  // writable).
  assert.ok(!s.read.includes(TEMPLATE), 'template seed must not be readable');
  assert.ok(!s.write.includes(TEMPLATE), 'template seed must not be writable');
  // A sibling clone of the SAME app is out of scope too (clones are
  // independent).
  assert.ok(!s.read.includes(SIBLING_CLONE), 'sibling clone must not be readable');
  assert.ok(!s.write.includes(SIBLING_CLONE), 'sibling clone must not be writable');
});

test('computeScope Unconfined is the ONLY level that lifts the file cage', () => {
  const s = computeScope('unconfined', { installDir: INSTALL, appLocationDir: APP_A });
  assert.equal(s.unconfined, true);
  assert.deepEqual(s.read, []);
  assert.deepEqual(s.write, []);
  assert.deepEqual(s.hosts, ['*']);
});

test('computeScope Extended with no grants resolves to the Confined scope', () => {
  const conf = computeScope('confined', { installDir: INSTALL, appLocationDir: APP_A });
  const ext = computeScope('extended', { installDir: INSTALL, appLocationDir: APP_A });
  assert.deepEqual(ext.read, conf.read);
  assert.deepEqual(ext.write, conf.write);
  assert.deepEqual(ext.hosts, conf.hosts);
});

test('computeScope Extended adds the shared folders READ-ONLY (+ hosts), and lists them as grants', () => {
  const s = computeScope(
    {
      level: 'extended',
      extraReadPaths: ['/data/ro', '/data/ro'],
      extraHosts: ['docs.example.com'],
      networkAllowAll: false,
    },
    { installDir: INSTALL, appLocationDir: APP_A },
  );
  assert.ok(s.read.includes('/data/ro'));
  // A shared folder is NEVER writable (a write there would bypass the Apply
  // gate + history).
  assert.ok(!s.write.includes('/data/ro'));
  assert.deepEqual(s.grants, ['/data/ro']);
  assert.ok(s.hosts.includes('docs.example.com'));
});

test('computeScope ignores stored shared folders at Confined and Unconfined', () => {
  const rec = { extraReadPaths: ['/data/ro'], extraHosts: [], networkAllowAll: false };
  const dirs = { installDir: INSTALL, appLocationDir: APP_A };
  const conf = computeScope({ ...rec, level: 'confined' }, dirs);
  assert.ok(!conf.read.includes('/data/ro'));
  assert.deepEqual(conf.grants, []);
  const open = computeScope({ ...rec, level: 'unconfined' }, dirs);
  assert.deepEqual(open.grants, []);
});

test('computeScope networkAllowAll lifts the HOST list only - the file cage stays put', () => {
  const caged = computeScope('confined', { installDir: INSTALL, appLocationDir: APP_A });
  const netOpen = computeScope(
    {
      level: 'confined',
      extraReadPaths: [],
      extraHosts: [],
      networkAllowAll: true,
    },
    { installDir: INSTALL, appLocationDir: APP_A },
  );
  // Hosts open up...
  assert.deepEqual(netOpen.hosts, ['*']);
  // ...but the file scope is byte-for-byte the caged one.
  assert.deepEqual(netOpen.read, caged.read);
  assert.deepEqual(netOpen.write, caged.write);
  assert.equal(netOpen.unconfined, false);
});

test('computeScope adds the scratch dir (read/write)', () => {
  const s = computeScope('confined', {
    installDir: INSTALL,
    appLocationDir: APP_A,
    scratchDir: '/cache/appA',
  });
  // The executor's HOME/TMP/cache, outside the payload -> read+write so caches
  // don't pollute it.
  assert.ok(s.read.includes('/cache/appA') && s.write.includes('/cache/appA'));
});

test('computeScope dedupes and drops empty dirs', () => {
  // appLocationDir === installDir (degenerate) must not duplicate; an empty
  // scratch dir is dropped.
  const s = computeScope('confined', {
    installDir: INSTALL,
    appLocationDir: INSTALL,
    scratchDir: null,
  });
  assert.deepEqual(s.read, [INSTALL]);
  assert.deepEqual(s.write, [INSTALL]);
});

// =============================================================================
// EDGE CASES: what would fail at the containment POLICY's boundaries.

test('computeScope dedupes a granted path that repeats the core dir (no duplicate cage rule)', () => {
  // An Extended grant that repeats a dir already in scope (or itself) must not
  // produce a duplicate --ro entry: the cage rules stay a clean set.
  const s = computeScope(
    {
      level: 'extended',
      extraReadPaths: [INSTALL, INSTALL], // repeats the (already read-only) core
      extraHosts: [],
      networkAllowAll: false,
    },
    { installDir: INSTALL, appLocationDir: APP_A },
  );
  const count = (arr: string[], v: string) => arr.filter((x) => x === v).length;
  assert.equal(count(s.read, INSTALL), 1, 'core appears once in read');
  assert.equal(count(s.write, APP_A), 1, 'the app folder appears once in write');
});

test('getContainment keeps a Windows absolute grant but drops a drive-relative one', () => {
  const r = getContainment({
    level: 'extended',
    extraReadPaths: ['C:\\data\\ro', 'C:/data/fwd', '\\\\server\\share', 'C:relative', 'foo'],
    extraHosts: [],
  });
  // Backslash, forward-slash, and UNC absolute forms are kept; "C:relative" (no
  // slash) is not truly absolute and must be dropped so it can't smuggle a
  // relative grant.
  assert.deepEqual(r.extraReadPaths, ['C:\\data\\ro', 'C:/data/fwd', '\\\\server\\share']);
});

test('getContainment: networkAllowAll opens ONLY for the boolean true, never a truthy value', () => {
  assert.equal(getContainment({ networkAllowAll: true }).networkAllowAll, true);
  for (const truthy of [1, 'true', 'yes', {}, [], 'on']) {
    assert.equal(
      getContainment({ networkAllowAll: truthy }).networkAllowAll,
      false,
      `${JSON.stringify(truthy)} must not open the network`,
    );
  }
});

test('computeScope Extended networkAllowAll: hosts open to * but granted paths still apply', () => {
  // networkAllowAll and path grants are orthogonal - opening the host list must
  // not drop the user's file grants (a regression here would silently un-grant
  // a folder the user added).
  const s = computeScope(
    {
      level: 'extended',
      extraReadPaths: ['/data/ro'],
      extraHosts: ['docs.example.com'], // moot once '*', but must not crash or leak
      networkAllowAll: true,
    },
    { installDir: INSTALL, appLocationDir: APP_A },
  );
  assert.deepEqual(s.hosts, ['*'], 'the host list opens fully');
  assert.ok(s.read.includes('/data/ro'), 'path grants still hold');
  assert.deepEqual(s.grants, ['/data/ro']);
  assert.equal(s.unconfined, false, 'the FILE cage stays on (network-only relaxation)');
});

test('computeScope Confined applies extraHosts (per-host allow is orthogonal to the file level)', () => {
  // The per-host allow-list must work at the DEFAULT Confined level - a user
  // can allow a specific site WITHOUT moving to Extended / granting folders. It
  // rides alongside the registry default and stays inside the file cage.
  const s = computeScope(
    {
      level: 'confined',
      extraReadPaths: ['/data/ro'], // Confined ignores file grants...
      extraHosts: ['*.example.org', 'api.example.com'], // ...but honors host grants
      networkAllowAll: false,
    },
    { installDir: INSTALL, appLocationDir: APP_A },
  );
  assert.ok(s.hosts.includes('*.example.org') && s.hosts.includes('api.example.com'));
  assert.deepEqual(s.hosts, [...DEFAULT_HOSTS, '*.example.org', 'api.example.com']);
  // File grants are STILL Confined-only: the folders must not leak into the
  // cage.
  assert.ok(!s.read.includes('/data/ro'), 'Confined ignores extra read grants');
});

test('normalizeHost parses URLs, bare hosts, and wildcards into canonical entries', () => {
  const host = (i: unknown) => normalizeHost(i, translator('en'));
  // Full URL -> bare host (scheme / path / query / port / userinfo stripped).
  assert.deepEqual(host('https://app.example.com/path?x=1'), {
    host: 'app.example.com',
  });
  assert.deepEqual(host('HTTP://Example.COM:8443/foo'), { host: 'example.com' });
  assert.deepEqual(host('user:pass@api.example.com'), { host: 'api.example.com' });
  assert.deepEqual(host('example.com.'), { host: 'example.com' }); // trailing root dot
  // Both suffix forms canonicalize to "*.<domain>".
  assert.deepEqual(host('*.example.com'), { host: '*.example.com' });
  assert.deepEqual(host('.example.com'), { host: '*.example.com' });
  // Rejections (no host is silently accepted that would over-open the
  // allow-list).
  for (const bad of ['', '   ', 'localhost', 'com', '*.com', '*', 'a.*.com', 'exa mple.com']) {
    assert.ok('error' in host(bad), `"${bad}" must be rejected`);
  }
  for (const junk of [null, undefined, 42, {}, []]) {
    assert.ok('error' in host(junk), `${JSON.stringify(junk)} must be rejected`);
  }
});

test('normalizeHost words its errors in the given language', () => {
  const de = translator('de');
  assert.deepEqual(normalizeHost('', de), {
    error: 'Gib einen Host ein, z. B. example.com oder *.example.com.',
  });
  assert.deepEqual(normalizeHost('localhost', translator('ja')), {
    error: '「localhost」は有効なホスト名ではありません。',
  });
  assert.match(
    (normalizeHost('a.*.com', translator('en')) as { error: string }).error,
    /leftmost label/,
  );
});

test('suggestWildcard: apex -> *.apex (covers www), subdomain -> drop leftmost, bare label -> null', () => {
  // A 2-label apex must offer *.apex so the user can cover www.apex etc. (the
  // redirect gotcha).
  assert.equal(suggestWildcard('example.com'), '*.example.com');
  // A subdomain drops its leftmost label to cover siblings.
  assert.equal(suggestWildcard('app.example.com'), '*.example.com');
  assert.equal(suggestWildcard('api.v2.example.com'), '*.v2.example.com');
  // Nothing sensible to suggest: a bare single label (would be the
  // far-too-broad *.com), or an entry that is already a wildcard.
  assert.equal(suggestWildcard('com'), null);
  assert.equal(suggestWildcard('*.example.com'), null);
});

test('getContainment normalizes stored extraHosts (URLs/dupes/junk -> canonical, deduped)', () => {
  const r = getContainment({
    level: 'confined',
    extraHosts: [
      'https://api.example.com/v1',
      '.example.org',
      '*.example.org', // dupe of the line above once canonicalized
      'localhost', // invalid -> dropped
      42,
    ],
  });
  assert.deepEqual(r.extraHosts, ['api.example.com', '*.example.org']);
});

// =============================================================================
// SHARED FOLDERS (Extended, read-only): which folders may be shared, and what
// the agent is told.

const PROTECTED: ProtectedDir[] = [
  { dir: '/home/u/.config/tweakable', id: 'private-data' },
  { dir: '/home/u/.local/share/tweakable/apps', id: 'installed-apps' },
  { dir: APP_A, id: 'this-app' },
];

test('grantProblem accepts an unrelated project folder', () => {
  assert.equal(grantProblem('/home/u/projects/old-app', PROTECTED), null);
  // A sibling NAME that merely shares a prefix is not "inside" (path-segment
  // aware).
  assert.equal(grantProblem('/home/u/.config/tweakable-notes', PROTECTED), null);
});

test('grantProblem refuses a folder inside, equal to, or containing a protected dir', () => {
  assert.deepEqual(grantProblem('/home/u/.config/tweakable/apps/x', PROTECTED), {
    reason: 'inside',
    what: 'private-data',
  });
  // The folder itself is told apart from one inside it (the UI words them
  // differently).
  assert.deepEqual(grantProblem(APP_A, PROTECTED), { reason: 'same', what: 'this-app' });
  assert.deepEqual(grantProblem(APP_A + '/', PROTECTED), { reason: 'same', what: 'this-app' });
  assert.deepEqual(grantProblem(APP_A + '/src', PROTECTED), { reason: 'inside', what: 'this-app' });
  // The home folder contains the private data -> refused (sharing ~ would
  // expose core.db etc.).
  assert.deepEqual(grantProblem('/home/u', PROTECTED), {
    reason: 'contains',
    what: 'private-data',
  });
  // An ancestor of the app folder would expose sibling apps.
  assert.deepEqual(grantProblem('/home/u/apps', PROTECTED), {
    reason: 'contains',
    what: 'this-app',
  });
  // A trailing separator changes nothing.
  assert.deepEqual(grantProblem('/home/u/', PROTECTED), {
    reason: 'contains',
    what: 'private-data',
  });
});

test('grantProblem refuses a whole drive / filesystem and a relative path', () => {
  assert.deepEqual(grantProblem('/', PROTECTED), { reason: 'whole-drive' });
  assert.deepEqual(grantProblem('C:\\', PROTECTED), { reason: 'whole-drive' });
  assert.deepEqual(grantProblem('relative/dir', PROTECTED), { reason: 'not-absolute' });
});

test('grantProblem compares Windows paths case- and separator-insensitively when asked', () => {
  const win: ProtectedDir[] = [
    { dir: 'C:\\Users\\u\\AppData\\Roaming\\Tweakable', id: 'private-data' },
  ];
  const ci = { caseInsensitive: true };
  assert.deepEqual(grantProblem('c:/users/u/appdata/roaming/tweakable/x', win, ci), {
    reason: 'inside',
    what: 'private-data',
  });
  assert.deepEqual(grantProblem('C:\\USERS\\U', win, ci), {
    reason: 'contains',
    what: 'private-data',
  });
  // The protected folder itself in other casing (as the Windows folder picker
  // can return it).
  assert.deepEqual(grantProblem('c:\\users\\u\\appdata\\roaming\\TWEAKABLE', win, ci), {
    reason: 'same',
    what: 'private-data',
  });
  assert.equal(grantProblem('D:\\work\\project', win, ci), null);
});

// =============================================================================
// WINDOWS CAGE GRANTS: the AppContainer cage reads a folder through an ACE that
// outlives the run, so every launch revokes what left the scope - else an
// unshared folder stays readable to `run`.

const PROF = 'Tweakable.Cage.aaaa';
const OLD_PROF = 'Tweakable.Cage.bbbb';
const ci = { caseInsensitive: true };

test('planWinCageGrants grants the active folders and revokes nothing on a steady launch', () => {
  const recorded = [{ profile: PROF, path: 'C:\\p\\one' }];
  assert.deepEqual(planWinCageGrants(recorded, ['C:\\p\\one'], PROF, ci), {
    grant: ['C:\\p\\one'],
    revoke: [],
  });
});

test('planWinCageGrants revokes an unshared folder, and every folder once nothing is active', () => {
  const recorded = [
    { profile: PROF, path: 'C:\\p\\one' },
    { profile: PROF, path: 'C:\\p\\two' },
  ];
  assert.deepEqual(planWinCageGrants(recorded, ['C:\\p\\one'], PROF, ci), {
    grant: ['C:\\p\\one'],
    revoke: [{ profile: PROF, path: 'C:\\p\\two' }],
  });
  // Level back to Confined / Unconfined: no active folder -> revoke them all.
  assert.deepEqual(planWinCageGrants(recorded, [], PROF, ci).revoke, recorded);
});

test('planWinCageGrants revokes a grant left under an older profile (the app folder moved)', () => {
  const recorded = [{ profile: OLD_PROF, path: 'C:\\p\\one' }];
  assert.deepEqual(planWinCageGrants(recorded, ['C:\\p\\one'], PROF, ci), {
    grant: ['C:\\p\\one'],
    revoke: [{ profile: OLD_PROF, path: 'C:\\p\\one' }],
  });
});

test('planWinCageGrants matches paths case- and separator-insensitively on Windows, and dedupes', () => {
  const recorded = [
    { profile: PROF, path: 'c:/P/ONE' },
    { profile: PROF, path: 'C:\\p\\gone' },
    { profile: PROF, path: 'c:/p/GONE/' },
  ];
  const plan = planWinCageGrants(recorded, ['C:\\p\\one', 'c:\\p\\ONE'], PROF, ci);
  assert.deepEqual(plan.grant, ['C:\\p\\one']);
  assert.deepEqual(plan.revoke, [{ profile: PROF, path: 'C:\\p\\gone' }]);
});

test('normalizeWinCageGrants keeps only well-formed absolute entries', () => {
  assert.deepEqual(normalizeWinCageGrants(null), []);
  assert.deepEqual(normalizeWinCageGrants('C:\\p'), []);
  assert.deepEqual(
    normalizeWinCageGrants([
      { profile: PROF, path: 'C:\\p\\one' },
      { profile: '', path: 'C:\\p\\two' },
      { profile: PROF, path: 'relative' },
      { profile: PROF },
      null,
      { profile: PROF, path: '/srv/x', extra: 1 },
    ]),
    [
      { profile: PROF, path: 'C:\\p\\one' },
      { profile: PROF, path: '/srv/x' },
    ],
  );
});

// An uninstall revokes the grants of the copies it keeps: the Kit's takes every
// key, an app's only its own - never a sibling app whose slug merely starts the
// same.
test("winCageGrantKeysToRevoke picks every copy for the Kit, one app's copies for an app", () => {
  const keys = [
    'starter-app',
    'starter-app/main',
    'starter-app/work',
    'starter-app-2/main',
    'local-abc/main',
  ];
  assert.deepEqual(
    winCageGrantKeysToRevoke(keys, null).map((k) => k.key),
    keys,
  );
  assert.deepEqual(winCageGrantKeysToRevoke(keys, 'starter-app'), [
    { key: 'starter-app', appId: 'starter-app', clone: null },
    { key: 'starter-app/main', appId: 'starter-app', clone: 'main' },
    { key: 'starter-app/work', appId: 'starter-app', clone: 'work' },
  ]);
  assert.deepEqual(winCageGrantKeysToRevoke(keys, 'nope'), []);
});

test('winCageGrantKeysToRevoke never turns a malformed key into a path', () => {
  const bad = ['../x', 'a/../b', 'a/b/c', 'A/main', '', 'a/', '/a', 'a\\b', 'a/.', 'x'.repeat(65)];
  assert.deepEqual(winCageGrantKeysToRevoke(bad, null), []);
  assert.deepEqual(winCageGrantKeysToRevoke(bad, 'a'), []);
});

test('sharedFoldersPrompt is empty with no folder, and lists each folder as read-only otherwise', () => {
  assert.equal(sharedFoldersPrompt([]), '');
  const p = sharedFoldersPrompt(['/home/u/projects/old-app', '/data/ref']);
  assert.match(p, /read-only/i);
  assert.ok(p.includes('`/home/u/projects/old-app`') && p.includes('`/data/ref`'));
  assert.match(p, /ABSOLUTE path/);
  assert.match(p, /NEVER change/);
});
