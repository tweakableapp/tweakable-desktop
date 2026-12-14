// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Updating to a new official version while keeping the user's changes
// (official-update.ts + app-update.ts updateCopyKeepingChanges): the text and
// JSON three-way merges, the base lookup, the official-version commits, the
// per-file merge plan and its conflicts, writing a plan, the review record,
// and whole updates over real temp repos. No Electron.
//==============================================================================

import assert from 'node:assert/strict';
import git from 'isomorphic-git';
import {
  commitMilestone,
  commitMilestoneAt,
  headOid,
  installedVersion,
  listHistory,
  restoreVersion,
  snapshotWorkingTree,
  TEMPLATE_VERSION_TRAILER,
} from '../src/agent-git.ts';
import {
  hasChangesSinceInstall,
  resolveOfficialConflicts,
  updateCopyFromTemplate,
  updateCopyKeepingChanges,
} from '../src/app-update.ts';
import {
  OFFICIAL_COMMIT_TRAILER,
  OFFICIAL_REF,
  changesSince,
  filesOfChange,
  clearOfficialConflicts,
  clearOfficialReview,
  commitOfficialVersion,
  currentOfficialReview,
  placeForAssistant,
  readOfficialConflicts,
  resolveWithChoices,
  writeOfficialConflicts,
  mergeJson,
  mergeText,
  officialBaseOid,
  officialTrailers,
  officialStatus,
  officialNameOf,
  officialRestoreRow,
  officialVersionOf,
  planOfficialMerge,
  readOfficialReview,
  writeOfficialReview,
  writePlanIntoWorkTree,
} from '../src/official-update.ts';
import {
  nextCopyVersion,
  sameCodeIgnoringVersion,
  versionAt,
  writeWorkTreeVersion,
} from '../src/copy-version.ts';
import { test, fs, path, makeRepo, writeFile, readFileOrNull, exists } from './helpers.ts';

type Repo = ReturnType<typeof makeRepo>;

/**
 * Fill a fresh template dir `<base>/<name>` with `files` (rel path -> text or
 * bytes) and return it.
 */
function makeTemplate(
  repo: Repo,
  name: string,
  files: Record<string, string | Uint8Array>,
): string {
  const dir = path.join(repo.base, name);
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

/**
 * The text of `rel` in commit `oid`'s tree, or null if it is not there.
 */
async function blobText(repo: Repo, oid: string, rel: string): Promise<string | null> {
  try {
    const { blob } = await git.readBlob({
      fs,
      dir: repo.dir,
      gitdir: repo.gitdir,
      oid,
      filepath: rel,
    });
    return Buffer.from(blob).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Install `files` as the copy's first baseline (the copy as installed) and
 * return its oid.
 */
async function install(repo: Repo, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) writeFile(repo, rel, text);
  return snapshotWorkingTree(repo, 'Launch snapshot');
}

/**
 * Apply an edit as a user milestone ("a change made with the Assistant").
 */
async function applyEdit(repo: Repo, files: Record<string, string | null>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(path.join(repo.dir, rel));
    else writeFile(repo, rel, text);
  }
  return commitMilestone(repo, 'My change');
}

/**
 * Commit `files` as a commit of their own (not on the branch), for the merge
 * plan tests: a tree with exactly these files.
 */
async function treeCommit(repo: Repo, name: string, files: Record<string, string | Uint8Array>) {
  const tpl = makeTemplate(repo, name, files);
  return commitOfficialVersion(repo, tpl, name);
}

// --- mergeText ---------------------------------------------------------------

test('mergeText: changes to different lines combine', () => {
  const r = mergeText('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n');
  assert.deepEqual(r, { clean: true, text: 'A\nb\nC\n' });
});

test('mergeText: the same change on both sides is no conflict', () => {
  const r = mergeText('a\nb\n', 'a\nB\n', 'a\nB\n');
  assert.deepEqual(r, { clean: true, text: 'a\nB\n' });
});

test('mergeText: both changed the same line = markers with the three sides', () => {
  const r = mergeText('a\nb\nc\n', 'a\nmine\nc\n', 'a\nnew\nc\n');
  assert.equal(r.clean, false);
  assert.equal(
    r.text,
    'a\n<<<<<<< yours\nmine\n||||||| original\nb\n=======\nnew\n>>>>>>> new version\nc\n',
  );
});

test('mergeText: a last line without a line break keeps the markers on their own lines', () => {
  const r = mergeText('x', 'mine', 'new');
  assert.equal(r.clean, false);
  assert.equal(
    r.text,
    '<<<<<<< yours\nmine\n||||||| original\nx\n=======\nnew\n>>>>>>> new version\n',
  );
});

test('mergeText: CRLF lines merge as lines', () => {
  const r = mergeText('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nC\r\n');
  assert.deepEqual(r, { clean: true, text: 'A\r\nb\r\nC\r\n' });
});

// --- mergeJson ---------------------------------------------------------------

test("mergeJson: key by key, the user's added package and the update's bump both kept", () => {
  const base = JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { a: '1' } }, null, 2);
  const mine = JSON.stringify(
    { name: 'x', version: '1.0.0', dependencies: { a: '1', mine: '3' } },
    null,
    2,
  );
  const incoming =
    JSON.stringify({ name: 'x', version: '1.1.0', dependencies: { a: '2' } }, null, 2) + '\n';
  const r = mergeJson(base, mine, incoming);
  assert.ok(r?.clean);
  assert.deepEqual(JSON.parse(r.text), {
    name: 'x',
    version: '1.1.0',
    dependencies: { a: '2', mine: '3' },
  });
  assert.ok(r.text.endsWith('}\n'), "the incoming file's final line break");
  assert.match(r.text, /^ {2}"name"/m, "the incoming file's indent");
});

test('mergeJson: no key is forced - both sides changed the version = not clean', () => {
  // planOfficialMerge gives the official sides the copy's number first, so
  // the version never reaches this as a conflict.
  const r = mergeJson('{"version":"1.0.0"}', '{"version":"1.0.7"}', '{"version":"1.1.0"}');
  assert.equal(r?.clean, false);
});

test('mergeJson: a renamed app keeps its new name across the update', () => {
  const r = mergeJson(
    '{"name":"Alarms","version":"1.0.0"}',
    '{"name":"My alarms","version":"1.0.0"}',
    '{"name":"Alarms","version":"1.1.0"}',
  );
  assert.deepEqual(JSON.parse(r!.text), { name: 'My alarms', version: '1.1.0' });
});

test('mergeJson: both changed one key differently = not clean; not JSON = null', () => {
  assert.equal(mergeJson('{"a":1}', '{"a":2}', '{"a":3}')?.clean, false);
  assert.equal(mergeJson('{"a":1}', 'not json', '{"a":3}'), null);
  assert.equal(mergeJson('[1]', '[2]', '[3]'), null);
});

test('mergeJson: a key the update removed and the user left is removed', () => {
  const r = mergeJson('{"a":1,"b":2}', '{"a":1,"b":2,"c":3}', '{"a":1}');
  assert.deepEqual(JSON.parse(r!.text), { a: 1, c: 3 });
});

// --- officialBaseOid ---------------------------------------------------------

