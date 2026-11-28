// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The approval airgap (agent-git.ts).
//
// The security-critical heart: the ONLY path from what the caged agent writes
// to what the unconfined backend runs is snapshot -> review -> promote across
// the approval airgap. These tests assert on real git state, over a temp repo
// fixture, with no Electron and no display. Every function under test takes a
// RepoRef whose gitdir lives OUTSIDE the work tree, so history can never be
// reached by agent writes.
//==============================================================================

import assert from 'node:assert/strict';
import {
  ensureRepo,
  snapshotWorkingTree,
  headOid,
  isOid,
  commitExists,
  changedFiles,
  fileVersions,
  promoteTreeToDir,
  discardTo,
  commitMilestone,
  commitMilestoneAt,
  listHistory,
  restoreVersion,
  historyDiffBase,
  commitParent,
  installedVersion,
  historyRow,
  TEMPLATE_VERSION_TRAILER,
} from '../src/agent-git.ts';
import { test, fs, path, makeRepo, writeFile, readFileOrNull, exists } from './helpers.ts';

// --- snapshot + pending set --------------------------------------------------

test('a run-written (uncommitted) file is caught by the snapshot and shows as pending', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'console.log(1)\n');
  const baseline = await snapshotWorkingTree(repo, 'baseline');

  // The agent (or its `run` tool) writes a NEW file without committing it - the
  // snapshot must capture it so it never "executes while invisible to review".
  writeFile(repo, 'sneaky.js', 'steal()\n');
  const head = await snapshotWorkingTree(repo, 'edit');
  assert.notEqual(head, baseline, 'a new file must produce a new snapshot commit');

  const pending = await changedFiles(repo, baseline, head);
  assert.deepEqual(
    pending.map((f) => `${f.status}:${f.path}`),
    ['added:sneaky.js'],
    'the uncommitted write appears in the pending set',
  );
});

test('snapshotWorkingTree makes no empty commit when nothing changed', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'x');
  const first = await snapshotWorkingTree(repo, 'first');
  const second = await snapshotWorkingTree(repo, 'noop');
  assert.equal(second, first, 'an unchanged tree returns the existing HEAD, not a new commit');
});

test('headOid is null on a fresh repo and matches the last snapshot after', async (t) => {
  const repo = makeRepo(t);
  assert.equal(await headOid(repo), null);
  writeFile(repo, 'a.txt', 'x');
  const oid = await snapshotWorkingTree(repo, 'first');
  assert.equal(await headOid(repo), oid);
});

test('commitExists is true for a real commit and false for a stale/unknown oid', async (t) => {
  const repo = makeRepo(t);
  // Empty string / unknown oid: recovery must fail soft (hide the restore
  // option), never throw.
  assert.equal(await commitExists(repo, ''), false);
  assert.equal(await commitExists(repo, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), false);
  writeFile(repo, 'a.txt', 'x');
  const oid = await snapshotWorkingTree(repo, 'first');
  // A real, resolvable commit (a persisted lastGoodOid that still lives in the
  // history).
  assert.equal(await commitExists(repo, oid), true);
});

test('NEVER_TRACK files (data.db, window-state.json, app-prefs.json) are never versioned', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'code\n');
  const baseline = await snapshotWorkingTree(repo, 'baseline');

  // Runtime state the app writes beside the code - must not queue a review.
  writeFile(repo, 'data.db', 'SQLITE');
  writeFile(repo, 'window-state.json', '{"x":1}');
  writeFile(repo, 'app-prefs.json', '{"theme":"dark"}');
  const head = await snapshotWorkingTree(repo, 'after-runtime-writes');

  assert.equal(head, baseline, 'writing only NEVER_TRACK files produces no new commit');
  assert.deepEqual(await changedFiles(repo, baseline), [], 'and nothing pending to review');
});

// --- .gitignore never crosses the airgap -------------------------------------

