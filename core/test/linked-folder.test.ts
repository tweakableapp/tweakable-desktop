// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the copy's LINKED FOLDER (src/linked-folder.ts). The user
// versions the folder with their own tool (Git, SVN, ...), so the invariants
// are about never damaging THEIR state:
//   - export writes only the approved tree, never touches VCS metadata or their
//     own extra files;
//   - a file they edited in the folder is never silently overwritten
//     (all-or-nothing conflict) unless they chose Overwrite;
//   - line endings their VCS rewrote are not edits;
//   - import replaces the copy's source with the folder (skipping metadata,
//     ignored files and runtime data) and STAGES it so the snapshot turns it
//     into an ordinary pending change.
//==============================================================================

import assert from 'node:assert/strict';
import { snapshotWorkingTree, changedFiles, discardTo } from '../src/agent-git.ts';
import {
  isVcsMetadataPath,
  isNeverSyncPath,
  hasConflictMarkers,
  vcsOperationInProgress,
  sameContent,
  exportToFolder,
  importFromFolder,
  summarizeFolder,
  commitMessageFromTitles,
  commitMessageFromFiles,
  isDataDumpPath,
  dataDumpNear,
  DATA_DUMP_FOLDER,
} from '../src/linked-folder.ts';
import { DATA_DUMP_DIR, DATA_DUMP_META_FILE } from '../src/data-dump.ts';
import {
  test,
  fs,
  path,
  makeRepo,
  writeFile,
  readFileOrNull,
  exists,
  SYMLINK_TEST,
} from './helpers.ts';
import { ContextServer } from '../src/context-server.ts';

const en = ContextServer.createWithLang('en');
const fr = ContextServer.createWithLang('fr');

/**
 * A user-owned folder beside the fixture repo (removed with it).
 */
function makeFolder(base: string, name = 'linked'): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function put(dir: string, rel: string, contents: string | Buffer): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
}

// --- pure helpers ------------------------------------------------------------

test('isVcsMetadataPath: every VCS metadata segment, case-insensitive only when asked', () => {
  for (const p of [
    '.git',
    '.git/config',
    'a/.svn/x',
    '.hg/hgrc',
    'CVS/Root',
    '.jj/repo',
    '_darcs/p',
  ]) {
    assert.equal(isVcsMetadataPath(p), true, p);
  }
  for (const p of [
    'src/git.ts',
    '.gitignore',
    '.github/workflows/ci.yml',
    'src/cvs/x.ts',
    'a.hg',
  ]) {
    assert.equal(isVcsMetadataPath(p), false, p);
  }
  assert.equal(isVcsMetadataPath('.GIT/config'), false, 'exact match on a case-sensitive FS');
  assert.equal(isVcsMetadataPath('.GIT/config', true), true, 'any case on a case-insensitive FS');
  assert.equal(isVcsMetadataPath('src\\.svn\\entries'), true, 'Windows separators');
});

test('sameContent ignores CRLF vs LF in text only', () => {
  assert.equal(sameContent(Buffer.from('a\nb\n'), Buffer.from('a\r\nb\r\n')), true);
  assert.equal(sameContent(Buffer.from('a\nb\n'), Buffer.from('a\nc\n')), false);
  // Binary (a NUL byte): bytes must match exactly.
  assert.equal(sameContent(Buffer.from('\0a\n'), Buffer.from('\0a\r\n')), false);
});

test('commitMessageFromFiles: the one file, or the count', () => {
  assert.equal(commitMessageFromFiles(en, []), '');
  assert.equal(commitMessageFromFiles(en, ['README.md']), 'Update README.md');
  assert.equal(commitMessageFromFiles(en, ['a.ts', 'b.ts']), 'Update 2 files');
  assert.equal(commitMessageFromFiles(fr, ['README.md']), 'Mise à jour de README.md');
  assert.equal(commitMessageFromFiles(fr, ['a.ts', 'b.ts']), 'Mise à jour de 2 fichiers');
});

test('commitMessageFromFiles: the data dump is "the data", never counted as files', () => {
  const dump = [
    'tweakable-data/meta.json',
    'tweakable-data/tables/notes.sql',
    'tweakable-data/tables/settings.sql',
  ];
  assert.equal(commitMessageFromFiles(en, dump), 'Update the data');
  assert.equal(commitMessageFromFiles(fr, dump), 'Mise à jour des données');
  assert.equal(commitMessageFromFiles(en, ['README.md', ...dump]), 'Update README.md and the data');
  assert.equal(
    commitMessageFromFiles(fr, ['a.ts', 'b.ts', ...dump]),
    'Mise à jour de 2 fichiers et des données',
  );
  // Only the top-level folder is the dump: an app file of a similar name is
  // code.
  assert.equal(
    commitMessageFromFiles(en, ['src/tweakable-data/x.ts']),
    'Update src/tweakable-data/x.ts',
  );
});

