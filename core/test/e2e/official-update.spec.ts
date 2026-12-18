// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: "Update and keep my changes" (app-update.ts
// updateCopyKeepingChanges, official-update.ts). An installed official app
// whose copy holds a change of its own receives new versions.
//   1. No conflict: each time the new version and the change are combined
//      into a pending change, and the Apply makes it ONE History milestone
//      "Update to version X (your changes kept)" naming the official version
//      it brought - update 1 installed while the app is CLOSED (combined at
//      the next launch), update 2 while it RUNS (combined live, merged from
//      update 1 as shipped, not from the combined tree).
//   2. A conflict (both changed the same line): the assistant shows the
//      decision banner; "Choose file by file" -> "Keep mine" -> Update (real
//      clicks) leaves the combination for review, applied as the update. The
//      next version conflicts again, live: "Let the assistant combine them"
//      (the bridge call it makes - no AI here) lays the file out with its
//      conflict markers and returns the brief; a Discard drops the update.
//      The version after it changes only the conflicted line: "Keep mine"
//      leaves the code as it is, so the update is recorded and applied at
//      once (no empty review) and the banner says "Update done".
//   Along the way: the line at the top of Settings > Changes history (the
//   official version + the user's own changes) and the official version the
//   core pushes to the app, never the version the user's change bumped to.
//   3. The update dialog itself (the core's choice window, not headless):
//      Update is the colored default; Replace asks again with a warning,
//      Back returns to the question, and Update records the update that keeps
//      the changes.
//   4. An app RECEIVED from its maker (a person's Export, unsigned, with its
//      stable id): a newer export of it keeps the receiver's change too - the
//      merge's base is the version first received (no official commit yet).
//      Each update saves the data first (update-data-save.ts): one Export-
//      with-data file per app, replaced by the next update's - on the Apply of
//      a combined update, and on a plain Replace (applied live, then at the
//      next launch).
//
// The payloads are REAL signed app files (build-app.mjs + sign-app.mjs, the
// dev kit signing key - the specs skip without it), installed through the
// headless receiver; `--replace --keep-changes` stands for the "Update and
// keep my changes" button. Scenario 4's payloads are real Export files
// (install-app.ts buildExportedAppPayload), `--personal-confirmed` standing
// for the OK to the "not reviewed by Tweakable" warning.
//==============================================================================

import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import git from 'isomorphic-git';
import {
  stageAppCopy,
  coreLaunchEnv,
  collectOutput,
  assistantPage,
  closeCore,
  devKitSigningKey,
  keepDownloadsInHome,
  killStrays,
  CORE_DIR,
  KIT_ROOT,
  FLAGS,
} from './core-harness';
import { tweakableKitUserAppsRoot } from '../../src/app-location';
import { listHistory, OFFICIAL_COMMIT_TRAILER, snapshotWorkingTree } from '../../src/agent-git';
import { readOfficialConflicts, readOfficialReview } from '../../src/official-update';
import { readUpdatePending } from '../../src/app-update';
import { appPayloadExtension, buildExportedAppPayload, peekPayload } from '../../src/install-app';
import { readUpdateDataSave } from '../../src/update-data-save';
import type {
  HistoryVersion,
  OfficialUpdateBrief,
  OfficialUpdateState,
  ShellBridge,
} from '../../src/shell-bridge';

const electronBinary = createRequire(__filename)('electron') as string;
const KIT_SLUG = (
  JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'tweakable.json'), 'utf8')) as { slug: string }
).slug;
const CORE_MAJOR = Number(
  (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { version: string }
  ).version.split('.')[0],
);
const SLUG = 'keep-changes-e2e';
/**
 * The stable id of scenario 4's exported app (its maker's copy), hence its
 * slug on the receiver's machine.
 */
const PERSONAL_ID = 'keepchanges4e2e';
const OS_TOKEN =
  process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';

/**
 * The bridge calls these specs make in the assistant page.
 */