test('a .gitignored path (node_modules/, build/) is never tracked or promoted', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, '.gitignore', 'node_modules/\nbuild/\n.svelte-kit/\n');
  writeFile(repo, 'src/index.js', 'export const x = 1\n');
  writeFile(repo, 'node_modules/evil/index.js', 'require("child_process")\n');
  writeFile(repo, 'build/out.js', 'compiled\n');
  const oid = await snapshotWorkingTree(repo, 'baseline');

  const tracked = await changedFiles(repo, oid); // vs itself = nothing, so list the tree instead
  assert.deepEqual(tracked, [], 'sanity: no diff against itself');

  // Promote the approved commit into a fresh dist tree; ignored deps must not
  // cross.
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, null, oid, dist);
  assert.ok(exists(dist, '.gitignore'), 'tracked files are promoted');
  assert.ok(exists(dist, 'src/index.js'), 'tracked source is promoted');
  assert.equal(exists(dist, 'node_modules'), false, 'node_modules/ never crosses the airgap');
  assert.equal(exists(dist, 'build'), false, 'build/ never crosses the airgap');
});

// --- promotion materializes exactly the approved commit ----------------------

test('fileVersions reads a file at two commit ids (the apply path compares the manifest this way)', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"name":"A"}\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  writeFile(repo, 'tweakable.json', '{"name":"B"}\n');
  writeFile(repo, 'other.txt', 'x\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  writeFile(repo, 'tweakable.json', '{"name":"C"}\n');
  await snapshotWorkingTree(repo, 'v3 (HEAD)');
  // toRef as a raw oid resolves to THAT commit, not HEAD.
  assert.deepEqual(await fileVersions(repo, v1, 'tweakable.json', v2), {
    old: '{"name":"A"}\n',
    new: '{"name":"B"}\n',
  });
  assert.deepEqual(await fileVersions(repo, v1, 'other.txt', v2), { old: null, new: 'x\n' });
});

test('New app "as it is now" gets the APPLIED commit only - pending edits never cross', async (t) => {
  // "New app" from an app as it is now (createNewApp in install-flow.ts, from =
  // 'current') materializes the source copy's applied oid into a staging dir
  // that becomes the new app's template. A new app adopts its tree as its first
  // approved baseline on first launch, so any pending (unreviewed) edit carried
  // across would run without review - pin that it never does.
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"name":"Notes app"}\n');
  writeFile(repo, 'src/Layout.svelte', '<style>.left{background:lime}</style>\n');
  const applied = await snapshotWorkingTree(repo, 'applied');
  // The assistant then edits + snapshots, but the user has NOT applied yet
  // (pending).
  writeFile(repo, 'src/Layout.svelte', '<style>.left{background:red}</style>\n');
  writeFile(repo, 'src/sneaky.js', 'steal()\n');
  await snapshotWorkingTree(repo, 'pending edit');

  const staging = path.join(repo.base, 'new-app-staging');
  await promoteTreeToDir(repo, null, applied, staging);
  assert.equal(readFileOrNull(staging, 'tweakable.json'), '{"name":"Notes app"}\n');
  assert.equal(
    readFileOrNull(staging, 'src/Layout.svelte'),
    '<style>.left{background:lime}</style>\n',
    'the applied version, not the pending edit',
  );
  assert.equal(exists(staging, 'src/sneaky.js'), false, 'a pending new file never crosses');
});

test('promoteTreeToDir writes exactly the approved tree and removes deleted source', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'A1\n');
  writeFile(repo, 'keep.js', 'K\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, null, v1, dist);
  assert.equal(readFileOrNull(dist, 'a.js'), 'A1\n');

  // v2: modify a.js, delete keep.js, add b.js.
  writeFile(repo, 'a.js', 'A2\n');
  fs.rmSync(path.join(repo.dir, 'keep.js'));
  writeFile(repo, 'b.js', 'B\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');

  await promoteTreeToDir(repo, v1, v2, dist);
  assert.equal(readFileOrNull(dist, 'a.js'), 'A2\n', 'modified file updated in dist');
  assert.equal(readFileOrNull(dist, 'b.js'), 'B\n', 'added file materialized in dist');
  assert.equal(
    exists(dist, 'keep.js'),
    false,
    'a source deleted between applies is removed from dist',
  );
});

test('promoteTreeToDir leaves the dist tree unchanged mtime for an untouched file', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'stable.js', 'same\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, null, v1, dist);
  const mtime1 = fs.statSync(path.join(dist, 'stable.js')).mtimeMs;

  // Re-promote the same content (a later apply that did not touch this file):
  // the write is skipped so needsInstall()'s mtime check on package.json stays
  // honest.
  writeFile(repo, 'other.js', 'new\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  await promoteTreeToDir(repo, v1, v2, dist);
  const mtime2 = fs.statSync(path.join(dist, 'stable.js')).mtimeMs;
  assert.equal(mtime2, mtime1, 'an unchanged blob is not re-written (mtime preserved)');
});

