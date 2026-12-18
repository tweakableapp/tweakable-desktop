// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-update.ts - replacing an installed app's copy with the version the user
// just installed.
//
// Installing a file of an app that is already installed asks the user to
// REPLACE the current version or cancel (install-flow.ts runInstallAppFlow). On
// Replace the receiver refreshes the app's `template/` and leaves an
// UPDATE-PENDING marker in the copy's core-owned private store (outside the
// agent's cage). The copy's OWN core then does the replacement - live when it
// is running (the instance-lock `update` command), else at its next launch,
// before the baseline is resolved:
//
//   1. snapshot the work tree (pending, unapplied edits stay reachable in the
//      history),
//   2. mirror the template over the work tree (mirrorTemplateIntoWorkTree):
//      every versioned file the template does not have is removed, every
//      template file is written; the user's data (data.db, window-state.json,
//      app-prefs.json) is not there - it lives in the copy's store
//      (app-data-dir.ts) - and a file of those names is never touched
//      (agent-git NEVER_TRACK),
//   3. give it the copy's next number (the copy's version is the user's own,
//      copy-version.ts: an update is a new state of the app, so it goes up),
//   4. commit ONE milestone "Update to version X" carrying the
//      TEMPLATE_VERSION_TRAILER, and make it the applied baseline - so the
//      History lists it and the previous version can be restored.
//
// The marker is the user's consent, written only by the receiver after an
// explicit Replace; the code it brings in is the template the receiver just
// verified + placed, so adopting it as the applied baseline is the same trust
// as a first install (never agent-reachable, like the History's restore).
//
// The user can also KEEP their changes (updateCopyKeepingChanges): the new
// version and the copy's changes are combined by a three-way merge
// (official-update.ts), and the result waits in the work tree as an ordinary
// pending change for the user's review; its Apply makes the update milestone.
// Every update records the official version it brought (OFFICIAL_REF + the
// milestone's OFFICIAL_COMMIT_TRAILER), the next update's base.
//
// hasChangesSinceInstall answers the modal's "this copy has changes made with
// the Assistant" warning.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import {
  NEVER_TRACK,
  commitMilestone,
  commitMilestoneAt,
  ensureRepo,
  headOid,
  snapshotWorkingTree,
  type RepoRef,
} from './agent-git';
import {
  commitOfficialVersion,
  listTemplateFiles,
  officialBaseOid,
  officialTrailers,
  placeForAssistant,
  planOfficialMerge,
  resolveWithChoices,
  treeOf,
  writePlanIntoWorkTree,
  type ConflictChoice,
  type FileChange,
  type MergeConflict,
} from './official-update';
import {
  bumpVersion,
  isCopyVersion,
  readJsonVersion,
  sameCodeIgnoringVersion,
  versionAt,
  writeWorkTreeVersion,
} from './copy-version';
import { pruneEmptyParents, realParentDirs, underRealDirs } from './tree-copy';

/**
 * The marker's name inside a copy's private store dir
 * (`<userData>/apps/<appId>/user-apps/<slug>`).
 */
export const UPDATE_PENDING_FILE = 'update-pending.json';

export interface UpdatePending {
  /**
   * The version the user chose to install (the template's), for the milestone
   * title; null if unknown.
   */
  version: string | null;
  requestedAt: number;
  /**
   * The user also chose to replace the copy's data with the file's: it is
   * staged in the store (data-replace.ts stagePendingData) and swapped in with
   * the update, while the app is stopped.
   */
  data: boolean;
  /**
   * False = a DATA-ONLY restore: the user opened their own backup of this app -
   * the staged data is swapped in and the copy's code is left as it is (no
   * template, no History entry).
   */
  code: boolean;
  /**
   * The user chose to KEEP their changes: the new version and the copy's
   * changes are combined (updateCopyKeepingChanges) instead of the copy being
   * replaced.
   */
  keepChanges: boolean;
}

export function writeUpdatePending(
  storeDir: string,
  version: string | null,
  data = false,
  code = true,
  keepChanges = false,
): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const rec: UpdatePending = { version, requestedAt: Date.now(), data, code, keepChanges };
  fs.writeFileSync(path.join(storeDir, UPDATE_PENDING_FILE), JSON.stringify(rec) + '\n');
}

/**
 * The pending update, or null (none / unreadable - a corrupt marker is treated
 * as none).
 */
