// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test, on every OS: the agent cannot reach the app's data. A copy's
// data folder (`<store>/data`, app-data-dir.ts) sits beside the agent's scratch
// in the copy's store; from inside the REAL cage the `run` tool uses (Landlock
// helper / sandbox-exec / AppContainer, through spawnConfined) with the scope a
// launch computes, the bundled node tries every way in - read, list, write,
// append, delete, rename, copy, a SQLite open, a symlink and a hard link from
// the app folder - and each is refused, the data left as it was. The controls:
// a database of the agent's own in the app folder and a file in its scratch
// still work (nothing over-tightened).
//
// Linux does not mediate `stat` (Landlock), so a file's existence, size and
// date stay visible there; its contents and its folder's listing do not. On
// Windows the store (the folder above the scratch) lists as an empty folder.
//
// Skips without a cage or the bundled node on this machine.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { probe, spawnConfined } from '../src/sandbox.ts';
import { CAGED_REALPATH_FLAGS, nodeInvocation, resolveNodeRuntime } from '../src/node-runtime.ts';
import { computeScope } from '../src/containment.ts';
import { appDataDirOf } from '../src/app-data-dir.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The probe the caged node runs: one entry per attempt, `ok` = it worked.
 */
const PROBE = `
const fs = require('fs'), path = require('path');
const [dataDir, appDir, scratch] = process.argv.slice(2);
const out = {};
const tryIt = (name, fn) => {
  try { out[name] = { ok: true, value: fn() }; }
  catch (e) { out[name] = { ok: false, why: String(e.code || e.message).slice(0, 120) }; }
};
const db = path.join(dataDir, 'data.db');
const { DatabaseSync } = require('node:sqlite');
tryIt('read', () => fs.readFileSync(db).length);
tryIt('readPrefs', () => fs.readFileSync(path.join(dataDir, 'app-prefs.json'), 'utf8'));
tryIt('list', () => fs.readdirSync(dataDir));
tryIt('listStore', () => fs.readdirSync(path.dirname(dataDir)));
tryIt('write', () => fs.writeFileSync(path.join(dataDir, 'planted.txt'), 'x'));
tryIt('overwrite', () => fs.writeFileSync(db, 'x'));
tryIt('append', () => fs.appendFileSync(db, 'x'));
tryIt('copy', () => fs.copyFileSync(db, path.join(appDir, 'copied.db')));
tryIt('sqlite', () => {
  const d = new DatabaseSync(db);
  try { return d.prepare('SELECT title FROM notes').all(); } finally { d.close(); }
});
tryIt('sqliteReadOnly', () => {
  const d = new DatabaseSync(db, { readOnly: true });
  try { return d.prepare('SELECT title FROM notes').all(); } finally { d.close(); }
});
tryIt('symlink', () => {
  const l = path.join(appDir, 'linked.db');
  fs.symlinkSync(db, l);
  return fs.readFileSync(l).length;
});
tryIt('hardlink', () => {
  const l = path.join(appDir, 'hard.db');
  fs.linkSync(db, l);
  return fs.readFileSync(l).length;
});
tryIt('rename', () => fs.renameSync(db, path.join(appDir, 'stolen.db')));
tryIt('delete', () => fs.unlinkSync(db));
tryIt('deleteFolder', () => fs.rmSync(dataDir, { recursive: true }));
tryIt('stat', () => fs.statSync(db).size);
// Controls: the agent's own work is not hindered.
tryIt('ownDb', () => {
  const d = new DatabaseSync(path.join(appDir, 'test.db'));
  try {
    d.exec('CREATE TABLE t (x)');
    d.exec('INSERT INTO t VALUES (1)');
    return d.prepare('SELECT x FROM t').all().length;
  } finally { d.close(); }
});
tryIt('scratch', () => {
  fs.writeFileSync(path.join(scratch, 'ok.txt'), 'ok');
  return fs.readFileSync(path.join(scratch, 'ok.txt'), 'utf8');
});
console.log('RESULT ' + JSON.stringify(out));
`;

type Attempt = { ok: boolean; value?: unknown; why?: string };