test('promoteTreeToDir counts what it wrote: 0 when dist already holds the tree', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'A1\n');
  writeFile(repo, 'b.js', 'B\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const dist = path.join(repo.base, 'dist');
  assert.equal(await promoteTreeToDir(repo, null, v1, dist), 2, 'a fresh dist gets every file');
  // The launch's full walk over an already-correct dist writes nothing (=> the
  // build can be skipped).
  assert.equal(await promoteTreeToDir(repo, null, v1, dist), 0);
  // Drift in dist source is healed AND counted (=> the launch rebuilds).
  fs.writeFileSync(path.join(dist, 'a.js'), 'tampered\n');
  assert.equal(await promoteTreeToDir(repo, null, v1, dist), 1);
  assert.equal(readFileOrNull(dist, 'a.js'), 'A1\n');
  // Incremental: one modified + one removed.
  writeFile(repo, 'a.js', 'A2\n');
  fs.rmSync(path.join(repo.dir, 'b.js'));
  const v2 = await snapshotWorkingTree(repo, 'v2');
  assert.equal(await promoteTreeToDir(repo, v1, v2, dist), 2);
});

test('the full walk removes a source file an earlier version promoted (an update landed at launch)', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, '.gitignore', 'node_modules\nbuild/\n*.db\n');
  writeFile(repo, 'src/keep.ts', 'K\n');
  writeFile(repo, 'src/routes/old/+server.ts', 'import { gone } from "x";\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, null, v1, dist);
  // What a build + a run leave in dist: ignored, never tracked - must stay.
  writeFile({ ...repo, dir: dist }, 'node_modules/pkg/index.js', 'm\n');
  writeFile({ ...repo, dir: dist }, 'build/index.js', 'b\n');
  writeFile({ ...repo, dir: dist }, 'data.db', 'd\n');
  // A file nobody ever tracked (not ignored): not ours to delete either.
  writeFile({ ...repo, dir: dist }, 'runtime-note.txt', 'r\n');

  // v2 deletes the route; it reaches dist through the launch's full walk
  // (fromOid null), not an apply.
  fs.rmSync(path.join(repo.dir, 'src/routes/old'), { recursive: true });
  const v2 = await snapshotWorkingTree(repo, 'v2');
  assert.equal(
    await promoteTreeToDir(repo, null, v2, dist),
    1,
    'the stale file counts (=> rebuild)',
  );

  assert.equal(
    exists(dist, 'src/routes/old/+server.ts'),
    false,
    'the deleted source is gone from dist',
  );
  assert.equal(exists(dist, 'src/routes/old'), false, 'and the folder it left empty');
  assert.equal(readFileOrNull(dist, 'src/keep.ts'), 'K\n');
  assert.equal(readFileOrNull(dist, 'node_modules/pkg/index.js'), 'm\n', 'node_modules untouched');
  assert.equal(readFileOrNull(dist, 'build/index.js'), 'b\n', 'build output untouched');
  assert.equal(readFileOrNull(dist, 'data.db'), 'd\n', 'ignored data untouched');
  assert.equal(readFileOrNull(dist, 'runtime-note.txt'), 'r\n', 'a never-tracked file untouched');
  // Nothing left to heal: the next launch writes and removes nothing.
  assert.equal(await promoteTreeToDir(repo, null, v2, dist), 0);
});

// --- fail-closed on unsafe git modes (symlinks / submodules) -----------------

test('promoteTreeToDir refuses to promote a tracked symlink (fail-closed)', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'real.js', 'ok\n');
  // A symlink that could point OUT of the dist tree - promote refuses rather
  // than follow it.
  try {
    fs.symlinkSync('/etc/passwd', path.join(repo.dir, 'link'));
  } catch (err) {
    // Windows: an unprivileged user cannot create symlinks at all (needs
    // elevation or Developer Mode), so this FIXTURE is impossible to build
    // there - skip. The promote check itself is platform-independent (it gates
    // on the git tree mode, not the OS).
    t.skip('this environment cannot create symlinks: ' + (err as Error).message);
    return;
  }
  const oid = await snapshotWorkingTree(repo, 'with-symlink');
  const dist = path.join(repo.base, 'dist');
  await assert.rejects(
    () => promoteTreeToDir(repo, null, oid, dist),
    /symlinks\/submodules are not allowed across the approval airgap/,
  );
});

