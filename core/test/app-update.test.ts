// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Replacing an installed app's copy with the version the user just installed
// (app-update.ts): the work-tree mirror, the "Update to version X" milestone,
// the modal's "changes made with the Assistant" check, and the update-pending
// marker. Real git state over temp repos, no Electron.
//==============================================================================

import assert from 'node:assert/strict';
import git from 'isomorphic-git';
import {
  commitMilestone,
  headOid,
  listHistory,
  snapshotWorkingTree,
  TEMPLATE_VERSION_TRAILER,
} from '../src/agent-git.ts';
import {
  clearUpdatePending,
  hasChangesSinceInstall,
  mirrorTemplateIntoWorkTree,
  readUpdatePending,
  updateCopyFromTemplate,
  UPDATE_PENDING_FILE,
  writeUpdatePending,
} from '../src/app-update.ts';
import {
  test,
  fs,
  path,
  os,
  makeRepo,
  writeFile,
  readFileOrNull,
  exists,
  SYMLINK_TEST,
} from './helpers.ts';

/**
 * A template dir beside the repo fixture, filled with `files` (rel path ->
 * contents).
 */
function makeTemplate(base: string, files: Record<string, string>): string {
  const dir = path.join(base, 'template');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/**
 * The text of `rel` in commit `oid`'s tree.
 */
async function blobText(
  repo: { dir: string; gitdir: string },
  oid: string,
  rel: string,
): Promise<string> {
  const { blob } = await git.readBlob({
    fs,
    dir: repo.dir,
    gitdir: repo.gitdir,
    oid,
    filepath: rel,
  });
  return Buffer.from(blob).toString('utf8');
}

test('the mirror makes the code the template, keeping runtime state and ignored files', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, '.gitignore', 'node_modules/\n');
  writeFile(repo, 'app.js', 'old\n');
  writeFile(repo, 'gone.js', 'removed in the new version\n');
  writeFile(repo, 'data.db', 'the user data');
  writeFile(repo, 'app-prefs.json', '{"theme":"dark"}');
  writeFile(repo, 'node_modules/dep/index.js', 'dep\n');
  await snapshotWorkingTree(repo, 'baseline');
  const tpl = makeTemplate(repo.base, {
    '.gitignore': 'node_modules/\n',
    'app.js': 'new\n',
    'lib/added.js': 'added\n',
    'data.db': 'a template that shipped data must not overwrite the copy',
  });

  const r = await mirrorTemplateIntoWorkTree(repo, tpl);

  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'new\n');
  assert.equal(readFileOrNull(repo.dir, 'lib/added.js'), 'added\n');
  assert.equal(exists(repo.dir, 'gone.js'), false, 'a file the new version dropped is removed');
  assert.equal(readFileOrNull(repo.dir, 'data.db'), 'the user data', 'the data is kept');
  assert.equal(readFileOrNull(repo.dir, 'app-prefs.json'), '{"theme":"dark"}', 'prefs are kept');
  assert.equal(exists(repo.dir, 'node_modules/dep/index.js'), true, 'ignored files are left');
  assert.deepEqual([...r.written].sort(), ['app.js', 'lib/added.js']);
  assert.equal(r.removed, 1);
});

test('a file hidden behind the work tree own .gitignore is removed, never adopted', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'v1\n');
  await snapshotWorkingTree(repo, 'baseline');
  // The agent hides a file from review behind its own .gitignore entry.
  writeFile(repo, '.gitignore', 'sneaky.js\n');
  writeFile(repo, 'sneaky.js', 'steal()\n');
  const tpl = makeTemplate(repo.base, { 'app.js': 'v2\n', '.gitignore': 'node_modules/\n' });

  const oid = await updateCopyFromTemplate(repo, tpl, '2.0.0', 'Update to version 2.0.0');

  assert.equal(exists(repo.dir, 'sneaky.js'), false);
  const files = await git.listFiles({ fs, dir: repo.dir, gitdir: repo.gitdir, ref: oid });
  assert.deepEqual(files.sort(), ['.gitignore', 'app.js']);
});

test('the mirror never writes or deletes through a symlink', SYMLINK_TEST, async (t) => {
  const repo = makeRepo(t);
  const outside = path.join(repo.base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'a.txt'), 'precious');
  fs.writeFileSync(path.join(outside, 'b.txt'), 'precious too');
  writeFile(repo, 'keep.txt', 'k');
  await snapshotWorkingTree(repo, 'baseline');
  fs.symlinkSync(outside, path.join(repo.dir, 'src')); // a template dir path
  fs.symlinkSync(path.join(outside, 'b.txt'), path.join(repo.dir, 'b.txt')); // a template file path
  const tpl = makeTemplate(repo.base, { 'src/a.txt': 'template', 'b.txt': 'template b' });

  await mirrorTemplateIntoWorkTree(repo, tpl);

  assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'precious');
  assert.equal(fs.readFileSync(path.join(outside, 'b.txt'), 'utf8'), 'precious too');
  assert.equal(fs.lstatSync(path.join(repo.dir, 'src')).isDirectory(), true);
  assert.equal(readFileOrNull(repo.dir, 'src/a.txt'), 'template');
  assert.equal(fs.lstatSync(path.join(repo.dir, 'b.txt')).isFile(), true);
  assert.equal(readFileOrNull(repo.dir, 'b.txt'), 'template b');
});

