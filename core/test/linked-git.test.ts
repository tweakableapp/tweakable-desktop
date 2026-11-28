// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the linked folder's optional "Commit and push"
// (src/linked-git.ts), which runs the user's OWN git in their linked folder.
// The invariants are about never surprising them:
//   - only a folder that is a repository's TOP is committed (never an enclosing
//     repo's other files);
//   - the commit holds everything changed in the folder, with their message
//     kept verbatim;
//   - a missing identity is saved in that repository only;
//   - a push is never forced: a remote that moved on is reported as 'behind',
//     nothing overwritten;
//   - a first push sets the upstream; credentials in a remote URL are never
//     shown;
//   - an https remote with no sign-in fails as 'auth' with its origin; a typed
//     username + token is sent to that origin only, for that push only, and
//     never lands in the repository's config.
// The git-backed cases need a `git` on the test machine (skipped otherwise);
// git's global + system config are isolated so the developer's own settings
// never leak in.
//==============================================================================

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  findGit,
  macDeveloperDir,
  gitEnv,
  parseStatusV2,
  stripUrlCredentials,
  httpsOrigin,
  credentialEnv,
  readGitInfo,
  gitHasChangesToCommit,
  gitCommit,
  gitPush,
  gitPull,
  caseOnlyRenames,
  readIgnoredDataDumpFiles,
  type GitCtx,
} from '../src/linked-git.ts';
import { test, fs, path, os } from './helpers.ts';
import { httpsGitServer, OPENSSL } from './git-https-server.ts';

// --- pure helpers ------------------------------------------------------------

test('parseStatusV2: branch facts and every kind of change', () => {
  const out = [
    '# branch.oid 1234567890123456789012345678901234567890',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 aaa bbb src/app.ts',
    '1 A. N... 000000 100644 100644 000 ccc src/new file.ts',
    '1 .D N... 100644 100644 000000 ddd ddd old.ts',
    '2 R. N... 100644 100644 100644 eee eee R100 src/renamed.ts',
    'src/before.ts',
    '? notes/todo.md',
    '',
  ].join('\0');
  const st = parseStatusV2(out);
  assert.equal(st.initial, false);
  assert.equal(st.branch, 'main');
  assert.equal(st.upstream, 'origin/main');
  assert.equal(st.ahead, 2);
  assert.equal(st.behind, 1);
  assert.equal(st.unmerged, false);
  assert.deepEqual(st.files, [
    { path: 'src/app.ts', kind: 'modified' },
    { path: 'src/new file.ts', kind: 'added' },
    { path: 'old.ts', kind: 'deleted' },
    { path: 'src/renamed.ts', kind: 'renamed' },
    { path: 'notes/todo.md', kind: 'added' },
  ]);
});

test('parseStatusV2: a fresh repository, a detached HEAD, a conflict', () => {
  const fresh = parseStatusV2('# branch.oid (initial)\0# branch.head main\0? a.txt\0');
  assert.equal(fresh.initial, true);
  assert.equal(fresh.branch, 'main');
  assert.equal(fresh.upstream, null);
  assert.equal(fresh.ahead, null);
  const detached = parseStatusV2('# branch.oid abc\0# branch.head (detached)\0');
  assert.equal(detached.branch, null);
  const conflict = parseStatusV2(
    '# branch.head main\0u UU N... 100644 100644 100644 100644 a b c x.ts\0',
  );
  assert.equal(conflict.unmerged, true);
  assert.deepEqual(conflict.files, [{ path: 'x.ts', kind: 'modified' }]);
});

test('stripUrlCredentials: a token or user:password never shows', () => {
  assert.equal(
    stripUrlCredentials('https://ghp_secret123@github.com/me/app.git'),
    'https://github.com/me/app.git',
  );
  assert.equal(
    stripUrlCredentials("fatal: unable to access 'https://me:pa55@example.com/r.git/': 403"),
    "fatal: unable to access 'https://example.com/r.git/': 403",
  );
  // SSH addresses carry a user, not a secret, and are left alone.
  assert.equal(stripUrlCredentials('git@github.com:me/app.git'), 'git@github.com:me/app.git');
});

test('gitEnv: never a terminal prompt, never pointed at another repository', () => {
  const env = gitEnv({ PATH: '/bin', GIT_DIR: '/x/.git', GIT_WORK_TREE: '/x', HOME: '/h' });
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_WORK_TREE, undefined);
  assert.equal(env.HOME, '/h');
});