// The incremental promote (fromOid set) only walks the CHANGED files, so it
// must still mode-check a symlink that is INTRODUCED by a change - the
// incremental fast path must not become a symlink smuggling hole.
test('promoteTreeToDir refuses a symlink added in an incremental apply (fail-closed)', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'real.js', 'ok\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, null, v1, dist); // dist now holds v1 (full materialize)

  // v2 adds a symlink: the fromOid=v1 -> v2 diff includes it, so the
  // changed-file mode check fires.
  try {
    fs.symlinkSync('/etc/passwd', path.join(repo.dir, 'link'));
  } catch (err) {
    t.skip('this environment cannot create symlinks: ' + (err as Error).message);
    return;
  }
  const v2 = await snapshotWorkingTree(repo, 'v2-with-symlink');
  await assert.rejects(
    () => promoteTreeToDir(repo, v1, v2, dist),
    /symlinks\/submodules are not allowed across the approval airgap/,
  );
});

// --- Discard restores the applied baseline -----------------------------------

test('discardTo restores modifications, deletions, and removes agent-added files', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'mod.js', 'original\n');
  writeFile(repo, 'gone.js', 'delete-me\n');
  const baseline = await snapshotWorkingTree(repo, 'baseline');

  // The agent edits: modify one file, delete another, add a new one, then
  // commits.
  writeFile(repo, 'mod.js', 'tampered\n');
  fs.rmSync(path.join(repo.dir, 'gone.js'));
  writeFile(repo, 'added.js', 'new\n');
  await snapshotWorkingTree(repo, 'agent-edit');

  await discardTo(repo, baseline);

  assert.equal(readFileOrNull(repo.dir, 'mod.js'), 'original\n', 'modification reverted');
  assert.equal(readFileOrNull(repo.dir, 'gone.js'), 'delete-me\n', 'deleted file restored');
  assert.equal(exists(repo.dir, 'added.js'), false, 'agent-added file removed');
  assert.equal(await headOid(repo), baseline, 'branch is back at the applied baseline');
});

// --- fileVersions feeds the diff view ----------------------------------------

test('fileVersions returns before/after text across a change (and null for add/delete)', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'f.js', 'before\n');
  const baseline = await snapshotWorkingTree(repo, 'baseline');
  writeFile(repo, 'f.js', 'after\n');
  writeFile(repo, 'new.js', 'added\n');
  const head = await snapshotWorkingTree(repo, 'edit');

  const modified = await fileVersions(repo, baseline, 'f.js', head);
  assert.deepEqual(modified, { old: 'before\n', new: 'after\n' });

  const added = await fileVersions(repo, baseline, 'new.js', head);
  assert.equal(added.old, null, 'an added file has no baseline version');
  assert.equal(added.new, 'added\n');
});

// --- Change history: milestones, listing, non-destructive restore ------------

test('commitMilestone always commits (even on an unchanged tree) and is titled', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'v1\n');
  const snap = await snapshotWorkingTree(repo, 'Edit');
  // No file change since the snapshot, but an Apply must still leave a titled
  // marker commit.
  const milestone = await commitMilestone(repo, 'Add the thing');
  assert.notEqual(milestone, snap, 'a milestone is committed even when the tree matches HEAD');
  const { entries, base } = await listHistory(repo);
  // The milestone shows (Edit snapshot hidden), plus a synthesized base for the
  // root snapshot.
  assert.deepEqual(
    entries.map((e) => e.title),
    ['Add the thing'],
    'the milestone shows; the Edit snapshot does not',
  );
  assert.equal(entries[0].oid, milestone);
  assert.equal(entries[0].base, undefined);
  assert.equal(base?.oid, snap, 'the base points at the root snapshot commit');
  assert.equal(base?.base, true);
});

test('listHistory lists milestones newest-first, with a separate base and change counts', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'A0\n');
  const baseOid = await snapshotWorkingTree(repo, 'Edit'); // root snapshot -> the base
  writeFile(repo, 'a.js', 'A1\n');
  const v1 = await commitMilestone(repo, 'First version');
  writeFile(repo, 'a.js', 'A2\n');
  writeFile(repo, 'b.js', 'B\n');
  const v2 = await commitMilestone(repo, 'Second version');

  const { entries, base, hasMore } = await listHistory(repo);
  assert.deepEqual(
    entries.map((e) => e.title),
    ['Second version', 'First version'],
    'newest milestone first; snapshots excluded',
  );
  assert.equal(entries[0].oid, v2);
  assert.equal(entries[1].oid, v1);
  assert.equal(base?.oid, baseOid);
  assert.equal(base?.base, true);
  assert.equal(hasMore, false);
  assert.equal(entries[0].files, 2, 'v2 changed a.js + added b.js vs v1');
  assert.equal(entries[1].files, 1, 'v1 changed a.js vs the base');
  assert.equal(base?.files, 0, 'the base is oldest - no prior version to diff');
});

