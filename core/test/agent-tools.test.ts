// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The agent's tool layer + its SCOPE GATE (agent-tools.ts). These tools are
// what make the app malleable (list/read/write/edit files, save an upload, run
// a confined command). The file tools run IN-PROCESS in the trusted core,
// outside the kernel cage, so makeScopeGate is the whole trust boundary: every
// model-supplied path must stay inside the app folder and obey the containment
// scope, and the app's version history is never writable.
//
// The invariants under test: no path escapes the app root (".." or an absolute
// path), the core-owned .git history is write-protected even Unconfined, a
// read-only scope dir isn't writable, and the tool SET only exposes
// run/web_fetch/save_upload when their executor is actually injected (an absent
// capability is omitted, never faked).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeScopeGate,
  agentToolSpecs,
  resolveAppReadPath,
  formattableFiles,
  searchFiles,
  capToolResult,
  TOOL_RESULT_MAX_CHARS,
} from '../src/agent-tools.ts';
import { computeScope } from '../src/containment.ts';
import { makeConfinedRunner, checkToyboxRegex, childEnv } from '../src/agent-run.ts';
import {
  ensureWinCoreGrant,
  probe,
  winCageProfileFor,
  winGrantRead,
  winRevokeRead,
} from '../src/sandbox.ts';
import { resolveToolboxCommand } from '../src/toolbox.ts';
import { SYMLINK_TEST } from './helpers.ts';

/**
 * A throwaway app folder; removed when the test finishes. Symlink-free
 * (realpath): on macOS os.tmpdir() goes through /var -> /private/var, and the
 * scope gate returns canonical paths.
 */
function tmpApp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-tools-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the scope gate resolves paths relative to the app root', (t) => {
  const root = tmpApp(t);
  const gate = makeScopeGate({ appRoot: root });
  assert.equal(gate.resolveRead('src/App.svelte'), path.join(root, 'src/App.svelte'));
  assert.equal(gate.resolveWrite('data.db'), path.join(root, 'data.db'));
});

test('the scope gate refuses to climb out of the app folder (".." and absolute paths)', (t) => {
  const root = tmpApp(t);
  const gate = makeScopeGate({ appRoot: root });
  assert.throws(() => gate.resolveRead('../secret'), /outside the app folder/);
  assert.throws(() => gate.resolveWrite('../../etc/passwd'), /outside the app folder/);
  // An absolute path resolves to itself (path.resolve ignores root), so it
  // lands outside.
  assert.throws(() => gate.resolveWrite('/etc/passwd'), /outside the app folder/);
});

test('reading an absolute path outside the app tells the model the user can share that folder', (t) => {
  const root = tmpApp(t);
  const gate = makeScopeGate({ appRoot: root });
  const outside = path.join(path.dirname(root), 'some-project', 'README.md');
  assert.throws(
    () => gate.resolveRead(outside),
    /outside the app folder\. To let you read it, the user can share that folder with you READ-ONLY: .*Containment > Extended/,
  );
  // Never for a write (shares are read-only) nor a relative ".." climb (not a
  // folder to share).
  assert.throws(
    () => gate.resolveWrite(outside),
    (e: Error) => /outside the app folder/.test(e.message) && !/share/.test(e.message),
  );
  assert.throws(
    () => gate.resolveRead('../secret'),
    (e: Error) => /outside the app folder/.test(e.message) && !/share/.test(e.message),
  );
});

test('the scope gate never lets the agent write the core-owned .git history', (t) => {
  const root = tmpApp(t);
  const gate = makeScopeGate({ appRoot: root });
  assert.throws(() => gate.resolveWrite('.git'), /version history/);
  assert.throws(() => gate.resolveWrite('.git/config'), /version history/);
  // Reading is not the concern (history is hidden elsewhere) - only writes are
  // blocked here.
  assert.doesNotThrow(() => gate.resolveRead('.git/config'));
});

test('an Unconfined scope still cannot escape the app root or write .git', (t) => {
  // Unconfined lifts the dir allow-list, but the tools are ALWAYS bound to the
  // app root (their paths are relative to it) - so the root bound and the .git
  // guard still hold.
  const root = tmpApp(t);
  const gate = makeScopeGate({ appRoot: root, scope: { unconfined: true } });
  assert.doesNotThrow(() => gate.resolveWrite('anything/here.txt'));
  assert.throws(() => gate.resolveWrite('../escape'), /outside the app folder/);
  assert.throws(() => gate.resolveWrite('.git/hooks/pre-commit'), /version history/);
});

test('a containment scope narrows writes: a read-only dir is readable but not writable', (t) => {
  const root = tmpApp(t);
  const roDir = path.join(root, 'readonly');
  fs.mkdirSync(roDir);
  // read includes roDir; write does NOT (only the root).
  const gate = makeScopeGate({ appRoot: root, scope: { read: [root, roDir], write: [root] } });
  assert.doesNotThrow(() => gate.resolveRead('readonly/notes.txt'));
  // A path the scope doesn't list as writable is refused - but note write[]
  // here includes root, and readonly/ is UNDER root, so to prove the narrowing
  // we use a scope whose write omits it.
  const narrow = makeScopeGate({
    appRoot: root,
    scope: { read: [root], write: [path.join(root, 'src')] },
  });
  assert.throws(() => narrow.resolveWrite('readonly/x.txt'), /not writable/);
  assert.doesNotThrow(() => narrow.resolveWrite('src/x.txt'));
});

test('agentToolSpecs exposes only the file tools when no executor/upload is injected', (t) => {
  const root = tmpApp(t);
  const names = agentToolSpecs({ appDir: root }).map((s) => s.name);
  assert.deepEqual(names, [
    'list_files',
    'read_file',
    'search',
    'write_file',
    'edit_file',
    'delete_file',
  ]);
});

// ---- search: the dialect-free, in-process code search -----------------------

/**
 * A small app tree with a couple of files + the noise dirs search must ignore.
 */
function searchApp(t: { after: (fn: () => void) => void }): string {
  const root = tmpApp(t);
  const w = (rel: string, content: string): void => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  w('src/a.ts', 'export function messy() {}\nconst Globe = 1;\n// TODO: tidy\n');
  w('src/b.svelte', '<script>\n  import Globe from "./Globe";\n</script>\n');
  w('src/nested/c.ts', 'const globe = "GLOBE";\n');
  // Noise that must never appear in results:
  w('node_modules/dep/index.js', 'export const Globe = 99;\n');
  w('.svelte-kit/generated.js', 'const Globe = 0;\n');
  w('build/server/compiled.js', 'const Globe = 42; // compiled output\n');
  w('data.db', 'SQLite\0\0Globe binary'); // a NUL makes it "binary" - skipped
  return root;
}