test('findGit: PATH first, absolute entries only, never the macOS xcrun stub', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-findgit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), '');
  // The POSIX cases split PATH on `:`, which a real Windows temp path
  // (`C:\...`) contains.
  if (process.platform !== 'win32') {
    assert.equal(
      findGit({ platform: 'linux', env: { PATH: `relative:${bin}` } }),
      path.join(bin, 'git'),
    );
    // macOS: the developer folder's real git comes first.
    const dev = path.join(base, 'dev');
    fs.mkdirSync(path.join(dev, 'usr', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dev, 'usr', 'bin', 'git'), '');
    assert.equal(
      findGit({ platform: 'darwin', env: { PATH: bin }, macDeveloperDir: dev }),
      path.join(dev, 'usr', 'bin', 'git'),
    );
    // ...and /usr/bin/git (the stub that pops the developer tools installer) is
    // never picked.
    const mac = findGit({ platform: 'darwin', env: { PATH: '/usr/bin' }, macDeveloperDir: null });
    assert.notEqual(mac, '/usr/bin/git');
  }
  // Windows: git.exe under Program Files when PATH lacks it.
  const pf = path.join(base, 'pf');
  fs.mkdirSync(path.join(pf, 'Git', 'cmd'), { recursive: true });
  fs.writeFileSync(path.join(pf, 'Git', 'cmd', 'git.exe'), '');
  assert.equal(
    findGit({ platform: 'win32', env: { Path: '', ProgramFiles: pf } }),
    path.join(pf, 'Git', 'cmd', 'git.exe'),
  );
});

test('httpsOrigin: https only, no user info, host lowercased', () => {
  assert.equal(httpsOrigin('https://GitHub.com/me/app.git'), 'https://github.com');
  assert.equal(
    httpsOrigin('https://tok@git.example.com:8443/r.git'),
    'https://git.example.com:8443',
  );
  assert.equal(httpsOrigin('http://example.com/r.git'), null, 'never a credential over plain http');
  assert.equal(httpsOrigin('git@github.com:me/app.git'), null);
  assert.equal(httpsOrigin('/home/u/remote.git'), null);
  assert.equal(httpsOrigin(null), null);
});