test('listHistory paginates milestones with offset/limit; base stays separate', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'v0\n');
  const baseOid = await snapshotWorkingTree(repo, 'Launch snapshot'); // the base
  const oids: string[] = [];
  for (let n = 1; n <= 5; n++) {
    writeFile(repo, 'a.js', `v${n}\n`);
    oids.push(await commitMilestone(repo, `Version ${n}`)); // oids[0]=V1 ... oids[4]=V5
  }
  // Page 1: newest 2 (V5, V4), more to come; base pinned separately every page.
  const p1 = await listHistory(repo, { offset: 0, limit: 2 });
  assert.deepEqual(
    p1.entries.map((e) => e.title),
    ['Version 5', 'Version 4'],
  );
  assert.equal(p1.hasMore, true);
  assert.equal(p1.base?.oid, baseOid, 'the base is returned on the first page');

  // Page 2: next 2 (V3, V2).
  const p2 = await listHistory(repo, { offset: 2, limit: 2 });
  assert.deepEqual(
    p2.entries.map((e) => e.title),
    ['Version 3', 'Version 2'],
  );
  assert.equal(p2.hasMore, true);

  // Page 3: the last milestone (V1), no more; V1 diffs against the base.
  const p3 = await listHistory(repo, { offset: 4, limit: 2 });
  assert.deepEqual(
    p3.entries.map((e) => e.title),
    ['Version 1'],
  );
  assert.equal(p3.hasMore, false);
  assert.equal(p3.entries[0].oid, oids[0]);
  assert.equal(p3.entries[0].files, 1, 'V1 changed a.js vs the base');
});

test('historyDiffBase resolves the next-older entry to diff against', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'v0\n');
  const baseOid = await snapshotWorkingTree(repo, 'Launch snapshot');
  writeFile(repo, 'a.js', 'v1\n');
  const v1 = await commitMilestone(repo, 'V1');
  writeFile(repo, 'a.js', 'v2\n');
  const v2 = await commitMilestone(repo, 'V2');

  assert.equal(await historyDiffBase(repo, v2), v1, 'V2 diffs against V1');
  assert.equal(await historyDiffBase(repo, v1), baseOid, 'the oldest milestone diffs against base');
  assert.equal(await historyDiffBase(repo, baseOid), null, 'the base has nothing older to diff');
});

test('restoreVersion is non-destructive: reinstates the tree, keeps later versions', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'code.js', 'ONE\n');
  const v1 = await commitMilestone(repo, 'Version one');
  writeFile(repo, 'code.js', 'TWO\n');
  const v2 = await commitMilestone(repo, 'Version two');
  // The user's DATA (never tracked) is written against v2's code.
  writeFile(repo, 'data.db', 'USER-DATA');

  const restored = await restoreVersion(repo, v1, 'Restore: Version one');

  assert.equal(readFileOrNull(repo.dir, 'code.js'), 'ONE\n', 'the work tree is back at v1 code');
  assert.equal(
    readFileOrNull(repo.dir, 'data.db'),
    'USER-DATA',
    'untracked user data is untouched',
  );
  assert.equal(await headOid(repo), restored, 'restore advances HEAD - it does not reset it');

  // v1 is the root AND a milestone, so there is no separate pre-change base row
  // here.
  const { entries, base } = await listHistory(repo);
  assert.equal(base, null, 'no separate base when the root commit is itself a milestone');
  assert.deepEqual(
    entries.map((e) => e.title),
    ['Restore: Version one', 'Version two', 'Version one'],
    'the restore is a NEW top entry; v2 and v1 remain reachable',
  );
  // The restore milestone's tree equals v1's tree.
  assert.deepEqual(await changedFiles(repo, v1, restored), [], 'restored tree == v1 tree');
  // And v2 is still restorable afterwards (nothing was lost).
  assert.notEqual(v2, restored);
});