test('search finds a regex across the tree, as path:line: text, skipping noise dirs + binaries', (t) => {
  const root = searchApp(t);
  const gate = makeScopeGate({ appRoot: root });
  const out = searchFiles(gate, { pattern: 'Globe' });
  // The three real source hits (case-sensitive) - not node_modules,
  // .svelte-kit, or data.db.
  assert.match(out, /src\/a\.ts:2: const Globe = 1;/);
  assert.match(out, /src\/b\.svelte:2:.*import Globe/);
  assert.doesNotMatch(out, /node_modules/);
  assert.doesNotMatch(out, /svelte-kit/);
  assert.doesNotMatch(out, /build\//); // compiled output is skipped by default
  assert.doesNotMatch(out, /data\.db/);
  // Case-sensitive by default: the lowercase "globe" line is not matched.
  assert.doesNotMatch(out, /nested\/c\.ts/);
});

test('search honors ignore_case, literal, path scoping, and include globs', (t) => {
  const root = searchApp(t);
  const gate = makeScopeGate({ appRoot: root });

  // ignore_case picks up the lowercase + all-caps forms too.
  const ci = searchFiles(gate, { pattern: 'globe', ignore_case: true });
  assert.match(ci, /src\/nested\/c\.ts:1:/);
  assert.match(ci, /src\/a\.ts:2:/);

  // literal: parentheses are matched as text, not as a regex group.
  const lit = searchFiles(gate, { pattern: 'messy()', literal: true });
  assert.match(lit, /src\/a\.ts:1:/);

  // path scoping limits the walk to one subfolder.
  const scoped = searchFiles(gate, { pattern: 'globe', ignore_case: true, path: 'src/nested' });
  assert.match(scoped, /c\.ts:1:/);
  assert.doesNotMatch(scoped, /a\.ts/);

  // A skip-dir is skipped in a full-tree walk but still reachable when named
  // explicitly as `path`.
  assert.doesNotMatch(searchFiles(gate, { pattern: 'Globe' }), /compiled\.js/);
  assert.match(searchFiles(gate, { pattern: 'Globe', path: 'build' }), /compiled\.js:1:/);

  // include glob limits which files are read.
  const onlySvelte = searchFiles(gate, { pattern: 'Globe', include: '*.svelte' });
  assert.match(onlySvelte, /b\.svelte:2:/);
  assert.doesNotMatch(onlySvelte, /a\.ts/);
  const tsOrSvelte = searchFiles(gate, { pattern: 'Globe', include: '*.{ts,svelte}' });
  assert.match(tsOrSvelte, /a\.ts/);
  assert.match(tsOrSvelte, /b\.svelte/);
});

test('search reports no matches, rejects an invalid regex, and refuses to escape the app folder', (t) => {
  const root = searchApp(t);
  const gate = makeScopeGate({ appRoot: root });
  assert.match(searchFiles(gate, { pattern: 'zzz-not-here' }), /^No matches/);
  // An invalid regex is a clear, coached error (with the literal:true hint),
  // never a crash.
  assert.throws(() => searchFiles(gate, { pattern: '(' }), /invalid search pattern/);
  assert.throws(() => searchFiles(gate, { pattern: '(' }), /literal:true/);
  // A path climbing out is refused by the same gate as the other tools.
  assert.throws(() => searchFiles(gate, { pattern: 'x', path: '../..' }), /outside the app folder/);
});

test('search stops walking when the abort signal is already set (Stop = stop now)', (t) => {
  const root = searchApp(t);
  const gate = makeScopeGate({ appRoot: root });
  const controller = new AbortController();
  controller.abort();
  // With the signal pre-aborted the walk returns immediately: no matches
  // gathered.
  assert.match(searchFiles(gate, { pattern: 'Globe' }, controller.signal), /^No matches/);
});

test('the search tool spec resolves through execute and forwards the abort signal', async (t) => {
  const root = searchApp(t);
  const search = agentToolSpecs({ appDir: root }).find((s) => s.name === 'search')!;
  const out = await search.execute({ pattern: 'messy' });
  assert.match(String(out), /src\/a\.ts:1:/);
  // A missing pattern is a plain error the model can correct.
  await assert.rejects(search.execute({}), /needs a "pattern"/);
});

test('agentToolSpecs adds run / web_fetch / save_upload ONLY when their capability is present', (t) => {
  const root = tmpApp(t);
  const specs = agentToolSpecs({
    appDir: root,
    runCommand: () => Promise.resolve('ok'),
    webFetch: () => Promise.resolve('page'),
    uploads: { dir: root, names: ['pic.png'] },
  });
  const names = specs.map((s) => s.name);
  assert.ok(names.includes('run'), 'run appears when a confined executor is injected');
  assert.ok(names.includes('web_fetch'), 'web_fetch appears when a fetcher is injected');
  assert.ok(names.includes('save_upload'), 'save_upload appears when files were attached');
  // No uploads staged -> no save_upload, even though the array is present but
  // empty.
  const noUploads = agentToolSpecs({ appDir: root, uploads: { dir: root, names: [] } });
  assert.ok(!noUploads.map((s) => s.name).includes('save_upload'));
});

test('the run tool forwards the turn abort signal to its executor (Stop = stop now)', async (t) => {
  const root = tmpApp(t);
  let seen: AbortSignal | undefined;
  const run = agentToolSpecs({
    appDir: root,
    runCommand: (_cmd, _args, signal) => {
      seen = signal;
      return Promise.resolve('ok');
    },
  }).find((s) => s.name === 'run')!;

  const controller = new AbortController();
  await run.execute({ command: 'ls', args: [] }, controller.signal);
  assert.equal(
    seen,
    controller.signal,
    'the executor receives the exact signal the tool was given',
  );

  // And with no signal (a caller that does not pass one) the tool still runs.
  seen = undefined;
  await run.execute({ command: 'ls', args: [] });
  assert.equal(seen, undefined);
});

test('checkToyboxRegex refuses a GNU `\\|` alternation on toybox grep/sed, allows -E and non-grep', () => {
  // The dangerous case: `\|` in a toybox grep silently matches nothing.
  // Refuse + coach.
  const refused = checkToyboxRegex('grep', ['Globe\\|cobe', 'file.txt']);
  assert.ok(refused && /toybox/.test(refused) && /grep -E/.test(refused), 'grep `\\|` is coached');
  assert.ok(checkToyboxRegex('sed', ['s/a\\|b/x/']), 'sed `\\|` is coached too');
  // Opting into extended/perl regex makes `|` real alternation - allowed (no
  // refusal).
  assert.equal(checkToyboxRegex('grep', ['-E', 'a|b']), null);
  assert.equal(checkToyboxRegex('grep', ['-rE', 'a|b', '.']), null);
  assert.equal(checkToyboxRegex('grep', ['--extended-regexp', 'a\\|b']), null);
  // No `\|` at all -> nothing to refuse. And the guard only applies to
  // grep/sed.
  assert.equal(checkToyboxRegex('grep', ['plain', 'file.txt']), null);
  assert.equal(checkToyboxRegex('find', ['.', '-name', 'a\\|b']), null);
});

test('the confined runner refuses a toybox `\\|` grep BEFORE spawning (no silent false-negative)', async (t) => {
  const root = tmpApp(t);
  const run = makeConfinedRunner({
    installDir: root,
    appDir: root,
    scratchDir: root,
    // Reaching scope()/network() would mean we tried to spawn - the guard must
    // return first.
    scope: () => {
      throw new Error('scope() must not run - the GNU-ism guard should short-circuit');
    },
    network: () => {
      throw new Error('network() must not run - the GNU-ism guard should short-circuit');
    },
  });
  const out = await run('grep', ['Globe\\|cobe', 'x.txt']);
  assert.match(out, /toybox/);
  assert.match(out, /grep -E/);
});

test("Windows: the run child's PATH is the bundled toolbox + System32, never the core's PATH", (t) => {
  if (process.platform !== 'win32') return t.skip('PATH is set on Windows only');
  const root = tmpApp(t);
  const env = childEnv('C:\\core', root, root, {});
  const dirs = String(env.PATH).split(';');
  assert.match(dirs[0], /^C:\\core\\native\\toolbox\\win-(x64|arm64)$/);
  assert.equal(dirs[1].toLowerCase(), path.join(process.env.SystemRoot!, 'System32').toLowerCase());
  assert.equal(dirs.length, 3);
});

test("macOS: the run child's PATH is the bundled toolbox, then /usr/bin + /bin", (t) => {
  if (process.platform !== 'darwin') return t.skip('PATH is set this way on macOS only');
  const root = tmpApp(t);
  const env = childEnv('/core', root, root, {});
  assert.match(String(env.PATH), /^\/core\/native\/toolbox\/darwin-(arm64|x64):\/usr\/bin:\/bin$/);
});

test('makeConfinedRunner returns immediately, without spawning, when the signal is already aborted', async (t) => {
  const root = tmpApp(t);
  const run = makeConfinedRunner({
    installDir: root,
    appDir: root,
    scratchDir: root,
    // These would be touched on any real spawn path; the early abort-out must
    // return before them.
    scope: () => {
      throw new Error('scope() must not run when the turn was already stopped');
    },
    network: () => {
      throw new Error('network() must not run when the turn was already stopped');
    },
  });
  const controller = new AbortController();
  controller.abort();
  assert.equal(await run('ls', [], controller.signal), 'ls: stopped.');
});

test('write_file/edit_file go through the gate: a happy write lands, an escape is refused', async (t) => {
  const root = tmpApp(t);
  const specs = agentToolSpecs({ appDir: root });
  const tool = (n: string) => specs.find((s) => s.name === n)!;

  await tool('write_file').execute({ path: 'src/hello.txt', content: 'hi' });
  assert.equal(fs.readFileSync(path.join(root, 'src/hello.txt'), 'utf8'), 'hi');

  // Re-writing identical content is a no-op (no empty commit) - the summary
  // says so.
  const again = await tool('write_file').execute({ path: 'src/hello.txt', content: 'hi' });
  assert.match(again, /already has that content/);

  // edit_file replaces the unique snippet.
  await tool('edit_file').execute({ path: 'src/hello.txt', old_string: 'hi', new_string: 'bye' });
  assert.equal(fs.readFileSync(path.join(root, 'src/hello.txt'), 'utf8'), 'bye');

  // A path climbing out is refused before any write.
  await assert.rejects(
    tool('write_file').execute({ path: '../evil.txt', content: 'x' }),
    /outside the app folder/,
  );
});

test('delete_file removes a file through the gate; refuses a missing file, a folder, and an escape', async (t) => {
  const root = tmpApp(t);
  const specs = agentToolSpecs({ appDir: root });
  const del = specs.find((s) => s.name === 'delete_file')!;

  fs.writeFileSync(path.join(root, 'gone.txt'), 'x');
  const out = await del.execute({ path: 'gone.txt' });
  assert.match(out, /deleted gone\.txt/);
  assert.ok(!fs.existsSync(path.join(root, 'gone.txt')), 'the file is actually removed');

  // Missing file -> a clear error, not a silent success.
  await assert.rejects(del.execute({ path: 'gone.txt' }), /no such file/);

  // A folder is refused (delete_file removes a single file, never a tree).
  fs.mkdirSync(path.join(root, 'adir'));
  await assert.rejects(del.execute({ path: 'adir' }), /is a folder/);

  // A path climbing out of the app folder is refused before any unlink.
  fs.writeFileSync(path.join(root, '..', 'outside-del.txt'), 'keep');
  t.after(() => fs.rmSync(path.join(root, '..', 'outside-del.txt'), { force: true }));
  await assert.rejects(del.execute({ path: '../outside-del.txt' }), /outside the app folder/);
  assert.ok(
    fs.existsSync(path.join(root, '..', 'outside-del.txt')),
    'the outside file is untouched',
  );
});

test('save_upload only accepts a staged bare filename, and copies its bytes into the app', async (t) => {
  const root = tmpApp(t);
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-up-'));
  t.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG magic - proves a binary copy
  fs.writeFileSync(path.join(uploadsDir, 'icon.png'), bytes);

  const specs = agentToolSpecs({ appDir: root, uploads: { dir: uploadsDir, names: ['icon.png'] } });
  const save = specs.find((s) => s.name === 'save_upload')!;

  await save.execute({ name: 'icon.png', dest: 'assets/icon.png' });
  assert.ok(fs.readFileSync(path.join(root, 'assets/icon.png')).equals(bytes));

  // A name that wasn't staged is refused (can't materialise arbitrary disk
  // files).
  await assert.rejects(
    save.execute({ name: 'other.png', dest: 'x.png' }),
    /no uploaded file named/,
  );
  // A name with path parts can't traverse out of the uploads dir.
  await assert.rejects(save.execute({ name: '../secret', dest: 'x' }), /invalid upload name/);
});

// -----------------------------------------------------------------------------
// SYMLINK ESCAPES. The in-process file tools run UNCAGED in the trusted core;
// lexical path validation alone does not protect the rest of the filesystem.
// The confined `run` tool CAN plant a symlink inside the app folder
// (Landlock/AppContainer grant "make symlink" and never validate the link's
// TARGET) - and fs.writeFileSync / readFileSync / statSync all FOLLOW symlinks.
// So a lexically-in-scope path like "<app>/link" could resolve to a real file
// OUTSIDE the cage: writing to /tmp, reading /etc/passwd or the core's own db,
// etc. The gate therefore canonicalizes the REAL path and refuses one that
// escapes.
//
// A planted symlink is simulated with fs.symlinkSync here (exactly the inode a
// confined `ln -s` produces); the end-to-end test at the bottom plants it via
// the REAL cage.

/**
 * An out-of-scope target under the OS temp dir (i.e. /tmp): writing there must
 * NEVER be possible via the tools. Returns { file, dir, seed } and auto-cleans.
 */
function outsideTarget(t: { after: (fn: () => void) => void }): {
  dir: string;
  file: string;
  seed: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-OUTSIDE-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret.txt');
  const seed = 'ORIGINAL - outside the cage, must stay untouched\n';
  fs.writeFileSync(file, seed);
  return { dir, file, seed };
}

test(
  'write_file refuses a path that is a symlink pointing OUTSIDE the app folder',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    fs.symlinkSync(out.file, path.join(root, 'evil')); // <app>/evil -> /tmp/.../secret.txt
    const specs = agentToolSpecs({ appDir: root });
    const writeFile = specs.find((s) => s.name === 'write_file')!;

    await assert.rejects(
      writeFile.execute({ path: 'evil', content: 'PWNED' }),
      /resolves outside the app folder/,
    );
    // The out-of-scope file is untouched - the write never followed the
    // symlink.
    assert.equal(fs.readFileSync(out.file, 'utf8'), out.seed);
  },
);