test('dataDumpNear: a copy of an app data dump in or around a folder (never to be shared)', (t) => {
  const repo = makeRepo(t);
  const base = makeFolder(repo.base, 'shared-area');
  const dump = (root: string): string => {
    put(root, `${DATA_DUMP_DIR}/${DATA_DUMP_META_FILE}`, '{"format":1}');
    put(root, `${DATA_DUMP_DIR}/tables/notes.sql`, "INSERT INTO notes VALUES ('private');");
    return path.join(root, DATA_DUMP_DIR);
  };
  // A plain folder, and one whose tweakable-data/ is not a dump (no meta.json).
  const plain = makeFolder(base, 'plain');
  put(plain, 'README.md', 'hello');
  put(plain, `${DATA_DUMP_FOLDER}/notes.txt`, 'my own folder of that name');
  assert.equal(dataDumpNear(plain), null);
  assert.equal(dataDumpNear(path.join(base, 'not-there')), null);
  // A clone of a linked repository: the dump at its root.
  const clone = makeFolder(base, 'clone');
  const cloneDump = dump(clone);
  assert.equal(dataDumpNear(clone), cloneDump);
  // The dump itself, and a folder inside it.
  assert.equal(dataDumpNear(cloneDump), cloneDump);
  assert.equal(dataDumpNear(path.join(cloneDump, 'tables')), cloneDump);
  // A "projects" folder that holds the clone: one level down is seen.
  assert.equal(dataDumpNear(base), cloneDump);
  // Deeper is not searched (said in the option's own words).
  const deep = makeFolder(repo.base, 'deep-area');
  dump(path.join(deep, 'a', 'b'));
  assert.equal(dataDumpNear(deep), null);
  assert.ok(dataDumpNear(path.join(deep, 'a')));
});

test('dataDumpNear: a link to a dump is not followed', (t) => {
  const repo = makeRepo(t);
  const real = makeFolder(repo.base, 'elsewhere');
  put(real, `${DATA_DUMP_DIR}/${DATA_DUMP_META_FILE}`, '{}');
  const shared = makeFolder(repo.base, 'shared');
  // Directory links (junctions on Windows: no privilege needed).
  fs.symlinkSync(real, path.join(shared, 'link-to-clone'), 'junction');
  fs.symlinkSync(path.join(real, DATA_DUMP_DIR), path.join(shared, DATA_DUMP_DIR), 'junction');
  assert.equal(dataDumpNear(shared), null);
});

test('commitMessageFromTitles: one title as-is, several as a counted list', () => {
  assert.equal(commitMessageFromTitles(en, []), '');
  assert.equal(commitMessageFromTitles(en, ['  Add a  dark theme ']), 'Add a dark theme');
  assert.equal(
    commitMessageFromTitles(en, ['Add export', 'Fix the totals']),
    '2 changes\n\n- Add export\n- Fix the totals',
  );
  assert.match(commitMessageFromTitles(fr, ['a', 'b']), /^2 modifications\n/);
  // A repeated title is one bullet with its count; the head line still counts
  // every version.
  assert.equal(
    commitMessageFromTitles(en, ['Fix the page', 'Add export', 'Fix the page']),
    '3 changes\n\n- Fix the page (×2)\n- Add export',
  );
  assert.equal(commitMessageFromTitles(en, ['Same', 'Same']), 'Same');
  const many = commitMessageFromTitles(
    en,
    Array.from({ length: 35 }, (_, i) => `v${i}`),
  );
  assert.match(many, /^35 changes\n\n- \(and 5 older\)\n- v5\n/);
  assert.match(many, /- v34$/);
});

test('summarizeFolder: VCS metadata alone counts as empty; a manifest means it holds an app', (t) => {
  const { base } = makeRepo(t);
  const f = makeFolder(base);
  assert.deepEqual(summarizeFolder(f), {
    exists: true,
    holdsApp: false,
    otherApp: null,
    empty: true,
  });
  fs.mkdirSync(path.join(f, '.git'));
  put(f, '.DS_Store', 'finder'); // OS clutter: still empty
  assert.equal(summarizeFolder(f).empty, true);
  put(f, 'README.md', '# mine\n');
  assert.deepEqual(summarizeFolder(f), {
    exists: true,
    holdsApp: false,
    otherApp: null,
    empty: false,
  });
  put(f, 'tweakable.json', '{}');
  assert.equal(summarizeFolder(f).holdsApp, true);
  assert.equal(summarizeFolder(path.join(base, 'nope')).exists, false);
});

// --- export ------------------------------------------------------------------

test('first export writes the applied tree and leaves .git + the user’s own files alone', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"slug":"a"}\n');
  writeFile(repo, 'src/app.js', 'one\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  put(folder, '.git/config', '[core]\n');
  put(folder, 'LICENSE', 'mine\n');

  const r = await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.written, ['src/app.js', 'tweakable.json']);
  assert.equal(readFileOrNull(folder, 'src/app.js'), 'one\n');
  assert.equal(readFileOrNull(folder, '.git/config'), '[core]\n');
  assert.equal(readFileOrNull(folder, 'LICENSE'), 'mine\n');
});

test('incremental export: writes changes, deletes removed files + their emptied dirs', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'keep.txt', 'k\n');
  writeFile(repo, 'edit.txt', 'old\n');
  writeFile(repo, 'gone/deep/file.txt', 'x\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  put(folder, 'NOTES.md', 'user file\n'); // the user's own file, never part of the app

  writeFile(repo, 'edit.txt', 'new\n');
  writeFile(repo, 'added.txt', 'a\n');
  fs.rmSync(path.join(repo.dir, 'gone'), { recursive: true });
  const v2 = await snapshotWorkingTree(repo, 'v2');

  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.written, ['added.txt', 'edit.txt']);
  assert.deepEqual(r.ok && r.deleted, ['gone/deep/file.txt']);
  assert.equal(readFileOrNull(folder, 'edit.txt'), 'new\n');
  assert.equal(exists(folder, 'gone'), false, 'emptied directories are pruned');
  assert.equal(readFileOrNull(folder, 'NOTES.md'), 'user file\n');
  assert.equal(readFileOrNull(folder, 'keep.txt'), 'k\n');
});