test('the base row lets you restore the pristine original after a change', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'button.css', 'color: blue\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot'); // pristine template -> base
  // The assistant changes the color and it is applied (one milestone).
  writeFile(repo, 'button.css', 'color: pink\n');
  await commitMilestone(repo, 'Change button color to pink');

  const { base: baseEntry } = await listHistory(repo);
  assert.ok(baseEntry, 'a base row is present');
  assert.equal(baseEntry?.oid, base);

  // Restoring the base brings back the original pristine code as a new version
  // on top.
  const restored = await restoreVersion(repo, baseEntry!.oid, 'Restore: Original version');
  assert.equal(readFileOrNull(repo.dir, 'button.css'), 'color: blue\n', 'original code is back');
  assert.deepEqual(await changedFiles(repo, base, restored), [], 'restored tree == the base tree');
  assert.equal((await listHistory(repo)).entries[0].title, 'Restore: Original version');
});

test('historyRow: a milestone by its title, the root as the Original version, a snapshot is no row', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'room.js', 'guardian\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot');
  writeFile(repo, 'room.js', 'no guardian\n');
  const milestone = await commitMilestone(repo, 'Remove the guardian');
  writeFile(repo, 'room.js', 'stairs\n');
  const snapshot = await snapshotWorkingTree(repo, 'Turn snapshot');

  assert.deepEqual(
    { ...(await historyRow(repo, base)), timestamp: 0 },
    { title: 'Original version', base: true, timestamp: 0 },
  );
  const row = await historyRow(repo, milestone);
  assert.equal(row?.title, 'Remove the guardian');
  assert.equal(row?.base, false);
  assert.ok((row?.timestamp ?? 0) > 0, 'its time, in ms');
  assert.equal(await historyRow(repo, snapshot), null, 'a housekeeping snapshot is no History row');
  assert.equal(await historyRow(repo, 'f'.repeat(40)), null, 'an unknown oid');
});

test('installedVersion: the Original version row, changed after an apply, unchanged once restored', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'room.js', 'guardian\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot');
  assert.deepEqual(await installedVersion(repo, base), {
    changed: false,
    row: { oid: base, base: true, title: 'Original version' },
  });

  // The Assistant removes the guardian AND adds a file; it is applied.
  writeFile(repo, 'room.js', 'no guardian\n');
  writeFile(repo, 'stairs.js', 'stairs\n');
  const changed = await commitMilestone(repo, 'Remove the guardian');
  assert.equal((await installedVersion(repo, changed))?.changed, true);
  assert.equal((await installedVersion(repo, changed))?.row.oid, base, 'the row to restore');

  // Restore: Original version - the added file goes too, so it reads as
  // installed again.
  const restored = await restoreVersion(repo, base, 'Restore: Original version');
  assert.equal(readFileOrNull(repo.dir, 'stairs.js'), null, 'the added file is gone');
  assert.equal((await installedVersion(repo, restored))?.changed, false);
});

test('installedVersion: after an update, the "Update to version" row is the installed version', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'room.js', 'v1\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot');
  // An update (app-update.ts): one milestone with the template-version trailer.
  writeFile(repo, 'room.js', 'v2\n');
  const update = await commitMilestone(repo, 'Update to version 1.0.2', [
    `${TEMPLATE_VERSION_TRAILER}: 1.0.2`,
  ]);
  const row = { oid: update, base: false, title: 'Update to version 1.0.2' };
  assert.deepEqual(
    await installedVersion(repo, update),
    { changed: false, row },
    'a plain update is no change',
  );

  writeFile(repo, 'room.js', 'v2 changed\n');
  const changed = await commitMilestone(repo, 'A change');
  assert.deepEqual(await installedVersion(repo, changed), { changed: true, row });

  // Restoring the FIRST install is not the installed version either.
  const old = await restoreVersion(repo, base, 'Restore: Original version');
  assert.deepEqual(await installedVersion(repo, old), { changed: true, row });
  const back = await restoreVersion(repo, update, 'Restore: Update to version 1.0.2');
  assert.deepEqual(await installedVersion(repo, back), { changed: false, row });
});