export function readUpdatePending(storeDir: string): UpdatePending | null {
  try {
    const rec = JSON.parse(
      fs.readFileSync(path.join(storeDir, UPDATE_PENDING_FILE), 'utf8'),
    ) as Partial<UpdatePending>;
    if (!rec || typeof rec !== 'object') return null;
    return {
      version: typeof rec.version === 'string' && rec.version ? rec.version : null,
      requestedAt: typeof rec.requestedAt === 'number' ? rec.requestedAt : 0,
      data: rec.data === true,
      // A marker without the field is a code update.
      code: rec.code !== false,
      keepChanges: rec.keepChanges === true,
    };
  } catch {
    return null;
  }
}

export function clearUpdatePending(storeDir: string): void {
  fs.rmSync(path.join(storeDir, UPDATE_PENDING_FILE), { force: true });
}

/**
 * Make the work tree's code exactly the template's: write every template file
 * that differs, THEN remove every non-ignored file (versioned, or new and not
 * ignored) the template does not have. Removing last matters: the template's
 * .gitignore is then in force, so a file the work tree had hidden behind its
 * OWN .gitignore (which the template just replaced) is removed too, instead of
 * being staged into the update milestone as unreviewed code. Ignored files
 * (node_modules, build output) and the NEVER_TRACK runtime files stay. Returns
 * the written paths and the removed count.
 */
export async function mirrorTemplateIntoWorkTree(
  repo: RepoRef,
  templateDir: string,
): Promise<{ written: string[]; removed: number }> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const files = listTemplateFiles(templateDir);
  const written: string[] = [];
  for (const rel of files) {
    const src = path.join(templateDir, rel);
    const dst = path.join(dir, rel);
    const bytes = fs.readFileSync(src);
    realParentDirs(dir, rel);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dst);
    } catch {
      // missing: written below
    }
    if (st?.isFile() && fs.readFileSync(dst).equals(bytes)) continue;
    // Never write THROUGH whatever sits there (a symlink would land the bytes
    // outside the app folder).
    if (st && !st.isFile()) fs.rmSync(dst, { recursive: true, force: true });
    else if (st) fs.rmSync(dst, { force: true });
    fs.writeFileSync(dst, bytes);
    written.push(rel);
  }
  const keep = new Set(files);
  let removed = 0;
  for (const [filepath, , workdir] of await git.statusMatrix({ fs, dir, gitdir })) {
    if (workdir === 0 || NEVER_TRACK.has(filepath) || keep.has(filepath)) continue;
    if (!underRealDirs(dir, filepath)) continue;
    fs.rmSync(path.join(dir, filepath), { force: true });
    pruneEmptyParents(dir, path.join(dir, filepath));
    removed++;
  }
  return { written, removed };
}

/**
 * Replace the copy's code with the template and commit it as one "Update to
 * version X" milestone. `title` is the full, localized milestone title. When
 * the history has commits, the current work tree is committed first, so edits
 * that were never applied stay reachable in the history. The template is also
 * recorded as an official version (the next update's base). The copy keeps
 * its own numbering: the milestone carries its number raised by a patch (the
 * template's own, a copy with no number the core can raise). Returns the
 * milestone oid - the caller makes it the applied baseline (and promotes +
 * builds it).
 */
export async function updateCopyFromTemplate(
  repo: RepoRef,
  templateDir: string,
  version: string | null,
  title: string,
  log: (line: string) => void = () => {},
): Promise<string> {
  await ensureRepo(repo);
  if (await headOid(repo)) await snapshotWorkingTree(repo, 'Before update');
  const official = await commitOfficialVersion(repo, templateDir, version);
  const before = readWorkTreeVersion(repo);
  const { written, removed } = await mirrorTemplateIntoWorkTree(repo, templateDir);
  log(
    `[update] mirrored the installed version: ${written.length} file(s) written, ${removed} removed`,
  );
  // Stage what was written by CONTENT: the commit below stages by statusMatrix,
  // which trusts the index's cached stat - a same-size rewrite (a version bump
  // 1.0.3 -> 1.0.4) whose stat happened to match the snapshot's would read as
  // unchanged and the milestone would keep the old bytes. git.add hashes the
  // file, and skips one the (template's) .gitignore ignores.
  for (const filepath of written)
    await git.add({ fs, dir: repo.dir, gitdir: repo.gitdir, filepath });
  if (isCopyVersion(before)) await writeWorkTreeVersion(repo, bumpVersion(before, 'patch'));
  return commitMilestone(repo, title, officialTrailers(version, official));
}

/**
 * The version in the work tree's tweakable.json, or null.
 */
