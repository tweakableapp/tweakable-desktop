// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The agent has no access to the app's data: the copy's data folder
// (`<store>/data`, app-data-dir.ts) is in NO cage scope, at Confined and at
// Extended, and none of the three cages (Linux helper arguments, macOS profile,
// Windows helper arguments) names a path that reaches it. A shared folder can
// never be the store or hold it. And no core source joins a data file name
// onto an app folder again.
//==============================================================================

import assert from 'node:assert/strict';
import {
  computeScope,
  grantProblem,
  type ContainmentRecord,
  type ContainmentScope,
} from '../src/containment.ts';
import { helperArgv, macProfile, winHelperArgv } from '../src/sandbox.ts';
import { appDataDirOf } from '../src/app-data-dir.ts';
import { test, fs, path } from './helpers.ts';

const INSTALL = '/opt/tweakable/tweakable-desktop/cores/1';
const APP = '/home/u/.local/share/tweakable/tweakable-desktop/apps/notes/1/user-apps/main';
const USER_DATA = '/home/u/.config/tweakable-desktop-1';
const STORE = `${USER_DATA}/apps/notes/user-apps/main`;
const SCRATCH = `${STORE}/run-scratch`;
const DATA = appDataDirOf(STORE).split(path.sep).join('/');
const SHARED = '/home/u/Documents/shared';

const dirs = { installDir: INSTALL, appLocationDir: APP, scratchDir: SCRATCH };

function record(over: Partial<ContainmentRecord>): ContainmentRecord {
  return { level: 'confined', extraReadPaths: [], extraHosts: [], networkAllowAll: false, ...over };
}

/**
 * Does a grant on `granted` reach `target` (the same path, or one inside it)?
 */
function reaches(granted: string, target: string): boolean {
  return target === granted || target.startsWith(`${granted}/`);
}

const SCOPES: [string, ContainmentScope][] = [
  ['Confined', computeScope('confined', dirs)],
  ['Extended, no shared folder', computeScope('extended', dirs)],
  [
    'Extended, a shared folder',
    computeScope(record({ level: 'extended', extraReadPaths: [SHARED] }), dirs),
  ],
  [
    'Confined, every host allowed',
    computeScope(record({ networkAllowAll: true, extraHosts: ['example.com'] }), dirs),
  ],
];

test('the data folder is <store>/data, a sibling of the agent scratch, not inside it', () => {
  assert.equal(DATA, `${STORE}/data`);
  assert.ok(!reaches(SCRATCH, DATA));
  assert.ok(!reaches(APP, DATA));
});

for (const [name, scope] of SCOPES) {
  test(`${name}: no read or write path reaches the data folder, or the store`, () => {
    assert.equal(scope.unconfined, false);
    for (const p of [...scope.read, ...scope.write]) {
      assert.ok(!reaches(p, DATA), `${p} reaches the data folder`);
      assert.ok(!reaches(p, STORE), `${p} reaches the store`);
      // Nor is a granted path the data folder's own child.
      assert.ok(!reaches(DATA, p), `${p} is inside the data folder`);
    }
  });

  test(`${name}: the Linux cage's arguments name nothing that reaches the data folder`, () => {
    const argv = helperArgv(scope);
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] !== '--ro' && argv[i] !== '--rw') continue;
      assert.ok(!reaches(argv[i + 1], DATA), `${argv[i]} ${argv[i + 1]}`);
    }
  });

  test(`${name}: the macOS profile gives the data folder nothing, not even stat`, () => {
    const profile = macProfile(scope);
    assert.ok(!profile.includes(`"${DATA}"`), 'the data folder is named in the profile');
    assert.ok(!profile.includes(`"${DATA}/`), 'a path inside the data folder is named');
    // The store is only an ANCESTOR of the scratch: stat alone (a literal),
    // never its contents or a subpath rule.
    for (const line of profile.split('\n')) {
      if (!line.includes(`"${STORE}"`)) continue;
      assert.match(line, /^\(allow file-read-metadata \(literal /, line);
    }
  });

  test(`${name}: the Windows cage's arguments name nothing that reaches the data folder`, () => {
    const argv = winHelperArgv(scope, {}, INSTALL);
    for (let i = 0; i < argv.length; i++) {
      if (!/^--(ro|rw|ro-preauth)$/.test(argv[i])) continue;
      assert.ok(!reaches(argv[i + 1], DATA), `${argv[i]} ${argv[i + 1]}`);
    }
  });
}

test('a shared folder can never be the store, the data folder, or a folder that holds them', () => {
  const protectedDirs = [
    { dir: USER_DATA, id: 'private-data' as const },
    { dir: APP, id: 'this-app' as const },
  ];
  for (const p of [DATA, STORE, USER_DATA, '/home/u/.config', '/home/u', `${DATA}/sub`]) {
    const problem = grantProblem(p, protectedDirs);
    assert.ok(problem && 'what' in problem, `${p} could be shared`);
    assert.equal(problem.what, 'private-data');
  }
  assert.equal(grantProblem(SHARED, protectedDirs), null);
});

// The guard: a copy's data is found through app-data-dir.ts (appDataDirOf /
// resolveAppDataDir / session.dataDir), never by joining a data file name onto
// an app folder - that is how the agent could reach it.
test('no core source joins a data file name onto an app folder', () => {
  const srcDir = path.resolve(import.meta.dirname, '..', 'src');
  const appFolder =
    '(?:session\\.appDir|(?:opts\\.|inp\\.|deps\\.)?(?:appDir|cloneDir|copyDir|sourceCopyDir|workTree|appLocationDir)(?:\\(\\))?)';
  const dataName =
    '[\'"`](?:data\\.db(?:-wal|-shm|-journal)?|app-prefs\\.json|window-state\\.json)[\'"`]';
  const join = new RegExp(`path\\.join\\(\\s*${appFolder}\\s*,\\s*${dataName}`, 'g');
  const concat = new RegExp(`${appFolder}\\s*\\+\\s*['"\`][\\\\/]data\\.db`, 'g');
  const hits: string[] = [];
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith('.ts')) continue;
    // The one module that takes data OUT of an app folder.
    if (name === 'app-data-dir.ts') continue;
    const text = fs
      .readFileSync(path.join(srcDir, name), 'utf8')
      .split('\n')
      // Comments may show the old shape.
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join('\n');
    for (const re of [join, concat])
      for (const m of text.matchAll(re)) hits.push(`${name}: ${m[0]}`);
  }
  assert.deepEqual(hits, []);
});

test('the guard itself catches the shapes it is for', () => {
  const appFolder =
    '(?:session\\.appDir|(?:opts\\.|inp\\.|deps\\.)?(?:appDir|cloneDir|copyDir|sourceCopyDir|workTree|appLocationDir)(?:\\(\\))?)';
  const dataName =
    '[\'"`](?:data\\.db(?:-wal|-shm|-journal)?|app-prefs\\.json|window-state\\.json)[\'"`]';
  const join = new RegExp(`path\\.join\\(\\s*${appFolder}\\s*,\\s*${dataName}`);
  for (const bad of [
    "path.join(session.appDir, 'data.db')",
    "path.join(opts.appDir, 'app-prefs.json')",
    "path.join(cloneDir,\n      'data.db-wal')",
    "path.join(deps.workTree(), 'window-state.json')",
  ])
    assert.match(bad, join);
  for (const good of [
    "path.join(session.dataDir, 'data.db')",
    "path.join(dataDir, 'app-prefs.json')",
    "path.join(session.appDir, 'tweakable.json')",
  ])
    assert.doesNotMatch(good, join);
});