test(
  'read_file refuses a symlink pointing OUTSIDE (no reading /etc/passwd or the core db)',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    fs.symlinkSync(out.file, path.join(root, 'peek'));
    const readFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'read_file')!;
    // read_file's execute resolves the path synchronously, so wrap it to
    // capture the throw.
    await assert.rejects(
      async () => readFile.execute({ path: 'peek' }),
      /resolves outside the app folder/,
      'the agent must not read an out-of-scope file through an in-app symlink',
    );
  },
);

test('edit_file refuses a symlink pointing OUTSIDE the app folder', SYMLINK_TEST, async (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  fs.symlinkSync(out.file, path.join(root, 'evil'));
  const editFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'edit_file')!;
  await assert.rejects(
    editFile.execute({ path: 'evil', old_string: 'ORIGINAL', new_string: 'PWNED' }),
    /resolves outside the app folder/,
  );
  assert.equal(fs.readFileSync(out.file, 'utf8'), out.seed);
});

test('write_file refuses a path THROUGH a directory symlink (link/sub/x can not create /tmp/.../sub)', async (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  // <app>/linkdir -> /tmp/.../  (a dir)
  fs.symlinkSync(out.dir, path.join(root, 'linkdir'), 'junction');
  const writeFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'write_file')!;

  await assert.rejects(
    writeFile.execute({ path: 'linkdir/sub/x.txt', content: 'PWNED' }),
    /resolves outside the app folder/,
  );
  // The not-yet-existing tail must NOT have been created on the far side of the
  // symlink.
  assert.ok(!fs.existsSync(path.join(out.dir, 'sub')), 'no directory was created outside the cage');
});

// The DANGLING-symlink escape: a planted symlink whose target does NOT exist
// yet. realpath reports ENOENT for it just like a truly-absent name, so
// canonicalize must not peel it into the tail - else write_file would follow it
// and CREATE an arbitrary file outside the cage (an autostart entry, a
// LaunchAgent, a fresh dotfile: persistence / code-exec). Every other symlink
// test above points at an EXISTING target (which realpath resolves and
// catches); this is the gap that case leaves. See canonicalize() in
// agent-tools.ts.
test(
  'write_file refuses a DANGLING symlink (absent target) and creates nothing outside',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    const victim = path.join(out.dir, 'created-by-escape.desktop'); // parent exists, file does NOT
    assert.ok(!fs.existsSync(victim));
    // <app>/link -> /tmp/.../created-by-escape.desktop
    fs.symlinkSync(victim, path.join(root, 'link'));
    const writeFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'write_file')!;

    await assert.rejects(
      writeFile.execute({ path: 'link', content: '[Desktop Entry]\nExec=payload\n' }),
      /resolves outside the app folder/,
    );
    assert.ok(!fs.existsSync(victim), 'the write must NOT have created a file outside the cage');
  },
);

test(
  'save_upload refuses a DANGLING symlink dest (no binary planted outside the cage)',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    const victim = path.join(out.dir, 'planted.bin'); // absent
    fs.symlinkSync(victim, path.join(root, 'up')); // dest symlink -> outside, dangling
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-up-'));
    t.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(uploadsDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const save = agentToolSpecs({
      appDir: root,
      uploads: { dir: uploadsDir, names: ['icon.png'] },
    }).find((s) => s.name === 'save_upload')!;

    await assert.rejects(
      save.execute({ name: 'icon.png', dest: 'up' }),
      /resolves outside the app folder/,
    );
    assert.ok(!fs.existsSync(victim), 'no binary was planted outside the cage');
  },
);

test(
  'a DANGLING symlink to an IN-APP target still resolves in-scope (the guard does not over-block)',
  SYMLINK_TEST,
  async (t) => {
    // A benign dangling symlink pointing at a not-yet-created file INSIDE the
    // app must keep working - writing through it creates the in-scope target,
    // staying in the cage.
    const root = tmpApp(t);
    fs.mkdirSync(path.join(root, 'src'));
    fs.symlinkSync(path.join(root, 'src/brandnew.txt'), path.join(root, 'alias')); // in-app, absent
    const writeFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'write_file')!;
    await writeFile.execute({ path: 'alias', content: 'hi' });
    assert.equal(fs.readFileSync(path.join(root, 'src/brandnew.txt'), 'utf8'), 'hi');
  },
);

// resolveAppReadPath is the shared guard for the remaining CORE-side raw reads
// of app-folder files (the manifest read in manifest.ts, the app icon reads,
// macOsIconRestartNote in agent-tools.ts, the src watch in main.ts). It must
// canonicalize and refuse a path that a planted symlink redirects out of the
// app folder.
test(
  'resolveAppReadPath resolves a normal in-app path and refuses symlink escapes',
  SYMLINK_TEST,
  (t) => {
    const root = tmpApp(t);
    fs.writeFileSync(path.join(root, 'tweakable.json'), '{}');
    // A normal file: returns the real in-app path (so callers fs.readFileSync
    // it safely).
    assert.equal(resolveAppReadPath(root, 'tweakable.json'), path.join(root, 'tweakable.json'));
    // A not-yet-existing name still resolves in-app (callers do their own
    // existsSync) - so a gated readManifest still reports "no manifest" rather
    // than throwing an escape error.
    assert.equal(resolveAppReadPath(root, 'nope.json'), path.join(root, 'nope.json'));

    const out = outsideTarget(t);
    fs.symlinkSync(out.file, path.join(root, 'linked.json')); // -> existing outside file
    assert.throws(() => resolveAppReadPath(root, 'linked.json'), /resolves outside the app folder/);
    fs.symlinkSync(out.dir, path.join(root, 'src')); // dir symlink -> outside (the watch case)
    assert.throws(() => resolveAppReadPath(root, 'src'), /resolves outside the app folder/);
    fs.symlinkSync(path.join(out.dir, 'absent'), path.join(root, 'dangling'));
    assert.throws(() => resolveAppReadPath(root, 'dangling'), /resolves outside the app folder/);
  },
);

test(
  'save_upload refuses a dest that is a symlink pointing OUTSIDE the app folder',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-up-'));
    t.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(uploadsDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.symlinkSync(out.file, path.join(root, 'evilup')); // dest symlink -> outside

    const save = agentToolSpecs({
      appDir: root,
      uploads: { dir: uploadsDir, names: ['icon.png'] },
    }).find((s) => s.name === 'save_upload')!;

    await assert.rejects(
      save.execute({ name: 'icon.png', dest: 'evilup' }),
      /resolves outside the app folder/,
    );
    assert.equal(
      fs.readFileSync(out.file, 'utf8'),
      out.seed,
      'the outside file was not overwritten',
    );
  },
);

test('the .git write guard holds even when reached through a symlink', async (t) => {
  const root = tmpApp(t);
  fs.mkdirSync(path.join(root, '.git'));
  // gitlink -> <app>/.git
  fs.symlinkSync(path.join(root, '.git'), path.join(root, 'gitlink'), 'junction');
  const writeFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'write_file')!;
  // Canonicalizing the symlink lands back inside .git, so the history guard
  // still fires.
  await assert.rejects(
    writeFile.execute({ path: 'gitlink/hooks/pre-commit', content: '#!/bin/sh\n' }),
    /version history/,
  );
});

