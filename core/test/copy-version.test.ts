// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The version of an installed copy (copy-version.ts): raising it, what the
// review offers, rewriting it in place in the three files, a tree stamped
// with it, and comparing code with the number aside. No Electron.
//==============================================================================

import assert from 'node:assert/strict';
import git from 'isomorphic-git';
import { snapshotWorkingTree } from '../src/agent-git.ts';
import {
  bumpVersion,
  copyVersionChoice,
  isCopyVersion,
  nextCopyVersion,
  readJsonVersion,
  sameCodeIgnoringVersion,
  setVersionInJson,
  stampTreeVersion,
  versionAt,
  withoutVersionOnlyChanges,
  writeWorkTreeVersion,
} from '../src/copy-version.ts';
import { test, fs, path, makeRepo, writeFile, readFileOrNull } from './helpers.ts';

test('bumpVersion: patch, minor, major; a suffix is dropped; garbage restarts at 1.0.0', () => {
  assert.equal(bumpVersion('1.4.2', 'patch'), '1.4.3');
  assert.equal(bumpVersion('1.4.2', 'minor'), '1.5.0');
  assert.equal(bumpVersion('1.4.2', 'major'), '2.0.0');
  assert.equal(bumpVersion('1.4.2-beta.1', 'patch'), '1.4.3');
  assert.equal(bumpVersion(' 1.4.2 ', 'patch'), '1.4.3');
  assert.equal(bumpVersion('one', 'patch'), '1.0.0');
  assert.equal(isCopyVersion('1.2'), false);
  assert.equal(isCopyVersion('1.2.3+build'), true);
});

test('nextCopyVersion: raised at the level, never down; a change that raised it is kept', () => {
  assert.equal(nextCopyVersion('1.0.3', '1.0.3', 'patch'), '1.0.4');
  assert.equal(nextCopyVersion('1.0.3', '1.0.3', 'minor'), '1.1.0');
  assert.equal(nextCopyVersion('1.0.3', '1.0.3', 'major'), '2.0.0');
  // The user asked the Assistant for 1.1.0: kept, whatever the level.
  assert.equal(nextCopyVersion('1.0.3', '1.1.0', 'patch'), '1.1.0');
  assert.equal(nextCopyVersion('1.0.3', '1.1.0', 'major'), '1.1.0');
  // A change that LOWERED it (or broke it) does not take the number back.
  assert.equal(nextCopyVersion('1.0.3', '0.9.0', 'patch'), '1.0.4');
  assert.equal(nextCopyVersion('1.0.3', 'oops', 'patch'), '1.0.4');
  // Nothing the core can raise yet.
  assert.equal(nextCopyVersion(null, '2.0.0', 'patch'), '2.0.0');
  assert.equal(nextCopyVersion(null, null, 'patch'), '1.0.0');
});

test('copyVersionChoice: what the review offers', () => {
  assert.deepEqual(copyVersionChoice('1.0.3', '1.0.3'), {
    current: '1.0.3',
    setByChange: null,
    patch: '1.0.4',
    minor: '1.1.0',
    major: '2.0.0',
  });
  assert.equal(copyVersionChoice('1.0.3', '3.0.0').setByChange, '3.0.0');
  assert.equal(copyVersionChoice(null, null).current, null);
});

test('setVersionInJson: only the version string changes, the layout stays', () => {
  const manifest = '{\n  "name": "App",\n  "version": "2.4.12",\n  "fileExtensions": ["txt"]\n}\n';
  assert.equal(
    setVersionInJson('tweakable.json', manifest, '1.0.0'),
    '{\n  "name": "App",\n  "version": "1.0.0",\n  "fileExtensions": ["txt"]\n}\n',
  );
  // A nested "version" (a dependency's) is never touched.
  const pkg = '{"name":"x","version":"1.0.0","dependencies":{"a":{"version":"9.9.9"}}}';
  assert.equal(
    setVersionInJson('package.json', pkg, '1.0.1'),
    '{"name":"x","version":"1.0.1","dependencies":{"a":{"version":"9.9.9"}}}',
  );
  // The lockfile: its root and packages[""], not a package's.
  const lock =
    '{"name":"x","version":"1.0.0","lockfileVersion":3,"packages":' +
    '{"":{"name":"x","version":"1.0.0"},"node_modules/a":{"version":"1.0.0"}}}';
  assert.equal(
    setVersionInJson('package-lock.json', lock, '1.0.1'),
    '{"name":"x","version":"1.0.1","lockfileVersion":3,"packages":' +
      '{"":{"name":"x","version":"1.0.1"},"node_modules/a":{"version":"1.0.0"}}}',
  );
  // Escapes, numbers, literals and arrays parse.
  const odd = '{"a":"q\\"uote","n":-1.5e3,"t":true,"z":null,"l":[1,"x",{}],"version":"1.0.0"}';
  assert.equal(readJsonVersion(setVersionInJson('package.json', odd, '3.0.0')!), '3.0.0');
});

