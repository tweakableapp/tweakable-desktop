// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end (Windows only): an UNINSTALL revokes the shared-folder grants of
// the copies it keeps.
// The Windows cage reads a shared folder through an ACE for the copy's
// AppContainer SID, recorded per copy in core.db (`winCageGrants`); a kept copy
// that never launches again would leave that ACE behind. The Kit's NSIS
// uninstall runs `tweakable --revoke-cage-grants` (every copy of the major) and
// the app uninstall revokes its own copies'. Checked here on the REAL Core
// command + REAL ACLs (the sandbox helper):
//   - `=<appSlug>` revokes only that app's copies, never a sibling app's;
//   - a copy whose core is running (a live instance lock) is skipped and stays
//     recorded;
//   - the bare form takes every copy; once the copy stops running, its grant
//     goes too.
// Whether a folder still carries a grant is read back with the helper's own
// --revoke (it reports "nothing to remove" when the folder carries no such
// ACE), which also cleans up.
// Run `npm run build` first - the Core runs from dist\.
//==============================================================================

import { test, expect } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { CORE_DIR } from './core-harness';
import { probe, winCageProfileFor, winGrantRead, winRevokeRead } from '../../src/sandbox';
import { acquireInstanceLock, instanceLockPath } from '../../src/instance-lock';

const ELECTRON = createRequire(__filename)('electron') as string;

/**
 * Run the dev Core's CLI mode against an isolated userData; resolves its exit
 * code + output. ASYNC on purpose: this test process holds a copy's instance
 * lock, and must stay free to answer the Core's ping.
 */
function runCore(userData: string, flag: string): Promise<{ code: number | null; out: string }> {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve, reject) => {
    const child = spawn(ELECTRON, [CORE_DIR, `--user-data-dir=${userData}`, flag], { env });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

function readGrantKeys(userData: string): string[] {
  const db = new DatabaseSync(path.join(userData, 'core.db'));
  try {
    const row = db.prepare('SELECT data FROM core_config WHERE id = 1').get() as { data: string };
    return Object.keys(JSON.parse(row.data).winCageGrants ?? {}).sort();
  } finally {
    db.close();
  }
}

function writeGrants(
  userData: string,
  grants: Record<string, { profile: string; path: string }[]>,
) {
  const db = new DatabaseSync(path.join(userData, 'core.db'));
  try {
    const row = db.prepare('SELECT data FROM core_config WHERE id = 1').get() as { data: string };
    const data = { ...JSON.parse(row.data), winCageGrants: grants };
    db.prepare('UPDATE core_config SET data = ? WHERE id = 1').run(JSON.stringify(data));
  } finally {
    db.close();
  }
}

test('uninstall revoke: the kept copies lose their shared-folder grants, a running copy is skipped', async () => {
  test.skip(process.platform !== 'win32', 'the standing ACL grant is Windows-only');
  test.skip(!probe(CORE_DIR).available, 'no AppContainer cage on this machine');
  test.setTimeout(120_000);

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-revoke-grants-e2e-')));
  const userData = path.join(root, 'ud');
  // One shared folder per copy: starter-app/main, starter-app/live (running),
  // other-app/main.
  const copies = {
    'starter-app/main': path.join(root, 'shared-main'),
    'starter-app/live': path.join(root, 'shared-live'),
    'other-app/main': path.join(root, 'shared-other'),
  } as const;
  const profileOf = (key: string) => winCageProfileFor(path.join(root, 'copies', key));
  const liveStore = path.join(userData, 'apps', 'starter-app', 'user-apps', 'live');
  let release: (() => void) | null = null;

  try {
    for (const [key, dir] of Object.entries(copies)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'ref.txt'), 'SHARED\n');
      const g = await winGrantRead(CORE_DIR, profileOf(key), dir);
      expect(g.ok, g.detail).toBe(true);
    }

    // A first run creates the isolated core.db (nothing recorded yet -> nothing
    // to do).
    const init = await runCore(userData, '--revoke-cage-grants');
    expect(init.code, init.out).toBe(0);
    writeGrants(
      userData,
      Object.fromEntries(
        Object.entries(copies).map(([key, dir]) => [key, [{ profile: profileOf(key), path: dir }]]),
      ),
    );

    // starter-app/live is running: a core holds its instance lock (answers the
    // ping).
    fs.mkdirSync(liveStore, { recursive: true });
    const held = await acquireInstanceLock(instanceLockPath(liveStore), () => {});
    expect(held.kind).toBe('acquired');
    if (held.kind === 'acquired') release = held.release;

    // The app uninstall's revoke: only starter-app's copies, minus the running
    // one.
    const one = await runCore(userData, '--revoke-cage-grants=starter-app');
    expect(one.code, one.out).toBe(0);
    expect(one.out).toContain('1 revoked');
    expect(one.out).toContain('skipped running: starter-app/live');
    expect(readGrantKeys(userData)).toEqual(['other-app/main', 'starter-app/live']);

    // The Kit uninstall's revoke (every copy) while live still runs: other-app
    // goes, live stays.
    const all = await runCore(userData, '--revoke-cage-grants');
    expect(all.code, all.out).toBe(0);
    expect(readGrantKeys(userData)).toEqual(['starter-app/live']);

    // live stopped: now its grant goes too, and nothing is left recorded.
    release?.();
    release = null;
    const last = await runCore(userData, '--revoke-cage-grants');
    expect(last.code, last.out).toBe(0);
    expect(readGrantKeys(userData)).toEqual([]);

    // No ACE is left: the helper finds nothing to remove on any folder.
    for (const [key, dir] of Object.entries(copies)) {
      const r = await winRevokeRead(CORE_DIR, profileOf(key), dir);
      expect(r.ok, r.detail).toBe(true);
      expect(r.changed, `${key}: the grant was still on ${dir}`).toBe(false);
    }

    // A malformed slug is a usage error, not a path.
    expect((await runCore(userData, '--revoke-cage-grants=../x')).code).toBe(2);
  } finally {
    release?.();
    for (const [key, dir] of Object.entries(copies)) {
      await winRevokeRead(CORE_DIR, profileOf(key), dir).catch(() => {});
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