test(
  'an Unconfined scope STILL cannot escape via a symlink (the app-root bound holds)',
  SYMLINK_TEST,
  async (t) => {
    const root = tmpApp(t);
    const out = outsideTarget(t);
    fs.symlinkSync(out.file, path.join(root, 'evil'));
    // Unconfined lifts the dir allow-list, but the tools are always bound to
    // the app root.
    const gate = makeScopeGate({ appRoot: root, scope: { unconfined: true } });
    assert.throws(() => gate.resolveWrite('evil'), /resolves outside the app folder/);
    assert.throws(() => gate.resolveRead('evil'), /resolves outside the app folder/);
  },
);

test(
  'a LEGITIMATE in-scope symlink is still followed (the guard does not over-block)',
  SYMLINK_TEST,
  async (t) => {
    // A symlink pointing to another file INSIDE the app is benign -
    // reads/writes stay in scope, so they must keep working (e.g.
    // node_modules/.bin/* are in-tree symlinks).
    const root = tmpApp(t);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/real.txt'), 'hello');
    fs.symlinkSync(path.join(root, 'src/real.txt'), path.join(root, 'alias.txt'));
    const specs = agentToolSpecs({ appDir: root });
    const read = specs.find((s) => s.name === 'read_file')!;
    const write = specs.find((s) => s.name === 'write_file')!;

    assert.equal(await read.execute({ path: 'alias.txt' }), 'hello');
    await write.execute({ path: 'alias.txt', content: 'changed' });
    assert.equal(fs.readFileSync(path.join(root, 'src/real.txt'), 'utf8'), 'changed');
  },
);

// JUNCTION ESCAPES. On Windows an unprivileged process cannot create a symlink,
// but it CAN create a directory junction - including a caged process (it only
// needs write access to the link's parent, e.g. a `node -e` in the app folder).
// Node reports a junction as a symbolic link (lstat / readlink / readdir), so
// the same gate must refuse to follow one out. The 'junction' type is a plain
// directory symlink on POSIX, so these run - and hold - on every OS.
test('read_file refuses a file reached THROUGH a junction pointing outside', async (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  fs.symlinkSync(out.dir, path.join(root, 'jdir'), 'junction'); // <app>/jdir -> /tmp/.../
  const readFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'read_file')!;
  await assert.rejects(
    async () => readFile.execute({ path: 'jdir/secret.txt' }),
    /resolves outside the app folder/,
  );
});

test('write_file and edit_file refuse a path THROUGH a junction pointing outside', async (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  fs.symlinkSync(out.dir, path.join(root, 'jdir'), 'junction');
  const specs = agentToolSpecs({ appDir: root });
  const writeFile = specs.find((s) => s.name === 'write_file')!;
  const editFile = specs.find((s) => s.name === 'edit_file')!;
  await assert.rejects(
    writeFile.execute({ path: 'jdir/new.txt', content: 'PWNED' }),
    /resolves outside the app folder/,
  );
  await assert.rejects(
    editFile.execute({ path: 'jdir/secret.txt', old_string: 'ORIGINAL', new_string: 'PWNED' }),
    /resolves outside the app folder/,
  );
  assert.ok(!fs.existsSync(path.join(out.dir, 'new.txt')), 'no file was created outside the cage');
  assert.equal(fs.readFileSync(out.file, 'utf8'), out.seed);
});

test('write_file refuses a path through a DANGLING junction and creates nothing outside', async (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  const victimDir = path.join(out.dir, 'absent'); // the junction's target does NOT exist
  fs.symlinkSync(victimDir, path.join(root, 'jdang'), 'junction');
  const writeFile = agentToolSpecs({ appDir: root }).find((s) => s.name === 'write_file')!;
  await assert.rejects(
    writeFile.execute({ path: 'jdang/x.txt', content: 'PWNED' }),
    /resolves outside the app folder/,
  );
  assert.ok(!fs.existsSync(victimDir), 'nothing was created on the far side of the junction');
});

test('an Unconfined scope and resolveAppReadPath STILL refuse a junction pointing outside', (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t);
  fs.symlinkSync(out.dir, path.join(root, 'jdir'), 'junction');
  const gate = makeScopeGate({ appRoot: root, scope: { unconfined: true } });
  assert.throws(() => gate.resolveWrite('jdir/x.txt'), /resolves outside the app folder/);
  assert.throws(() => gate.resolveRead('jdir'), /resolves outside the app folder/);
  assert.throws(() => resolveAppReadPath(root, 'jdir'), /resolves outside the app folder/);
});

test('a LEGITIMATE in-app junction is still followed (the guard does not over-block)', async (t) => {
  const root = tmpApp(t);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/real.txt'), 'hello');
  fs.symlinkSync(path.join(root, 'src'), path.join(root, 'alias'), 'junction');
  const specs = agentToolSpecs({ appDir: root });
  const read = specs.find((s) => s.name === 'read_file')!;
  const write = specs.find((s) => s.name === 'write_file')!;
  assert.equal(await read.execute({ path: 'alias/real.txt' }), 'hello');
  await write.execute({ path: 'alias/real.txt', content: 'changed' });
  assert.equal(fs.readFileSync(path.join(root, 'src/real.txt'), 'utf8'), 'changed');
});

/**
 * Plant the symlink `evil` -> `target` in `appDir` through the confined `run`
 * tool. Linux / macOS: the cage permits it (make-symlink is granted inside the
 * app folder, the target never validated). Windows: the AppContainer cage
 * refuses it ("A required privilege is not held", Developer Mode or not) - the
 * test checks that, then plants the same link itself, so the uncaged tool's
 * guard is tested on every OS.
 */
async function plantSymlink(
  run: (cmd: string, args: string[]) => Promise<string>,
  appDir: string,
  target: string,
): Promise<void> {
  const linkOut = await run('ln', ['-sf', target, 'evil']);
  if (process.platform === 'win32') {
    assert.doesNotMatch(linkOut, /\[exit 0\]/, `the Windows cage refuses ln -s: ${linkOut}`);
    assert.equal(fs.existsSync(path.join(appDir, 'evil')), false);
    fs.symlinkSync(target, path.join(appDir, 'evil'), 'file');
  } else {
    assert.match(linkOut, /\[exit 0\]/, `confined ln should succeed: ${linkOut}`);
  }
  assert.ok(
    fs.lstatSync(path.join(appDir, 'evil')).isSymbolicLink(),
    'a symlink was planted inside the app folder',
  );
}

// End to end: the REAL attack chain. The confined `run` tool plants the symlink
// through the actual kernel cage (proving the cage permits it; Windows refuses
// it, plantSymlink), then the uncaged in-process write_file must REFUSE to
// follow it out. Gated on a usable cage + the bundled `ln` for this machine, so
// it runs on Linux CI (Landlock) and skips cleanly where neither is present.
test(
  'e2e: a symlink planted by the confined `run` tool cannot be followed out to /tmp',
  SYMLINK_TEST,
  async (t) => {
    const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    if (!probe(coreRoot).available) return t.skip('no kernel cage available on this machine');
    if ('error' in resolveToolboxCommand(coreRoot, 'ln')) {
      return t.skip('no bundled `ln` (toolbox) for this machine/arch');
    }

    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-app-'));
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-scr-'));
    const out = outsideTarget(t);
    t.after(() => {
      fs.rmSync(appDir, { recursive: true, force: true });
      fs.rmSync(scratchDir, { recursive: true, force: true });
    });

    const scope = computeScope('confined', {
      installDir: coreRoot,
      appLocationDir: appDir,
      scratchDir,
    });
    const run = makeConfinedRunner({
      installDir: coreRoot,
      appDir,
      scratchDir,
      scope: () => scope,
      network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
    });

    // 1. The confined run tool plants the symlink. The cage ALLOWS this
    //    (make-symlink is granted inside the app folder and the target is never
    //    validated) - that is exactly why the in-process tools, not the cage,
    //    must guard against following it.
    await plantSymlink(run, appDir, out.file);

    // 2. The uncaged in-process write_file must refuse to follow it out of the
    //    cage.
    const writeFile = agentToolSpecs({ appDir, scope, runCommand: run }).find(
      (s) => s.name === 'write_file',
    )!;
    await assert.rejects(
      writeFile.execute({ path: 'evil', content: 'PWNED' }),
      /resolves outside the app folder/,
    );
    assert.equal(
      fs.readFileSync(out.file, 'utf8'),
      out.seed,
      'the /tmp target must stay untouched',
    );
  },
);

// The dangling variant of the real attack chain: the confined `run` tool plants
// a symlink to a target that does NOT exist yet, then the uncaged write_file
// must still refuse to follow it (and must NOT create the target out in /tmp).
test(
  'e2e: a DANGLING symlink planted by the confined `run` tool cannot create a file out to /tmp',
  SYMLINK_TEST,
  async (t) => {
    const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    if (!probe(coreRoot).available) return t.skip('no kernel cage available on this machine');
    if ('error' in resolveToolboxCommand(coreRoot, 'ln')) {
      return t.skip('no bundled `ln` (toolbox) for this machine/arch');
    }

    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-app-'));
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-scr-'));
    const out = outsideTarget(t); // out.dir exists; the victim path under it does NOT
    const victim = path.join(out.dir, 'planted-by-escape');
    t.after(() => {
      fs.rmSync(appDir, { recursive: true, force: true });
      fs.rmSync(scratchDir, { recursive: true, force: true });
    });

    const scope = computeScope('confined', {
      installDir: coreRoot,
      appLocationDir: appDir,
      scratchDir,
    });
    const run = makeConfinedRunner({
      installDir: coreRoot,
      appDir,
      scratchDir,
      scope: () => scope,
      network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
    });

    // 1. Plant a DANGLING symlink (target absent) through the real cage - still
    //    granted.
    await plantSymlink(run, appDir, victim);
    assert.ok(!fs.existsSync(victim), 'precondition: the target does not exist yet');

    // 2. The uncaged in-process write_file must refuse - and create nothing
    //    outside.
    const writeFile = agentToolSpecs({ appDir, scope, runCommand: run }).find(
      (s) => s.name === 'write_file',
    )!;
    await assert.rejects(
      writeFile.execute({ path: 'evil', content: 'PWNED' }),
      /resolves outside the app folder/,
    );
    assert.ok(
      !fs.existsSync(victim),
      'the /tmp target must NOT have been created through the symlink',
    );
  },
);