test('setVersionInJson: nothing to do = null (no version, not JSON, another file)', () => {
  assert.equal(setVersionInJson('package.json', '{"name":"x"}', '1.0.0'), null);
  assert.equal(setVersionInJson('package.json', '{"version":"1.0.0"', '1.0.0'), null);
  assert.equal(setVersionInJson('package.json', '{"version":"1.0.0"} trailing', '1.0.0'), null);
  assert.equal(setVersionInJson('src/package.json', '{"version":"1.0.0"}', '2.0.0'), null);
  assert.equal(readJsonVersion('not json'), null);
});

test('stampTreeVersion + writeWorkTreeVersion: the three files, nothing else', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{\n  "version": "1.0.0"\n}\n');
  writeFile(repo, 'package.json', '{\n  "version": "1.0.0"\n}\n');
  writeFile(repo, 'package-lock.json', '{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}');
  writeFile(repo, 'sub/package.json', '{"version":"1.0.0"}');
  const head = await snapshotWorkingTree(repo, 'Base');
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: head });
  assert.equal(await stampTreeVersion(repo, commit.tree, '1.0.0'), commit.tree, 'unchanged');
  const stamped = await stampTreeVersion(repo, commit.tree, '1.0.1');
  assert.notEqual(stamped, commit.tree);

  assert.deepEqual(await writeWorkTreeVersion(repo, '1.0.1'), [
    'tweakable.json',
    'package.json',
    'package-lock.json',
  ]);
  assert.equal(readFileOrNull(repo.dir, 'sub/package.json'), '{"version":"1.0.0"}');
  assert.equal(
    readFileOrNull(repo.dir, 'package-lock.json'),
    '{"version":"1.0.1","packages":{"":{"version":"1.0.1"}}}',
  );
  const next = await snapshotWorkingTree(repo, 'Bumped');
  assert.equal(
    (await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: next })).commit.tree,
    stamped,
    'the work tree matches the stamped tree',
  );
  assert.equal(await versionAt(repo, next), '1.0.1');
});

test(
  'writeWorkTreeVersion: never through a symlink',
  { skip: process.platform === 'win32' },
  async (t) => {
    const repo = makeRepo(t);
    const outside = path.join(repo.base, 'outside.json');
    fs.writeFileSync(outside, '{"version":"1.0.0"}');
    fs.symlinkSync(outside, path.join(repo.dir, 'tweakable.json'));
    await snapshotWorkingTree(repo, 'Base');
    assert.deepEqual(await writeWorkTreeVersion(repo, '9.0.0'), []);
    assert.equal(fs.readFileSync(outside, 'utf8'), '{"version":"1.0.0"}');
  },
);

test('sameCodeIgnoringVersion: the number aside, any other difference counts', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{\n  "name": "App",\n  "version": "2.4.12"\n}\n');
  writeFile(repo, 'app.js', 'a\n');
  const a = await snapshotWorkingTree(repo, 'A');
  writeFile(repo, 'tweakable.json', '{\n  "name": "App",\n  "version": "1.0.0"\n}\n');
  const b = await snapshotWorkingTree(repo, 'B');
  assert.equal(await sameCodeIgnoringVersion(repo, a, b), true);
  writeFile(repo, 'tweakable.json', '{\n  "name": "Mine",\n  "version": "1.0.0"\n}\n');
  const renamed = await snapshotWorkingTree(repo, 'C');
  assert.equal(await sameCodeIgnoringVersion(repo, a, renamed), false);
  writeFile(repo, 'tweakable.json', '{\n  "name": "App",\n  "version": "1.0.0"\n}\n');
  writeFile(repo, 'lib/new.js', 'x\n');
  const added = await snapshotWorkingTree(repo, 'D');
  assert.equal(await sameCodeIgnoringVersion(repo, b, added), false);
  assert.equal(await sameCodeIgnoringVersion(repo, added, added), true);
});

test('withoutVersionOnlyChanges: a version-only change is dropped, a real one kept', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'package.json', '{\n  "version": "1.0.0",\n  "dependencies": {}\n}\n');
  writeFile(repo, 'app.js', 'a\n');
  const a = await snapshotWorkingTree(repo, 'A');
  writeFile(repo, 'package.json', '{\n  "version": "1.0.1",\n  "dependencies": {}\n}\n');
  writeFile(repo, 'app.js', 'b\n');
  const b = await snapshotWorkingTree(repo, 'B');
  const files = [{ path: 'package.json' }, { path: 'app.js' }];
  assert.deepEqual(await withoutVersionOnlyChanges(repo, a, b, files), [{ path: 'app.js' }]);
  writeFile(repo, 'package.json', '{\n  "version": "1.0.2",\n  "dependencies": { "x": "1" }\n}\n');
  const c = await snapshotWorkingTree(repo, 'C');
  assert.deepEqual(await withoutVersionOnlyChanges(repo, b, c, [{ path: 'package.json' }]), [
    { path: 'package.json' },
  ]);
});