test('officialBaseOid: the first baseline, an older update milestone, an official commit', async (t) => {
  const repo = makeRepo(t);
  const base = await install(repo, { 'app.js': 'v1\n' });
  assert.equal(await officialBaseOid(repo, base), base, 'as installed');
  const edit = await applyEdit(repo, { 'app.js': 'mine\n' });
  assert.equal(await officialBaseOid(repo, edit), base, 'walks back to the install');

  // An update milestone made before official commits existed: its own tree.
  writeFile(repo, 'app.js', 'v2\n');
  const old = await commitMilestone(repo, 'Update to version 2', [
    `${TEMPLATE_VERSION_TRAILER}: 2`,
  ]);
  assert.equal(await officialBaseOid(repo, old), old);

  // An update naming its official commit: that commit.
  const tpl = makeTemplate(repo, 'v3', { 'app.js': 'v3\n' });
  const updated = await updateCopyFromTemplate(repo, tpl, '3', 'Update to version 3');
  const official = await git.resolveRef({
    fs,
    dir: repo.dir,
    gitdir: repo.gitdir,
    ref: OFFICIAL_REF,
  });
  assert.equal(await officialBaseOid(repo, updated), official);
  const later = await applyEdit(repo, { 'app.js': 'mine again\n' });
  assert.equal(await officialBaseOid(repo, later), official);
});

test('officialBaseOid: a root that is itself a milestone has no base', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'x\n');
  const root = await commitMilestone(repo, 'Applied');
  assert.equal(await officialBaseOid(repo, root), null);
});

test('officialVersionOf: the official version, not a version the Assistant bumped', async (t) => {
  const repo = makeRepo(t);
  const manifest = (version: string, name = 'App') =>
    JSON.stringify({ slug: 'app', name, version }, null, 2) + '\n';
  const base = await install(repo, { 'tweakable.json': manifest('1.0.0'), 'app.js': 'a\nx\nb\n' });
  assert.equal(await officialVersionOf(repo, base), '1.0.0');
  // The Assistant renamed something AND bumped the version (as it may).
  const bumped = await applyEdit(repo, {
    'tweakable.json': manifest('1.0.1'),
    'app.js': 'MINE\nx\nb\n',
  });
  assert.equal(await officialVersionOf(repo, bumped), '1.0.0', 'still installed as 1.0.0');

  // The real 1.0.1: combined, the version is the official one.
  const v2 = makeTemplate(repo, 'v2', {
    'tweakable.json': manifest('1.0.1'),
    'app.js': 'a\nx\nB2\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '1.0.1', bumped));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'MINE\nx\nB2\n');
  const m = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update',
    officialTrailers('1.0.1', r.officialOid),
  );
  assert.equal(await officialVersionOf(repo, m), '1.0.1');
  const noManifest = await treeCommit(repo, 'bare', { 'x.js': 'x\n' });
  assert.equal(await officialVersionOf(repo, noManifest), null);
});

test("officialNameOf: the official app's name, not the copy's new name", async (t) => {
  const repo = makeRepo(t);
  const manifest = (name: string) =>
    JSON.stringify({ slug: 'app', name, version: '1.0.0' }, null, 2) + '\n';
  const base = await install(repo, { 'tweakable.json': manifest('Tweakable Alarms') });
  assert.equal(await officialNameOf(repo, base), 'Tweakable Alarms');
  // The user renamed the copy: the app it is based on keeps its name.
  const renamed = await applyEdit(repo, { 'tweakable.json': manifest('My alarms') });
  assert.equal(await officialNameOf(repo, renamed), 'Tweakable Alarms');
  const noManifest = await treeCommit(repo, 'bare', { 'x.js': 'x\n' });
  assert.equal(await officialNameOf(repo, noManifest), null);
});

test('officialStatus: the official version + my changes, 0 when the code is the official one', async (t) => {
  const repo = makeRepo(t);
  const manifest = (version: string) =>
    JSON.stringify({ slug: 'app', name: 'App', version }, null, 2) + '\n';
  const base = await install(repo, { 'tweakable.json': manifest('1.0.0'), 'app.js': 'a\nx\nb\n' });
  assert.deepEqual(await officialStatus(repo, base), { version: '1.0.0', changes: 0 });
  const one = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  assert.deepEqual(await officialStatus(repo, one), { version: '1.0.0', changes: 1 });
  // Changed back to the official code (e.g. a restore of the original): none.
  const back = await applyEdit(repo, { 'app.js': 'a\nx\nb\n' });
  assert.deepEqual(await officialStatus(repo, back), { version: '1.0.0', changes: 0 });
  const three = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  assert.deepEqual(await officialStatus(repo, three), { version: '1.0.0', changes: 3 });

  // An update that kept them: based on the new version, its changes count.
  const v2 = makeTemplate(repo, 'v2', {
    'tweakable.json': manifest('1.0.1'),
    'app.js': 'a\nx\nB2\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '1.0.1', three));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  const kept = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update',
    officialTrailers('1.0.1', r.officialOid),
  );
  assert.deepEqual(await officialStatus(repo, kept), { version: '1.0.1', changes: 3 });

  const noManifest = await treeCommit(repo, 'bare', { 'x.js': 'x\n' });
  assert.equal(await officialStatus(repo, noManifest), null);
});

// --- commitOfficialVersion ---------------------------------------------------

test("commitOfficialVersion: the template's tracked files, a chain on its own ref, never in History", async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'v1\n' });
  const before = await listHistory(repo);
  const tpl = makeTemplate(repo, 'tpl', {
    '.gitignore': 'build/\n',
    'app.js': 'v2\n',
    'src/lib/a.ts': 'a\n',
    'build/out.js': 'ignored\n',
    'data.db': 'shipped data\n',
  });
  const one = await commitOfficialVersion(repo, tpl, '2.0.0');
  assert.equal(await blobText(repo, one, 'app.js'), 'v2\n');
  assert.equal(await blobText(repo, one, 'src/lib/a.ts'), 'a\n');
  assert.equal(await blobText(repo, one, 'build/out.js'), null, 'ignored by its .gitignore');
  assert.equal(await blobText(repo, one, 'data.db'), null, 'never the data');
  assert.equal(await commitOfficialVersion(repo, tpl, '2.0.0'), one, 'same tree = same commit');

  fs.writeFileSync(path.join(tpl, 'app.js'), 'v3\n');
  const two = await commitOfficialVersion(repo, tpl, '3.0.0');
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: two });
  assert.deepEqual(commit.parent, [one], 'chained');
  assert.match(commit.message, /Tweakable-Template-Version: 3\.0\.0/);
  assert.equal(
    await git.resolveRef({ fs, dir: repo.dir, gitdir: repo.gitdir, ref: OFFICIAL_REF }),
    two,
  );
  assert.deepEqual(await listHistory(repo), before, 'the History is unchanged');
});

test('commitOfficialVersion: the same tree as an update milestone of the same template', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'v1\n', '.gitignore': 'node_modules/\n' });
  const tpl = makeTemplate(repo, 'tpl', {
    '.gitignore': 'node_modules/\n',
    'app.js': 'v2\n',
    'node_modules/x/index.js': 'dep\n',
  });
  const milestone = await updateCopyFromTemplate(repo, tpl, '2', 'Update to version 2');
  const official = await commitOfficialVersion(repo, tpl, '2');
  const tree = async (oid: string) =>
    (await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid })).commit.tree;
  assert.equal(await tree(official), await tree(milestone));
});

// --- planOfficialMerge -------------------------------------------------------