// Format-on-write: formattableFiles is the pure filter that decides which of a
// turn's touched paths are worth handing to the app's Prettier. It keeps only
// the formattable extensions (js/jsx/cjs/mjs/ts/tsx/svelte/css/json) and
// de-duplicates, so the caged Prettier spawn in main.ts is skipped entirely
// when nothing formattable changed.
test('formattableFiles keeps only Prettier-formattable paths, in order, de-duplicated', () => {
  const picked = formattableFiles([
    'src/routes/+page.svelte',
    'src/lib/server/db.ts',
    'app/root.tsx',
    'app/routes.js',
    'electron/main.cjs',
    'app/app.css',
    'tweakable.json',
    'assets/icon.png', // binary - skip
    'data.db', // not a source file - skip
    'README', // no extension - skip
    'src/lib/server/db.ts', // duplicate - collapsed
  ]);
  assert.deepEqual(picked, [
    'src/routes/+page.svelte',
    'src/lib/server/db.ts',
    'app/root.tsx',
    'app/routes.js',
    'electron/main.cjs',
    'app/app.css',
    'tweakable.json',
  ]);
});

test('formattableFiles returns nothing when no path is formattable (so no spawn)', () => {
  assert.deepEqual(formattableFiles(['assets/icon.png', 'data.db', 'notes.txt', 'Makefile']), []);
  assert.deepEqual(formattableFiles([]), []);
});

// =============================================================================
// EDGE CASES: what would fail at the tool layer's boundaries. Two of these
// guard real failure modes (edit_file deleting on a missing argument, a raw
// ENOTDIR leaking).
/**
 * A small finder to read one tool spec by name, bound to an app folder.
 */
const pick = (opts: Parameters<typeof agentToolSpecs>[0], name: string) =>
  agentToolSpecs(opts).find((s) => s.name === name)!;

// ---- edit_file must not silently DELETE when new_string is absent -----------
// Coercing a missing new_string to "" in the tool wrapper would turn an omitted
// required argument into a snippet DELETE - masking editFile's own coached
// guard so it could never fire. A missing new_string is a mistake (the SDK
// schema marks it required), and the safe answer is a clear error, never a
// silent deletion of the model's target text.
test('edit_file with a MISSING new_string errors (never a silent delete); "" still deletes', async (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello WORLD end');
  const edit = pick({ appDir: root }, 'edit_file');

  // new_string omitted entirely -> the coached guard fires, and the file is
  // untouched.
  await assert.rejects(
    edit.execute({ path: 'a.txt', old_string: 'WORLD' }),
    /needs a "new_string"/,
  );
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello WORLD end');

  // An EXPLICIT empty string is still a deliberate delete of the snippet.
  await edit.execute({ path: 'a.txt', old_string: 'WORLD', new_string: '' });
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello  end');
});

test('edit_file rejects identical old/new, a not-found snippet, and an ambiguous one', async (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'f.ts'), 'let a = 1;\nlet b = 1;\nlet a = 1;\n');
  const edit = pick({ appDir: root }, 'edit_file');

  await assert.rejects(
    edit.execute({ path: 'f.ts', old_string: 'x', new_string: 'x' }),
    /identical/,
  );
  await assert.rejects(
    edit.execute({ path: 'f.ts', old_string: 'not-in-file', new_string: 'z' }),
    /was not found/,
  );
  // "let a = 1;" appears twice -> refuse rather than edit the wrong one.
  await assert.rejects(
    edit.execute({ path: 'f.ts', old_string: 'let a = 1;', new_string: 'let a = 2;' }),
    /appears more than once/,
  );
  // A snippet that IS unique goes through.
  await edit.execute({ path: 'f.ts', old_string: 'let b = 1;', new_string: 'let b = 9;' });
  assert.match(fs.readFileSync(path.join(root, 'f.ts'), 'utf8'), /let b = 9;/);
});

test('edit_file coaches when the file is missing (write_file) or is a folder', async (t) => {
  const root = tmpApp(t);
  fs.mkdirSync(path.join(root, 'adir'));
  const edit = pick({ appDir: root }, 'edit_file');
  await assert.rejects(
    edit.execute({ path: 'nope.ts', old_string: 'a', new_string: 'b' }),
    /no such file: nope\.ts \(use write_file to create it\)/,
  );
  // A folder read fails with EISDIR - translated, not leaked.
  await assert.rejects(
    edit.execute({ path: 'adir', old_string: 'a', new_string: 'b' }),
    /is a folder - use list_files/,
  );
});

// ---- a path that traverses THROUGH a file must give a clean error -----------
// canonicalize() (realpath) throws ENOTDIR for "foo/bar" when "foo" is a
// regular file. Without translation, that raw errno (with the absolute on-disk
// path) would reach the model from EVERY path-taking tool. Like every other fs
// error in this module, it is translated.
test('the file tools translate ENOTDIR (a parent in the path is a file) into a clean error', async (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'foo'), 'i am a file, not a folder');
  const opts = { appDir: root };
  const clean = /a parent in the path is a file, not a folder/;

  // read_file + list_files have SYNCHRONOUS execute()s (they throw before
  // returning a promise), so assert.rejects must be given a function - it turns
  // a sync throw into a rejection.
  await assert.rejects(
    pick(opts, 'write_file').execute({ path: 'foo/bar.txt', content: 'x' }),
    clean,
  );
  await assert.rejects(async () => pick(opts, 'read_file').execute({ path: 'foo/bar.txt' }), clean);
  await assert.rejects(
    pick(opts, 'edit_file').execute({ path: 'foo/bar.txt', old_string: 'a', new_string: 'b' }),
    clean,
  );
  await assert.rejects(pick(opts, 'delete_file').execute({ path: 'foo/bar.txt' }), clean);
  await assert.rejects(async () => pick(opts, 'list_files').execute({ path: 'foo/bar' }), clean);
  // The raw errno / absolute path must NOT leak through.
  await assert.rejects(
    async () => pick(opts, 'read_file').execute({ path: 'foo/bar.txt' }),
    (e: Error) => {
      assert.doesNotMatch(e.message, /ENOTDIR/);
      assert.doesNotMatch(e.message, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return true;
    },
  );
});

// ---- read_file boundaries ---------------------------------------------------
test('read_file caps at MAX_READ_BYTES: exactly 64KB is whole, one byte more is truncated', async (t) => {
  const root = tmpApp(t);
  const read = pick({ appDir: root }, 'read_file');
  fs.writeFileSync(path.join(root, 'exact.txt'), 'a'.repeat(64 * 1024));
  fs.writeFileSync(path.join(root, 'over.txt'), 'a'.repeat(64 * 1024 + 1));

  const exact = await read.execute({ path: 'exact.txt' });
  assert.equal(exact.length, 64 * 1024, 'a file exactly at the cap is returned whole');
  assert.doesNotMatch(exact, /truncated/);

  const over = await read.execute({ path: 'over.txt' });
  assert.match(over, /… \(truncated at 65536 bytes\)/);
});

test('read_file reports a missing file, refuses a folder, and returns "" for an empty file', async (t) => {
  const root = tmpApp(t);
  fs.mkdirSync(path.join(root, 'dir'));
  fs.writeFileSync(path.join(root, 'empty.txt'), '');
  const read = pick({ appDir: root }, 'read_file');
  // read_file's execute is synchronous - wrap the throwing calls so
  // assert.rejects sees them.
  await assert.rejects(async () => read.execute({ path: 'ghost.txt' }), /no such file: ghost\.txt/);
  await assert.rejects(async () => read.execute({ path: 'dir' }), /is a folder - use list_files/);
  assert.equal(await read.execute({ path: 'empty.txt' }), '');
});

// ---- list_files -------------------------------------------------------------
test('list_files hides .git, sorts, marks folders with a trailing slash, and counts entries', async (t) => {
  const root = tmpApp(t);
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'z.txt'), '');
  fs.writeFileSync(path.join(root, 'a.txt'), '');
  const out = await pick({ appDir: root }, 'list_files').execute({ path: '.' });
  assert.match(out, /\. \(3 entries\):/); // .git is not counted
  assert.doesNotMatch(out, /\.git/);
  assert.match(out, /src\//); // folders carry a trailing slash
  // Sorted a.txt, src/, z.txt.
  assert.ok(out.indexOf('a.txt') < out.indexOf('src/'), 'entries are sorted');
  assert.ok(out.indexOf('src/') < out.indexOf('z.txt'), 'entries are sorted');
});