test('a file the user edited in the folder stops the export - nothing is written - unless forced', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'a1\n');
  writeFile(repo, 'b.txt', 'b1\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });

  put(folder, 'a.txt', 'edited by the user\n'); // drift, not imported
  writeFile(repo, 'a.txt', 'a2\n');
  writeFile(repo, 'b.txt', 'b2\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');

  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.deepEqual(r, { ok: false, conflicts: ['a.txt'] });
  assert.equal(readFileOrNull(folder, 'b.txt'), 'b1\n', 'all-or-nothing: b.txt not updated either');

  const forced = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v2,
    folder,
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(readFileOrNull(folder, 'a.txt'), 'a2\n');
  assert.equal(readFileOrNull(folder, 'b.txt'), 'b2\n');
});

test('a user edit to a file the export does NOT touch is no conflict and is kept', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'a1\n');
  writeFile(repo, 'b.txt', 'b1\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  put(folder, 'b.txt', 'user work in progress\n');
  writeFile(repo, 'a.txt', 'a2\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');

  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.equal(r.ok, true);
  assert.equal(readFileOrNull(folder, 'b.txt'), 'user work in progress\n');
});

test('deleting, in the folder, a file the app then changes is a conflict; deleting one the app deletes is not', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'a1\n');
  writeFile(repo, 'b.txt', 'b1\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  fs.rmSync(path.join(folder, 'a.txt'));
  fs.rmSync(path.join(folder, 'b.txt'));
  writeFile(repo, 'a.txt', 'a2\n');
  fs.rmSync(path.join(repo.dir, 'b.txt'));
  const v2 = await snapshotWorkingTree(repo, 'v2');

  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.deepEqual(r, { ok: false, conflicts: ['a.txt'] });
});

test('line endings rewritten by the user’s VCS are not edits, and the file is left as checked out', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'one\ntwo\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  put(folder, 'a.txt', 'one\r\ntwo\r\n'); // e.g. svn:eol-style=native on Windows
  writeFile(repo, 'a.txt', 'one\ntwo\nthree\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.equal(r.ok, true, 'CRLF of the previous version is not a conflict');
  assert.equal(readFileOrNull(folder, 'a.txt'), 'one\ntwo\nthree\n');

  // An export whose new content equals the folder's but for line endings
  // rewrites nothing.
  put(folder, 'a.txt', 'one\r\ntwo\r\nthree\r\n');
  const again = await exportToFolder({ context: en, repo, fromOid: null, toOid: v2, folder });
  assert.deepEqual(again.ok && again.written, []);
  assert.equal(readFileOrNull(folder, 'a.txt'), 'one\r\ntwo\r\nthree\r\n');
});

test('a first export over a folder holding a same-named file with other content asks first', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'README.md', '# app\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  put(folder, 'README.md', '# the GitHub-generated one\n');
  const r = await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  assert.deepEqual(r, { ok: false, conflicts: ['README.md'] });
  assert.equal(readFileOrNull(folder, 'README.md'), '# the GitHub-generated one\n');
});

test('export never writes a tracked VCS-metadata path into the folder', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'src/CVS/Root', 'evil\n');
  writeFile(repo, 'src/ok.ts', 'ok\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  const r = await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.skipped, ['src/CVS/Root']);
  assert.equal(exists(folder, 'src/CVS'), false);
  assert.equal(readFileOrNull(folder, 'src/ok.ts'), 'ok\n');
});

test(
  'export carries the executable bit',
  { skip: process.platform === 'win32' ? 'no POSIX exec bit on Windows' : false },
  async (t) => {
    const repo = makeRepo(t);
    writeFile(repo, 'run.sh', '#!/bin/sh\n');
    fs.chmodSync(path.join(repo.dir, 'run.sh'), 0o755);
    const v1 = await snapshotWorkingTree(repo, 'v1');
    const folder = makeFolder(repo.base);
    await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
    assert.equal(fs.statSync(path.join(folder, 'run.sh')).mode & 0o111, 0o111);
  },
);

test(
  'export refuses to write through a symlinked subfolder that leads outside the folder',
  SYMLINK_TEST,
  async (t) => {
    const repo = makeRepo(t);
    writeFile(repo, 'src/a.ts', 'a\n');
    const v1 = await snapshotWorkingTree(repo, 'v1');
    const folder = makeFolder(repo.base);
    const outside = makeFolder(repo.base, 'outside');
    fs.symlinkSync(outside, path.join(folder, 'src'), 'junction');
    await assert.rejects(
      exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder, force: true }),
      /linked folder/,
    );
    assert.equal(exists(outside, 'a.ts'), false);
  },
);

// --- import ------------------------------------------------------------------

async function appWithHistory(t: Parameters<typeof makeRepo>[0]) {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"slug":"a"}\n');
  writeFile(repo, '.gitignore', 'node_modules/\ndata.db\n');
  writeFile(repo, 'src/a.ts', 'a1\n');
  writeFile(repo, 'src/b.ts', 'b1\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  return { repo, v1, folder };
}

test('import refuses a folder that holds no app', async (t) => {
  const repo = makeRepo(t);
  const folder = makeFolder(repo.base);
  put(folder, 'README.md', 'x');
  assert.deepEqual(await importFromFolder({ repo, folder }), { ok: false, reason: 'not-an-app' });
});

