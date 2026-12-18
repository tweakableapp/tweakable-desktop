// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-git.ts - in-process version history for the malleable app. Every agent
// edit becomes a commit, so the user can review, discard and later restore what
// the assistant changed.
//
// The engine is isomorphic-git (MIT), NOT the `git` binary (GPLv2): the whole
// agent toolchain stays permissive, so users can reshape and reshare apps
// freely. It runs IN-PROCESS - no child process, so no cage is needed here.
//
// THE GITDIR LIVES OUTSIDE THE WORK TREE. The work tree (the movable app
// folder) is the agent's cage write scope - the file tools carve <app>/.git
// out, but the `run` tool's kernel cage cannot, so history kept in-tree would
// be agent-corruptible: wrecking .git could make the persisted applied baseline
// unresolvable and push a launch into adopting the unapproved work tree -
// laundering code past the approval gate. So every function here takes a
// RepoRef whose `gitdir` is a core-owned dir OUTSIDE the app folder and outside
// every cage scope (main.ts passes the copy's private store:
// <userData>/apps/<appId>[/user-apps/<slug>]/history.git). ensureRepo removes a
// stray in-tree .git. The cost: history does not travel inside the movable
// folder; the gain: agent-written code can never touch its own history.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import git from 'isomorphic-git';
import { sameCodeIgnoringVersion, stampTreeVersion, writeWorkTreeVersion } from './copy-version';

/**
 * A fixed identity for agent edits, so history clearly attributes them to the
 * assistant rather than to whoever is signed in.
 */
const AUTHOR = { name: 'Tweakable Assistant', email: 'assistant@tweakable.local' };

/**
 * One app's repo: the work tree (the movable app folder) + the core-owned
 * gitdir OUTSIDE it (see the file header). Every call site threads this pair
 * through so no isomorphic-git call can ever fall back to the agent-writable
 * <dir>/.git default.
 */
export interface RepoRef {
  dir: string;
  gitdir: string;
  /**
   * The work tree is a DEVELOPER's own folder (a dev launch: KIT_APP_DIR / the
   * repo dev fallback), so an in-tree .git there is THEIR repository (history,
   * branches, remotes), never a stray Tweakable history or an agent decoy:
   * ensureRepo must not move or delete it. Set from the launch source alone
   * (session-state.ts appRepo: an env var / the core's own repo layout), which
   * the caged agent cannot reach. isomorphic-git ignores any `.git` path in the
   * work tree, so it never enters a snapshot.
   */
  keepInTreeGit?: boolean;
}

/**
 * isomorphic-git wants POSIX-style, app-relative paths regardless of the OS.
 */
const toGitPath = (rel: string): string => String(rel).split(path.sep).join('/');

/**
 * Initialise the app's history repo (the external gitdir) on first use; never
 * clobbers existing history. The work tree itself must hold no repo: an in-tree
 * .git (planted by the agent) would be a decoy, so it is removed - except in a
 * developer's own work tree (repo.keepInTreeGit), where it is theirs and left
 * alone.
 */
export async function ensureRepo(repo: RepoRef): Promise<void> {
  const { dir, gitdir } = repo;
  if (!fs.existsSync(gitdir)) {
    await git.init({ fs, dir, gitdir, defaultBranch: 'main' });
  }
  if (repo.keepInTreeGit) return;
  const inTree = path.join(dir, '.git');
  // Guarded so a caller that (only in tests) points gitdir AT <dir>/.git cannot
  // delete its own repo.
  if (path.resolve(inTree) !== path.resolve(gitdir) && fs.existsSync(inTree)) {
    fs.rmSync(inTree, { recursive: true, force: true });
    console.log(`[git] removed stray in-tree repo: ${inTree}`);
  }
}

// -----------------------------------------------------------------------------
// Change review: surface the agent's edits that are NOT yet applied.
//
// In manual ("wait for me to apply") mode the agent writes + commits every
// edit, but the running backend stays on the last-APPLIED code (apply-mode.ts).
// "Pending changes" are therefore the files that differ between the
// last-applied commit and HEAD. main.ts records the last-applied oid (the
// baseline) at launch and after each Apply; these helpers diff against it, hand
// the before/after text to the review panel, and (on Discard) hard-reset the
// working tree back to it so the app is left exactly as it was running.
// -----------------------------------------------------------------------------

/**
 * Files never versioned into the app's change history: local runtime STATE, not
 * code. These are (a) the database - the user's DATA - and (b) the
 * machine-local UI state the app's main process writes beside it: the saved
 * window geometry (window-state.json) and the main-owned preferences
 * (app-prefs.json - theme + window zoom). They live in the copy's core-owned
 * store, outside the work tree (app-data-dir.ts); the names stay here because a
 * copy not launched since that move still has them in its folder, and a file
 * of that name made there must never be taken for code. Keeping them untracked
 * means (1) they never clutter a code-change review - resizing/moving the
 * window or switching theme must NOT queue an approval - and (2) a Discard
 * (checkout of the baseline) leaves them untouched, so rolling code back never
 * resets the user's window position, theme, or data.
 * They are read directly by the app's main process (regenerated if absent), so
 * they never need to travel through the airgap into dist. (data.db journals are
 * already .gitignored.)
 */