test('planOfficialMerge: who changed what decides; one-side changes need no merging', async (t) => {
  const repo = makeRepo(t);
  const baseOid = await treeCommit(repo, 'base', {
    'same.txt': 's\n',
    'update-only.txt': 'u\n',
    'mine-only.txt': 'm\n',
    'removed-by-update.txt': 'r\n',
    'removed-by-me.txt': 'x\n',
  });
  const mineOid = await treeCommit(repo, 'mine', {
    'same.txt': 's\n',
    'update-only.txt': 'u\n',
    'mine-only.txt': 'MINE\n',
    'removed-by-update.txt': 'r\n',
    'my-new-file.txt': 'new of mine\n',
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    'same.txt': 's\n',
    'update-only.txt': 'UPDATED\n',
    'mine-only.txt': 'm\n',
    'removed-by-me.txt': 'x\n',
    'added-by-update.txt': 'added\n',
  });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  const changes = Object.fromEntries(
    plan.changes.map((c) => [c.path, c.content && Buffer.from(c.content).toString('utf8')]),
  );
  assert.deepEqual(changes, {
    'added-by-update.txt': 'added\n',
    'removed-by-update.txt': null,
    'update-only.txt': 'UPDATED\n',
  });
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.combined, []);
});

test("planOfficialMerge: the update's migration and mine, one file each = no conflict", async (t) => {
  // What the starters' migrations/ folder relies on (their migrate.ts): a
  // migration is a file of its own, so the two sides never write the same one.
  const repo = makeRepo(t);
  const dir = 'src/lib/server/migrations';
  const first = { [`${dir}/3_initial_schema.sql`]: 'CREATE TABLE notes (id INTEGER);\n' };
  const baseOid = await treeCommit(repo, 'base', first);
  const mineOid = await treeCommit(repo, 'mine', {
    ...first,
    [`${dir}/20261211153045_add_tags.sql`]: 'CREATE TABLE tags (id INTEGER);\n',
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    ...first,
    [`${dir}/20261101090000_add_due_date.sql`]: 'ALTER TABLE notes ADD COLUMN due INTEGER;\n',
  });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.combined, []);
  assert.deepEqual(
    plan.changes.map((c) => c.path),
    [`${dir}/20261101090000_add_due_date.sql`],
  );
});

test('planOfficialMerge: both changed one file in different places = combined', async (t) => {
  const repo = makeRepo(t);
  const baseOid = await treeCommit(repo, 'base', { 'a.ts': '1\n2\n3\n4\n5\n' });
  const mineOid = await treeCommit(repo, 'mine', { 'a.ts': 'ONE\n2\n3\n4\n5\n' });
  const incomingOid = await treeCommit(repo, 'incoming', { 'a.ts': '1\n2\n3\n4\nFIVE\n' });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(plan.combined, ['a.ts']);
  assert.equal(Buffer.from(plan.changes[0].content!).toString('utf8'), 'ONE\n2\n3\n4\nFIVE\n');
});

test('planOfficialMerge: the conflicts and their kinds; nothing else held back', async (t) => {
  const repo = makeRepo(t);
  const png = (n: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, n]);
  const baseOid = await treeCommit(repo, 'base', {
    'text.ts': 'a\n',
    'gone-mine.ts': 'g\n',
    'gone-update.ts': 'h\n',
    'icon.png': png(1),
    'fine.ts': 'f\n',
  });
  const mineOid = await treeCommit(repo, 'mine', {
    'text.ts': 'mine\n',
    'gone-update.ts': 'changed by me\n',
    'icon.png': png(2),
    'fine.ts': 'f\n',
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    'text.ts': 'new\n',
    'gone-mine.ts': 'changed by update\n',
    'icon.png': png(3),
    'fine.ts': 'F\n',
  });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(
    plan.conflicts.map((c) => [c.path, c.kind]),
    [
      ['gone-mine.ts', 'deleted-by-you'],
      ['gone-update.ts', 'deleted-by-update'],
      ['icon.png', 'binary'],
      ['text.ts', 'text'],
    ],
  );
  const text = plan.conflicts.find((c) => c.path === 'text.ts')!;
  assert.match(text.marked!, /<<<<<<< yours\nmine\n/);
  assert.equal(Buffer.from(text.base!).toString('utf8'), 'a\n');
  assert.equal(Buffer.from(text.incoming!).toString('utf8'), 'new\n');
  assert.deepEqual(
    plan.changes.map((c) => c.path),
    ['fine.ts'],
    'the files without conflict are still planned',
  );
});

test('planOfficialMerge: a file both added differently is a text conflict', async (t) => {
  const repo = makeRepo(t);
  const baseOid = await treeCommit(repo, 'base', { 'x.ts': 'x\n' });
  const mineOid = await treeCommit(repo, 'mine', { 'x.ts': 'x\n', 'both.ts': 'mine\n' });
  const incomingOid = await treeCommit(repo, 'incoming', { 'x.ts': 'x\n', 'both.ts': 'new\n' });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(
    plan.conflicts.map((c) => [c.path, c.kind, c.base]),
    [['both.ts', 'text', null]],
  );
});

test("planOfficialMerge: package.json key by key + the update's lockfile when the packages match", async (t) => {
  const repo = makeRepo(t);
  const pkg = (version: string, scripts: Record<string, string>, deps: Record<string, string>) =>
    JSON.stringify({ name: 'app', version, scripts, dependencies: deps }, null, 2) + '\n';
  const lock = (version: string, text: string) =>
    `{\n  "name": "app",\n  "version": "${version}",\n  "lockfileVersion": 3,\n` +
    `  "packages": { "": { "name": "app", "version": "${version}" } },\n  "x": "${text}"\n}\n`;
  const baseOid = await treeCommit(repo, 'base', {
    'package.json': pkg('1.0.0', { dev: 'vite' }, { a: '1' }),
    'package-lock.json': lock('1.0.0', 'base'),
  });
  // The user added a script (no package): their lockfile was rewritten anyway.
  // The copy has its own number (1.0.3), unrelated to the official ones.
  const mineOid = await treeCommit(repo, 'mine', {
    'package.json': pkg('1.0.3', { dev: 'vite', mine: 'echo' }, { a: '1' }),
    'package-lock.json': lock('1.0.3', 'mine'),
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    'package.json': pkg('1.1.0', { dev: 'vite' }, { a: '2' }),
    'package-lock.json': lock('1.1.0', 'incoming'),
  });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.combined, ['package-lock.json', 'package.json']);
  const out = Object.fromEntries(
    plan.changes.map((c) => [c.path, Buffer.from(c.content!).toString('utf8')]),
  );
  // The copy keeps its own number, in the lockfile too (its layout untouched).
  assert.deepEqual(JSON.parse(out['package.json']), {
    name: 'app',
    version: '1.0.3',
    scripts: { dev: 'vite', mine: 'echo' },
    dependencies: { a: '2' },
  });
  assert.equal(out['package-lock.json'], lock('1.0.3', 'incoming'));
});

test("planOfficialMerge: the copy's version is never a change or a conflict", async (t) => {
  const repo = makeRepo(t);
  const manifest = (version: string, name: string) =>
    `{\n  "name": "${name}",\n  "version": "${version}"\n}\n`;
  const baseOid = await treeCommit(repo, 'base', { 'tweakable.json': manifest('2.4.0', 'App') });
  const mineOid = await treeCommit(repo, 'mine', { 'tweakable.json': manifest('1.0.5', 'App') });
  // Only the official number moved: nothing to do in the copy.
  const sameOid = await treeCommit(repo, 'same', { 'tweakable.json': manifest('2.5.0', 'App') });
  const same = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid: sameOid });
  assert.deepEqual(same, { changes: [], conflicts: [], combined: [] });

  // A real change of the update's lands with the copy's number.
  const renamed = await treeCommit(repo, 'renamed', { 'tweakable.json': manifest('2.5.0', 'New') });
  const r = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid: renamed });
  assert.deepEqual(r.conflicts, []);
  assert.equal(Buffer.from(r.changes[0].content!).toString('utf8'), manifest('1.0.5', 'New'));
});