function readWorkTreeVersion(repo: RepoRef): string | null {
  try {
    return readJsonVersion(fs.readFileSync(path.join(repo.dir, 'tweakable.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * What updateCopyKeepingChanges did.
 *   - `updated`: the copy had no changes of its own - replaced by the new
 *     version, as updateCopyFromTemplate (`oid` = the milestone to apply);
 *     with `kept`, it had changes, but the combination leaves its code as it
 *     is (keptUpdateMilestone: nothing to review, the update is recorded at
 *     once);
 *   - `review`: the new version and the user's changes were combined into the
 *     work tree, a pending change for review (`reviewOid` = its commit,
 *     `changed` = the files it changes, `combined` = the files both sides
 *     changed, combined line by line);
 *   - `conflicts`: some files cannot be combined on their own - nothing was
 *     written;
 *   - `refused`: edits are waiting for review (`pending-edits`: apply or
 *     discard them first), or the copy's history has no official version to
 *     merge from (`no-base`: only a replace is possible).
 */
export type KeepChangesResult =
  | { kind: 'updated'; oid: string; officialOid: string; kept?: true }
  | {
      kind: 'review';
      reviewOid: string;
      officialOid: string;
      changed: string[];
      combined: string[];
    }
  | { kind: 'conflicts'; officialOid: string; baseOid: string; conflicts: MergeConflict[] }
  | { kind: 'refused'; reason: 'pending-edits' | 'no-base' };

/**
 * Update the copy to the new official version in `templateDir` and KEEP the
 * user's changes. `appliedOid` = the copy's applied baseline; `title` = the
 * localized milestone title used when the copy has no changes of its own
 * (then this is exactly updateCopyFromTemplate). Otherwise the official
 * version the copy came from, the applied copy and the new version are merged
 * (official-update.ts planOfficialMerge); a clean merge is written into the
 * work tree and committed (`reviewTitle`) as a pending change - the caller
 * records it (writeOfficialReview) so its Apply makes the update milestone. A
 * clean merge that leaves the copy's code as it is (the new version only
 * brought what the copy already has) has nothing to review: the update
 * milestone is made at once, titled `keptTitle`.
 */
export async function updateCopyKeepingChanges(
  repo: RepoRef,
  opts: {
    templateDir: string;
    version: string | null;
    appliedOid: string;
    title: string;
    keptTitle: string;
    reviewTitle: string;
    log?: (line: string) => void;
  },
): Promise<KeepChangesResult> {
  const log = opts.log ?? ((): void => {});
  await ensureRepo(repo);
  const head = await headOid(repo);
  if (head && (await treeOf(repo, head)) !== (await treeOf(repo, opts.appliedOid))) {
    return { kind: 'refused', reason: 'pending-edits' };
  }
  const baseOid = await officialBaseOid(repo, opts.appliedOid);
  if (!baseOid) return { kind: 'refused', reason: 'no-base' };
  if (await sameCodeIgnoringVersion(repo, baseOid, opts.appliedOid)) {
    const oid = await updateCopyFromTemplate(repo, opts.templateDir, opts.version, opts.title, log);
    const officialOid = await commitOfficialVersion(repo, opts.templateDir, opts.version);
    return { kind: 'updated', oid, officialOid };
  }
  const officialOid = await commitOfficialVersion(repo, opts.templateDir, opts.version);
  const plan = await planOfficialMerge(repo, {
    baseOid,
    mineOid: opts.appliedOid,
    incomingOid: officialOid,
  });
  log(
    `[update] merged the new version with this copy's changes: ${plan.changes.length} file(s) ` +
      `to change, ${plan.combined.length} combined, ${plan.conflicts.length} conflict(s)`,
  );
  if (plan.conflicts.length > 0) {
    return { kind: 'conflicts', officialOid, baseOid, conflicts: plan.conflicts };
  }
  const { reviewOid, changed } = await commitForReview(repo, plan.changes, opts.reviewTitle);
  const kept = await keptUpdateMilestone(repo, {
    reviewOid,
    appliedOid: opts.appliedOid,
    version: opts.version,
    officialOid,
    title: opts.keptTitle,
  });
  if (kept) {
    log('[update] the combination leaves the code as it is - recorded without a review');
    return { kind: 'updated', oid: kept, officialOid, kept: true };
  }
  return { kind: 'review', reviewOid, officialOid, changed, combined: plan.combined };
}

/**
 * When the combined update (`reviewOid`) leaves the copy's code exactly as
 * applied - the user kept their version of every file the new version
 * changed, or the copy already had its changes - a review would be empty:
 * nothing to Apply or Discard, and the update would never be recorded.
 * Instead the update milestone is made at once on that same code (its
 * official trailers make the new version the next update's base), the copy's
 * number raised by a patch as for a plain update (updateCopyFromTemplate).
 * Returns its oid - the caller applies it (a version-only change) - or null
 * when there is something to review.
 */
async function keptUpdateMilestone(
  repo: RepoRef,
  opts: {
    reviewOid: string;
    appliedOid: string;
    version: string | null;
    officialOid: string;
    title: string;
  },
): Promise<string | null> {
  if ((await treeOf(repo, opts.reviewOid)) !== (await treeOf(repo, opts.appliedOid))) return null;
  const current = await versionAt(repo, opts.appliedOid);
  return commitMilestoneAt(
    repo,
    opts.reviewOid,
    opts.title,
    officialTrailers(opts.version, opts.officialOid),
    isCopyVersion(current) ? bumpVersion(current, 'patch') : null,
  );
}

/**
 * Write `changes` into the work tree and commit them as a pending change
 * (not a milestone: the user's Apply makes that).
 */
async function commitForReview(
  repo: RepoRef,
  changes: readonly FileChange[],
  title: string,
): Promise<{ reviewOid: string; changed: string[] }> {
  const { written, removed } = writePlanIntoWorkTree(repo, changes);
  // Staged by CONTENT, as updateCopyFromTemplate does: a same-size rewrite
  // whose stat matches the index's cache would otherwise read as unchanged.
  for (const filepath of written)
    await git.add({ fs, dir: repo.dir, gitdir: repo.gitdir, filepath });
  const reviewOid = await snapshotWorkingTree(repo, title);
  return { reviewOid, changed: [...written, ...removed].sort() };
}

/**
 * Go on with an update that could not be combined on its own
 * (updateCopyKeepingChanges' `conflicts`): the merge of `baseOid` (the
 * official version the copy came from), `appliedOid` (the copy) and
 * `officialOid` (the new version) is computed again and written into the work
 * tree as a pending change for review - each conflict decided by `choices`
 * (path -> keep mine / take the new version's), or, with `choices` null,
 * left for the Assistant to finish (official-update.ts placeForAssistant:
 * text files hold their conflict markers). Refused while edits wait for
 * review. `conflicts` = the conflicts it was computed with. Choices that
 * leave the copy's code as it is (Keep mine everywhere, nothing else new)
 * have nothing to review: `updated` - the update milestone, titled `title`
 * (keptUpdateMilestone), for the caller to apply.
 */
export async function resolveOfficialConflicts(
  repo: RepoRef,
  opts: {
    baseOid: string;
    officialOid: string;
    appliedOid: string;
    choices: Readonly<Record<string, ConflictChoice>> | null;
    version: string | null;
    title: string;
    reviewTitle: string;
  },
): Promise<
  | { kind: 'review'; reviewOid: string; changed: string[]; conflicts: MergeConflict[] }
  | { kind: 'updated'; oid: string }
  | { kind: 'refused'; reason: 'pending-edits' }
> {
  await ensureRepo(repo);
  const head = await headOid(repo);
  if (head && (await treeOf(repo, head)) !== (await treeOf(repo, opts.appliedOid))) {
    return { kind: 'refused', reason: 'pending-edits' };
  }
  const plan = await planOfficialMerge(repo, {
    baseOid: opts.baseOid,
    mineOid: opts.appliedOid,
    incomingOid: opts.officialOid,
  });
  const changes = opts.choices ? resolveWithChoices(plan, opts.choices) : placeForAssistant(plan);
  const { reviewOid, changed } = await commitForReview(repo, changes, opts.reviewTitle);
  const kept = await keptUpdateMilestone(repo, {
    reviewOid,
    appliedOid: opts.appliedOid,
    version: opts.version,
    officialOid: opts.officialOid,
    title: opts.title,
  });
  if (kept) return { kind: 'updated', oid: kept };
  return { kind: 'review', reviewOid, changed, conflicts: plan.conflicts };
}

/**
 * Whether the copy holds changes of its own since its code last came from an
 * installed version: edits waiting for review (HEAD's tree differs from the
 * applied one), or an applied tree that differs from the untouched official
 * version it descends from (officialBaseOid), the copy's own version number
 * aside (copy-version.ts). No applied baseline (never
 * launched) = no changes. Throws on an unreadable history (the caller then
 * words the modal for the safe side).
 */
export async function hasChangesSinceInstall(
  repo: RepoRef,
  appliedOid: string | null,
): Promise<boolean> {
  if (!appliedOid) return false;
  const head = await headOid(repo);
  const applied = await treeOf(repo, appliedOid);
  if (head && head !== appliedOid && (await treeOf(repo, head)) !== applied) return true;
  const base = await officialBaseOid(repo, appliedOid);
  // No official version to compare with (the root is itself a milestone):
  // changes, for the safe side.
  if (!base) return true;
  return !(await sameCodeIgnoringVersion(repo, base, appliedOid));
}