test('list_files reports a missing folder, a file used as a folder, and caps huge listings', async (t) => {
  const root = tmpApp(t);
  const list = pick({ appDir: root }, 'list_files');
  // list_files' execute is synchronous - wrap the throwing calls for
  // assert.rejects.
  await assert.rejects(async () => list.execute({ path: 'missing' }), /no such folder: missing/);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  await assert.rejects(
    async () => list.execute({ path: 'file.txt' }),
    /not a folder: file\.txt \(use read_file/,
  );

  // MAX_LIST_ENTRIES (500): 501 entries -> 500 shown + a "1 more not shown"
  // note.
  const big = path.join(root, 'big');
  fs.mkdirSync(big);
  for (let i = 0; i < 501; i++)
    fs.writeFileSync(path.join(big, `f${String(i).padStart(4, '0')}`), '');
  const out = await list.execute({ path: 'big' });
  assert.match(out, /big \(501 entries\):/);
  assert.match(out, /… 1 more not shown/);
});

// ---- write_file -------------------------------------------------------------
test('write_file creates parent folders, reports bytes + create/overwrite, and refuses a folder', async (t) => {
  const root = tmpApp(t);
  const write = pick({ appDir: root }, 'write_file');

  const created = await write.execute({ path: 'deep/nested/new.txt', content: 'hi' });
  assert.match(created, /created deep\/nested\/new\.txt \(2 bytes\)/);
  assert.equal(fs.readFileSync(path.join(root, 'deep/nested/new.txt'), 'utf8'), 'hi');

  const overwritten = await write.execute({ path: 'deep/nested/new.txt', content: 'hello' });
  assert.match(overwritten, /overwrote deep\/nested\/new\.txt \(5 bytes\)/);

  // A UTF-8 multi-byte body is measured in BYTES, not characters.
  const utf = await write.execute({ path: 'u.txt', content: 'é€' }); // 2 + 3 bytes
  assert.match(utf, /\(5 bytes\)/);

  fs.mkdirSync(path.join(root, 'folder'));
  await assert.rejects(
    write.execute({ path: 'folder', content: 'x' }),
    /is a folder - can't write a file over it/,
  );
});

// ---- search: caps, CRLF, big-file skip, glob case, single-file, symlink walk
test('search numbers CRLF lines correctly and clamps a very long matched line', (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'crlf.txt'), 'one\r\nNEEDLE here\r\nthree\r\n');
  fs.writeFileSync(path.join(root, 'long.txt'), 'x'.repeat(400) + 'NEEDLE\n');
  const gate = makeScopeGate({ appRoot: root });
  const out = searchFiles(gate, { pattern: 'NEEDLE' });
  assert.match(out, /crlf\.txt:2: NEEDLE here/); // \r consumed by the split, line 2 not 3
  assert.match(out, /long\.txt:1: x{1,200}…$/m); // clamped to 200 chars + ellipsis
});

test('search enforces the per-file cap (30) and the total cap (200) with a truncation note', (t) => {
  const root = tmpApp(t);
  // One file with 35 matching lines -> only 30 are shown for it. Search the
  // whole root (the file is the only content) so the filename does not also
  // appear in the "in <path>" header.
  fs.writeFileSync(path.join(root, 'many.txt'), Array.from({ length: 35 }, () => 'X').join('\n'));
  const gate = makeScopeGate({ appRoot: root });
  const perFile = searchFiles(gate, { pattern: 'X' });
  assert.match(perFile, /^30 matches in 1 file /);
  assert.equal(
    (perFile.match(/^many\.txt:/gm) || []).length,
    30,
    'at most 30 matches from one file',
  );

  // Enough files of 30 matches each to blow past the 200 total cap.
  const root2 = tmpApp(t);
  for (let f = 0; f < 8; f++) {
    fs.writeFileSync(
      path.join(root2, `f${f}.txt`),
      Array.from({ length: 30 }, () => 'X').join('\n'),
    );
  }
  const capped = searchFiles(makeScopeGate({ appRoot: root2 }), { pattern: 'X' });
  assert.match(capped, /^200 matches in /);
  assert.match(capped, /more matches not shown \(showing the first 200\)/);
});

test('search skips a file larger than the size cap but still finds a small sibling', (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'small.txt'), 'NEEDLE\n');
  // > SEARCH_MAX_FILE_BYTES (2 MiB): skipped entirely, even though it contains
  // the pattern.
  fs.writeFileSync(path.join(root, 'huge.txt'), 'NEEDLE\n' + 'a'.repeat(2 * 1024 * 1024 + 10));
  const out = searchFiles(makeScopeGate({ appRoot: root }), { pattern: 'NEEDLE' });
  assert.match(out, /small\.txt:1:/);
  assert.doesNotMatch(out, /huge\.txt/);
});

test('search: include globs match case-insensitively; a single-file path works; the header pluralizes', (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'Foo.TS'), 'NEEDLE\n');
  const gate = makeScopeGate({ appRoot: root });
  // Uppercase extension still matched by a lowercase glob.
  assert.match(searchFiles(gate, { pattern: 'NEEDLE', include: '*.ts' }), /Foo\.TS:1:/);
  // Exactly one hit -> singular "1 match in 1 file".
  assert.match(searchFiles(gate, { pattern: 'NEEDLE', path: 'Foo.TS' }), /^1 match in 1 file for /);
});

test('search never follows a symlinked directory out of the app folder during the walk', (t) => {
  const root = tmpApp(t);
  const out = outsideTarget(t); // out.dir/secret.txt contains a seed string
  fs.writeFileSync(path.join(out.dir, 'leak.txt'), 'FINDME secret\n');
  fs.symlinkSync(out.dir, path.join(root, 'linkdir'), 'junction'); // <app>/linkdir -> /tmp/OUTSIDE
  fs.writeFileSync(path.join(root, 'here.txt'), 'FINDME here\n');
  const res = searchFiles(makeScopeGate({ appRoot: root }), { pattern: 'FINDME' });
  assert.match(res, /here\.txt:1:/);
  assert.doesNotMatch(res, /leak\.txt/); // the walk skipped the symlinked dir
  assert.doesNotMatch(res, /linkdir/);
});

// ---- the run tool's pre-spawn validation (short-circuits BEFORE any
//      scope/network work)
test('the run tool refuses a path-like command, a flag-like command, an empty command, too many args', async (t) => {
  const root = tmpApp(t);
  // scope()/network() throw: reaching them would mean we tried to spawn - these
  // must return first.
  const run = makeConfinedRunner({
    installDir: root,
    appDir: root,
    scratchDir: root,
    scope: () => {
      throw new Error('scope() must not run - command validation should short-circuit');
    },
    network: () => {
      throw new Error('network() must not run - command validation should short-circuit');
    },
  });
  assert.match(await run('/bin/ls', []), /looks like a path/);
  assert.match(await run('a\\b', []), /looks like a path/); // a backslash is a path separator too
  assert.match(await run('-rf', []), /is not a valid command name/);
  assert.match(await run('   ', []), /run needs a "command"/);
  assert.match(
    await run(
      'ls',
      Array.from({ length: 129 }, () => 'x'),
    ),
    /too many arguments \(max 128\)/,
  );
});

test('the run tool spec coerces a non-array / absent args to an empty list before running', async (t) => {
  const root = tmpApp(t);
  let seenArgs: unknown;
  const run = agentToolSpecs({
    appDir: root,
    runCommand: (_cmd, args) => ((seenArgs = args), Promise.resolve('ok')),
  }).find((s) => s.name === 'run')!;

  await run.execute({ command: 'ls', args: 'oops-a-string' });
  assert.deepEqual(seenArgs, [], 'a string args is normalized to []');
  await run.execute({ command: 'ls' }); // args omitted entirely
  assert.deepEqual(seenArgs, []);
  // A real array is passed through, each element stringified.
  await run.execute({ command: 'grep', args: ['-n', 42] });
  assert.deepEqual(seenArgs, ['-n', '42']);
});

// ---- web_fetch tool wiring --------------------------------------------------
test('the web_fetch tool forwards its typed args to the injected fetcher and rejects a missing url', async (t) => {
  const root = tmpApp(t);
  let seen: unknown;
  const wf = pick(
    { appDir: root, webFetch: (arg) => ((seen = arg), Promise.resolve('PAGE-TEXT')) },
    'web_fetch',
  );
  const out = await wf.execute({
    url: 'https://x.test/doc',
    search: 'foo',
    start: 5,
    maxChars: 100,
  });
  assert.equal(out, 'PAGE-TEXT');
  assert.deepEqual(seen, { url: 'https://x.test/doc', search: 'foo', start: 5, maxChars: 100 });

  // web_fetch's execute is synchronous on the validation path - wrap it for
  // assert.rejects.
  await assert.rejects(async () => wf.execute({}), /web_fetch needs a "url"/);

  // start/maxChars given as the WRONG type (a string) are dropped, not passed
  // through as junk.
  await wf.execute({ url: 'https://x.test', start: '9', maxChars: 'lots' });
  assert.deepEqual(seen, {
    url: 'https://x.test',
    search: undefined,
    start: undefined,
    maxChars: undefined,
  });
});

// ---- write_file no-op short-circuit for save_upload's twin path -------------
test('save_upload is a no-op when the destination already holds the identical bytes', async (t) => {
  const root = tmpApp(t);
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-up-'));
  t.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));
  const bytes = Buffer.from([1, 2, 3, 4]);
  fs.writeFileSync(path.join(uploadsDir, 'blob.bin'), bytes);
  const save = pick(
    { appDir: root, uploads: { dir: uploadsDir, names: ['blob.bin'] } },
    'save_upload',
  );

  const first = await save.execute({ name: 'blob.bin', dest: 'assets/blob.bin' });
  assert.match(first, /saved upload "blob\.bin" to assets\/blob\.bin \(4 bytes\)/);
  const again = await save.execute({ name: 'blob.bin', dest: 'assets/blob.bin' });
  assert.match(again, /already has that content - nothing to write/);
});