type Shell = {
  restartApp: () => Promise<{ ok: boolean }>;
  discardChanges: () => Promise<{ ok: boolean }>;
  getOfficialUpdate: () => Promise<OfficialUpdateState | null>;
  assistOfficialUpdate: () => Promise<{ ok: boolean; brief?: OfficialUpdateBrief }>;
  getPendingChanges: ShellBridge['getPendingChanges'];
};

/**
 * Plain node for the packaging tools (never Electron-as-node).
 */
function runTool(args: string[]): string {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, args, { cwd: CORE_DIR, env, encoding: 'utf8' });
  const log = `${r.stdout}\n${r.stderr}`;
  expect(r.status, log).toBe(0);
  return log;
}

/**
 * A throwaway machine for one scenario: building + installing official
 * versions of the test app, launching its copy, applying, reading History.
 * `slug` = the app as installed (a received Export: `local-<its id>`).
 */
function scenario(home: string, slug: string = SLUG) {
  const ud = path.join(home, 'ud');
  const staged = stageAppCopy(home, { debug: true });
  const env = coreLaunchEnv(home, staged, { env: { TWEAKABLE_ACCEPT_LICENSE: '1' } });
  delete env.KIT_APP_DIR;
  env.XDG_DATA_HOME = path.join(home, 'data');
  env.LOCALAPPDATA = path.join(home, 'data');
  const main = path.join(
    tweakableKitUserAppsRoot(KIT_SLUG, slug, CORE_MAJOR, process.platform, env, home),
    'main',
  );
  const repo = {
    dir: main,
    gitdir: path.join(ud, 'apps', slug, 'user-apps', 'main', 'history.git'),
  };
  const store = path.dirname(repo.gitdir);
  const base = (
    JSON.parse(fs.readFileSync(path.join(staged, 'tweakable.json'), 'utf8')) as {
      version: string;
    }
  ).version.split('.');
  const version = (n: number) => `${base[0]}.${base[1]}.${Number(base[2]) + n}`;
  const read = (rel: string) => fs.readFileSync(path.join(main, rel), 'utf8');
  const s = {
    ud,
    env,
    main,
    repo,
    store,
    version,
    read,
    core: null as ElectronApplication | null,
    out: null as ReturnType<typeof collectOutput> | null,

    // The source of version n: the staged starter under SLUG, its AGENTS.md
    // ending with `tail`, and OFFICIAL.txt holding `official`.
    source(n: number, tail: string, official: string): string {
      const src = path.join(home, `src-${n}`);
      fs.cpSync(staged, src, { recursive: true });
      for (const f of ['tweakable.json', 'package.json']) {
        const m = JSON.parse(fs.readFileSync(path.join(src, f), 'utf8')) as Record<string, unknown>;
        const next = f === 'tweakable.json' ? { ...m, slug: SLUG, name: 'Keep changes test' } : m;
        fs.writeFileSync(
          path.join(src, f),
          JSON.stringify({ ...next, version: version(n) }, null, 2) + '\n',
        );
      }
      const agents = fs.readFileSync(path.join(staged, 'AGENTS.md'), 'utf8');
      fs.writeFileSync(path.join(src, 'AGENTS.md'), `${agents}${tail}`);
      fs.writeFileSync(path.join(src, 'OFFICIAL.txt'), official);
      return src;
    },
    // One official version n (source()), built + signed.
    build(n: number, tail: string, official: string): string {
      const src = s.source(n, tail, official);
      const out = path.join(home, `out-${n}`);
      runTool(['tools/kit-packaging/build-app.mjs', '--os', OS_TOKEN, '--app', src, '--out', out]);
      const file = fs.readdirSync(out).find((x) => /\.tweakable-[^.]+$/.test(x));
      expect(file, fs.readdirSync(out).join(', ')).toBeTruthy();
      runTool(['tools/kit-packaging/sign-app.mjs', '--file', path.join(out, file!)]);
      return path.join(out, file!);
    },
    // Version n (source()) as its maker EXPORTS it: unsigned, the stable id.
    exported(n: number, tail: string, official: string): string {
      const outPath = path.join(home, `export-${n}${appPayloadExtension(KIT_SLUG)}`);
      buildExportedAppPayload({
        sourceAppDir: s.source(n, tail, official),
        licenseSrcPath: null,
        includeData: false,
        descriptor: {
          slug: SLUG,
          version: version(n),
          targetKitSlug: KIT_SLUG,
          coreMajor: CORE_MAJOR,
          os: OS_TOKEN,
          arch: process.arch,
          personalId: PERSONAL_ID,
        },
        outPath,
      });
      return outPath;
    },
    install(file: string, extra: string[] = []): void {
      const r = spawnSync(
        electronBinary,
        [
          CORE_DIR,
          ...FLAGS,
          `--user-data-dir=${ud}`,
          '--install-app',
          file,
          '--headless',
          ...extra,
        ],
        { env, encoding: 'utf8', timeout: 180_000 },
      );
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    },
    async launch(): Promise<void> {
      s.core = await electron.launch({
        args: [CORE_DIR, ...FLAGS, `--user-data-dir=${ud}`, `--app-dir=${main}`],
        env,
        timeout: 60_000,
      });
      await keepDownloadsInHome(s.core, home);
      s.out = collectOutput(s.core);
      expect(await s.out.sawMarker('[app] window shown', 180_000), s.out.dump()).toBe(true);
    },
    async close(): Promise<void> {
      if (s.core) await closeCore(s.core);
      s.core = null;
      killStrays(ud);
    },
    async saw(marker: string, ms = 120_000): Promise<void> {
      expect(await s.out!.sawMarker(marker, ms), s.out!.dump()).toBe(true);
    },
    async call<K extends keyof Shell>(name: K): Promise<Awaited<ReturnType<Shell[K]>>> {
      const a = await assistantPage(s.core!);
      return a.evaluate(
        (n) => (window as unknown as { shell: Record<string, () => Promise<unknown>> }).shell[n](),
        name,
      ) as Promise<Awaited<ReturnType<Shell[K]>>>;
    },
    // An Apply; `level` = the review's version choice (patch when omitted).
    async apply(level?: 'patch' | 'minor' | 'major'): Promise<void> {
      const a = await assistantPage(s.core!);
      const res = await a.evaluate(
        (l) =>
          (
            window as unknown as {
              shell: { restartApp: (h?: string, l?: string) => Promise<{ ok: boolean }> };
            }
          ).shell.restartApp(undefined, l),
        level,
      );
      expect(res.ok, JSON.stringify(res)).toBe(true);
    },
    // The copy's own number (copy-version.ts): tweakable.json + package.json.
    copyVersion(): string {
      const v = (JSON.parse(read('tweakable.json')) as { version: string }).version;
      const pkg = (JSON.parse(read('package.json')) as { version: string }).version;
      expect(pkg, 'package.json carries the same number').toBe(v);
      return v;
    },
    // The user's own change, applied like an Assistant change.
    async change(rel: string, text: string): Promise<void> {
      fs.writeFileSync(path.join(main, rel), text);
      await snapshotWorkingTree(repo, 'Edit');
      await s.apply();
    },
    // The line at the top of Settings > Changes history.
    async official(): Promise<{ version: string; changes: number } | null> {
      const a = await assistantPage(s.core!);
      const res = await a.evaluate(() =>
        (
          window as unknown as {
            shell: {
              getHistory: (
                o: number,
                l: number,
              ) => Promise<{ official: { version: string; changes: number } | null }>;
            };
          }
        ).shell.getHistory(0, 50),
      );
      return res.official;
    },
    // Settings > Changes history's pinned rows: "Official version X" and the
    // base ("First installed version").
    async pinnedRows(): Promise<{
      officialRow: HistoryVersion | null;
      base: HistoryVersion | null;
    }> {
      const a = await assistantPage(s.core!);
      return a.evaluate(() =>
        (
          window as unknown as {
            shell: {
              getHistory: (
                o: number,
                l: number,
              ) => Promise<{ officialRow: HistoryVersion | null; base: HistoryVersion | null }>;
            };
          }
        ).shell.getHistory(0, 50),
      );
    },
    // A History restore, as the shell's "Restore this version" makes it.
    async restore(oid: string, title: string): Promise<void> {
      const a = await assistantPage(s.core!);
      const res = await a.evaluate(
        ([o, t]) =>
          (
            window as unknown as {
              shell: { restoreVersion: (o: string, t: string) => Promise<{ ok: boolean }> };
            }
          ).shell.restoreVersion(o, t),
        [oid, title] as const,
      );
      expect(res.ok, JSON.stringify(res)).toBe(true);
    },
    async newestMilestone(): Promise<{ title: string; message: string }> {
      const page = await listHistory(repo);
      const top = page.entries[0];
      const { commit } = await git.readCommit({ ...repo, fs, oid: top.oid });
      return { title: top.title, message: commit.message };
    },
  };
  return s;
}