test('planOfficialMerge: a package the user added = the lockfile must be regenerated (conflict)', async (t) => {
  const repo = makeRepo(t);
  const pkg = (version: string, deps: Record<string, string>) =>
    JSON.stringify({ name: 'app', version, dependencies: deps }, null, 2) + '\n';
  const baseOid = await treeCommit(repo, 'base', {
    'package.json': pkg('1.0.0', { a: '1' }),
    'package-lock.json': 'base\n',
  });
  const mineOid = await treeCommit(repo, 'mine', {
    'package.json': pkg('1.0.0', { a: '1', extra: '5' }),
    'package-lock.json': 'mine\n',
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    'package.json': pkg('1.1.0', { a: '2' }),
    'package-lock.json': 'incoming\n',
  });
  const plan = await planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
  assert.deepEqual(
    plan.conflicts.map((c) => [c.path, c.kind]),
    [['package-lock.json', 'lockfile']],
  );
  assert.deepEqual(plan.combined, ['package.json'], 'the package.json itself combined');
});

// --- writePlanIntoWorkTree ---------------------------------------------------

test('writePlanIntoWorkTree: writes, removes, creates folders, never touches the data', (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'old.txt', 'old\n');
  writeFile(repo, 'keep.txt', 'keep\n');
  writeFile(repo, 'data.db', 'DATA');
  const r = writePlanIntoWorkTree(repo, [
    { path: 'old.txt', content: null },
    { path: 'deep/new.txt', content: Buffer.from('new\n') },
    { path: 'keep.txt', content: Buffer.from('changed\n') },
    { path: 'data.db', content: Buffer.from('shipped') },
  ]);
  assert.deepEqual(r, { written: ['deep/new.txt', 'keep.txt'], removed: ['old.txt'] });
  assert.equal(exists(repo.dir, 'old.txt'), false);
  assert.equal(readFileOrNull(repo.dir, 'deep/new.txt'), 'new\n');
  assert.equal(readFileOrNull(repo.dir, 'keep.txt'), 'changed\n');
  assert.equal(readFileOrNull(repo.dir, 'data.db'), 'DATA');
});

test('writePlanIntoWorkTree: never writes through a planted folder link', (t) => {
  const repo = makeRepo(t);
  const outside = path.join(repo.base, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(repo.dir, 'src'), 'junction');
  writePlanIntoWorkTree(repo, [{ path: 'src/a.ts', content: Buffer.from('x\n') }]);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing landed outside the app');
  assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'x\n', 'a real folder replaced the link');
});

// --- the review record -------------------------------------------------------

test('the review record: write, read, clear; a bad one is none', (t) => {
  const repo = makeRepo(t);
  const store = path.join(repo.base, 'store');
  assert.equal(readOfficialReview(store), null);
  const oid = 'a'.repeat(40);
  writeOfficialReview(store, {
    version: '1.2.0',
    officialOid: oid,
    reviewOid: oid,
    appliedOid: oid,
  });
  const rec = readOfficialReview(store);
  assert.equal(rec?.version, '1.2.0');
  assert.equal(rec?.officialOid, oid);
  assert.ok(rec!.createdAt > 0);
  clearOfficialReview(store);
  assert.equal(readOfficialReview(store), null);
  fs.writeFileSync(path.join(store, 'official-update-review.json'), '{"officialOid":"nope"}');
  assert.equal(readOfficialReview(store), null);
});

test('currentOfficialReview: honored on its commit and above it, dropped once stale', async (t) => {
  const repo = makeRepo(t);
  const store = path.join(repo.base, 'store');
  await install(repo, { 'app.js': 'a\n' });
  const applied = await applyEdit(repo, { 'app.js': 'mine\n' });
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'a\n', 'new.js': 'n\n' });
  const r = await updateCopyKeepingChanges(repo, opts(tpl, '2', applied));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  const rec = {
    version: '2',
    officialOid: r.officialOid,
    reviewOid: r.reviewOid,
    appliedOid: applied,
  };
  writeOfficialReview(store, rec);
  assert.equal((await currentOfficialReview(repo, store, applied, r.reviewOid))?.version, '2');
  writeFile(repo, 'more.js', 'more\n');
  const above = await snapshotWorkingTree(repo, 'Edit');
  assert.ok(await currentOfficialReview(repo, store, applied, above), 'more changes on top');
  assert.equal(
    await currentOfficialReview(repo, store, 'b'.repeat(40), above),
    null,
    'applied moved',
  );
  assert.equal(readOfficialReview(store), null, 'the stale record is gone');
  writeOfficialReview(store, rec);
  assert.equal(await currentOfficialReview(repo, store, applied, applied), null, 'discarded');
});

// --- updateCopyKeepingChanges ------------------------------------------------

/**
 * The options of an update to `version` from template `tpl`.
 */
function opts(tpl: string, version: string, appliedOid: string) {
  return {
    templateDir: tpl,
    version,
    appliedOid,
    title: `Update to version ${version}`,
    keptTitle: `Update to version ${version} (your changes kept)`,
    reviewTitle: `Update to version ${version} (to review)`,
  };
}

test('keeping changes, the copy has none: a plain update, the official commit named', async (t) => {
  const repo = makeRepo(t);
  const base = await install(repo, { 'app.js': 'v1\n' });
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'v2\n' });
  const r = await updateCopyKeepingChanges(repo, opts(tpl, '2.0.0', base));
  assert.equal(r.kind, 'updated');
  if (r.kind !== 'updated') return;
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'v2\n');
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: r.oid });
  assert.match(commit.message, new RegExp(`${OFFICIAL_COMMIT_TRAILER}: ${r.officialOid}`));
  assert.equal(await hasChangesSinceInstall(repo, r.oid), false);
});

test('keeping changes: the combined version waits for review; Apply makes the update', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'title\nbody\nfooter\n', 'fix.js': 'bug\n' });
  const applied = await applyEdit(repo, {
    'app.js': 'MY TITLE\nbody\nfooter\n',
    'mine.js': 'mine\n',
  });
  const tpl = makeTemplate(repo, 'v2', {
    'app.js': 'title\nbody\nnew footer\n',
    'fix.js': 'fixed\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(tpl, '2.0.0', applied));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  assert.deepEqual(r.changed, ['app.js', 'fix.js']);
  assert.deepEqual(r.combined, ['app.js']);
  assert.equal(await headOid(repo), r.reviewOid, 'a pending change on top of the applied one');
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'MY TITLE\nbody\nnew footer\n');
  assert.equal(readFileOrNull(repo.dir, 'fix.js'), 'fixed\n');
  assert.equal(readFileOrNull(repo.dir, 'mine.js'), 'mine\n');

  // The Apply: the reviewed tree as the update milestone, both trailers.
  const milestone = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update to version 2.0.0 (your changes kept)',
    officialTrailers('2.0.0', r.officialOid),
  );
  assert.equal(await officialBaseOid(repo, milestone), r.officialOid);
  assert.equal(await hasChangesSinceInstall(repo, milestone), true, 'the changes are still there');
  assert.equal((await installedVersion(repo, milestone))?.changed, true);
});