test('credentialEnv: an origin-scoped Authorization header, after the config entries already there', () => {
  const env = credentialEnv(
    'https://github.com',
    { username: 'me', token: 'tok' },
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' },
  );
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_1: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from('me:tok').toString('base64')}`,
  });
  assert.equal(credentialEnv('https://x.org', { username: 'u', token: 't' }).GIT_CONFIG_COUNT, '1');
});

// --- against a real git ------------------------------------------------------

const GIT = findGit({ macDeveloperDir: macDeveloperDir() });
const GIT_TEST = { skip: GIT ? false : 'no git on this machine' };

/**
 * An isolated git world: global + system config of our own, a bare "remote",
 * and the linked folder cloned from it (the usual setup: the user cloned their
 * empty GitHub repository there).
 */
function world(t: { after: (fn: () => void) => void }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-linked-git-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const globalCfg = path.join(base, 'gitconfig');
  fs.writeFileSync(
    globalCfg,
    '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n',
  );
  const env = gitEnv({
    ...process.env,
    HOME: base,
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const sh = (cwd: string, ...args: string[]) => {
    const r = spawnSync(GIT!, args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const remote = path.join(base, 'remote.git');
  sh(base, 'init', '--bare', '--initial-branch=main', remote);
  const folder = path.join(base, 'linked');
  sh(base, 'clone', '--quiet', remote, folder);
  const ctx: GitCtx = { git: GIT!, folder, env };
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
    fs.writeFileSync(path.join(folder, rel), text);
  };
  return { base, env, sh, remote, folder, ctx, put, globalCfg };
}

test(
  'a fresh clone: commit everything, then the first push sets the upstream',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    w.put('tweakable.json', '{}\n');
    w.put('src/app.ts', 'export {};\n');
    const info = await readGitInfo(w.ctx);
    assert.ok(info.ok, JSON.stringify(info));
    assert.equal(info.status.initial, true);
    assert.equal(info.status.branch, 'main');
    assert.equal(info.remote, 'origin');
    assert.equal(info.pushRef, 'refs/heads/main');
    assert.deepEqual(info.identity, { name: 'Test User', email: 'test@example.com' });
    assert.deepEqual(info.status.files.map((f) => f.path).sort(), ['src/app.ts', 'tweakable.json']);

    // The message is kept verbatim - a line starting with '#' included.
    const message = '2 changes\n\n- Add the app\n# keep me';
    const c = await gitCommit(w.ctx, message);
    assert.ok(c.ok, JSON.stringify(c));
    assert.equal(w.sh(w.folder, 'log', '-1', '--format=%B'), message);

    const p = await gitPush(w.ctx);
    assert.deepEqual(p, { ok: true, remote: 'origin', branch: 'main', upToDate: false });
    assert.equal(w.sh(w.remote, 'rev-parse', 'main'), c.ok ? c.oid : '');
    const after = await readGitInfo(w.ctx);
    assert.ok(after.ok);
    assert.equal(after.status.upstream, 'origin/main', 'the first push set the upstream');
    assert.equal(after.status.ahead, 0);
    assert.equal(after.status.files.length, 0);

    // Nothing new: no empty commit, and a push is a no-op.
    assert.deepEqual(await gitCommit(w.ctx, 'again'), { ok: false, reason: 'nothing' });
    const again = await gitPush(w.ctx);
    assert.ok(again.ok && again.upToDate);
    assert.deepEqual(await gitCommit(w.ctx, '  \n '), { ok: false, reason: 'empty-message' });
  },
);

test('a deletion and an edit are both committed', GIT_TEST, async (t) => {
  const w = world(t);
  w.put('a.txt', 'a\n');
  w.put('b.txt', 'b\n');
  assert.ok((await gitCommit(w.ctx, 'one')).ok);
  fs.rmSync(path.join(w.folder, 'a.txt'));
  w.put('b.txt', 'b2\n');
  const info = await readGitInfo(w.ctx);
  assert.ok(info.ok);
  assert.deepEqual(info.status.files, [
    { path: 'a.txt', kind: 'deleted' },
    { path: 'b.txt', kind: 'modified' },
  ]);
  assert.ok((await gitCommit(w.ctx, 'two')).ok);
  assert.equal(w.sh(w.folder, 'status', '--porcelain'), '');
});

test(
  'an ignore rule matching a data dump file: listed and committed by force, the app file stays ignored',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    // The old app .gitignore: an UNANCHORED name also matches the dump's copy
    // in tweakable-data/.
    w.put('.gitignore', 'app-prefs.json\n');
    w.put('app-prefs.json', '{"theme":"dark"}\n');
    w.put('tweakable-data/meta.json', '{}\n');
    w.put('tweakable-data/app-prefs.json', '{"theme":"dark"}\n');
    w.put('tweakable-data/tables/notes.sql', 'INSERT INTO "notes"("id") VALUES(1);\n');

    const ignored = await readIgnoredDataDumpFiles(w.ctx);
    assert.deepEqual(ignored, [
      { path: 'tweakable-data/app-prefs.json', rule: '"app-prefs.json" (.gitignore:1)' },
    ]);
    const info = await readGitInfo(w.ctx);
    assert.ok(info.ok, JSON.stringify(info));
    assert.deepEqual(
      info.status.files.find((f) => f.path === 'tweakable-data/app-prefs.json'),
      { path: 'tweakable-data/app-prefs.json', kind: 'added', force: true },
    );
    assert.ok(
      !info.status.files.some((f) => f.path === 'app-prefs.json'),
      'the app file stays out',
    );

    const c = await gitCommit(w.ctx, 'code and data');
    assert.ok(c.ok, JSON.stringify(c));
    assert.deepEqual(w.sh(w.folder, 'ls-files').split('\n').sort(), [
      '.gitignore',
      'tweakable-data/app-prefs.json',
      'tweakable-data/meta.json',
      'tweakable-data/tables/notes.sql',
    ]);
    // Committed (tracked) now: not "hidden", and nothing left to commit.
    assert.deepEqual(await readIgnoredDataDumpFiles(w.ctx), []);
    assert.equal(await gitHasChangesToCommit(w.ctx), false);
    // A later change to it is a plain modification.
    w.put('tweakable-data/app-prefs.json', '{"theme":"light"}\n');
    const after = await readGitInfo(w.ctx);
    assert.ok(after.ok);
    assert.deepEqual(after.status.files, [
      { path: 'tweakable-data/app-prefs.json', kind: 'modified' },
    ]);
  },
);

test('no data dump, or an anchored rule: nothing is forced', GIT_TEST, async (t) => {
  const w = world(t);
  w.put('.gitignore', '/app-prefs.json\n');
  w.put('app-prefs.json', '{}\n');
  assert.deepEqual(await readIgnoredDataDumpFiles(w.ctx), []);
  w.put('tweakable-data/app-prefs.json', '{}\n');
  assert.deepEqual(await readIgnoredDataDumpFiles(w.ctx), []);
  const info = await readGitInfo(w.ctx);
  assert.ok(info.ok);
  assert.ok(info.status.files.every((f) => !f.force));
});

test(
  'core.ignorecase: a case-only rename git does not see is listed and committed as a rename',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    // Git's default on Windows / macOS; set here so the case runs on a
    // case-sensitive file system too.
    w.sh(w.folder, 'config', 'core.ignorecase', 'true');
    w.put('README.md', 'a\n');
    w.put('Same.md', 'b\n');
    w.put('src/Lib/Foo.ts', 'c\n');
    assert.ok((await gitCommit(w.ctx, 'one')).ok);
    // The app renamed a file + edited it, renamed one only by case, and renamed
    // a folder by case.
    fs.renameSync(path.join(w.folder, 'README.md'), path.join(w.folder, 'Readme.md'));
    fs.appendFileSync(path.join(w.folder, 'Readme.md'), 'x\n');
    fs.renameSync(path.join(w.folder, 'Same.md'), path.join(w.folder, 'same.md'));
    fs.renameSync(path.join(w.folder, 'src', 'Lib'), path.join(w.folder, 'src', 'lib'));
    const info = await readGitInfo(w.ctx);
    assert.ok(info.ok);
    assert.deepEqual(
      info.status.files.sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: 'Readme.md', kind: 'renamed', from: 'README.md' },
        { path: 'same.md', kind: 'renamed', from: 'Same.md' },
        { path: 'src/lib/Foo.ts', kind: 'renamed', from: 'src/Lib/Foo.ts' },
      ],
    );
    assert.equal(await gitHasChangesToCommit(w.ctx), true, 'a rename alone is something to commit');
    assert.ok((await gitCommit(w.ctx, 'two')).ok);
    assert.deepEqual(w.sh(w.folder, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'), [
      'Readme.md',
      'same.md',
      'src/lib/Foo.ts',
    ]);
    assert.equal(w.sh(w.folder, 'show', 'HEAD:Readme.md'), 'a\nx');
    assert.equal(w.sh(w.folder, 'status', '--porcelain'), '');
    // Two tracked names differing only by case (committed from a case-sensitive
    // system, one file on this disk): never a rename. A tracked file gone from
    // the disk: not one either.
    assert.deepEqual(caseOnlyRenames(w.folder, ['README.md', 'Readme.md', 'gone/Old.md']), []);
  },
);

test(
  'never-synced files (OS clutter, .env) are neither listed nor committed; odd names are literal',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    w.put('README.md', '# app\n');
    w.put('.DS_Store', 'finder');
    w.put('src/.app.html.swp', 'vim swap');
    w.put('.env', 'API_KEY=secret');
    w.put('.env.example', 'API_KEY=');
    w.put('src/[id].svelte', 'route\n'); // a "[" is not a glob here
    const info = await readGitInfo(w.ctx);
    assert.ok(info.ok);
    const listed = ['.env.example', 'README.md', 'src/[id].svelte'];
    assert.deepEqual(info.status.files.map((f) => f.path).sort(), listed);
    assert.ok((await gitCommit(w.ctx, 'one')).ok);
    assert.deepEqual(w.sh(w.folder, 'ls-files').split('\n').sort(), listed);
    // Only clutter left: nothing to commit (no Git button / chat offer for it).
    assert.equal(await gitHasChangesToCommit(w.ctx), false);
    assert.deepEqual(await gitCommit(w.ctx, 'two'), { ok: false, reason: 'nothing' });
  },
);

test(
  'a remote that moved on: the push is refused as "behind", never forced',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    w.put('a.txt', 'a\n');
    assert.ok((await gitCommit(w.ctx, 'one')).ok);
    assert.ok((await gitPush(w.ctx)).ok);
    // A collaborator pushes from another clone.
    const other = path.join(w.base, 'other');
    w.sh(w.base, 'clone', '--quiet', w.remote, other);
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
    w.sh(other, 'add', '--all');
    w.sh(other, 'commit', '--quiet', '-m', 'theirs');
    w.sh(other, 'push', '--quiet');
    const theirs = w.sh(w.remote, 'rev-parse', 'main');
    // Ours.
    w.put('a.txt', 'a2\n');
    assert.ok((await gitCommit(w.ctx, 'ours')).ok);
    assert.deepEqual(await gitPush(w.ctx), { ok: false, reason: 'behind' });
    assert.equal(w.sh(w.remote, 'rev-parse', 'main'), theirs, 'the remote was not overwritten');
  },
);

test('no remote: commit works, push says there is none', GIT_TEST, async (t) => {
  const w = world(t);
  w.sh(w.folder, 'remote', 'remove', 'origin');
  w.put('a.txt', 'a\n');
  const info = await readGitInfo(w.ctx);
  assert.ok(info.ok);
  assert.equal(info.remote, null);
  assert.ok((await gitCommit(w.ctx, 'local only')).ok);
  assert.deepEqual(await gitPush(w.ctx), { ok: false, reason: 'no-remote' });
});

test('a missing identity is asked once and saved in this repository only', GIT_TEST, async (t) => {
  const w = world(t);
  fs.writeFileSync(w.globalCfg, '[init]\n\tdefaultBranch = main\n'); // no [user]
  const ctx = w.ctx;
  w.put('a.txt', 'a\n');
  const info = await readGitInfo(ctx);
  assert.ok(info.ok);
  assert.equal(info.identity, null);
  const c = await gitCommit(ctx, 'first', { name: 'Ada Lovelace', email: 'ada@example.com' });
  assert.ok(c.ok, JSON.stringify(c));
  assert.equal(w.sh(w.folder, 'log', '-1', '--format=%an <%ae>'), 'Ada Lovelace <ada@example.com>');
  assert.equal(w.sh(w.folder, 'config', '--local', 'user.email'), 'ada@example.com');
  assert.doesNotMatch(fs.readFileSync(w.globalCfg, 'utf8'), /ada@example\.com/);
});

test('only a repository top is committed, never an enclosing repository', GIT_TEST, async (t) => {
  const w = world(t);
  const inner = path.join(w.folder, 'apps', 'mine');
  fs.mkdirSync(inner, { recursive: true });
  const info = await readGitInfo({ ...w.ctx, folder: inner });
  assert.equal(info.ok, false);
  assert.equal(!info.ok && info.reason, 'not-repo-top');
  // A plain folder.
  const plain = path.join(w.base, 'plain');
  fs.mkdirSync(plain);
  const none = await readGitInfo({
    ...w.ctx,
    folder: plain,
    env: { ...w.env, GIT_CEILING_DIRECTORIES: w.base },
  });
  assert.deepEqual(none, { ok: false, reason: 'not-a-repo' });
});

test('a merge in progress is reported (the dialog then refuses to commit)', GIT_TEST, async (t) => {
  const w = world(t);
  w.put('a.txt', 'a\n');
  assert.ok((await gitCommit(w.ctx, 'one')).ok);
  w.sh(w.folder, 'checkout', '--quiet', '-b', 'side');
  w.put('a.txt', 'side\n');
  assert.ok((await gitCommit(w.ctx, 'side')).ok);
  w.sh(w.folder, 'checkout', '--quiet', 'main');
  w.put('a.txt', 'main\n');
  assert.ok((await gitCommit(w.ctx, 'main')).ok);
  spawnSync(GIT!, ['merge', 'side'], { cwd: w.folder, env: w.env }); // conflicts
  const info = await readGitInfo(w.ctx);
  assert.ok(info.ok);
  assert.equal(info.inProgress, 'merge');
});

test(
  'gitHasChangesToCommit: an edit made outside the Core shows, a clean / detached / mid-merge folder does not',
  GIT_TEST,
  async (t) => {
    const w = world(t);
    w.put('a.txt', 'a\n');
    assert.equal(await gitHasChangesToCommit(w.ctx), true, 'a fresh clone with a new file');
    assert.ok((await gitCommit(w.ctx, 'one')).ok);
    assert.equal(await gitHasChangesToCommit(w.ctx), false, 'nothing left after the commit');
    // The user's own editor changes the folder: an edit, then a deletion, both
    // count.
    w.put('a.txt', 'edited outside\n');
    assert.equal(await gitHasChangesToCommit(w.ctx), true);
    assert.ok((await gitCommit(w.ctx, 'two')).ok);
    fs.rmSync(path.join(w.folder, 'a.txt'));
    assert.equal(await gitHasChangesToCommit(w.ctx), true);
    w.sh(w.folder, 'checkout', '--quiet', '--', 'a.txt');
    // A detached HEAD: changes, but no branch to commit on.
    w.sh(w.folder, 'checkout', '--quiet', '--detach');
    w.put('b.txt', 'b\n');
    assert.equal(await gitHasChangesToCommit(w.ctx), false);
    fs.rmSync(path.join(w.folder, 'b.txt'));
    w.sh(w.folder, 'checkout', '--quiet', 'main');
    // A merge in progress.
    w.sh(w.folder, 'checkout', '--quiet', '-b', 'side');
    w.put('a.txt', 'side\n');
    assert.ok((await gitCommit(w.ctx, 'side')).ok);
    w.sh(w.folder, 'checkout', '--quiet', 'main');
    w.put('a.txt', 'main\n');
    assert.ok((await gitCommit(w.ctx, 'main')).ok);
    spawnSync(GIT!, ['merge', 'side'], { cwd: w.folder, env: w.env }); // conflicts
    assert.equal(await gitHasChangesToCommit(w.ctx), false);
    // Not a repository's top: never.
    const inner = path.join(w.folder, 'sub');
    fs.mkdirSync(inner);
    fs.writeFileSync(path.join(inner, 'c.txt'), 'c\n');
    assert.equal(await gitHasChangesToCommit({ ...w.ctx, folder: inner }), false);
  },
);

test(
  'an https remote: no sign-in fails as "auth", a wrong token is refused, the right one pushes',
  { skip: !GIT ? 'no git on this machine' : !OPENSSL ? 'no openssl on this machine' : false },
  async (t) => {
    const w = world(t);
    // No askpass program either: nothing may prompt (the real Core has none of
    // its own).
    for (const k of ['GIT_ASKPASS', 'SSH_ASKPASS']) delete w.env[k];
    const srv = await httpsGitServer({
      git: GIT!,
      root: w.base,
      env: w.env,
      user: 'ada',
      token: 'tok-good',
    });
    t.after(() => srv.close());
    // Forward slashes: a backslash in a git config value is an escape (a C:\
    // path is a bad line).
    fs.appendFileSync(w.globalCfg, `[http]\n\tsslCAInfo = ${srv.caFile.replace(/\\/g, '/')}\n`);
    w.sh(w.folder, 'remote', 'set-url', 'origin', `${srv.url}/remote.git`);
    w.put('a.txt', 'a\n');
    assert.ok((await gitCommit(w.ctx, 'over https')).ok);
    const origin = httpsOrigin(srv.url);

    const none = await gitPush(w.ctx);
    assert.equal(none.ok, false);
    assert.equal(!none.ok && none.reason, 'auth', JSON.stringify(none));
    assert.equal(!none.ok && none.origin, origin);
    assert.equal(!none.ok && none.refusedCredential, false);

    let askedFor = '';
    const wrong = await gitPush(w.ctx, {
      credential: (o) => {
        askedFor = o;
        return { username: 'ada', token: 'tok-bad' };
      },
    });
    assert.equal(askedFor, origin);
    assert.equal(!wrong.ok && wrong.reason, 'auth', JSON.stringify(wrong));
    assert.equal(!wrong.ok && wrong.refusedCredential, true);

    const good = await gitPush(w.ctx, {
      credential: () => ({ username: 'ada', token: 'tok-good' }),
    });
    assert.ok(good.ok, JSON.stringify(good));
    assert.equal(w.sh(w.remote, 'log', '-1', '--format=%s', 'main'), 'over https');
    // Sent for that push only: nothing in the repository's config, the remote
    // URL unchanged.
    const config = fs.readFileSync(path.join(w.folder, '.git', 'config'), 'utf8');
    assert.doesNotMatch(config, /tok-good|extraHeader|Authorization/i);
    assert.equal(w.sh(w.folder, 'remote', 'get-url', 'origin'), `${srv.url}/remote.git`);
  },
);

// --- Pull: the user's own git, a merge, never a rebase or anything forced ----

/**
 * The world above plus "another computer": a second clone of the same remote
 * that pushes on its own.
 */
async function twoComputers(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  w.put('a.txt', 'a\n');
  w.put('b.txt', 'b\n');
  assert.ok((await gitCommit(w.ctx, 'one')).ok);
  assert.ok((await gitPush(w.ctx)).ok);
  const other = path.join(w.base, 'other');
  w.sh(w.base, 'clone', '--quiet', w.remote, other);
  const pushFromOther = (rel: string, text: string, msg: string) => {
    fs.writeFileSync(path.join(other, rel), text);
    w.sh(other, 'commit', '--quiet', '-am', msg);
    w.sh(other, 'push', '--quiet', 'origin', 'main');
  };
  return { ...w, other, pushFromOther };
}

test('pull: fast-forward, then already up to date', GIT_TEST, async (t) => {
  const w = await twoComputers(t);
  w.pushFromOther('a.txt', 'a from the other computer\n', 'other');
  assert.deepEqual(await gitPull(w.ctx), { ok: true, upToDate: false });
  assert.equal(
    fs.readFileSync(path.join(w.folder, 'a.txt'), 'utf8'),
    'a from the other computer\n',
  );
  assert.deepEqual(await gitPull(w.ctx), { ok: true, upToDate: true });
});

test(
  "pull: diverged without overlap = a merge commit, the folder's own commit kept",
  GIT_TEST,
  async (t) => {
    const w = await twoComputers(t);
    w.pushFromOther('a.txt', 'a2\n', 'other');
    w.put('b.txt', 'b2 - here\n');
    const mine = await gitCommit(w.ctx, 'mine');
    assert.ok(mine.ok);
    // The user's own settings must not turn it into a rebase or a refusal.
    w.sh(w.folder, 'config', 'pull.rebase', 'true');
    w.sh(w.folder, 'config', 'pull.ff', 'only');
    assert.deepEqual(await gitPull(w.ctx), { ok: true, upToDate: false });
    assert.equal(
      w.sh(w.folder, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length,
      3,
      'a merge',
    );
    // never rewritten
    w.sh(w.folder, 'merge-base', '--is-ancestor', mine.ok ? mine.oid : '', 'HEAD');
    assert.equal(fs.readFileSync(path.join(w.folder, 'a.txt'), 'utf8'), 'a2\n');
    assert.equal(fs.readFileSync(path.join(w.folder, 'b.txt'), 'utf8'), 'b2 - here\n');
    // And the push that was refused before now goes through.
    assert.ok((await gitPush(w.ctx)).ok);
  },
);

test(
  "pull: both sides changed the same lines = a merge left for the user's Git tool",
  GIT_TEST,
  async (t) => {
    const w = await twoComputers(t);
    w.pushFromOther('a.txt', 'a - other\n', 'other');
    w.put('a.txt', 'a - here\n');
    assert.ok((await gitCommit(w.ctx, 'mine')).ok);
    const r = await gitPull(w.ctx);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, 'conflict');
    assert.equal(fs.existsSync(path.join(w.folder, '.git', 'MERGE_HEAD')), true);
    const info = await readGitInfo(w.ctx);
    assert.equal(info.ok && info.inProgress, 'merge');
  },
);

test(
  'pull: uncommitted edits the pull would overwrite are reported, nothing lost',
  GIT_TEST,
  async (t) => {
    const w = await twoComputers(t);
    w.pushFromOther('a.txt', 'a - other\n', 'other');
    w.put('a.txt', 'a - not committed\n');
    const r = await gitPull(w.ctx);
    assert.equal(!r.ok && r.reason, 'local-changes');
    assert.equal(fs.readFileSync(path.join(w.folder, 'a.txt'), 'utf8'), 'a - not committed\n');
  },
);

test('pull: no remote, or no branch checked out', GIT_TEST, async (t) => {
  const w = world(t);
  w.sh(w.folder, 'remote', 'remove', 'origin');
  w.put('a.txt', 'a\n');
  assert.ok((await gitCommit(w.ctx, 'one')).ok);
  assert.deepEqual(await gitPull(w.ctx), { ok: false, reason: 'no-remote' });
  w.sh(w.folder, 'checkout', '--quiet', '--detach');
  assert.deepEqual(await gitPull(w.ctx), { ok: false, reason: 'detached' });
});