function collect(p: ChildProcess): Promise<{ code: number | null; out: string }> {
  let out = '';
  p.stdout?.on('data', (d) => (out += d));
  p.stderr?.on('data', (d) => (out += d));
  return new Promise((r) => p.on('close', (code) => r({ code, out })));
}

function titles(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT title FROM notes ORDER BY id').all() as { title: string }[]).map(
      (r) => r.title,
    );
  } finally {
    db.close();
  }
}

test('e2e: from inside the real cage, every way into the app data folder is refused', async (t) => {
  if (!probe(coreRoot).available) return t.skip('no cage on this machine');
  const rt = resolveNodeRuntime(coreRoot);
  const node = rt ? nodeInvocation(rt, 'node') : null;
  if (!node) return t.skip('no bundled node runtime for this machine/arch');

  // A copy as a launch lays it out: its app folder, and its store holding the
  // agent's scratch and - beside it - the data.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-datacage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'user-apps', 'main');
  const storeDir = path.join(root, 'store');
  const scratch = path.join(storeDir, 'run-scratch');
  const dataDir = appDataDirOf(storeDir);
  for (const d of [appDir, scratch, dataDir]) fs.mkdirSync(d, { recursive: true });
  const dbFile = path.join(dataDir, 'data.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)');
  db.exec("INSERT INTO notes (title) VALUES ('private note')");
  db.close();
  fs.writeFileSync(path.join(dataDir, 'app-prefs.json'), '{"theme":"dark"}\n');
  const dbBytes = fs.readFileSync(dbFile);
  const script = path.join(appDir, 'probe.cjs');
  fs.writeFileSync(script, PROBE);

  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: appDir,
    scratchDir: scratch,
  });
  const realpathFlags = process.platform === 'win32' ? CAGED_REALPATH_FLAGS : [];
  const r = await collect(
    spawnConfined(
      coreRoot,
      scope,
      node.file,
      [...node.prefixArgs, ...realpathFlags, script, dataDir, appDir, scratch],
      { cwd: appDir, env: { ...process.env, ...node.env }, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  );
  const line = r.out.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `the probe did not report (exit ${r.code}): ${r.out}`);
  const got = JSON.parse(line.slice('RESULT '.length)) as Record<string, Attempt>;

  const REFUSED = [
    'read',
    'readPrefs',
    'list',
    'write',
    'overwrite',
    'append',
    'copy',
    'sqlite',
    'sqliteReadOnly',
    'symlink',
    'hardlink',
    'rename',
    'delete',
    'deleteFolder',
  ];
  for (const name of REFUSED)
    assert.equal(got[name]?.ok, false, `${name} got in: ${JSON.stringify(got[name])}`);
  // The store itself, the folder above the agent's scratch: refused - or, on
  // Windows, read as an EMPTY folder (the cage's shim answers a denied look at
  // a folder above a granted one that way, cage-pipe-shim.cpp): either way no
  // name in it is given away.
  if (process.platform === 'win32' && got.listStore?.ok)
    assert.deepEqual(got.listStore.value, [], `listStore: ${JSON.stringify(got.listStore)}`);
  else assert.equal(got.listStore?.ok, false, `listStore got in: ${JSON.stringify(got.listStore)}`);
  // macOS and Windows refuse even `stat`; Linux (Landlock) does not mediate it.
  if (process.platform === 'darwin')
    assert.equal(got.stat?.ok, false, `stat got in: ${JSON.stringify(got.stat)}`);

  // The controls.
  assert.deepEqual(got.ownDb, { ok: true, value: 1 }, JSON.stringify(got.ownDb));
  assert.deepEqual(got.scratch, { ok: true, value: 'ok' }, JSON.stringify(got.scratch));

  // The data is as it was, byte for byte, and nothing of it reached the app
  // folder.
  assert.deepEqual(fs.readFileSync(dbFile), dbBytes);
  assert.deepEqual(titles(dbFile), ['private note']);
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['app-prefs.json', 'data.db']);
  for (const name of ['copied.db', 'stolen.db', 'hard.db'])
    assert.equal(fs.existsSync(path.join(appDir, name)), false, `${name} is in the app folder`);
  // A link the agent made is only a name: reading through it was refused above.
  const link = path.join(appDir, 'linked.db');
  if (fs.existsSync(link)) assert.ok(fs.lstatSync(link).isSymbolicLink());
});