test('keeping changes over two updates: the second merges from the untouched version', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'a\nb\nc\nd\n' });
  const applied = await applyEdit(repo, { 'app.js': 'MINE\nb\nc\nd\n' });
  const v2 = makeTemplate(repo, 'v2', { 'app.js': 'a\nb\nc\nD2\n' });
  const r2 = await updateCopyKeepingChanges(repo, opts(v2, '2', applied));
  assert.equal(r2.kind, 'review');
  if (r2.kind !== 'review') return;
  const m2 = await commitMilestoneAt(
    repo,
    r2.reviewOid,
    'Update 2',
    officialTrailers('2', r2.officialOid),
  );

  // v3 changes only line 3: merged from v2 as shipped, line 1 stays the user's
  // and no false conflict on line 4.
  const v3 = makeTemplate(repo, 'v3', { 'app.js': 'a\nb\nC3\nD2\n' });
  const r3 = await updateCopyKeepingChanges(repo, opts(v3, '3', m2));
  assert.equal(r3.kind, 'review');
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'MINE\nb\nC3\nD2\n');
});

test('keeping changes: a conflict writes nothing', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'x\n', 'other.js': 'o\n' });
  const applied = await applyEdit(repo, { 'app.js': 'mine\n' });
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'new\n', 'other.js': 'O\n' });
  const r = await updateCopyKeepingChanges(repo, opts(tpl, '2', applied));
  assert.equal(r.kind, 'conflicts');
  if (r.kind !== 'conflicts') return;
  assert.deepEqual(
    r.conflicts.map((c) => c.path),
    ['app.js'],
  );
  assert.equal(await headOid(repo), applied, 'no commit');
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'mine\n');
  assert.equal(readFileOrNull(repo.dir, 'other.js'), 'o\n');
});

test('keeping changes: refused while edits wait for review', async (t) => {
  const repo = makeRepo(t);
  const base = await install(repo, { 'app.js': 'x\n' });
  writeFile(repo, 'app.js', 'waiting\n');
  await snapshotWorkingTree(repo, 'Edit');
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'v2\n' });
  assert.deepEqual(await updateCopyKeepingChanges(repo, opts(tpl, '2', base)), {
    kind: 'refused',
    reason: 'pending-edits',
  });
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'waiting\n');
});

test('keeping changes: no official version in the history = only a replace', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'app.js', 'x\n');
  const root = await commitMilestone(repo, 'Applied');
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'v2\n' });
  assert.deepEqual(await updateCopyKeepingChanges(repo, opts(tpl, '2', root)), {
    kind: 'refused',
    reason: 'no-base',
  });
});

test('keeping changes: a copy updated before this feature merges from that update', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'a\nx\nb\n' });
  // An update milestone without an official commit (an older core).
  writeFile(repo, 'app.js', 'a\nx\nB2\n');
  const old = await commitMilestone(repo, 'Update to version 2', [
    `${TEMPLATE_VERSION_TRAILER}: 2`,
  ]);
  writeFile(repo, 'app.js', 'MINE\nx\nB2\n');
  const applied = await commitMilestone(repo, 'My change');
  assert.ok(old);
  const v3 = makeTemplate(repo, 'v3', { 'app.js': 'a\nx\nB3\n' });
  const r = await updateCopyKeepingChanges(repo, opts(v3, '3', applied));
  assert.equal(r.kind, 'review');
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'MINE\nx\nB3\n');
});

// --- deciding the conflicts --------------------------------------------------

/**
 * A plan with one conflict of each kind but `binary`, plus a clean change.
 */
async function conflictedPlan(repo: Repo) {
  const pkg = (version: string, deps: Record<string, string>) =>
    JSON.stringify({ name: 'app', version, dependencies: deps }, null, 2) + '\n';
  const baseOid = await treeCommit(repo, 'base', {
    'text.ts': 'a\n',
    'gone-mine.ts': 'g\n',
    'gone-update.ts': 'h\n',
    'fine.ts': 'f\n',
    'package.json': pkg('1.0.0', { a: '1' }),
    'package-lock.json': 'base\n',
  });
  const mineOid = await treeCommit(repo, 'mine', {
    'text.ts': 'mine\n',
    'gone-update.ts': 'changed by me\n',
    'fine.ts': 'f\n',
    'package.json': pkg('1.0.0', { a: '1', extra: '5' }),
    'package-lock.json': 'mine\n',
  });
  const incomingOid = await treeCommit(repo, 'incoming', {
    'text.ts': 'new\n',
    'gone-mine.ts': 'changed by update\n',
    'fine.ts': 'F\n',
    'package.json': pkg('1.1.0', { a: '2' }),
    'package-lock.json': 'incoming\n',
  });
  return planOfficialMerge(repo, { baseOid, mineOid, incomingOid });
}

/**
 * Changes as path -> text (null = delete), for comparing.
 */
function asText(changes: { path: string; content: Uint8Array | null }[]) {
  return Object.fromEntries(
    changes.map((c) => [c.path, c.content && Buffer.from(c.content).toString('utf8')]),
  );
}

test('resolveWithChoices: each pick wins its file; a lockfile brings its package.json along', async (t) => {
  const repo = makeRepo(t);
  const plan = await conflictedPlan(repo);
  assert.deepEqual(
    plan.conflicts.map((c) => c.kind),
    ['deleted-by-you', 'deleted-by-update', 'lockfile', 'text'],
  );
  const allNew = asText(
    resolveWithChoices(plan, {
      'text.ts': 'new',
      'gone-mine.ts': 'new',
      'gone-update.ts': 'new',
      'package-lock.json': 'new',
    }),
  );
  assert.equal(allNew['text.ts'], 'new\n');
  assert.equal(allNew['gone-mine.ts'], 'changed by update\n', 'back, as the new version has it');
  assert.equal(allNew['gone-update.ts'], null, 'deleted, as the new version did');
  assert.equal(allNew['package-lock.json'], 'incoming\n');
  assert.deepEqual(JSON.parse(allNew['package.json']!).dependencies, { a: '2' }, 'the pair');
  assert.equal(allNew['fine.ts'], 'F\n', 'the clean change stays');

  const allMine = asText(
    resolveWithChoices(plan, {
      'text.ts': 'mine',
      'gone-mine.ts': 'mine',
      'gone-update.ts': 'mine',
      'package-lock.json': 'mine',
    }),
  );
  assert.deepEqual(allMine, { 'fine.ts': 'F\n' }, 'mine = the files stay as they are');
  assert.throws(() => resolveWithChoices(plan, { 'text.ts': 'mine' }), /no choice for/);
});

test('placeForAssistant: markers in text files, a deleted file back, the rest kept as mine', async (t) => {
  const repo = makeRepo(t);
  const plan = await conflictedPlan(repo);
  const out = asText(placeForAssistant(plan));
  assert.match(
    out['text.ts']!,
    /^<<<<<<< yours\nmine\n\|\|\|\|\|\|\| original\na\n=======\nnew\n>>>>>>> new version\n$/,
  );
  assert.equal(out['gone-mine.ts'], 'changed by update\n');
  assert.ok(!('gone-update.ts' in out), 'my version stays');
  assert.ok(!('package-lock.json' in out), 'my lockfile stays (an install regenerates it)');
  assert.deepEqual(
    JSON.parse(out['package.json']!).dependencies,
    { a: '2', extra: '5' },
    'package.json combined',
  );
  assert.equal(out['fine.ts'], 'F\n');
});