test('Update and keep my changes: combined, reviewed, applied - at launch, then live', async () => {
  test.skip(!devKitSigningKey(), 'the dev kit signing key is not on this machine');
  test.setTimeout(600_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-keep-changes-'));
  const s = scenario(home);
  try {
    // ---- Version 1 installed, launched once (its first baseline), then the
    //      user's own change applied: a line at the top of AGENTS.md.
    s.install(s.build(0, 'official tail 0\n', 'official 0\n'));
    await s.launch();
    await s.saw(`[official-update] the app is based on the official version ${s.version(0)}`);
    expect(await s.official()).toEqual({ version: s.version(0), changes: 0 });
    expect(s.copyVersion(), "a fresh copy's own numbering").toBe('1.0.0');
    // The user asked for a version in the change - the very number the next
    // official version carries: the Apply keeps it as is.
    const manifest = JSON.parse(s.read('tweakable.json')) as Record<string, unknown>;
    fs.writeFileSync(
      path.join(s.main, 'tweakable.json'),
      JSON.stringify({ ...manifest, version: s.version(1) }, null, 2) + '\n',
    );
    await s.change('AGENTS.md', `MY OWN LINE\n${s.read('AGENTS.md')}`);
    // Still based on version 1, whatever version the change wrote.
    expect(await s.official()).toEqual({ version: s.version(0), changes: 1 });
    expect(s.copyVersion(), 'kept as asked').toBe(s.version(1));
    await s.close();

    // ---- Version 2 while the app is closed: "Update and keep my changes".
    s.install(s.build(1, 'official tail 1\n', 'official 1\n'), ['--replace', '--keep-changes']);
    await s.launch();
    await s.saw(`version ${s.version(1)} combined with this copy's changes`, 60_000);
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n'), 'the change is kept').toBe(true);
    expect(s.read('AGENTS.md').endsWith('official tail 1\n'), 'the update is in').toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe('official 1\n');
    expect(readOfficialReview(s.store)?.version).toBe(s.version(1));
    expect((await s.call('getPendingChanges')).update, 'the review card names it').toEqual({
      version: s.version(1),
    });
    // The update leaves the copy's number alone; the Apply raises it - even
    // though it then equals the next official number (they are unrelated).
    expect(s.copyVersion()).toBe(s.version(1));
    expect((await s.call('getPendingChanges')).version).toMatchObject({
      current: s.version(1),
      setByChange: null,
      patch: s.version(2),
    });
    await s.apply();
    expect(s.copyVersion()).toBe(s.version(2));
    let top = await s.newestMilestone();
    expect(top.title).toBe(`Update to version ${s.version(1)} (your changes kept)`);
    expect(top.message).toContain(`${OFFICIAL_COMMIT_TRAILER}: `);
    expect(readOfficialReview(s.store), 'the record is used up').toBeNull();
    expect(await s.official()).toEqual({ version: s.version(1), changes: 1 });
    await s.saw(`[official-update] the app is based on the official version ${s.version(1)}`);

    // ---- Version 3 while the app RUNS: combined live, from version 2 as
    //      shipped (the user's line is not seen as a change of the update).
    s.install(s.build(2, 'official tail 1\n', 'official 2\n'), ['--replace', '--keep-changes']);
    await s.saw(`version ${s.version(2)} combined with this copy's changes`);
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n')).toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe('official 2\n');
    expect(s.copyVersion(), 'the copy keeps its number').toBe(s.version(2));
    // Applied as "a new feature": the minor number goes up.
    await s.apply('minor');
    const [major, minor] = s.version(2).split('.');
    expect(s.copyVersion()).toBe(`${major}.${Number(minor) + 1}.0`);
    top = await s.newestMilestone();
    expect(top.title).toBe(`Update to version ${s.version(2)} (your changes kept)`);
    expect(await s.official()).toEqual({ version: s.version(2), changes: 1 });

    // ---- The way back to version 3 WITHOUT my change (no History row holds
    //      it - the update kept the change), pinned above the base, which is
    //      the first install, version 1.
    let pinned = await s.pinnedRows();
    expect(pinned.base?.installedVersion).toBe(s.version(0));
    expect(pinned.officialRow).toMatchObject({
      official: s.version(2),
      officialApplied: false,
      base: false,
    });
    // First the first install (the ARM64 pass's mistake): version 1, and the
    // official row stays - restoring it does not undo the updates.
    await s.restore(pinned.base!.oid, 'Restore: First installed version');
    expect(s.read('OFFICIAL.txt')).toBe('official 0\n');
    pinned = await s.pinnedRows();
    expect(pinned.officialRow).toMatchObject({ official: s.version(2), officialApplied: false });
    await s.restore(pinned.officialRow!.oid, `Restore: Official version ${s.version(2)}`);
    expect(s.read('OFFICIAL.txt')).toBe('official 2\n');
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n'), 'my change is gone').toBe(false);
    expect(await s.official()).toEqual({ version: s.version(2), changes: 0 });
    pinned = await s.pinnedRows();
    expect(pinned.officialRow).toMatchObject({ official: s.version(2), officialApplied: true });
  } finally {
    await s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a conflict: chosen file by file (clicked), then handed to the assistant, then discarded', async () => {
  test.skip(!devKitSigningKey(), 'the dev kit signing key is not on this machine');
  test.setTimeout(600_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-keep-conflict-'));
  const s = scenario(home);
  try {
    // ---- Version 1, and the user's change to the line the updates change.
    s.install(s.build(0, 'official tail 0\n', 'official 0\n'));
    await s.launch();
    await s.change('OFFICIAL.txt', 'mine\n');
    await s.close();

    // ---- Version 2 (closed): OFFICIAL.txt conflicts, AGENTS.md combines.
    s.install(s.build(1, 'official tail 1\n', 'official 1\n'), ['--replace', '--keep-changes']);
    await s.launch();
    await s.saw(`version ${s.version(1)} conflicts with this copy's changes`, 60_000);
    expect(s.read('OFFICIAL.txt'), 'nothing written yet').toBe('mine\n');
    expect(readOfficialConflicts(s.store)?.conflicts).toEqual([
      { path: 'OFFICIAL.txt', kind: 'text' },
    ]);
    const a = await assistantPage(s.core!);
    await expect(a.getByText(`Version ${s.version(1)}: a decision is needed`)).toBeVisible({
      timeout: 30_000,
    });
    await a.getByRole('button', { name: 'Choose file by file' }).click();
    const dialog = a.getByRole('alertdialog');
    await expect(dialog.getByText('OFFICIAL.txt')).toBeVisible();
    await dialog.getByLabel('Keep mine').check();
    await dialog.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(a.getByText(`Version ${s.version(1)}: a decision is needed`)).toBeHidden({
      timeout: 30_000,
    });
    expect(s.read('OFFICIAL.txt'), 'mine kept').toBe('mine\n');
    expect(s.read('AGENTS.md').endsWith('official tail 1\n'), 'the rest combined').toBe(true);
    expect(readOfficialConflicts(s.store)).toBeNull();
    await s.apply();
    expect((await s.newestMilestone()).title).toBe(
      `Update to version ${s.version(1)} (your changes kept)`,
    );

    // ---- Version 3 (live): conflicts again; "Let the assistant combine
    //      them" lays the markers out and returns the brief.
    s.install(s.build(2, 'official tail 1\n', 'official 2\n'), ['--replace', '--keep-changes']);
    await s.saw(`version ${s.version(2)} conflicts with this copy's changes`);
    const state = await s.call('getOfficialUpdate');
    expect(state).toEqual({
      version: s.version(2),
      conflicts: [{ path: 'OFFICIAL.txt', kind: 'text' }],
    });
    const res = await s.call('assistOfficialUpdate');
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.brief?.conflicts).toEqual([{ path: 'OFFICIAL.txt', kind: 'text' }]);
    expect(res.brief?.changes.length, 'the user change is named').toBeGreaterThanOrEqual(1);
    expect(
      res.brief?.changes.some((c) => c.files.includes('OFFICIAL.txt')),
      'with the files it touched',
    ).toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe(
      '<<<<<<< yours\nmine\n||||||| original\nofficial 1\n=======\nofficial 2\n>>>>>>> new version\n',
    );
    expect(readOfficialReview(s.store)?.version).toBe(s.version(2));
    expect((await s.call('getPendingChanges')).update).toEqual({ version: s.version(2) });

    // ---- Discarded: the update is dropped, the copy is as it was.
    expect((await s.call('discardChanges')).ok).toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe('mine\n');
    expect(readOfficialReview(s.store)).toBeNull();
    expect(await s.call('getOfficialUpdate')).toBeNull();

    // ---- Version 4 (live): it changes only the conflicted line. "Keep mine"
    //      leaves the code as it is: no empty review - the update is recorded
    //      and applied at once, and the banner says so.
    const before = s.copyVersion().split('.');
    s.install(s.build(3, 'official tail 1\n', 'official 3\n'), ['--replace', '--keep-changes']);
    await s.saw(`version ${s.version(3)} conflicts with this copy's changes`);
    await expect(a.getByText(`Version ${s.version(3)}: a decision is needed`)).toBeVisible({
      timeout: 30_000,
    });
    await a.getByRole('button', { name: 'Choose file by file' }).click();
    await dialog.getByLabel('Keep mine').check();
    await dialog.getByRole('button', { name: 'Update', exact: true }).click();
    await expect(a.getByText('Update done')).toBeVisible({ timeout: 180_000 });
    await expect(
      a.getByText(`Updated to version ${s.version(3)}: your changes are kept`),
    ).toBeVisible();
    expect(s.read('OFFICIAL.txt'), 'mine kept').toBe('mine\n');
    expect((await s.newestMilestone()).title).toBe(
      `Update to version ${s.version(3)} (your changes kept)`,
    );
    expect(s.copyVersion(), 'raised like any applied update').toBe(
      `${before[0]}.${before[1]}.${Number(before[2]) + 1}`,
    );
    expect(await s.official()).toEqual({ version: s.version(3), changes: 1 });
    expect(readOfficialReview(s.store)).toBeNull();
    expect(readOfficialConflicts(s.store)).toBeNull();
    expect((await s.call('getPendingChanges')).files, 'nothing pending').toEqual([]);
    await a.getByRole('button', { name: 'OK', exact: true }).click();
    await expect(a.getByText('Update done')).toBeHidden();
  } finally {
    await s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the update dialog: Replace asks again (warning), Back, then Update and keep my changes', async () => {
  test.skip(!devKitSigningKey(), 'the dev kit signing key is not on this machine');
  test.setTimeout(600_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-keep-dialog-'));
  const s = scenario(home);
  let receiver: ElectronApplication | null = null;
  try {
    s.install(s.build(0, 'official tail 0\n', 'official 0\n'));
    await s.launch();
    await s.change('AGENTS.md', `MY OWN LINE\n${s.read('AGENTS.md')}`);
    await s.close();

    // The receiver with its dialogs (no --headless); --no-launch: it exits
    // once the update is recorded.
    receiver = await electron.launch({
      args: [
        CORE_DIR,
        ...FLAGS,
        `--user-data-dir=${s.ud}`,
        '--install-app',
        s.build(1, 'official tail 1\n', 'official 1\n'),
        '--no-launch',
      ],
      env: s.env,
      timeout: 60_000,
    });
    const question = await receiver.firstWindow({ timeout: 60_000 });
    await expect(question.locator('#message')).toContainText('is already installed (version');
    await expect(question.locator('#icon-question')).toBeVisible();
    await expect(question.locator('#icon-warning')).toBeHidden();
    const update = question.getByRole('button', { name: 'Update and keep my changes' });
    await expect(update).toBeFocused();
    await expect(update).toHaveClass(/primary/);
    // One row of buttons: Update on the same line as Cancel.
    const row = async (name: string) =>
      (await question.getByRole('button', { name, exact: true }).boundingBox())!.y;
    expect(await row('Update and keep my changes')).toBe(await row('Cancel'));

    // Replace -> the warning; Back -> the question again.
    let next = receiver.waitForEvent('window');
    await question.getByRole('button', { name: 'Replace and drop my changes...' }).click();
    const warning = await next;
    await expect(warning.locator('#icon-warning')).toBeVisible();
    await expect(warning.locator('#icon-question')).toBeHidden();
    await expect(warning.locator('#message')).toContainText('Replace drops the changes');
    await expect(warning.getByRole('button', { name: 'Back' })).toBeFocused();
    await expect(warning.getByRole('button', { name: 'Replace and drop my changes' })).toHaveClass(
      /danger/,
    );
    next = receiver.waitForEvent('window');
    await warning.getByRole('button', { name: 'Back' }).click();
    const again = await next;
    const exited = new Promise<void>((r) => receiver!.process().once('exit', () => r()));
    await again.getByRole('button', { name: 'Update and keep my changes' }).click();
    await exited;
    receiver = null;
    expect(readUpdatePending(s.store)).toMatchObject({
      version: s.version(1),
      code: true,
      keepChanges: true,
    });
  } finally {
    if (receiver) await receiver.close().catch(() => {});
    await s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an app received from its maker: a newer export keeps the receiver's change", async () => {
  test.setTimeout(600_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-keep-changes-'));
  const s = scenario(home, `local-${PERSONAL_ID}`);
  const received = ['--personal-confirmed'];
  try {
    // ---- The maker's version 1 received, launched once (its first baseline),
    //      then the receiver's own change applied.
    s.install(s.exported(0, 'maker tail 0\n', 'maker 0\n'), received);
    await s.launch();
    expect(s.copyVersion(), "a received app keeps its maker's number").toBe(s.version(0));
    expect(await s.official(), 'not a copy of an official app').toBeNull();
    await s.change('AGENTS.md', `MY OWN LINE\n${s.read('AGENTS.md')}`);
    expect(s.copyVersion(), 'the Apply raised it').toBe(s.version(1));
    await s.close();

    // ---- The maker's next version (its own number, unrelated to the copy's)
    //      while the app is closed: "Update and keep my changes".
    s.install(s.exported(3, 'maker tail 1\n', 'maker 1\n'), [
      ...received,
      '--replace',
      '--keep-changes',
    ]);
    expect(readUpdatePending(s.store)?.keepChanges, 'the receiver kept the choice').toBe(true);
    await s.launch();
    await s.saw(`version ${s.version(3)} combined with this copy's changes`, 60_000);
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n'), 'the change is kept').toBe(true);
    expect(s.read('AGENTS.md').endsWith('maker tail 1\n'), 'the update is in').toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe('maker 1\n');
    expect(readOfficialReview(s.store)?.version).toBe(s.version(3));
    expect((await s.call('getPendingChanges')).update, 'the review card names it').toEqual({
      version: s.version(3),
    });
    expect(readUpdateDataSave(s.store), 'nothing is saved before the Apply').toBeNull();
    await s.apply();
    const top = await s.newestMilestone();
    expect(top.title).toBe(`Update to version ${s.version(3)} (your changes kept)`);
    expect(top.message).toContain(`${OFFICIAL_COMMIT_TRAILER}: `);
    expect(readOfficialReview(s.store), 'the record is used up').toBeNull();
    expect(s.copyVersion(), "the copy's own number went up").toBe(s.version(2));
    // The data from before the update: an Export-with-data of the version
    // that ran until now.
    const saved = readUpdateDataSave(s.store);
    expect(saved?.version, s.out!.dump()).toBe(s.version(3));
    expect(path.basename(saved!.path)).toBe(
      `keep-changes-test-data-before-update${appPayloadExtension(KIT_SLUG)}`,
    );
    let peek = peekPayload(fs.readFileSync(saved!.path));
    expect(peek?.hasData, 'it holds the data').toBe(true);
    expect(peek?.appJson.version, 'with the code that ran before the update').toBe(s.version(1));
    const savedFiles = () =>
      fs.readdirSync(path.dirname(saved!.path)).filter((n) => n.includes('data-before-update'));
    expect(savedFiles()).toHaveLength(1);

    // ---- The version after it, while the app RUNS: combined live, from the
    //      maker's last version as shipped (the receiver's line is not seen
    //      as a change of the update).
    s.install(s.exported(4, 'maker tail 1\n', 'maker 2\n'), [
      ...received,
      '--replace',
      '--keep-changes',
    ]);
    await s.saw(`version ${s.version(4)} combined with this copy's changes`, 60_000);
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n'), 'the change is still kept').toBe(true);
    expect(s.read('OFFICIAL.txt')).toBe('maker 2\n');
    // Its Apply saves the data again: the SAME file, replaced.
    await s.apply();
    expect(readUpdateDataSave(s.store)).toMatchObject({ path: saved!.path, version: s.version(4) });
    peek = peekPayload(fs.readFileSync(saved!.path));
    expect(peek?.appJson.version, 'the version that ran before THIS update').toBe(s.version(2));
    expect(savedFiles(), 'one file per app').toHaveLength(1);

    // ---- A plain Replace while the app runs (the receiver drops their
    //      change): the data is saved first too.
    s.install(s.exported(5, 'maker tail 2\n', 'maker 3\n'), [...received, '--replace']);
    await s.saw(`[update] the data from before version ${s.version(5)} is saved in`, 120_000);
    await s.saw('[app] window shown', 120_000);
    expect(s.read('AGENTS.md').startsWith('MY OWN LINE\n'), 'replaced').toBe(false);
    expect(s.read('OFFICIAL.txt')).toBe('maker 3\n');
    expect(readUpdateDataSave(s.store)).toMatchObject({ path: saved!.path, version: s.version(5) });
    expect(savedFiles(), 'still one file').toHaveLength(1);

    // ---- And a plain Replace while the app is CLOSED: saved at its next
    //      launch, before the new version starts.
    await s.close();
    s.install(s.exported(6, 'maker tail 2\n', 'maker 4\n'), [...received, '--replace']);
    expect(readUpdateDataSave(s.store)?.version, 'not before the copy runs').toBe(s.version(5));
    await s.launch();
    expect(s.read('OFFICIAL.txt')).toBe('maker 4\n');
    expect(readUpdateDataSave(s.store)).toMatchObject({ path: saved!.path, version: s.version(6) });
    expect(peekPayload(fs.readFileSync(saved!.path))?.hasData).toBe(true);
    expect(savedFiles(), 'one file, after four updates').toHaveLength(1);
  } finally {
    await s.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