test('import makes the copy match the folder and the snapshot shows it as a pending change', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a2 from a pull\r\n'); // CRLF from the user's checkout
  fs.rmSync(path.join(folder, 'src/b.ts'));
  put(folder, 'src/c.ts', 'c\n');
  put(folder, '.git/config', 'secret\n'); // the user's VCS metadata: never imported
  put(folder, 'node_modules/x/index.js', 'ignored\n'); // ignored by the app's .gitignore
  put(folder, 'data.db', 'user data in the folder'); // runtime data: never imported

  const r = await importFromFolder({ repo, folder });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.written, ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(r.ok && r.deleted, ['src/b.ts']);
  assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'a2 from a pull\n', 'text lands with LF');
  assert.equal(exists(repo.dir, '.git'), false);
  assert.equal(exists(repo.dir, 'node_modules'), false);
  assert.equal(exists(repo.dir, 'data.db'), false);

  const head = await snapshotWorkingTree(repo, 'Import');
  const pending = await changedFiles(repo, v1, head);
  assert.deepEqual(
    pending.map((f) => `${f.status}:${f.path}`),
    ['modified:src/a.ts', 'deleted:src/b.ts', 'added:src/c.ts'],
  );
});

test('import of a folder equal to the copy but for line endings changes nothing', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a1\r\n');
  const r = await importFromFolder({ repo, folder });
  assert.deepEqual(r.ok && [r.written, r.deleted], [[], []]);
  assert.equal(await snapshotWorkingTree(repo, 'noop'), v1);
});

test('import keeps a tracked file that is in the folder but ignored there', async (t) => {
  const { repo, folder } = await appWithHistory(t);
  put(folder, '.gitignore', 'node_modules/\ndata.db\nsrc/b.ts\n');
  const r = await importFromFolder({ repo, folder });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.deleted, [], 'src/b.ts exists in the folder - not a deletion');
  assert.equal(readFileOrNull(repo.dir, 'src/b.ts'), 'b1\n');
});

test('import refuses a folder with far too many files', async (t) => {
  const { repo, folder } = await appWithHistory(t);
  for (let i = 0; i < 5; i++) put(folder, `many/f${i}.txt`, 'x');
  assert.deepEqual(await importFromFolder({ repo, folder, maxFiles: 4 }), {
    ok: false,
    reason: 'too-many-files',
  });
  assert.equal(readFileOrNull(repo.dir, 'src/b.ts'), 'b1\n', 'nothing was changed');
});

test(
  'import skips a symlink and an oversize file without deleting their tracked twins',
  SYMLINK_TEST,
  async (t) => {
    const { repo, folder } = await appWithHistory(t);
    fs.rmSync(path.join(folder, 'src/a.ts'));
    fs.symlinkSync(path.join(repo.base, 'elsewhere.ts'), path.join(folder, 'src/a.ts'));
    put(folder, 'big.bin', Buffer.alloc(64));
    const r = await importFromFolder({ repo, folder, maxFileBytes: 32 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.ok && r.skipped, [
      { path: 'big.bin', reason: 'too-large' },
      { path: 'src/a.ts', reason: 'symlink' },
    ]);
    assert.deepEqual(r.ok && r.deleted, []);
    assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'a1\n');
  },
);

test('import against the last export brings only the folder’s own changes, never reverting newer app ones', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t); // folder = v1
  writeFile(repo, 'tweakable.json', '{"slug":"a"}\n');
  writeFile(repo, 'src/app-only.ts', 'added by the app after the export\n');
  writeFile(repo, 'src/b.ts', 'b2 - applied, not exported yet\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  // Meanwhile, in the folder (still v1): the user edits a.ts and adds c.ts.
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  put(folder, 'src/c.ts', 'c - added in the folder\n');

  const r = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.written, ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(
    r.ok && r.deleted,
    [],
    'app-only.ts is not in the folder but was never exported',
  );
  assert.equal(readFileOrNull(repo.dir, 'src/b.ts'), 'b2 - applied, not exported yet\n');
  assert.equal(readFileOrNull(repo.dir, 'src/app-only.ts'), 'added by the app after the export\n');

  const head = await snapshotWorkingTree(repo, 'Import');
  assert.deepEqual(
    (await changedFiles(repo, v2, head)).map((f) => `${f.status}:${f.path}`),
    ['modified:src/a.ts', 'added:src/c.ts'],
  );
});

test('import against the last export deletes what the user deleted in the folder', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  fs.rmSync(path.join(folder, 'src/b.ts'));
  const r = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.deepEqual(r.ok && [r.written, r.deleted], [[], ['src/b.ts']]);
  assert.equal(exists(repo.dir, 'src/b.ts'), false);
});

test('an import deleting a folder’s last file removes the emptied folder, like the export', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'docs/notes.md', 'notes\n');
  await importFromFolder({ repo, folder, baseOid: v1 });
  const v2 = await snapshotWorkingTree(repo, 'Import');
  await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder, importedOids: [v2] });
  fs.rmSync(path.join(folder, 'docs'), { recursive: true });
  const r = await importFromFolder({ repo, folder, baseOid: v2 });
  assert.deepEqual(r.ok && r.deleted, ['docs/notes.md']);
  assert.equal(exists(repo.dir, 'docs'), false);
});

test('import against the last export: a file changed on both sides takes the folder’s version', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  writeFile(repo, 'src/a.ts', 'a2 - the app\n');
  await snapshotWorkingTree(repo, 'v2');
  put(folder, 'src/a.ts', 'a - the folder\n');
  const r = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.deepEqual(r.ok && r.written, ['src/a.ts']);
  assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'a - the folder\n');
});