test('changesSince: my milestones, through an update that kept them, not past a plain one', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'a\nx\nb\n' });
  await applyEdit(repo, { 'mine.js': '1\n' });
  const second = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  const v2 = makeTemplate(repo, 'v2', { 'app.js': 'a\nx\nB2\n' });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '2', second));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  const kept = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update 2 kept',
    officialTrailers('2', r.officialOid),
  );
  const third = await applyEdit(repo, { 'more.js': 'm\n' });
  assert.deepEqual(
    (await changesSince(repo, third)).map((c) => c.title),
    ['My change', 'My change', 'My change'],
  );
  assert.deepEqual(await changesSince(repo, kept), await changesSince(repo, second));

  // Each change's own files: against the change before it, or the update.
  const files = await Promise.all(
    (await changesSince(repo, third)).map((c) => filesOfChange(repo, c)),
  );
  assert.deepEqual(files, [['more.js'], ['app.js'], ['mine.js']]);

  // A plain update ends the walk: the changes before it are gone from the app.
  const v3 = makeTemplate(repo, 'v3', { 'app.js': 'v3\n' });
  const plain = await updateCopyFromTemplate(repo, v3, '3', 'Update to version 3');
  const after = await applyEdit(repo, { 'late.js': 'l\n' });
  assert.equal((await changesSince(repo, plain)).length, 0);
  assert.equal((await changesSince(repo, after)).length, 1);
});

test('the conflicts record: write, read, clear; a bad one is none', (t) => {
  const repo = makeRepo(t);
  const store = path.join(repo.base, 'store');
  const oid = 'c'.repeat(40);
  writeOfficialConflicts(store, {
    version: '2.0.0',
    officialOid: oid,
    baseOid: oid,
    appliedOid: oid,
    conflicts: [{ path: 'a.ts', kind: 'text' }],
  });
  assert.deepEqual(readOfficialConflicts(store)?.conflicts, [{ path: 'a.ts', kind: 'text' }]);
  clearOfficialConflicts(store);
  assert.equal(readOfficialConflicts(store), null);
  fs.writeFileSync(path.join(store, 'official-update-conflicts.json'), '{"officialOid":"x"}');
  assert.equal(readOfficialConflicts(store), null);
});

test('resolveOfficialConflicts: by choices or for the Assistant, a pending change; refused over edits', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'app.js': 'x\n', 'other.js': 'o\n' });
  const applied = await applyEdit(repo, { 'app.js': 'mine\n' });
  const tpl = makeTemplate(repo, 'v2', { 'app.js': 'new\n', 'other.js': 'O\n' });
  const r = await updateCopyKeepingChanges(repo, opts(tpl, '2', applied));
  assert.equal(r.kind, 'conflicts');
  if (r.kind !== 'conflicts') return;
  const base = {
    baseOid: r.baseOid,
    officialOid: r.officialOid,
    appliedOid: applied,
    version: '2',
    title: 'Update to version 2 (your changes kept)',
  };

  const assisted = await resolveOfficialConflicts(repo, {
    ...base,
    choices: null,
    reviewTitle: 'to resolve',
  });
  assert.equal(assisted.kind, 'review');
  assert.match(readFileOrNull(repo.dir, 'app.js')!, /<<<<<<< yours\nmine\n/);
  assert.equal(readFileOrNull(repo.dir, 'other.js'), 'O\n');
  assert.deepEqual(
    await resolveOfficialConflicts(repo, {
      ...base,
      choices: { 'app.js': 'mine' },
      reviewTitle: 'x',
    }),
    { kind: 'refused', reason: 'pending-edits' },
  );

  // Back to the applied version (a discard), then by choices.
  writeFile(repo, 'app.js', 'mine\n');
  writeFile(repo, 'other.js', 'o\n');
  await snapshotWorkingTree(repo, 'Discard');
  const chosen = await resolveOfficialConflicts(repo, {
    ...base,
    choices: { 'app.js': 'mine' },
    reviewTitle: 'chosen',
  });
  assert.equal(chosen.kind, 'review');
  if (chosen.kind !== 'review') return;
  assert.deepEqual(chosen.changed, ['other.js']);
  assert.equal(readFileOrNull(repo.dir, 'app.js'), 'mine\n');
  assert.equal(readFileOrNull(repo.dir, 'other.js'), 'O\n');
  assert.equal(await headOid(repo), chosen.reviewOid);
});

// --- the copy's own number (copy-version.ts) ---------------------------------

/**
 * A manifest at `version`.
 */
const appManifest = (version: string, name = 'App') =>
  JSON.stringify({ slug: 'app', name, version }, null, 2) + '\n';

/**
 * A fresh copy as its first launch makes it (main.ts startCopyNumbering): the
 * template recorded as the official version, the copy at 1.0.0, the first
 * snapshot naming the official commit. Returns the root.
 */
async function installNumbered(repo: Repo, files: Record<string, string>): Promise<string> {
  const tpl = makeTemplate(repo, 'installed', files);
  const v = JSON.parse(files['tweakable.json']).version as string;
  for (const [rel, text] of Object.entries(files)) writeFile(repo, rel, text);
  const official = await commitOfficialVersion(repo, tpl, v);
  await writeWorkTreeVersion(repo, '1.0.0');
  return snapshotWorkingTree(repo, `Launch snapshot\n\n${OFFICIAL_COMMIT_TRAILER}: ${official}`);
}

test("copy numbering: a fresh copy is 1.0.0, based on the template's version", async (t) => {
  const repo = makeRepo(t);
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('2.4.12'),
    'app.js': 'a\n',
  });
  assert.equal(await versionAt(repo, root), '1.0.0');
  assert.equal(await officialVersionOf(repo, root), '2.4.12');
  assert.deepEqual(await officialStatus(repo, root), { version: '2.4.12', changes: 0 });
  assert.equal(await hasChangesSinceInstall(repo, root), false);
  assert.equal((await installedVersion(repo, root))?.changed, false);
  const history = await listHistory(repo, { offset: 0, limit: 10 });
  assert.equal(history.base?.title, 'Original version');
});

test('copy numbering: an Apply stamps the number in the milestone, the work tree and the index', async (t) => {
  const repo = makeRepo(t);
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('2.4.12'),
    'app.js': 'a\n',
  });
  writeFile(repo, 'app.js', 'MINE\n');
  const head = await snapshotWorkingTree(repo, 'Edit');
  const version = nextCopyVersion(
    await versionAt(repo, root),
    await versionAt(repo, head),
    'patch',
  );
  assert.equal(version, '1.0.1');
  const m = await commitMilestoneAt(repo, head, 'My change', [], version);
  assert.equal(await versionAt(repo, m), '1.0.1');
  assert.equal(await blobText(repo, m, 'app.js'), 'MINE\n', 'the reviewed tree otherwise');
  assert.equal(JSON.parse(readFileOrNull(repo.dir, 'tweakable.json')!).version, '1.0.1');
  assert.equal(await snapshotWorkingTree(repo, 'Edit'), m, 'nothing left pending');
  assert.deepEqual(await officialStatus(repo, m), { version: '2.4.12', changes: 1 });

  // The user asked for 1.1.0 in a change: kept as is.
  writeFile(repo, 'tweakable.json', appManifest('1.1.0'));
  const asked = await snapshotWorkingTree(repo, 'Edit');
  assert.equal(
    nextCopyVersion(await versionAt(repo, m), await versionAt(repo, asked), 'patch'),
    '1.1.0',
  );
});