test('the update milestone holds the new bytes of a same-size version bump', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"version":"1.0.3"}');
  const applied = await commitMilestone(repo, 'An applied change');
  // The template differs only by a same-size version bump, written right after
  // the snapshot.
  const tpl = makeTemplate(repo.base, { 'tweakable.json': '{"version":"1.0.4"}' });

  const oid = await updateCopyFromTemplate(repo, tpl, '1.0.4', 'Update to version 1.0.4');

  assert.notEqual(oid, applied);
  assert.equal(await blobText(repo, oid, 'tweakable.json'), '{"version":"1.0.4"}');
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid });
  assert.match(commit.message, new RegExp(`${TEMPLATE_VERSION_TRAILER}: 1\\.0\\.4`));
  const history = await listHistory(repo);
  assert.equal(history.entries[0].title, 'Update to version 1.0.4', 'listed in the History');
});

test('edits that were never applied stay reachable in the history after an update', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'v1\n');
  await commitMilestone(repo, 'Applied');
  writeFile(repo, 'app.js', 'pending edit\n');
  const tpl = makeTemplate(repo.base, { 'app.js': 'v2\n' });

  const oid = await updateCopyFromTemplate(repo, tpl, '2.0.0', 'Update to version 2.0.0');

  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid });
  const before = commit.parent[0];
  assert.equal(await blobText(repo, before, 'app.js'), 'pending edit\n', 'snapshot kept the edit');
  assert.equal(await blobText(repo, oid, 'app.js'), 'v2\n');
});

test('hasChangesSinceInstall: the base, an applied change, an update, a pending edit', async (t) => {
  const repo = makeRepo(t);
  assert.equal(await hasChangesSinceInstall(repo, null), false, 'never launched');
  writeFile(repo, 'app.js', 'as installed\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot');
  assert.equal(
    await hasChangesSinceInstall(repo, base),
    false,
    'the first baseline = as installed',
  );

  writeFile(repo, 'app.js', 'changed with the assistant\n');
  const applied = await commitMilestone(repo, 'Make the title bigger');
  assert.equal(await hasChangesSinceInstall(repo, applied), true, 'an applied change');

  const tpl = makeTemplate(repo.base, { 'app.js': 'next version\n' });
  const updated = await updateCopyFromTemplate(repo, tpl, '1.1.0', 'Update to version 1.1.0');
  assert.equal(await hasChangesSinceInstall(repo, updated), false, 'right after an update');

  writeFile(repo, 'app.js', 'waiting for review\n');
  await snapshotWorkingTree(repo, 'Edit');
  assert.notEqual(await headOid(repo), updated);
  assert.equal(await hasChangesSinceInstall(repo, updated), true, 'a pending edit');
});

test('the update-pending marker: write, read, clear, corrupt = none', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-upd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readUpdatePending(dir), null);
  writeUpdatePending(dir, '1.2.3');
  assert.equal(readUpdatePending(dir)?.version, '1.2.3');
  assert.equal(readUpdatePending(dir)?.data, false, 'no data replace by default');
  assert.equal(readUpdatePending(dir)?.code, true, 'a code update by default');
  writeUpdatePending(dir, '1.2.4', true);
  assert.equal(readUpdatePending(dir)?.data, true, 'the data replace travels with the update');
  // A data-only restore of the user's own backup: no code update.
  writeUpdatePending(dir, null, true, false);
  assert.deepEqual(
    { ...readUpdatePending(dir), requestedAt: 0 },
    { version: null, requestedAt: 0, data: true, code: false, keepChanges: false },
  );
  // An update that keeps the user's changes.
  writeUpdatePending(dir, '1.3.0', false, true, true);
  assert.equal(readUpdatePending(dir)?.keepChanges, true);
  // A marker with no `code` field (as an older core writes it) is a code
  // update.
  fs.writeFileSync(
    path.join(dir, UPDATE_PENDING_FILE),
    JSON.stringify({ version: '1.0.0', requestedAt: 1, data: true }),
  );
  assert.equal(readUpdatePending(dir)?.code, true);
  assert.equal(readUpdatePending(dir)?.keepChanges, false, 'an older marker replaces');
  clearUpdatePending(dir);
  assert.equal(readUpdatePending(dir), null);
  fs.writeFileSync(path.join(dir, UPDATE_PENDING_FILE), '{oops');
  assert.equal(readUpdatePending(dir), null);
});