// =============================================================================
// E2E (real kernel cage). These exercise the confined `run` tool THROUGH the
// actual cage (Landlock on Linux CI): a benign command runs and returns real
// output, but the same tool cannot read a byte outside the app folder. They
// self-skip cleanly where no cage / toolbox is present (mirroring the symlink
// e2e above), so they add coverage on CI without flaking on a bare dev box.

/**
 * The core folder the e2e cages run the toolbox from. On Windows the cage reads
 * it only through the install-time grant (ensureWinCoreGrant), which a core
 * launch applies at startup - so a checkout no core has started from yet (a
 * fresh clone) would fail every caged command with 0xC0000142. Apply the same
 * idempotent self-heal here (a no-op once granted).
 */
function e2eCoreRoot(): string {
  const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (process.platform === 'win32' && probe(coreRoot).available) {
    const g = ensureWinCoreGrant(coreRoot);
    assert.ok(g?.ok, `the core read grant failed: ${g?.detail}`);
  }
  return coreRoot;
}

/**
 * Build a confined runner over throwaway app/scratch dirs, using the SAME
 * broker-less network wiring as the symlink e2e (broker mode, no port - the
 * filesystem cage is what we assert).
 */
function e2eRunner(t: { after: (fn: () => void) => void }): {
  run: (c: string, a: string[]) => Promise<string>;
  appDir: string;
} | null {
  const coreRoot = e2eCoreRoot();
  if (!probe(coreRoot).available) return null;
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-run-app-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-run-scr-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: appDir,
    scratchDir,
  });
  const run = makeConfinedRunner({
    installDir: coreRoot,
    appDir,
    scratchDir,
    scope: () => scope,
    network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
  });
  return { run, appDir };
}

test('e2e: the confined `run` tool executes a real toolbox command inside the app folder', async (t) => {
  const env = e2eRunner(t);
  if (!env) return t.skip('no kernel cage available on this machine');
  if (
    'error' in
    resolveToolboxCommand(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'wc')
  ) {
    return t.skip('no bundled toolbox (wc) for this machine/arch');
  }
  fs.writeFileSync(path.join(env.appDir, 'poem.txt'), 'alpha\nbeta\nbeta\n');

  const wc = await env.run('wc', ['-l', 'poem.txt']);
  assert.match(wc, /\b3\b/); // three lines
  assert.match(wc, /\[exit 0\]/);

  const grep = await env.run('grep', ['-c', 'beta', 'poem.txt']);
  assert.match(grep, /\b2\b/);
  assert.match(grep, /\[exit 0\]/);
});

// Windows + macOS: a program the toolbox starts by bare name resolves through
// the cage's PATH - the bundled toolbox folder - never through the user's PATH
// (Git's MSYS grep cannot run in the Windows cage; macOS would start
// /usr/bin/grep). Windows tar -c reads the disk through libarchive, which asks
// for the volume's sector size: the cage cannot query the drive root (the
// patched bsdtar falls back). sed -i takes its backup suffix only when
// attached.
test('e2e (Windows, macOS): xargs + grep, tar -c and sed -i run inside the cage', async (t) => {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return t.skip('the Windows + macOS toolbox sets');
  }
  const env = e2eRunner(t);
  if (!env) return t.skip('no kernel cage available on this machine');
  if ('error' in resolveToolboxCommand(e2eCoreRoot(), 'xargs')) {
    return t.skip('no bundled toolbox for this machine/arch');
  }
  fs.mkdirSync(path.join(env.appDir, 'src'));
  fs.writeFileSync(path.join(env.appDir, 'src/a.txt'), 'hello world\n');
  fs.writeFileSync(path.join(env.appDir, 'src/b.txt'), 'hello there\n');
  fs.writeFileSync(path.join(env.appDir, 'list.txt'), 'src/a.txt\nsrc/b.txt\n');

  const xargs = await env.run('xargs', ['-a', 'list.txt', 'grep', '-l', 'there']);
  assert.match(xargs, /\[exit 0\]/, xargs);
  assert.match(xargs, /src\/b\.txt/);
  const which = await env.run('xargs', ['-a', 'list.txt', 'grep', '--version']);
  assert.doesNotMatch(which, /BSD grep|GNU grep|MSYS/, which);

  const create = await env.run('tar', ['-czf', 'out.tgz', 'src']);
  assert.match(create, /\[exit 0\]/, create);
  fs.mkdirSync(path.join(env.appDir, 'x'));
  const extract = await env.run('tar', ['-xzf', 'out.tgz', '-C', 'x']);
  assert.match(extract, /\[exit 0\]/, extract);
  assert.equal(fs.readFileSync(path.join(env.appDir, 'x/src/b.txt'), 'utf8'), 'hello there\n');

  const sed = await env.run('sed', ['-i', 's/hello/bye/', 'src/a.txt']);
  assert.match(sed, /\[exit 0\]/, sed);
  assert.equal(fs.readFileSync(path.join(env.appDir, 'src/a.txt'), 'utf8'), 'bye world\n');
});

test('e2e: the confined `run` tool cannot read a file OUTSIDE the app folder (no leak)', async (t) => {
  const env = e2eRunner(t);
  if (!env) return t.skip('no kernel cage available on this machine');
  if (
    'error' in
    resolveToolboxCommand(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'cat')
  ) {
    return t.skip('no bundled toolbox (cat) for this machine/arch');
  }
  const out = outsideTarget(t); // /tmp/OUTSIDE/secret.txt = "ORIGINAL - ... must stay untouched"

  // Absolute path to the outside file: the cage denies the read; the secret
  // never appears.
  const abs = await env.run('cat', [out.file]);
  assert.doesNotMatch(
    abs,
    /ORIGINAL/,
    'the outside secret must not leak through the confined run tool',
  );
  assert.doesNotMatch(abs, /\[exit 0\]/, 'the read is denied, so it does not exit 0');

  // The same, reached with ".." - blocked all the same.
  const rel = await env.run('cat', ['../../../../../../etc/hostname']);
  assert.doesNotMatch(rel, /\[exit 0\]/, 'a ".." climb out of the app folder is denied too');
});

test('e2e: a confined `run` waits for the cage to be ready, and a Stop during the wait spawns nothing', async (t) => {
  const coreRoot = e2eCoreRoot();
  if (!probe(coreRoot).available) return t.skip('no kernel cage available on this machine');
  if ('error' in resolveToolboxCommand(coreRoot, 'cat')) return t.skip('no bundled toolbox (cat)');
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-ready-app-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-ready-scr-'));
  t.after(() => {
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(appDir, 'a.txt'), 'READY-SEED\n');
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: appDir,
    scratchDir,
  });
  let released = false;
  const run = makeConfinedRunner({
    installDir: coreRoot,
    appDir,
    scratchDir,
    scope: () => scope,
    network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
    ready: () =>
      new Promise<void>((r) =>
        setTimeout(() => {
          released = true;
          r();
        }, 150),
      ),
  });
  const out = await run('cat', ['a.txt']);
  assert.ok(released, 'the run spawned only after the cage was ready');
  assert.match(out, /READY-SEED/);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  assert.match(await run('cat', ['a.txt'], ac.signal), /stopped/);
});

// Windows: the AppContainer cage reads a folder ONLY through an ACE for the
// app's container SID, and that ACE outlives the run - so without a revoke, an
// unshared folder stays readable to `run`. The shell grants a shared folder at
// launch and revokes it once it leaves the scope; both are no-ops when there is
// nothing to do (reconcileWinCageGrants in containment-actions.ts).
test('e2e (Windows): a revoked shared folder is not readable by the confined `run`', async (t) => {
  if (process.platform !== 'win32') return t.skip('the standing ACL grant is Windows-only');
  const coreRoot = e2eCoreRoot();
  if (!probe(coreRoot).available) return t.skip('no AppContainer cage on this machine');
  if ('error' in resolveToolboxCommand(coreRoot, 'cat')) return t.skip('no bundled toolbox (cat)');
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-grant-app-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-grant-scr-'));
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-e2e-grant-shared-'));
  const file = path.join(shared, 'ref.txt');
  fs.writeFileSync(file, 'SHARED-SEED\n');
  const profile = winCageProfileFor(appDir);
  t.after(async () => {
    await winRevokeRead(coreRoot, profile, shared);
    for (const d of [appDir, scratchDir, shared]) fs.rmSync(d, { recursive: true, force: true });
  });
  const runner = (level: 'extended' | 'confined') => {
    const scope = computeScope(
      { level, extraReadPaths: [shared], extraHosts: [], networkAllowAll: false },
      { installDir: coreRoot, appLocationDir: appDir, scratchDir },
    );
    return makeConfinedRunner({
      installDir: coreRoot,
      appDir,
      scratchDir,
      scope: () => scope,
      network: () => ({ proxyEnv: {}, brokerPort: null, brokerPipe: null, brokerUnix: null }),
    });
  };

  // The launch grant: the first one writes the ACL, a repeat is a no-op.
  const g1 = await winGrantRead(coreRoot, profile, shared);
  assert.ok(g1.ok && g1.changed, g1.detail);
  const g2 = await winGrantRead(coreRoot, profile, shared);
  assert.ok(g2.ok && !g2.changed, g2.detail);
  assert.match(await runner('extended')('cat', [file]), /SHARED-SEED/);

  // Back to Confined: the folder is out of the scope, but the ACE is still on
  // it - the hole.
  assert.match(await runner('confined')('cat', [file]), /SHARED-SEED/);
  // The revoke closes it: the same confined run is now denied.
  const r1 = await winRevokeRead(coreRoot, profile, shared);
  assert.ok(r1.ok && r1.changed, r1.detail);
  const denied = await runner('confined')('cat', [file]);
  assert.doesNotMatch(denied, /SHARED-SEED/);
  assert.doesNotMatch(denied, /\[exit 0\]/);
  const r2 = await winRevokeRead(coreRoot, profile, shared);
  assert.ok(r2.ok && !r2.changed, r2.detail);
});