test("copy numbering: a change's files leave out the number the core stamped", async (t) => {
  const repo = makeRepo(t);
  const pkg = (version: string, deps: Record<string, string> = {}) =>
    JSON.stringify({ name: 'app', version, dependencies: deps }, null, 2) + '\n';
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('2.4.12'),
    'package.json': pkg('2.4.12'),
    'app.js': 'a\n',
  });

  // A plain edit: only app.js, though the Apply stamped 1.0.1 in both version
  // files.
  writeFile(repo, 'app.js', 'MINE\n');
  const first = await commitMilestoneAt(
    repo,
    await snapshotWorkingTree(repo, 'Edit'),
    'My change',
    [],
    nextCopyVersion(await versionAt(repo, root), null, 'patch'),
  );
  assert.equal(await versionAt(repo, first), '1.0.1');

  // An edit that really changes package.json: listed, version or not.
  writeFile(repo, 'package.json', pkg('1.0.1', { extra: '1' }));
  const second = await commitMilestoneAt(
    repo,
    await snapshotWorkingTree(repo, 'Edit'),
    'My change',
    [],
    '1.0.2',
  );
  const files = await Promise.all(
    (await changesSince(repo, second)).map((c) => filesOfChange(repo, c)),
  );
  assert.deepEqual(files, [['package.json'], ['app.js']]);
});

test('copy numbering: a restore goes up, and the restored original reads as unchanged', async (t) => {
  const repo = makeRepo(t);
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('2.4.12'),
    'app.js': 'a\n',
  });
  const edited = await applyEdit(repo, { 'app.js': 'MINE\n' });
  const restored = await restoreVersion(repo, root, 'Restore: Original version', '1.0.2');
  assert.equal(await versionAt(repo, restored), '1.0.2');
  assert.equal(await blobText(repo, restored, 'app.js'), 'a\n');
  assert.equal(await snapshotWorkingTree(repo, 'Edit'), restored, 'nothing left pending');
  assert.equal((await installedVersion(repo, restored))?.changed, false);
  assert.equal(await hasChangesSinceInstall(repo, restored), false);
  assert.equal((await officialStatus(repo, restored))?.changes, 0);
  assert.notEqual(edited, restored);
});

test('a restore is based on what the restored version was based on, not on a later update', async (t) => {
  const repo = makeRepo(t);
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('1.0.0'),
    'app.js': 'a\nx\nb\n',
  });
  const mine = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  const v101 = makeTemplate(repo, 'v1.0.1', {
    'tweakable.json': appManifest('1.0.1'),
    'app.js': 'a\nx\nB2\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v101, '1.0.1', mine));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  const updated = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update',
    officialTrailers('1.0.1', r.officialOid),
    '1.0.2',
  );
  assert.equal(await officialVersionOf(repo, updated), '1.0.1');

  // Back to the original: the official 1.0.0, no change of the user's.
  const original = await restoreVersion(repo, root, 'Restore: Original version', '1.0.3');
  assert.equal(await blobText(repo, original, 'app.js'), 'a\nx\nb\n');
  assert.equal(await officialVersionOf(repo, original), '1.0.0');
  assert.deepEqual(await officialStatus(repo, original), { version: '1.0.0', changes: 0 });
  assert.deepEqual(await changesSince(repo, original), []);
  assert.equal(await hasChangesSinceInstall(repo, original), false);
  // The version last INSTALLED stays the newest install, the update: the
  // original is not it (the learning game's "New game" points to that row).
  assert.equal((await installedVersion(repo, original))?.row.oid, updated);
  assert.equal((await installedVersion(repo, original))?.changed, true);

  // Back to the user's change before the update: 1.0.0 + that one change.
  const before = await restoreVersion(repo, mine, 'Restore: my change', '1.0.4');
  assert.equal(await officialVersionOf(repo, before), '1.0.0');
  assert.deepEqual(await officialStatus(repo, before), { version: '1.0.0', changes: 1 });
  assert.deepEqual(
    (await changesSince(repo, before)).map((c) => c.oid),
    [mine],
    'the change itself, not the restores',
  );

  // Forward again to the update: based on 1.0.1, the user's change kept.
  const again = await restoreVersion(repo, updated, 'Restore: Update', '1.0.5');
  assert.equal(await officialVersionOf(repo, again), '1.0.1');
  assert.deepEqual(await officialStatus(repo, again), { version: '1.0.1', changes: 1 });
});