export const NEVER_TRACK: ReadonlySet<string> = new Set([
  'data.db',
  'window-state.json',
  'app-prefs.json',
]);

/**
 * Commit the app's current working tree as a single snapshot and return the
 * commit oid.
 * This is the BASELINE the change review diffs against: it captures the current
 * content of every (non-ignored, non-data) file, so that after the agent edits
 * a file - even one it is touching for the first time - a Discard can restore
 * the ORIGINAL content instead of losing it. Respects .gitignore (via
 * statusMatrix, so node_modules/build/.svelte-kit stay out) and skips
 * NEVER_TRACK. If nothing differs from the existing HEAD, no empty commit is
 * made - the current HEAD is returned as-is.
 */
export async function snapshotWorkingTree(repo: RepoRef, message = 'Baseline'): Promise<string> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const matrix = await git.statusMatrix({ fs, dir, gitdir });
  let staged = false;
  for (const [filepath, head, workdir] of matrix) {
    if (NEVER_TRACK.has(filepath)) continue;
    if (workdir === 2) {
      await git.add({ fs, dir, gitdir, filepath }); // new or modified on disk
      staged = true;
    } else if (workdir === 0 && head === 1) {
      await git.remove({ fs, dir, gitdir, filepath }); // deleted from disk
      staged = true;
    }
  }
  const head = await headOid(repo);
  if (!staged && head) return head; // working tree already matches HEAD - no empty commit
  return git.commit({ fs, dir, gitdir, message, author: AUTHOR });
}

/**
 * The work tree's SOURCE files as the history sees them: every file on disk
 * that .gitignore does not exclude, minus NEVER_TRACK (the app's data + local
 * state). POSIX paths, relative to the work tree.
 * The throwaway app copy's "no data" mode copies only these (app-repro.ts).
 */
export async function workTreeSourceFiles(repo: RepoRef): Promise<Set<string>> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const matrix = await git.statusMatrix({ fs, dir, gitdir });
  return new Set(
    matrix
      .filter(([filepath, , workdir]) => workdir !== 0 && !NEVER_TRACK.has(filepath))
      .map(([filepath]) => filepath),
  );
}

/**
 * One file that changed between the applied baseline and HEAD.
 */
export interface ChangedFile {
  /**
   * app-relative, POSIX separators
   */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  /**
   * false = binary (offer no textual diff)
   */
  text: boolean;
}

/**
 * A file is treated as binary if any NUL byte appears in the sampled prefix -
 * the same cheap heuristic git itself uses, enough to keep the diff view from
 * rendering garbage.
 */