// =============================================================================
// SHARED FOLDERS (Extended, read-only): the one way the file tools reach
// outside the app folder.

/**
 * An app folder + a sibling "shared" project folder + an unrelated outside
 * folder, and the Extended scope that shares the project folder (built by the
 * real policy, computeScope).
 */
function sharedSetup(t: { after: (fn: () => void) => void }) {
  const root = tmpApp(t);
  const shared = tmpApp(t);
  const outside = tmpApp(t);
  fs.mkdirSync(path.join(shared, 'src'));
  fs.writeFileSync(path.join(shared, 'src', 'export.ts'), 'export function exportCsv() {}\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
  const scope = computeScope(
    { level: 'extended', extraReadPaths: [shared], extraHosts: [], networkAllowAll: false },
    { installDir: '/opt/tweakable/core', appLocationDir: root },
  );
  return { root, shared, outside, scope };
}

test('a shared folder is readable by absolute path: list_files, read_file and search', async (t) => {
  const { root, shared, scope } = sharedSetup(t);
  const specs = agentToolSpecs({ appDir: root, scope });
  const tool = (n: string) => specs.find((s) => s.name === n)!;

  assert.match(await tool('list_files').execute({ path: shared }), /src\//);
  const file = path.join(shared, 'src', 'export.ts');
  assert.equal(await tool('read_file').execute({ path: file }), 'export function exportCsv() {}\n');
  // search reports a shared file by its ABSOLUTE path (how read_file takes it
  // back).
  const found = await tool('search').execute({ pattern: 'exportCsv', path: shared });
  assert.ok(found.includes(`${file}:1:`), found);
  // App files are still reported by their relative path.
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  assert.equal(await tool('read_file').execute({ path: 'a.txt' }), 'x');
});

test('a shared folder is READ-ONLY: write_file, edit_file and delete_file refuse it', async (t) => {
  const { root, shared, scope } = sharedSetup(t);
  const specs = agentToolSpecs({ appDir: root, scope });
  const tool = (n: string) => specs.find((s) => s.name === n)!;
  const file = path.join(shared, 'src', 'export.ts');

  await assert.rejects(tool('write_file').execute({ path: file, content: 'x' }), /READ-ONLY/);
  await assert.rejects(
    tool('write_file').execute({ path: path.join(shared, 'new.txt'), content: 'x' }),
    /READ-ONLY/,
  );
  await assert.rejects(
    tool('edit_file').execute({ path: file, old_string: 'exportCsv', new_string: 'y' }),
    /READ-ONLY/,
  );
  await assert.rejects(tool('delete_file').execute({ path: file }), /READ-ONLY/);
  // Nothing changed on disk.
  assert.equal(fs.readFileSync(file, 'utf8'), 'export function exportCsv() {}\n');
  assert.equal(fs.existsSync(path.join(shared, 'new.txt')), false);
});

test('sharing a folder opens nothing else: an outside path and a ".." climb are still refused', async (t) => {
  const { root, shared, outside, scope } = sharedSetup(t);
  const gate = makeScopeGate({ appRoot: root, scope });
  assert.throws(
    () => gate.resolveRead(path.join(outside, 'secret.txt')),
    /outside the app folder and the folders the user shared/,
  );
  // Only an ABSOLUTE path reaches a shared folder; a relative climb is still
  // bound to the app root.
  const rel = path.relative(root, path.join(shared, 'src', 'export.ts'));
  assert.throws(() => gate.resolveRead(rel), /outside the app folder/);
});

test('without Extended, a stored shared folder is NOT reachable (Confined ignores it)', (t) => {
  const { root, shared } = sharedSetup(t);
  const scope = computeScope(
    { level: 'confined', extraReadPaths: [shared], extraHosts: [], networkAllowAll: false },
    { installDir: '/opt/tweakable/core', appLocationDir: root },
  );
  const gate = makeScopeGate({ appRoot: root, scope });
  assert.throws(
    () => gate.resolveRead(path.join(shared, 'src', 'export.ts')),
    /outside the app folder/,
  );
});

test('a directory link inside a shared folder cannot lead the file tools out of it', (t) => {
  const { root, shared, outside, scope } = sharedSetup(t);
  // 'junction' = no privilege needed on Windows (a plain directory symlink on
  // POSIX).
  fs.symlinkSync(outside, path.join(shared, 'escape'), 'junction');
  const gate = makeScopeGate({ appRoot: root, scope });
  assert.throws(() => gate.resolveRead(path.join(shared, 'escape', 'secret.txt')), /outside/);
  // The search walk over the shared folder skips the link too.
  const res = searchFiles(gate, { pattern: 'nope', path: shared });
  assert.doesNotMatch(res, /secret\.txt/);
});

test('the read tools mention shared folders only when one is shared', (t) => {
  const { root, scope } = sharedSetup(t);
  const desc = (sc: Parameters<typeof agentToolSpecs>[0]['scope']) =>
    agentToolSpecs({ appDir: root, scope: sc })
      .filter((x) => ['list_files', 'read_file', 'search'].includes(x.name))
      .map((x) => x.description);
  for (const d of desc(scope)) assert.match(d, /read-only folders the user shared/);
  const confined = computeScope('confined', {
    installDir: '/opt/tweakable/core',
    appLocationDir: root,
  });
  for (const d of desc(confined)) assert.doesNotMatch(d, /shared/);
});

// ---- result size caps (an uncapped `.*` search can flood a free AI plan's
//      per-minute input budget)

test('search refuses a pattern that matches every line, and says what to use instead', (t) => {
  const root = tmpApp(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
  const gate = makeScopeGate({ appRoot: root });
  for (const pattern of ['.*', '^', 'x*', '(?:)', '.*?']) {
    assert.throws(
      () => searchFiles(gate, { pattern }),
      /matches every line.*read_file.*list_files/s,
      pattern,
    );
  }
  // Patterns that match empty text but NOT every line still work (blank lines),
  // as do real ones.
  assert.match(searchFiles(gate, { pattern: '^two$' }), /a\.txt:2: two/);
  fs.writeFileSync(path.join(root, 'b.txt'), 'x\n\ny\n');
  assert.match(searchFiles(gate, { pattern: '^\\s*$', path: 'b.txt' }), /b\.txt:2: $/m);
});

test('search caps the whole output size, not only the match count', (t) => {
  const root = tmpApp(t);
  // 8 files x 30 long matching lines: far under 200 matches' worth of count,
  // far over 16 KB of text.
  for (let f = 0; f < 8; f++) {
    fs.writeFileSync(
      path.join(root, `f${f}.txt`),
      Array.from({ length: 30 }, () => 'X' + 'y'.repeat(300)).join('\n'),
    );
  }
  const out = searchFiles(makeScopeGate({ appRoot: root }), { pattern: 'X' });
  const shown = (out.match(/^f\d\.txt:/gm) || []).length;
  assert.ok(shown > 10 && shown < 200, `shown ${shown}`);
  assert.ok(out.length < 16 * 1024 + 500, `output ${out.length} chars`);
  assert.match(out, new RegExp(`^${shown} matches in `));
  assert.match(out, new RegExp(`more matches not shown \\(showing the first ${shown}\\)`));
});

test('capToolResult keeps the start (or the end of a log) and says it cut', () => {
  assert.equal(capToolResult('short', 'head', 10), 'short');
  const text = 'A'.repeat(50) + 'B'.repeat(50);
  const head = capToolResult(text, 'head', 60);
  assert.ok(
    head.startsWith('A'.repeat(50) + 'B'.repeat(10) + '\n[... 40 more characters were cut'),
  );
  assert.match(head, /Ask for less/);
  const tail = capToolResult(text, 'tail', 60);
  assert.ok(tail.startsWith('[... the first 40 characters were cut'));
  assert.ok(tail.endsWith('A'.repeat(10) + 'B'.repeat(50)));
  // Never half an emoji (a surrogate pair) at the cut.
  const emoji = 'a'.repeat(9) + '😀' + 'b'.repeat(20);
  assert.ok(capToolResult(emoji, 'head', 10).startsWith('a'.repeat(9) + '\n'));
  assert.ok(capToolResult(emoji, 'tail', 21).startsWith('[... the first 11 characters'));
});

test('every tool result goes through the cap (a huge app log keeps its newest lines)', async (t) => {
  const root = tmpApp(t);
  const log = Array.from({ length: 400 }, (_, i) => `line ${i} ` + 'z'.repeat(1990)).join('\n');
  const specs = agentToolSpecs({ appDir: root, readAppLog: () => log });
  const readLog = specs.find((s) => s.name === 'read_app_log')!;
  const out = await readLog.execute({});
  assert.ok(out.length <= TOOL_RESULT_MAX_CHARS + 200, `log result ${out.length} chars`);
  assert.ok(out.startsWith('[... the first '));
  assert.ok(out.endsWith('line 399 ' + 'z'.repeat(1990)), 'the newest line survives');
  // A result under the cap is untouched.
  fs.writeFileSync(path.join(root, 'small.txt'), 'hello');
  const read = specs.find((s) => s.name === 'read_file')!;
  assert.equal(await read.execute({ path: 'small.txt' }), 'hello');
});