test('a dry-run import reports what would come in (the "Git" button probe) and touches nothing', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t); // folder = v1
  const dry = async () => {
    const r = await importFromFolder({ repo, folder, baseOid: v1, dryRun: true });
    assert.ok(r.ok);
    return [r.written, r.added, r.deleted];
  };
  assert.deepEqual(await dry(), [[], [], []]);
  // CRLF alone (a VCS's checkout line endings) is never a change.
  put(folder, 'src/a.ts', 'a1\r\n');
  assert.deepEqual(await dry(), [[], [], []]);
  // The user's edits in the folder (committed in their repository or not: a
  // file is a file).
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  put(folder, 'src/c.ts', 'c - added in the folder\n');
  fs.rmSync(path.join(folder, 'src/b.ts'));
  assert.deepEqual(await dry(), [['src/a.ts', 'src/c.ts'], ['src/c.ts'], ['src/b.ts']]);
  // Nothing written, deleted or staged in the copy.
  assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'a1\n');
  assert.equal(exists(repo.dir, 'src/c.ts'), false);
  assert.equal(readFileOrNull(repo.dir, 'src/b.ts'), 'b1\n');
  assert.equal(await snapshotWorkingTree(repo, 'nothing'), v1, 'no change in the work tree');
  // Once imported, nothing is left to offer (the folder now matches the copy).
  const real = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.deepEqual(real.ok && [real.written, real.added, real.deleted], [
    ['src/a.ts', 'src/c.ts'],
    ['src/c.ts'],
    ['src/b.ts'],
  ]);
  assert.deepEqual(await dry(), [[], [], []]);
});

/**
 * An import, as linkedFolderImport makes it: the folder's changes, committed in
 * the copy.
 */
async function importCommit(
  repo: Parameters<typeof snapshotWorkingTree>[0],
  folder: string,
  baseOid: string,
  importedOids: string[] = [],
) {
  const r = await importFromFolder({ repo, folder, baseOid, importedOids });
  assert.ok(r.ok);
  return snapshotWorkingTree(repo, 'Import from linked folder');
}

test('after an import, the app changing that file again exports without a conflict', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  const imp = await importCommit(repo, folder, v1);
  writeFile(repo, 'src/a.ts', 'a - edited in the folder, then by the assistant\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  // Without the import known, the folder's a.ts looks like a user edit.
  const blind = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.deepEqual(blind, { ok: false, conflicts: ['src/a.ts'] });
  const r = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v2,
    folder,
    importedOids: [imp],
  });
  assert.deepEqual(r.ok && r.written, ['src/a.ts']);
  assert.equal(
    readFileOrNull(folder, 'src/a.ts'),
    'a - edited in the folder, then by the assistant\n',
  );
});

test('after an import, the app changing a file back to the exported version still updates the folder', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  const imp = await importCommit(repo, folder, v1);
  writeFile(repo, 'src/a.ts', 'a1\n'); // back to v1's
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const r = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v2,
    folder,
    importedOids: [imp],
  });
  assert.deepEqual(r.ok && r.written, ['src/a.ts']);
  assert.equal(readFileOrNull(folder, 'src/a.ts'), 'a1\n');
});

test('an imported deletion and an imported new file: the app re-adding / removing them exports cleanly', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  fs.rmSync(path.join(folder, 'src/b.ts'));
  put(folder, 'README.md', 'the user’s readme\n');
  const imp = await importCommit(repo, folder, v1);
  writeFile(repo, 'src/b.ts', 'b - re-added by the assistant\n');
  fs.rmSync(path.join(repo.dir, 'README.md'));
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const r = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v2,
    folder,
    importedOids: [imp],
  });
  assert.deepEqual(r.ok && [r.written, r.deleted], [['src/b.ts'], ['README.md']]);
});

test('after an import, a dry run offers nothing again - even once the app changed those files', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  fs.rmSync(path.join(folder, 'src/b.ts'));
  const imp = await importCommit(repo, folder, v1);
  // The export is off (or stopped): the folder stays as imported while the app
  // moves on.
  writeFile(repo, 'src/a.ts', 'a - then the assistant\n');
  writeFile(repo, 'src/b.ts', 'b - re-added by the assistant\n');
  await snapshotWorkingTree(repo, 'v2');
  const dry = (importedOids: string[]) =>
    importFromFolder({ repo, folder, baseOid: v1, importedOids, dryRun: true });
  const r = await dry([imp]);
  assert.deepEqual(r.ok && [r.written, r.deleted], [[], []]);
  // Not knowing the import, it would offer to revert both.
  const blind = await dry([]);
  assert.deepEqual(blind.ok && [blind.written, blind.deleted], [['src/a.ts'], ['src/b.ts']]);
  // A new edit in the folder still shows.
  put(folder, 'src/a.ts', 'a - edited in the folder again\n');
  const again = await dry([imp]);
  assert.deepEqual(again.ok && again.written, ['src/a.ts']);
});

test('a discarded import no longer counts: offered again, and its file is a conflict again', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a - edited in the folder\n');
  const imp = await importCommit(repo, folder, v1);
  await discardTo(repo, v1); // the user discarded the pending import
  const dry = await importFromFolder({
    repo,
    folder,
    baseOid: v1,
    importedOids: [imp],
    dryRun: true,
  });
  assert.deepEqual(dry.ok && dry.written, ['src/a.ts']);
  writeFile(repo, 'src/a.ts', 'a2 - the assistant\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const r = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v2,
    folder,
    importedOids: [imp],
  });
  assert.deepEqual(
    r,
    { ok: false, conflicts: ['src/a.ts'] },
    'the user’s edit is never overwritten',
  );
});