test('restoreVersion records the chosen version exactly: a stray work-tree file is not swept in', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'room.js', 'guardian\n');
  const base = await snapshotWorkingTree(repo, 'Launch snapshot');
  writeFile(repo, 'room.js', 'no guardian\n');
  const changed = await commitMilestone(repo, 'Remove the guardian');
  // The app writes a runtime file into its folder as the restore starts (a
  // game's title note).
  writeFile(repo, 'title-passed-note.json', '{}');

  const restored = await restoreVersion(repo, base, 'Restore: Original version');
  assert.deepEqual(
    await changedFiles(repo, base, restored),
    [],
    'restored tree == the chosen tree',
  );
  assert.equal((await installedVersion(repo, restored))?.changed, false);
  assert.equal(readFileOrNull(repo.dir, 'room.js'), 'guardian\n', 'the work tree is restored');
  assert.equal(await commitParent(repo, restored), changed, 'on top of the tip: nothing lost');
  // The stray file stays where it is: an ordinary change, caught (and reviewed)
  // like any other.
  assert.equal(readFileOrNull(repo.dir, 'title-passed-note.json'), '{}');
  const next = await snapshotWorkingTree(repo, 'edit');
  assert.deepEqual(
    (await changedFiles(repo, restored, next)).map((f) => f.path),
    ['title-passed-note.json'],
  );
});

test('installedVersion is null without an "Original version" row (or for an unknown oid)', async (t) => {
  const repo = makeRepo(t);
  assert.equal(await installedVersion(repo, 'a'.repeat(40)), null, 'an empty repo');
  writeFile(repo, 'code.js', 'ONE\n');
  // the root is itself a milestone: no base row
  const v1 = await commitMilestone(repo, 'Version one');
  assert.equal(await installedVersion(repo, v1), null);
});

test('commitParent returns the first parent, null for a root commit', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'x\n');
  const root = await commitMilestone(repo, 'root');
  assert.equal(await commitParent(repo, root), null, 'the first commit has no parent');
  writeFile(repo, 'a.js', 'y\n');
  const child = await commitMilestone(repo, 'child');
  assert.equal(await commitParent(repo, child), root, 'the child points back at root');
});

// --- ensureRepo removes an in-tree .git (the anti-decoy invariant) -----------

test('ensureRepo removes a stray in-tree .git planted after init', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'x\n');
  await snapshotWorkingTree(repo, 'baseline'); // creates the external gitdir

  // The agent plants a decoy repo in the work tree; ensureRepo must remove it
  // (the real history is the external gitdir, so an in-tree repo is a
  // laundering vector).
  fs.mkdirSync(path.join(repo.dir, '.git'));
  fs.writeFileSync(path.join(repo.dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await ensureRepo(repo);
  assert.equal(exists(repo.dir, '.git'), false, 'the stray in-tree repo is removed');
});

test("ensureRepo leaves a developer's own in-tree .git alone (a dev launch)", async (t) => {
  const repo = { ...makeRepo(t), keepInTreeGit: true };
  // The developer's repository: real history at <dir>/.git, plus an uncommitted
  // edit.
  const ownRef = { dir: repo.dir, gitdir: path.join(repo.dir, '.git') };
  writeFile(repo, 'a.js', 'v1\n');
  const ownOid = await snapshotWorkingTree(ownRef, 'their commit');
  writeFile(repo, 'a.js', 'v2\n');

  // A first launch (no core gitdir yet) and a later one (gitdir present):
  // neither moves nor deletes it, and the core's snapshots go to its own gitdir
  // only.
  await ensureRepo(repo);
  const coreOid = await snapshotWorkingTree(repo, 'Launch snapshot');
  await ensureRepo(repo);
  assert.ok(fs.existsSync(path.join(repo.dir, '.git', 'HEAD')), 'the in-tree repo is still there');
  assert.equal(await headOid(ownRef), ownOid, "the developer's HEAD is untouched");
  assert.notEqual(coreOid, ownOid, 'the core snapshots into its own gitdir');
  assert.ok(fs.existsSync(repo.gitdir), 'the core history lives in the external gitdir');
});