test('officialRestoreRow: the untouched official version, still there after restoring the first install', async (t) => {
  const repo = makeRepo(t);
  const root = await installNumbered(repo, {
    'tweakable.json': appManifest('1.0.0'),
    'app.js': 'a\nx\nb\n',
  });
  assert.equal(await officialRestoreRow(repo, root), null, 'never updated: the base row is it');
  const mine = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  assert.equal(await officialRestoreRow(repo, mine), null);
  const v101 = makeTemplate(repo, 'v1.0.1', {
    'tweakable.json': appManifest('1.0.1'),
    'app.js': 'a\nx\nB2\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v101, '1.0.1', mine));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  const updated = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update',
    officialTrailers('1.0.1', r.officialOid),
    '1.0.2',
  );
  assert.equal(await blobText(repo, updated, 'app.js'), 'MINE\nx\nB2\n', 'my change kept');
  const row = await officialRestoreRow(repo, updated);
  assert.equal(row?.oid, r.officialOid);
  assert.equal(row?.version, '1.0.1');
  assert.ok(row && row.timestamp > 0);
  assert.equal(await blobText(repo, r.officialOid, 'app.js'), 'a\nx\nB2\n', 'without my change');

  // Restoring the first install does not undo the update in time: the row
  // stays (the finding of the ARM64 pass - the only way back was a Replace).
  const original = await restoreVersion(repo, root, 'Restore: First installed version', '1.0.3');
  assert.equal((await officialRestoreRow(repo, original))?.oid, r.officialOid);

  // Restoring it: the official 1.0.1, the copy's number up, nothing of mine.
  const back = await restoreVersion(
    repo,
    r.officialOid,
    'Restore: Official version 1.0.1',
    '1.0.4',
  );
  assert.equal(await blobText(repo, back, 'app.js'), 'a\nx\nB2\n');
  assert.equal(await versionAt(repo, back), '1.0.4');
  assert.equal(await sameCodeIgnoringVersion(repo, back, r.officialOid), true);
  assert.deepEqual(await officialStatus(repo, back), { version: '1.0.1', changes: 0 });
  assert.deepEqual(await changesSince(repo, back), []);
  assert.equal((await officialRestoreRow(repo, back))?.oid, r.officialOid);
  assert.equal(await snapshotWorkingTree(repo, 'Edit'), back, 'nothing left pending');
});

test('officialRestoreRow: an update from before official commits, a plain update; none for the same code', async (t) => {
  const repo = makeRepo(t);
  await install(repo, { 'tweakable.json': appManifest('1'), 'app.js': 'v1\n' });
  // An update milestone made before official commits existed: itself.
  writeFile(repo, 'tweakable.json', appManifest('2'));
  writeFile(repo, 'app.js', 'v2\n');
  const old = await commitMilestone(repo, 'Update to version 2', [
    `${TEMPLATE_VERSION_TRAILER}: 2`,
  ]);
  assert.deepEqual(
    (({ oid, version }) => ({ oid, version }))((await officialRestoreRow(repo, old))!),
    { oid: old, version: '2' },
  );
  const mine = await applyEdit(repo, { 'app.js': 'mine\n' });
  assert.equal((await officialRestoreRow(repo, mine))?.oid, old, 'through my changes');

  // A plain update names its official commit: that commit.
  const tpl = makeTemplate(repo, 'v3', { 'tweakable.json': appManifest('3'), 'app.js': 'v3\n' });
  const updated = await updateCopyFromTemplate(repo, tpl, '3', 'Update to version 3');
  const official = await git.resolveRef({
    fs,
    dir: repo.dir,
    gitdir: repo.gitdir,
    ref: OFFICIAL_REF,
  });
  const row = await officialRestoreRow(repo, updated);
  assert.equal(row?.oid, official);
  assert.equal(row?.version, '3');

  // An "update" whose code is the first install's: the base row is it.
  const same = makeRepo(t);
  await install(same, { 'app.js': 'v1\n' });
  const noop = await commitMilestone(same, 'Update to version 1', [
    `${TEMPLATE_VERSION_TRAILER}: 1`,
  ]);
  assert.equal(await officialRestoreRow(same, noop), null);
});

test('copy numbering: a plain update raises the number, the History keeps the official one', async (t) => {
  const repo = makeRepo(t);
  await installNumbered(repo, { 'tweakable.json': appManifest('2.4.12'), 'app.js': 'a\n' });
  const tpl = makeTemplate(repo, 'v2.5', {
    'tweakable.json': appManifest('2.5.0'),
    'app.js': 'b\n',
  });
  const m = await updateCopyFromTemplate(repo, tpl, '2.5.0', 'Update to version 2.5.0');
  assert.equal(await versionAt(repo, m), '1.0.1');
  assert.equal(await blobText(repo, m, 'app.js'), 'b\n');
  assert.equal(await officialVersionOf(repo, m), '2.5.0');
  assert.deepEqual(await officialStatus(repo, m), { version: '2.5.0', changes: 0 });
  assert.deepEqual(await changesSince(repo, m), [], 'a plain update ends the walk');
  assert.equal(await hasChangesSinceInstall(repo, m), false);
});

test('copy numbering: an update that keeps my changes keeps my number (even one equal to ours)', async (t) => {
  const repo = makeRepo(t);
  await installNumbered(repo, {
    'tweakable.json': appManifest('1.3.56'),
    'app.js': 'a\nx\nb\n',
  });
  // The user asked for 1.4.0 - the number we ship next.
  const mine = await applyEdit(repo, {
    'tweakable.json': appManifest('1.4.0'),
    'app.js': 'MINE\nx\nb\n',
  });
  const v14 = makeTemplate(repo, 'v1.4', {
    'tweakable.json': appManifest('1.4.0'),
    'app.js': 'a\nx\nB2\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v14, '1.4.0', mine));
  assert.equal(r.kind, 'review');
  if (r.kind !== 'review') return;
  assert.deepEqual(r.changed, ['app.js'], 'the version is not part of the update');
  const next = nextCopyVersion(
    await versionAt(repo, mine),
    await versionAt(repo, r.reviewOid),
    'patch',
  );
  const m14 = await commitMilestoneAt(
    repo,
    r.reviewOid,
    'Update',
    officialTrailers('1.4.0', r.officialOid),
    next,
  );
  assert.equal(await versionAt(repo, m14), '1.4.1');
  assert.equal(await officialVersionOf(repo, m14), '1.4.0');

  // The next update: the copy's number still is the user's.
  const v15 = makeTemplate(repo, 'v1.5', {
    'tweakable.json': appManifest('1.5.0'),
    'app.js': 'a\nx\nB3\n',
  });
  const r15 = await updateCopyKeepingChanges(repo, opts(v15, '1.5.0', m14));
  assert.equal(r15.kind, 'review');
  assert.equal(JSON.parse(readFileOrNull(repo.dir, 'tweakable.json')!).version, '1.4.1');
});

// --- nothing left to review (app-update.ts keptUpdateMilestone) -------------

test('keep mine everywhere, nothing else new: the update is recorded at once, no empty review', async (t) => {
  const repo = makeRepo(t);
  await installNumbered(repo, {
    'tweakable.json': appManifest('1.0.0'),
    'app.js': 'a\nx\nb\n',
  });
  const mine = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  // The new version changes the same line, and nothing else but its version.
  const v2 = makeTemplate(repo, 'v1.0.1', {
    'tweakable.json': appManifest('1.0.1'),
    'app.js': 'NEW\nx\nb\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '1.0.1', mine));
  assert.equal(r.kind, 'conflicts');
  if (r.kind !== 'conflicts') return;
  const res = await resolveOfficialConflicts(repo, {
    baseOid: r.baseOid,
    officialOid: r.officialOid,
    appliedOid: mine,
    choices: { 'app.js': 'mine' },
    version: '1.0.1',
    title: 'Update to version 1.0.1 (your changes kept)',
    reviewTitle: 'chosen',
  });
  assert.equal(res.kind, 'updated');
  if (res.kind !== 'updated') return;
  // The milestone: HEAD, the user's code, the copy's number raised by a
  // patch, the new official version recorded as its base.
  assert.equal(await headOid(repo), res.oid);
  assert.equal(await blobText(repo, res.oid, 'app.js'), 'MINE\nx\nb\n');
  assert.equal(await versionAt(repo, res.oid), '1.0.1');
  assert.equal(JSON.parse(readFileOrNull(repo.dir, 'tweakable.json')!).version, '1.0.1');
  assert.equal(await officialVersionOf(repo, res.oid), '1.0.1');
  assert.deepEqual(await officialStatus(repo, res.oid), { version: '1.0.1', changes: 1 });
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: res.oid });
  assert.match(commit.message, /^Update to version 1\.0\.1 \(your changes kept\)/);
});

test('a clean combine that changes nothing in the code: recorded at once too', async (t) => {
  const repo = makeRepo(t);
  await installNumbered(repo, {
    'tweakable.json': appManifest('1.0.0'),
    'app.js': 'a\nx\nb\n',
  });
  // The user already made the fix the new version brings.
  const mine = await applyEdit(repo, { 'app.js': 'a\nx\nFIX\n' });
  const v2 = makeTemplate(repo, 'v1.0.1', {
    'tweakable.json': appManifest('1.0.1'),
    'app.js': 'a\nx\nFIX\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '1.0.1', mine));
  assert.equal(r.kind, 'updated');
  if (r.kind !== 'updated') return;
  assert.equal(r.kept, true);
  assert.equal(await headOid(repo), r.oid);
  assert.equal(await versionAt(repo, r.oid), '1.0.1');
  assert.equal(await officialVersionOf(repo, r.oid), '1.0.1');
  const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid: r.oid });
  assert.match(commit.message, /^Update to version 1\.0\.1 \(your changes kept\)/);
});

test('choices that change the code still leave a pending change for review', async (t) => {
  const repo = makeRepo(t);
  await installNumbered(repo, {
    'tweakable.json': appManifest('1.0.0'),
    'app.js': 'a\nx\nb\n',
  });
  const mine = await applyEdit(repo, { 'app.js': 'MINE\nx\nb\n' });
  const v2 = makeTemplate(repo, 'v1.0.1', {
    'tweakable.json': appManifest('1.0.1'),
    'app.js': 'NEW\nx\nb\n',
  });
  const r = await updateCopyKeepingChanges(repo, opts(v2, '1.0.1', mine));
  assert.equal(r.kind, 'conflicts');
  if (r.kind !== 'conflicts') return;
  const res = await resolveOfficialConflicts(repo, {
    baseOid: r.baseOid,
    officialOid: r.officialOid,
    appliedOid: mine,
    choices: { 'app.js': 'new' },
    version: '1.0.1',
    title: 'Update to version 1.0.1 (your changes kept)',
    reviewTitle: 'chosen',
  });
  assert.equal(res.kind, 'review');
  if (res.kind !== 'review') return;
  assert.equal(await blobText(repo, res.reviewOid, 'app.js'), 'NEW\nx\nb\n');
  assert.equal(await versionAt(repo, res.reviewOid), '1.0.0', 'the Apply raises the number');
});