test('even a forced export never removes a user folder standing where an app file goes', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'notes', 'app file\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  put(folder, 'notes/mine.txt', 'the user’s own folder\n');
  assert.deepEqual(await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder }), {
    ok: false,
    conflicts: ['notes'],
  });
  const forced = await exportToFolder({
    context: en,
    repo,
    fromOid: null,
    toOid: v1,
    folder,
    force: true,
  });
  assert.deepEqual(forced.ok && forced.skipped, ['notes']);
  assert.equal(readFileOrNull(folder, 'notes/mine.txt'), 'the user’s own folder\n');
});

test('a full pass restores files deleted from the folder (emptied to run git init); incremental leaves them', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{}\n');
  writeFile(repo, 'src/a.ts', 'a\n');
  writeFile(repo, 'src/b.ts', 'b\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  // The user empties the folder and runs `git init` there.
  for (const n of fs.readdirSync(folder)) fs.rmSync(path.join(folder, n), { recursive: true });
  put(folder, '.git/HEAD', 'ref: refs/heads/main\n');

  const incremental = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v1, folder });
  assert.deepEqual(incremental.ok && incremental.written, [], 'nothing changed since the export');

  const full = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v1,
    folder,
    full: true,
  });
  assert.deepEqual(full.ok && full.written, ['src/a.ts', 'src/b.ts', 'tweakable.json']);
  assert.equal(readFileOrNull(folder, 'src/a.ts'), 'a\n');
  assert.equal(readFileOrNull(folder, '.git/HEAD'), 'ref: refs/heads/main\n');
});

test('a full pass still reports a file edited in the folder instead of overwriting it', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.ts', 'a\n');
  writeFile(repo, 'b.ts', 'b\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  put(folder, 'a.ts', 'edited, not imported\n');
  fs.rmSync(path.join(folder, 'b.ts'));
  const r = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v1, folder, full: true });
  assert.deepEqual(r, { ok: false, conflicts: ['a.ts'] });
  assert.equal(exists(folder, 'b.ts'), false, 'all-or-nothing: the restore waits too');
  const forced = await exportToFolder({
    context: en,
    repo,
    fromOid: v1,
    toOid: v1,
    folder,
    full: true,
    force: true,
  });
  assert.deepEqual(forced.ok && forced.written, ['a.ts', 'b.ts']);
});

// --- the folder IS the app: what never syncs, and what an import refuses -----

test('isNeverSyncPath: OS / editor clutter and .env files, never an example env or app source', () => {
  for (const p of [
    '.DS_Store',
    'src/.DS_Store',
    'Thumbs.db',
    'docs/desktop.ini',
    '.directory',
    '._index.ts',
    'src/.a.ts.swp',
    'src/a.ts~',
    '.#a.ts',
    '.env',
    '.env.local',
    'server/.env.production',
  ]) {
    assert.equal(isNeverSyncPath(p), true, p);
  }
  for (const p of [
    '.env.example',
    '.gitignore',
    'src/env.ts',
    'README.md',
    'src/swap.ts',
    'LICENSE',
  ]) {
    assert.equal(isNeverSyncPath(p), false, p);
  }
});

test('import: clutter and .env never come in; the user’s own README / LICENSE / CI files do', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, '.DS_Store', Buffer.from([0, 0, 0, 1]));
  put(folder, 'src/Thumbs.db', Buffer.from([0xd0, 0xcf]));
  put(folder, 'src/.a.ts.swp', 'vim swap\n');
  put(folder, '.env', 'API_KEY=secret\n');
  put(folder, 'LICENSE', 'MIT\n');
  put(folder, '.github/workflows/ci.yml', 'on: push\n');
  const r = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.deepEqual(r.ok && r.written, ['.github/workflows/ci.yml', 'LICENSE']);
  assert.equal(exists(repo.dir, '.env'), false, 'a secret never reaches the agent-readable tree');
  assert.equal(exists(repo.dir, '.DS_Store'), false);
});

test('export never writes a .env or clutter file the app tracks', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.ts', 'a\n');
  writeFile(repo, '.env', 'API_KEY=secret\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  const r = await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  assert.deepEqual(r.ok && [r.written, r.skipped], [['a.ts'], ['.env']]);
  assert.equal(exists(folder, '.env'), false);
});

test('import refuses another app’s folder (its manifest slug differs), touching nothing', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{"slug":"starter-app"}\n');
  writeFile(repo, 'src/mine.ts', 'mine\n');
  await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  put(folder, 'tweakable.json', '{"slug":"tweakable-alarms","name":"Tweakable Alarms"}\n');
  put(folder, 'src/alarms.ts', 'alarms\n');
  assert.deepEqual(await importFromFolder({ repo, folder }), {
    ok: false,
    reason: 'other-app',
    slug: 'tweakable-alarms',
    name: 'Tweakable Alarms',
  });
  assert.equal(readFileOrNull(repo.dir, 'src/mine.ts'), 'mine\n');
  assert.equal(exists(repo.dir, 'src/alarms.ts'), false);
  assert.deepEqual(summarizeFolder(folder, false, repo.dir).otherApp, {
    slug: 'tweakable-alarms',
    name: 'Tweakable Alarms',
  });
  // The same app (a clone of its repository on another computer) is not
  // "another app".
  put(folder, 'tweakable.json', '{"slug":"starter-app","name":"My notes"}\n');
  assert.equal(summarizeFolder(folder, false, repo.dir).otherApp, null);
  assert.equal((await importFromFolder({ repo, folder })).ok, true);
});