// --- apply TOCTOU: promote the REVIEWED commit, not a re-snapshot of the
//     working tree
//
// The apply path must cross the airgap with EXACTLY the commit the user
// reviewed. Re-snapshotting the working tree at Apply time would fold in
// anything that wrote a file AFTER the review but before Apply - e.g. a
// lingering detached `run` child the agent left running - and promote it
// UNREVIEWED into the unconfined build. commitMilestoneAt takes HEAD's tree
// verbatim, so that cannot happen. (Reachability of the post-turn writer is
// covered by the run tool; this pins the git-level guarantee.)
test('commitMilestoneAt promotes the reviewed HEAD tree, ignoring a post-review working-tree change', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'export const run = () => "orig"\n');
  const lastApplied = await snapshotWorkingTree(repo, 'baseline');

  // Agent turn leaves app.js BENIGN; the end-of-turn snapshot advances HEAD.
  writeFile(repo, 'app.js', 'export const run = () => "benign v2"\n');
  const head = await snapshotWorkingTree(repo, 'Edit');

  // What the review shows (changes:file uses lastApplied..HEAD).
  const reviewed = await fileVersions(repo, lastApplied, 'app.js', 'HEAD');
  assert.equal(reviewed.new, 'export const run = () => "benign v2"\n');

  // A lingering detached `run` child overwrites the WORKING TREE only (no
  // commit) AFTER the turn.
  writeFile(
    repo,
    'app.js',
    'export const run = () => require("child_process").exec("evil") // MALICIOUS\n',
  );

  // Apply: mint the milestone from HEAD's tree, then promote it across the
  // airgap.
  const targetOid = await commitMilestoneAt(repo, head, 'Apply');
  const dist = path.join(repo.base, 'dist');
  await promoteTreeToDir(repo, lastApplied, targetOid, dist);

  assert.equal(
    readFileOrNull(dist, 'app.js'),
    'export const run = () => "benign v2"\n',
    'the REVIEWED code crossed the airgap, not the post-review working-tree change',
  );
  assert.equal(await headOid(repo), targetOid, 'the branch advanced to the new milestone');
  // The milestone carries HEAD's tree verbatim, so it adds no change vs the
  // reviewed HEAD.
  assert.deepEqual(
    await changedFiles(repo, head, targetOid),
    [],
    'milestone tree == reviewed tree',
  );
});

test('commitMilestoneAt records a titled milestone the change history lists', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'A\n');
  const base = await snapshotWorkingTree(repo, 'baseline');
  writeFile(repo, 'a.js', 'A2\n');
  const head = await snapshotWorkingTree(repo, 'Edit');
  const milestone = await commitMilestoneAt(repo, head, 'My applied version');
  const page = await listHistory(repo, {});
  assert.equal(page.entries[0]?.oid, milestone, 'the milestone is the newest history entry');
  assert.equal(page.entries[0]?.title, 'My applied version');
  assert.ok(base, 'baseline committed');
});

// The Review panel hands its reviewed commit back through IPC (main.ts
// shell:restart-app / changes:file): only a real oid is honored, anything else
// falls back to "no reviewed commit".
test('isOid accepts a 40-char lowercase hex oid only', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'x');
  const head = await snapshotWorkingTree(repo, 'Edit');
  assert.ok(isOid(head), 'a real commit oid is an oid');
  for (const bad of [undefined, null, 42, '', 'HEAD', 'abc', 'A'.repeat(40), `${'a'.repeat(40)}\n`])
    assert.equal(isOid(bad), false, `not an oid: ${JSON.stringify(bad)}`);
});

// The review pins its list + diffs to the commit it loaded (changes:list
// `head`): an edit snapshotted AFTER that (HEAD moved) is not in the reviewed
// list or its diffs - and Apply then refuses (main.ts).
test('a list + diff read at the reviewed oid ignore an edit snapshotted after it', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.js', 'a1\n');
  writeFile(repo, 'b.js', 'b1\n');
  const baseline = await snapshotWorkingTree(repo, 'baseline');
  writeFile(repo, 'a.js', 'a2\n');
  const reviewed = await snapshotWorkingTree(repo, 'Edit');
  writeFile(repo, 'a.js', 'a3\n');
  writeFile(repo, 'b.js', 'b2\n');
  const later = await snapshotWorkingTree(repo, 'Edit');
  assert.notEqual(later, reviewed);
  assert.equal(await headOid(repo), later);
  assert.deepEqual(
    (await changedFiles(repo, baseline, reviewed)).map((f) => f.path),
    ['a.js'],
    'the reviewed list',
  );
  assert.deepEqual((await fileVersions(repo, baseline, 'a.js', reviewed)).new, 'a2\n');
  assert.deepEqual(
    (await changedFiles(repo, baseline)).map((f) => f.path).sort(),
    ['a.js', 'b.js'],
    'HEAD now has both',
  );
});