function isTextBlob(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

/**
 * The first-parent oid of a commit, or null (a root commit, or an unreadable
 * oid). Lets the history diff its OLDEST milestone (which has no older
 * milestone to compare against) against whatever preceded it.
 */
export async function commitParent(repo: RepoRef, oid: string): Promise<string | null> {
  try {
    const { commit } = await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid });
    return commit.parent[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether `oid` resolves to a readable commit in this repo. Lets the caller
 * fail soft when a persisted oid (e.g. lastGoodOid) is missing from the
 * history, so the recovery UI can hide a restore option that would only error.
 */
export async function commitExists(repo: RepoRef, oid: string): Promise<boolean> {
  if (!oid) return false;
  try {
    await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a value from IPC is a commit oid (40 lowercase hex chars -
 * isomorphic-git's SHA-1 form).
 */
export function isOid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
}

/**
 * The current HEAD commit oid, or null if the repo has no commits yet.
 */
export async function headOid(repo: RepoRef): Promise<string | null> {
  try {
    return await git.resolveRef({ fs, dir: repo.dir, gitdir: repo.gitdir, ref: 'HEAD' });
  } catch {
    return null;
  }
}

/**
 * The files that differ between fromOid (the last-applied baseline) and toRef
 * (default HEAD).
 * Walks the two commit trees and compares blob oids - only tracked files, so
 * .gitignored build output (node_modules/, build/, .svelte-kit/) never shows up
 * as a change.
 */
export async function changedFiles(
  repo: RepoRef,
  fromOid: string,
  toRef = 'HEAD',
): Promise<ChangedFile[]> {
  const { dir, gitdir } = repo;
  const out: ChangedFile[] = [];
  await git.walk({
    fs,
    dir,
    gitdir,
    trees: [git.TREE({ ref: fromOid }), git.TREE({ ref: toRef })],
    map: async (filepath, entries) => {
      if (filepath === '.') return true;
      const [a, b] = entries;
      const aType = a ? await a.type() : undefined;
      const bType = b ? await b.type() : undefined;
      if (aType === 'tree' || bType === 'tree') return true; // recurse into directories
      const aOid = a ? await a.oid() : undefined;
      const bOid = b ? await b.oid() : undefined;
      if (aOid === bOid) return null; // unchanged
      const status: ChangedFile['status'] = !aOid ? 'added' : !bOid ? 'deleted' : 'modified';
      const probe = bOid ?? aOid; // whichever version exists (prefer the new one)
      const { blob } = await git.readBlob({ fs, dir, gitdir, oid: probe as string });
      out.push({ path: filepath, status, text: isTextBlob(blob) });
      return null;
    },
  });
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/**
 * The before/after text of one file for the diff view. `old` is its content at
 * the applied baseline (null if the agent added it); `new` is its content at
 * HEAD (null if the agent deleted it). readBlob needs a resolved oid, so toRef
 * is resolved first.
 */
export async function fileVersions(
  repo: RepoRef,
  fromOid: string,
  filepath: string,
  toRef = 'HEAD',
): Promise<{ old: string | null; new: string | null }> {
  const { dir, gitdir } = repo;
  const gp = toGitPath(filepath);
  const toOid = await git.resolveRef({ fs, dir, gitdir, ref: toRef });
  const readAt = async (oid: string): Promise<string | null> => {
    try {
      const { blob } = await git.readBlob({ fs, dir, gitdir, oid, filepath: gp });
      return Buffer.from(blob).toString('utf8');
    } catch {
      return null; // absent in that tree (added or deleted)
    }
  };
  return { old: await readAt(fromOid), new: await readAt(toOid) };
}

// -----------------------------------------------------------------------------
// Promotion across the airgap: materialize an APPROVED commit's tree from the
// work-tree repo into the separate, core-owned dist tree (`destDir`) that the
// unconfined backend is built + run from. This is the ONLY path from what the
// agent wrote to what executes - and it copies ONLY tracked files of the
// approved commit, so nothing uncommitted or .gitignored (node_modules/,
// build/, stray run-writes) can ever cross. The dist tree's own node_modules +
// build output are LEFT in place (regenerated by the build from the approved
// package-lock), never touched here.
// -----------------------------------------------------------------------------

/**
 * A tracked symlink (git mode 120000) or submodule (160000) could point OUT of
 * the dist tree and make the build/run read unapproved content. We fail closed:
 * we refuse to promote a tree that contains one rather than silently following
 * it. Regular files (100644) and executables (100755) are fine.
 */
const SAFE_BLOB_MODES = new Set(['100644', '100755']);

/**
 * The stale source files of a full walk: files in dist that toOid does not
 * track, that the app's .gitignore does not ignore, and that some commit of the
 * app's history tracked - so only a file the core itself once promoted, never
 * node_modules/, build output, or a file the app wrote at run time.
 * The case it exists for: an app update that deleted a source file, landed
 * while the copy was closed, reaches dist through the launch's full walk, not
 * an incremental apply - the deleted file would otherwise stay in dist and be
 * built and run. Symlinks / junctions are never followed. In the normal case
 * nothing is left over and the history is not read.
 */
async function staleDistFiles(
  repo: RepoRef,
  toOid: string,
  destRoot: string,
  tracked: ReadonlySet<string>,
): Promise<string[]> {
  const { dir, gitdir } = repo;
  const dirsWithTracked = new Set<string>();
  for (const f of tracked) {
    for (
      let d = path.posix.dirname(f);
      d !== '.' && !dirsWithTracked.has(d);
      d = path.posix.dirname(d)
    ) {
      dirsWithTracked.add(d);
    }
  }
  // isIgnored reads the .gitignore files of dist, which the walk just wrote
  // from toOid.
  const ignored = (rel: string): Promise<boolean> =>
    git.isIgnored({ fs, dir: destRoot, gitdir, filepath: rel });
  const candidates: string[] = [];
  const scan = async (relDir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(relDir ? path.join(destRoot, relDir) : destRoot, {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isSymbolicLink() || e.name === '.git') continue;
      if (e.isDirectory()) {
        if (dirsWithTracked.has(rel) || !(await ignored(rel))) await scan(rel);
      } else if (e.isFile() && !tracked.has(rel) && !(await ignored(rel))) {
        candidates.push(rel);
      }
    }
  };
  await scan('');
  if (candidates.length === 0) return [];

  const remaining = new Set(candidates);
  const stale: string[] = [];
  for (const commit of await git.log({ fs, dir, gitdir, ref: toOid })) {
    for (const f of [...remaining]) {
      try {
        await git.readBlob({ fs, dir, gitdir, oid: commit.oid, filepath: f });
        stale.push(f);
        remaining.delete(f);
      } catch {
        // not a file in that commit
      }
    }
    if (remaining.size === 0) break;
  }
  return stale;
}

/**
 * Remove the folders a stale-file removal left empty, up to (never including)
 * destRoot.
 */
function removeEmptyParents(from: string, destRoot: string): void {
  for (let d = from; d !== destRoot && d.startsWith(destRoot + path.sep); d = path.dirname(d)) {
    try {
      if (fs.readdirSync(d).length > 0) return;
      fs.rmdirSync(d);
    } catch {
      return;
    }
  }
}

/**
 * Materialize `toOid`'s tree into destDir, and remove files that existed at
 * `fromOid` but not at `toOid` (so a source file deleted between applies is
 * deleted from dist too). Only touches tracked source paths: dist's
 * node_modules/, build/, and any data are never written or removed here.
 *
 * TWO MODES, by `fromOid`:
 *   - fromOid === null  => FULL materialize: walk the WHOLE tree of toOid and
 *     write every blob.
 *     Used at launch/first baseline. This is SELF-HEALING: it rewrites dist to
 *     match the approved tree exactly, repairing any drift (a crashed/partial
 *     prior promote), and mode-checks every file. Every app start runs this, so
 *     dist is re-healed each launch. It also removes the files an earlier
 *     version promoted that toOid no longer has (staleDistFiles) - an app
 *     update lands through this walk.
 *   - fromOid !== null  => INCREMENTAL: diff fromOid->toOid and touch ONLY the
 *     changed files (write added/modified, delete removed). dist is trusted to
 *     already hold fromOid's tree (the invariant the apply path maintains:
 *     launch materializes the baseline, and each apply promotes then
 *     markApplied advances lastAppliedOid in lockstep), so unchanged files are
 *     already correct. ~25x faster on a typical one-file apply (no whole-tree
 *     blob read). The mode + path-escape guards still apply to EVERY changed
 *     blob, so a symlink/submodule can never enter via a change (and an
 *     unchanged file's mode was already validated on the apply/launch that
 *     introduced it).
 *     TRADEOFF: this does not self-heal drift in UNCHANGED files - that repair
 *     moves to the next launch (fromOid === null). The agent can never write
 *     dist (core-owned, outside the cage), so the only realistic drift is a
 *     crash mid-promote, which the next launch's full walk repairs.
 * Returns how many dist files it wrote or removed: 0 from the full walk = dist
 * already held exactly toOid's tracked files, which lets the launch skip a
 * rebuild (build-stamp.ts).
 */
export async function promoteTreeToDir(
  repo: RepoRef,
  fromOid: string | null,
  toOid: string,
  destDir: string,
): Promise<number> {
  const { dir, gitdir } = repo;
  fs.mkdirSync(destDir, { recursive: true });
  // Files written or removed in destDir (0 = it already held exactly toOid's
  // tracked files).
  let changed = 0;
  const destRoot = path.resolve(destDir);

  // Resolve a tracked path to its absolute dist location, fail-closed if it
  // escapes the tree.
  const safeAbs = (filepath: string): string => {
    const abs = path.resolve(destRoot, filepath);
    if (abs !== destRoot && !abs.startsWith(destRoot + path.sep)) {
      throw new Error(`refusing to promote "${filepath}": path escapes the dist tree`);
    }
    return abs;
  };
  // A tracked symlink/submodule could point OUT of the dist tree - fail closed
  // rather than follow.
  const assertSafeMode = (filepath: string, mode: number | string): void => {
    const modeStr = typeof mode === 'number' ? mode.toString(8) : String(mode);
    if (!SAFE_BLOB_MODES.has(modeStr)) {
      throw new Error(
        `refusing to promote "${filepath}": unsupported git mode ${modeStr} ` +
          `(symlinks/submodules are not allowed across the approval airgap)`,
      );
    }
  };
  const writeBlob = async (abs: string, oid: string, skipIfSame: boolean): Promise<void> => {
    const { blob } = await git.readBlob({ fs, dir, gitdir, oid });
    const buf = Buffer.from(blob);
    // In the full-walk mode, skip a write when dist already holds these exact
    // bytes, so an unchanged file's mtime stays put (keeps app-build's
    // needsInstall() honest). In the incremental mode the file changed by
    // definition, so we always write.
    if (skipIfSame) {
      let existing: Buffer | null;
      try {
        existing = fs.readFileSync(abs);
      } catch {
        existing = null;
      }
      if (existing && existing.equals(buf)) return;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    changed++;
  };

  if (fromOid === null) {
    // FULL materialize (launch / first baseline): write every tracked blob,
    // self-healing dist.
    const tracked = new Set<string>();
    await git.walk({
      fs,
      dir,
      gitdir,
      trees: [git.TREE({ ref: toOid })],
      map: async (filepath, [entry]) => {
        if (filepath === '.') return true;
        if (!entry) return null;
        const type = await entry.type();
        if (type === 'tree') return true; // recurse into directories
        if (type !== 'blob') return null;
        assertSafeMode(filepath, await entry.mode());
        tracked.add(filepath);
        await writeBlob(safeAbs(filepath), await entry.oid(), true);
        return null;
      },
    });
    for (const stale of await staleDistFiles(repo, toOid, destRoot, tracked)) {
      const abs = safeAbs(stale);
      fs.rmSync(abs, { force: true });
      changed++;
      removeEmptyParents(path.dirname(abs), destRoot);
    }
    return changed;
  }

  // INCREMENTAL: diff fromOid->toOid and touch only the changed files (dist
  // already holds fromOid).
  await git.walk({
    fs,
    dir,
    gitdir,
    trees: [git.TREE({ ref: fromOid }), git.TREE({ ref: toOid })],
    map: async (filepath, [a, b]) => {
      if (filepath === '.') return true;
      const aType = a ? await a.type() : undefined;
      const bType = b ? await b.type() : undefined;
      if (aType === 'tree' || bType === 'tree') return true; // recurse into directories
      const aOid = a ? await a.oid() : undefined;
      const bOid = b ? await b.oid() : undefined;
      if (aOid === bOid) return null; // unchanged - dist already correct, leave it (and its mtime)
      const abs = safeAbs(filepath);
      if (!bOid) {
        // Removed at toOid (deleted, or turned into a tree) - drop the stale
        // dist file.
        fs.rmSync(abs, { force: true });
        changed++;
        return null;
      }
      // Added or modified: validate the NEW blob's mode, then write it.
      assertSafeMode(filepath, await b!.mode());
      await writeBlob(abs, bOid, false);
      return null;
    },
  });
  return changed;
}

// -----------------------------------------------------------------------------
// Change history: the user-facing list of APPLIED VERSIONS + non-destructive
// restore. The app's git log holds two kinds of commit: mid-turn housekeeping
// SNAPSHOTS (the generic 'Edit'/'Launch snapshot'/'Baseline' the apply/discard
// machinery makes) and, on every Apply, one MILESTONE - a commit carrying a
// human-readable title (its first line) plus the trailer below so the history
// query can tell the two apart. A milestone's TREE is exactly the code that
// went live at that apply, so restoring one = restoring that version. Restore
// is NON-DESTRUCTIVE: it lays the chosen version's tree back over the work tree
// and commits a NEW milestone on top, so every later version stays in history
// and the user can move forward again.
// -----------------------------------------------------------------------------

/**
 * Marks a commit as a user-facing applied version (vs a housekeeping snapshot).
 * Kept as a commit-message trailer so it travels with the immutable commit and
 * needs no side table.
 */
export const MILESTONE_TRAILER = 'Tweakable-Version: 1';
/**
 * The extra trailer on the milestone an app UPDATE commits (app-update.ts: the
 * user replaced the copy with an installed version of the app), carrying that
 * version. Marks "the code here is the app as shipped" - how the update modal
 * tells whether the copy has the user's own changes on top.
 */
export const TEMPLATE_VERSION_TRAILER = 'Tweakable-Template-Version';
/**
 * The trailer on an update milestone naming the official version's own
 * commit (official-update.ts OFFICIAL_REF): after an update that kept the
 * user's changes, the milestone's tree is "the new version + those changes",
 * so the untouched version is only there.
 */
export const OFFICIAL_COMMIT_TRAILER = 'Tweakable-Official-Commit';
/**
 * The trailer on a History restore's milestone naming the version it brought
 * back. The walks for the official version the copy is based on and for the
 * user's own changes (official-update.ts) go on from that version, not from
 * the restore's parent: the restored app IS that version, what it was based
 * on included. Not installedVersion: the version last INSTALLED is the newest
 * install in time, whatever was restored since. A restore made before this
 * trailer existed walks on through its parent.
 */
export const RESTORED_FROM_TRAILER = 'Tweakable-Restored-From';

/**
 * The version a restore milestone brought back (RESTORED_FROM_TRAILER), or
 * null: not a restore, an older restore without the trailer, or a version no
 * longer in the History.
 */
export async function restoredFrom(repo: RepoRef, message: string): Promise<string | null> {
  const oid = new RegExp(`^${RESTORED_FROM_TRAILER}:\\s*([0-9a-f]{40})\\s*$`, 'm').exec(
    message,
  )?.[1];
  return oid && (await commitExists(repo, oid)) ? oid : null;
}

/**
 * Build a milestone commit message from a one-line title. The title is the
 * first line (shown in the History list); the trailer marks it. Newlines in the
 * title are flattened so the first line stays the whole title. `extraTrailers`
 * (full `Key: value` lines) follow the milestone trailer.
 */
function milestoneMessage(title: string, extraTrailers: readonly string[] = []): string {
  const oneLine = String(title).replace(/\s+/g, ' ').trim() || 'Applied changes';
  return [oneLine, '', MILESTONE_TRAILER, ...extraTrailers].join('\n');
}

/**
 * Stage the current work tree (same rules as snapshotWorkingTree - respects
 * .gitignore, skips NEVER_TRACK) and commit a MILESTONE carrying `title`.
 * Unlike snapshotWorkingTree this ALWAYS commits, even when the tree already
 * matches HEAD: an Apply must leave one titled marker whose tree is the version
 * that went live, even though the mid-turn 'Edit' snapshots already committed
 * the file bytes. Returns the milestone oid. `extraTrailers`: see
 * milestoneMessage.
 */
export async function commitMilestone(
  repo: RepoRef,
  title: string,
  extraTrailers: readonly string[] = [],
): Promise<string> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const matrix = await git.statusMatrix({ fs, dir, gitdir });
  for (const [filepath, head, workdir] of matrix) {
    if (NEVER_TRACK.has(filepath)) continue;
    if (workdir === 2) await git.add({ fs, dir, gitdir, filepath });
    else if (workdir === 0 && head === 1) await git.remove({ fs, dir, gitdir, filepath });
  }
  return git.commit({
    fs,
    dir,
    gitdir,
    message: milestoneMessage(title, extraTrailers),
    author: AUTHOR,
  });
}

/**
 * Like commitMilestone, but the milestone's TREE is taken VERBATIM from
 * `sourceOid` (the reviewed HEAD) instead of re-staging the working tree. The
 * Apply path uses this so what crosses the airgap is EXACTLY the commit the
 * user reviewed. Re-snapshotting the working tree at Apply time would fold in
 * whatever is on disk THEN - which a lingering detached `run` child (or any
 * out-of-band write) can change AFTER the review but before Apply, promoting
 * UNREVIEWED code into the unconfined build (a time-of-check / time-of-use
 * gap). Because the end-of-turn snapshot already committed every agent edit
 * into HEAD, applying HEAD's tree loses nothing legitimate; a post-review
 * working-tree change is simply not applied until a turn snapshots it (and it
 * is then reviewed). Commits on top of `sourceOid` (the current tip) so history
 * stays linear. `version` (the copy's new number, copy-version.ts): the one
 * change the core itself makes to the reviewed tree - the version field of
 * its version files - mirrored into the work tree.
 */
export async function commitMilestoneAt(
  repo: RepoRef,
  sourceOid: string,
  title: string,
  extraTrailers: readonly string[] = [],
  version: string | null = null,
): Promise<string> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const { commit } = await git.readCommit({ fs, dir, gitdir, oid: sourceOid });
  // The reviewed tree, verbatim - NOT the current working tree.
  return commitTreeOnTop(repo, commit.tree, sourceOid, title, extraTrailers, version);
}

/**
 * Commit a titled milestone whose tree is `tree` VERBATIM, with `parent` as its
 * parent (none: a root), and advance the current branch to it. Shared by
 * commitMilestoneAt (the reviewed tree) and restoreVersion (the restored
 * version's tree). With `version`, the tree's version files carry it
 * (stampTreeVersion) and so do the work tree's (writeWorkTreeVersion), so the
 * next snapshot does not read the old number as a change.
 */
async function commitTreeOnTop(
  repo: RepoRef,
  tree: string,
  parent: string | null,
  title: string,
  extraTrailers: readonly string[] = [],
  version: string | null = null,
): Promise<string> {
  const { dir, gitdir } = repo;
  if (version) tree = await stampTreeVersion(repo, tree, version);
  const when = { ...AUTHOR, timestamp: Math.floor(Date.now() / 1000), timezoneOffset: 0 };
  const oid = await git.writeCommit({
    fs,
    dir,
    gitdir,
    commit: {
      message: milestoneMessage(title, extraTrailers),
      tree,
      parent: parent ? [parent] : [],
      author: when,
      committer: when,
    },
  });
  // git.writeCommit does not move refs; advance the current branch to the new
  // milestone so HEAD tracks it (mirrors what git.commit does for
  // commitMilestone).
  const branch = await git.currentBranch({ fs, dir, gitdir, fullname: false });
  if (branch) {
    await git.writeRef({ fs, dir, gitdir, ref: `refs/heads/${branch}`, value: oid, force: true });
  }
  if (version) await writeWorkTreeVersion(repo, version);
  return oid;
}

/**
 * One entry in the change-history list: an applied version (or the pristine
 * base - see `base`).
 */
export interface HistoryEntry {
  oid: string;
  title: string;
  /**
   * ms since epoch (commit author time)
   */
  timestamp: number;
  /**
   * files changed vs the previous (older) entry; 0 for the oldest
   */
  files: number;
  /**
   * true for the synthesized "original version" entry (the pristine baseline)
   */
  base?: boolean;
}

/**
 * One page of the change history: a slice of milestone entries (newest-first),
 * a flag for more, and the pristine BASE entry (returned separately so the UI
 * can pin it to the bottom regardless of how many pages are loaded). `base` is
 * null when the root commit is itself a milestone (no separate pre-change
 * state) or the repo is empty.
 */
export interface HistoryPage {
  entries: HistoryEntry[];
  base: HistoryEntry | null;
  hasMore: boolean;
}

/**
 * The ordered milestone commits + the repo's root, from one log walk. The
 * root's tree is the pristine installed template (the first-ever snapshot), so
 * it backs the "Original version" base.
 */
type LogEntries = Awaited<ReturnType<typeof git.log>>;

async function milestoneLog(
  repo: RepoRef,
): Promise<{ milestones: LogEntries; root: LogEntries[number] | null }> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  let log: Awaited<ReturnType<typeof git.log>>;
  try {
    log = await git.log({ fs, dir, gitdir, ref: 'HEAD' });
  } catch {
    return { milestones: [], root: null };
  }
  if (!log.length) return { milestones: [], root: null };
  const root = log.find((c) => (c.commit.parent?.length ?? 0) === 0) ?? log[log.length - 1];
  const milestones = log.filter((c) => c.commit.message.includes(MILESTONE_TRAILER));
  return { milestones, root };
}

/**
 * The History's base commit: the root HEAD descends from (the app as first
 * installed, the "Original version" row's oid), or null for an empty or
 * unreadable repo.
 */
export async function historyRootOid(repo: RepoRef): Promise<string | null> {
  const { root } = await milestoneLog(repo);
  return root ? root.oid : null;
}

/**
 * A page of applied versions, newest first. `offset`/`limit` paginate the
 * MILESTONES; the base entry is always returned separately (the UI pins it to
 * the bottom). `files` is the change count from the previous (older) version to
 * this one - computed only for the returned page, so open time stays flat
 * regardless of total history size. The oldest real milestone diffs against the
 * base; the base itself is 0.
 */
export async function listHistory(
  repo: RepoRef,
  opts: { offset?: number; limit?: number } = {},
): Promise<HistoryPage> {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = Math.max(1, Math.floor(opts.limit ?? 50));
  const { milestones, root } = await milestoneLog(repo);
  if (!root) return { entries: [], base: null, hasMore: false };
  const rootIsMilestone = milestones.some((c) => c.oid === root.oid);
  const page = milestones.slice(offset, offset + limit);
  const entries: HistoryEntry[] = [];
  for (let k = 0; k < page.length; k++) {
    const c = page[k];
    // The next-older entry to diff against: the following milestone (even if it
    // is on a later, not-yet-loaded page), or the base for the oldest real
    // milestone.
    const older = milestones[offset + k + 1] ?? (rootIsMilestone ? null : root);
    let files = 0;
    if (older) {
      try {
        files = (await changedFiles(repo, older.oid, c.oid)).length;
      } catch {
        files = 0;
      }
    }
    entries.push({
      oid: c.oid,
      title: c.commit.message.split('\n', 1)[0].trim() || 'Applied changes',
      timestamp: c.commit.author.timestamp * 1000,
      files,
    });
  }
  const hasMore = milestones.length > offset + limit;
  // The base row's stored message is a housekeeping snapshot ('Launch
  // snapshot'); the caller renders a localized "Original version", so the title
  // here is only a fallback.
  const base: HistoryEntry | null = rootIsMilestone
    ? null
    : {
        oid: root.oid,
        title: 'Original version',
        timestamp: root.commit.author.timestamp * 1000,
        files: 0,
        base: true,
      };
  return { entries, base, hasMore };
}

/**
 * One History row read by its oid (for the versions the user bookmarked): a
 * milestone's stored title line and time, or `base: true` for the "Original
 * version" row (the root commit when it is not itself a milestone).
 * Null for an unreadable oid or a commit that is no History row (a housekeeping
 * snapshot).
 */
export async function historyRow(
  repo: RepoRef,
  oid: string,
): Promise<{ title: string; timestamp: number; base: boolean } | null> {
  const { dir, gitdir } = repo;
  try {
    await ensureRepo(repo);
    const { commit } = await git.readCommit({ fs, dir, gitdir, oid });
    const timestamp = commit.author.timestamp * 1000;
    if (commit.message.includes(MILESTONE_TRAILER)) {
      const title = commit.message.split('\n', 1)[0].trim() || 'Applied changes';
      return { title, timestamp, base: false };
    }
    if (commit.parent.length === 0) return { title: 'Original version', timestamp, base: true };
    return null;
  } catch {
    return null;
  }
}

/**
 * The version the app was last INSTALLED as, seen from `oid` (the applied
 * version): the nearest "Update to version X" milestone
 * (TEMPLATE_VERSION_TRAILER) back along its first parents, else the "Original
 * version" base row (the root commit: the first install) - and whether `oid`'s
 * code differs from it. Compares the two trees, the copy's version number
 * aside (copy-version.ts sameCodeIgnoringVersion), so a restore of that row (a
 * new milestone with its tree and a new number) reads as unchanged again.
 * `row` is the History row to restore to get the installed version back: its
 * oid, whether it is the base row, and its stored title. Null when there is
 * no such row (an empty repo, a root that is itself a milestone with no
 * update after it) or `oid` is unreadable.
 */
export interface InstalledVersion {
  changed: boolean;
  row: { oid: string; base: boolean; title: string };
}

export async function installedVersion(
  repo: RepoRef,
  oid: string,
): Promise<InstalledVersion | null> {
  const { dir, gitdir } = repo;
  try {
    await ensureRepo(repo);
    const { commit: applied } = await git.readCommit({ fs, dir, gitdir, oid });
    let at: string | undefined = oid;
    let commit = applied;
    for (let i = 0; i < 100_000; i++) {
      if (commit.message.includes(`${TEMPLATE_VERSION_TRAILER}:`)) {
        const title = commit.message.split('\n', 1)[0].trim();
        // An update that kept the user's changes: compare with the untouched
        // official version it names.
        const official = new RegExp(
          `^${OFFICIAL_COMMIT_TRAILER}:\\s*([0-9a-f]{40})\\s*$`,
          'm',
        ).exec(commit.message)?.[1];
        let base = at!;
        if (official && (await commitExists(repo, official))) base = official;
        const same = await sameCodeIgnoringVersion(repo, oid, base);
        return { changed: !same, row: { oid: at!, base: false, title } };
      }
      const parent: string | undefined = commit.parent[0];
      if (!parent) break;
      at = parent;
      commit = (await git.readCommit({ fs, dir, gitdir, oid: parent })).commit;
    }
    // No update: the first install, the base row - unless the root is itself a
    // milestone (no base row).
    if (commit.message.includes(MILESTONE_TRAILER)) return null;
    return {
      changed: !(await sameCodeIgnoringVersion(repo, oid, at!)),
      row: { oid: at!, base: true, title: 'Original version' },
    };
  } catch {
    return null;
  }
}

/**
 * The oid a given history entry should be diffed against for its "View changes"
 * (its next-older entry): the following milestone, or the base for the oldest
 * real milestone, or the entry's git parent when it is the base/unknown.
 * Independent of pagination.
 */
export async function historyDiffBase(repo: RepoRef, oid: string): Promise<string | null> {
  const { milestones, root } = await milestoneLog(repo);
  if (!root) return null;
  const rootIsMilestone = milestones.some((c) => c.oid === root.oid);
  const i = milestones.findIndex((c) => c.oid === oid);
  if (i >= 0) {
    if (i + 1 < milestones.length) return milestones[i + 1].oid;
    return rootIsMilestone ? commitParent(repo, oid) : root.oid;
  }
  return commitParent(repo, oid); // the base (root) or an unknown oid: diff vs its git parent
}

/**
 * Restore a version WITHOUT losing anything after it: lay `oid`'s tree back
 * over the work tree (untracked files like data.db are left alone - checkout
 * only touches tracked paths) and commit a NEW milestone on top of the current
 * branch. The branch never moves backwards, so every later version stays
 * reachable in the history and the user can restore forward again. Returns the
 * new milestone oid (the caller promotes + applies it like any Apply). `title`
 * is the full milestone title the caller wants (e.g. "Restore: Original
 * version"), already localized by the shell - so this works uniformly for a
 * real milestone or the synthesized base (whose stored message is just a
 * housekeeping snapshot, not the shown title). The new milestone's tree IS
 * `oid`'s tree, verbatim: a file that is in the work tree but in no version
 * (e.g. one the app wrote while the restore started) is not swept into it - so
 * the restored version is exactly the one chosen (agent-git installedVersion
 * relies on it), and such a file stays an ordinary unreviewed change. The one
 * exception is `version`, the copy's next number (copy-version.ts): a restore
 * is a new state of the app, so its number goes up, never back.
 */
export async function restoreVersion(
  repo: RepoRef,
  oid: string,
  title: string,
  version: string | null = null,
): Promise<string> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  // Update the work tree + index to the target tree, but leave HEAD on the
  // current branch, so the milestone we commit next has the target's tree with
  // the current tip as its parent.
  await git.checkout({ fs, dir, gitdir, ref: oid, noUpdateHead: true, force: true });
  const { commit } = await git.readCommit({ fs, dir, gitdir, oid });
  return commitTreeOnTop(
    repo,
    commit.tree,
    await headOid(repo),
    title,
    [`${RESTORED_FROM_TRAILER}: ${oid}`],
    version,
  );
}

/**
 * Discard the pending changes: move the current branch back to oid (the applied
 * baseline) and hard-reset the working tree to it. Verified to revert
 * modifications, restore agent-deleted files, and remove agent-added files
 * (text + binary) - leaving the app exactly as it was running, so no backend
 * restart is needed.
 */
export async function discardTo(repo: RepoRef, oid: string): Promise<void> {
  const { dir, gitdir } = repo;
  const branch = await git.currentBranch({ fs, dir, gitdir, fullname: false });
  if (branch) {
    await git.writeRef({ fs, dir, gitdir, ref: `refs/heads/${branch}`, value: oid, force: true });
    await git.checkout({ fs, dir, gitdir, ref: branch, force: true });
  } else {
    await git.checkout({ fs, dir, gitdir, ref: oid, force: true });
  }
}