test('import refuses while a Git merge / rebase / cherry-pick / revert is stopped half-way', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a - mid-merge\n');
  assert.equal(vcsOperationInProgress(folder), null, 'no .git at all');
  for (const [marker, op] of [
    ['MERGE_HEAD', 'merge'],
    ['rebase-merge/head-name', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ] as const) {
    put(folder, `.git/${marker}`, 'x\n');
    assert.deepEqual(await importFromFolder({ repo, folder, baseOid: v1 }), {
      ok: false,
      reason: 'vcs-busy',
      operation: op,
    });
    fs.rmSync(path.join(folder, '.git'), { recursive: true });
  }
  // A worktree: `.git` is a file pointing at its gitdir.
  const gitdir = makeFolder(repo.base, 'wt-gitdir');
  put(gitdir, 'MERGE_HEAD', 'x\n');
  put(folder, '.git', `gitdir: ${gitdir}\n`);
  assert.equal(vcsOperationInProgress(folder), 'merge');
  fs.rmSync(path.join(folder, '.git'));
  assert.equal(readFileOrNull(repo.dir, 'src/a.ts'), 'a1\n', 'nothing imported meanwhile');
  assert.equal((await importFromFolder({ repo, folder, baseOid: v1 })).ok, true);
});

test('import refuses a file still holding conflict markers (a stash pop, an SVN conflict), touching nothing', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(
    folder,
    'src/a.ts',
    '<<<<<<< Updated upstream\r\nmine\r\n=======\r\ntheirs\r\n>>>>>>> Stashed changes\r\n',
  );
  put(folder, 'src/c.ts', 'c - fine\n');
  assert.deepEqual(await importFromFolder({ repo, folder, baseOid: v1 }), {
    ok: false,
    reason: 'conflict-markers',
    files: ['src/a.ts'],
  });
  assert.equal(exists(repo.dir, 'src/c.ts'), false, 'all-or-nothing');
  assert.equal(
    hasConflictMarkers(Buffer.from('a\n=======\nb\n')),
    false,
    'a lone ruler line is fine',
  );
  assert.equal(hasConflictMarkers(Buffer.from('<<<<<<< a\nx\n=======\ny\n>>>>>>> b\n')), true);
});

test('import lists the files the app changed too (the folder’s version replaces them)', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  writeFile(repo, 'src/a.ts', 'a1\napp line\n');
  writeFile(repo, 'src/b.ts', 'b2 - the app\n');
  await snapshotWorkingTree(repo, 'v2 (applied, not exported)');
  put(folder, 'src/a.ts', 'a1\nfolder line\n'); // both changed a.ts
  fs.rmSync(path.join(folder, 'src/b.ts')); // the folder deleted what the app changed
  put(folder, 'src/c.ts', 'c - folder only\n');
  const dry = await importFromFolder({ repo, folder, baseOid: v1, dryRun: true });
  assert.deepEqual(dry.ok && dry.bothChanged, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(dry.ok && [dry.written, dry.deleted], [['src/a.ts', 'src/c.ts'], ['src/b.ts']]);
  // A mirror (never exported: "Import into this app") replaces everything by
  // design - nothing listed.
  const mirror = await importFromFolder({ repo, folder, baseOid: null, dryRun: true });
  assert.deepEqual(mirror.ok && mirror.bothChanged, []);
});

test('after an import, the folder changing that file again is not "changed on both sides"', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'src/a.ts', 'a2 - folder\n');
  await importFromFolder({ repo, folder, baseOid: v1 });
  const imp = await snapshotWorkingTree(repo, 'Import');
  put(folder, 'src/a.ts', 'a3 - folder again\n');
  const dry = await importFromFolder({
    repo,
    folder,
    baseOid: v1,
    importedOids: [imp],
    dryRun: true,
  });
  assert.deepEqual(dry.ok && [dry.written, dry.bothChanged], [['src/a.ts'], []]);
});

/**
 * A case-insensitive file system (Windows, default macOS) simulated on any OS:
 * a path that does not exist resolves to an existing entry whose name differs
 * only by case (what NTFS / APFS do). readdir and rename stay real, so the code
 * under test sees the true on-disk names.
 */
function caseInsensitiveUnder(t: { after: (fn: () => void) => void }, base: string): void {
  const realExists = fs.existsSync.bind(fs);
  const realReaddir = fs.readdirSync.bind(fs) as (p: string) => string[];
  const resolve = (p: unknown): unknown => {
    if (typeof p !== 'string' || !p.startsWith(base + path.sep)) return p;
    let cur = base;
    for (const part of path.relative(base, p).split(path.sep)) {
      let next = path.join(cur, part);
      if (!realExists(next)) {
        try {
          const hit = realReaddir(cur).find((n) => n.toLowerCase() === part.toLowerCase());
          if (hit) next = path.join(cur, hit);
        } catch {
          /* parent missing */
        }
      }
      cur = next;
    }
    return cur;
  };
  const patched = [
    'lstatSync',
    'statSync',
    'readFileSync',
    'writeFileSync',
    'rmSync',
    'existsSync',
  ] as const;
  const mutable = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = patched.map((n) => [n, mutable[n]] as const);
  for (const [n, f] of saved)
    mutable[n] = (p: unknown, ...rest: unknown[]) => f(resolve(p), ...rest);
  t.after(() => {
    for (const [n, f] of saved) mutable[n] = f;
  });
}

test('case-insensitive FS: the app renaming a file only by case renames it in the folder', async (t) => {
  for (const [from, to, edit] of [
    ['Foo.svelte', 'foo.svelte', false],
    ['foo.svelte', 'Foo.svelte', false],
    ['Foo.svelte', 'foo.svelte', true],
  ] as const) {
    const repo = makeRepo(t);
    writeFile(repo, 'src/a.ts', 'a\n');
    writeFile(repo, `src/${from}`, 'foo1\n');
    const v1 = await snapshotWorkingTree(repo, 'v1');
    const folder = makeFolder(repo.base);
    await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
    fs.rmSync(path.join(repo.dir, 'src', from));
    writeFile(repo, `src/${to}`, edit ? 'foo2\n' : 'foo1\n');
    const v2 = await snapshotWorkingTree(repo, 'v2');
    const restore = { after: (fn: () => void) => (undo = fn) };
    let undo = (): void => {};
    caseInsensitiveUnder(restore, repo.base);
    try {
      const r = await exportToFolder({
        context: en,
        repo,
        fromOid: v1,
        toOid: v2,
        folder,
        caseInsensitive: true,
      });
      assert.deepEqual(r.ok && [r.written, r.deleted], [[`src/${to}`], []], `${from} -> ${to}`);
    } finally {
      undo();
    }
    assert.deepEqual(fs.readdirSync(path.join(folder, 'src')).sort(), ['a.ts', to].sort());
    assert.equal(readFileOrNull(folder, `src/${to}`), edit ? 'foo2\n' : 'foo1\n');
  }
});

test('case-insensitive FS: a file renamed only by case in the folder is renamed in the app', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'tweakable.json', '{}\n');
  writeFile(repo, 'src/Foo.svelte', 'foo1\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  fs.renameSync(path.join(folder, 'src/Foo.svelte'), path.join(folder, 'src/foo.svelte'));
  caseInsensitiveUnder(t, repo.base);
  const r = await importFromFolder({ repo, folder, baseOid: v1, caseInsensitive: true });
  assert.deepEqual(r.ok && [r.written, r.deleted], [['src/foo.svelte'], []]);
  assert.deepEqual(fs.readdirSync(path.join(repo.dir, 'src')), ['foo.svelte']);
  const head = await snapshotWorkingTree(repo, 'Import');
  assert.deepEqual(
    (await changedFiles(repo, v1, head)).map((f) => `${f.status}:${f.path}`),
    ['added:src/foo.svelte', 'deleted:src/Foo.svelte'],
  );
});

// "Commit the data too": the folder's tweakable-data/ is the Core's copy of
// the app's DATA - never app source, in either direction.
test('isDataDumpPath: tweakable-data/ at the top only, any case', () => {
  assert.equal(DATA_DUMP_FOLDER, DATA_DUMP_DIR, 'one name for the dump writer and the sync rule');
  assert.equal(isDataDumpPath('tweakable-data'), true);
  assert.equal(isDataDumpPath('tweakable-data/tables/notes.sql'), true);
  assert.equal(isDataDumpPath('Tweakable-Data\\meta.json'), true);
  assert.equal(isDataDumpPath('src/tweakable-data/x.ts'), false);
  assert.equal(isDataDumpPath('tweakable-data-old/x'), false);
});

test('tweakable-data/ is never imported, never counted as incoming, and never touched by an export', async (t) => {
  const { repo, v1, folder } = await appWithHistory(t);
  put(folder, 'tweakable-data/meta.json', '{"format":1}\n');
  put(folder, 'tweakable-data/tables/notes.sql', 'INSERT INTO "notes"("id") VALUES(1);\n');
  const dry = await importFromFolder({ repo, folder, baseOid: v1, dryRun: true });
  assert.deepEqual(dry.ok && [dry.written, dry.deleted], [[], []], 'nothing to import');
  const r = await importFromFolder({ repo, folder, baseOid: v1 });
  assert.deepEqual(r.ok && r.written, []);
  assert.equal(exists(repo.dir, 'tweakable-data'), false, 'the agent never sees the data');

  // An export (incremental and full) leaves it as it is.
  writeFile(repo, 'src/a.ts', 'a2\n');
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const e = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder, full: true });
  assert.equal(e.ok, true);
  assert.equal(readFileOrNull(folder, 'tweakable-data/meta.json'), '{"format":1}\n');
  // A folder holding only the data (and VCS metadata) holds no app source:
  // empty for the link step.
  const onlyData = makeFolder(repo.base, 'only-data');
  put(onlyData, 'tweakable-data/meta.json', '{}');
  put(onlyData, '.git/HEAD', 'ref: refs/heads/main\n');
  assert.equal(summarizeFolder(onlyData).empty, true);
});

test('an app file under tweakable-data/ is never exported over the Core-owned data', async (t) => {
  const repo = makeRepo(t);
  writeFile(repo, 'a.ts', 'a\n');
  writeFile(repo, 'tweakable-data/meta.json', '{"planted":true}\n');
  const v1 = await snapshotWorkingTree(repo, 'v1');
  const folder = makeFolder(repo.base);
  put(folder, 'tweakable-data/meta.json', '{"format":1}\n');
  const r = await exportToFolder({ context: en, repo, fromOid: null, toOid: v1, folder });
  assert.deepEqual(r.ok && [r.written, r.skipped], [['a.ts'], ['tweakable-data/meta.json']]);
  assert.equal(readFileOrNull(folder, 'tweakable-data/meta.json'), '{"format":1}\n');
  // ... nor deleted when the app drops it.
  fs.rmSync(path.join(repo.dir, 'tweakable-data'), { recursive: true });
  const v2 = await snapshotWorkingTree(repo, 'v2');
  const r2 = await exportToFolder({ context: en, repo, fromOid: v1, toOid: v2, folder });
  assert.deepEqual(r2.ok && r2.deleted, []);
  assert.equal(readFileOrNull(folder, 'tweakable-data/meta.json'), '{"format":1}\n');
});
