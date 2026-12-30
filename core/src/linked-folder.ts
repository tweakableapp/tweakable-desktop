// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// linked-folder.ts - the per-copy LINKED FOLDER: how a user keeps a copy of the
// app in HIS OWN version control (GitHub / Bitbucket / SVN / Mercurial / ...)
// with the tool they like, without the Core shipping (or requiring) a VCS
// client.
//
// The user links each copy to an ordinary folder they own, OUTSIDE every cage
// scope (linked-folder-actions.ts checks that). Two moves, both plain file
// copies - the Core never runs a VCS against the folder:
//
//   - EXPORT (Core -> folder), after every Apply: the APPLIED commit's tracked
//     files are written into the folder, incrementally from the last exported
//     commit. Only approved code ever lands there, the user's own extra files
//     (README, LICENSE, CI config) and their VCS metadata are never touched,
//     and a file the user edited in the folder is never silently overwritten:
//     the export stops and reports a CONFLICT (drift) unless the user chose
//     "Overwrite".
//   - IMPORT (folder -> work tree): the folder's files replace the copy's
//     source in the WORK TREE, where they become an ordinary pending change -
//     reviewed + applied like an agent edit. Nothing from the folder ever runs
//     before that human approval (the gate stays the single door).
//
// Runtime-neutral by design: "export the approved tree to a folder, import
// through the gate" needs no Node/Electron specifics. Electron-free (fs +
// isomorphic-git only) so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import git from 'isomorphic-git';
import { NEVER_TRACK, type RepoRef } from './agent-git';
import { DATA_DUMP_META_FILE } from './data-dump';
import { errorText } from './error-text';
import { pruneEmptyParents } from './tree-copy';
import type { ContextServer } from './context-server';
import type { Translate } from './i18n';

/**
 * Version-control METADATA the Core never writes, deletes or reads in a linked
 * folder. Any path with one of these as a segment is the user's VCS state -
 * their hooks, config, credentials - not app source. Matched case-insensitively
 * on case-insensitive file systems (Windows, default macOS).
 */
const VCS_METADATA = [
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.jj',
  '.pijul',
  '_darcs',
  'CVS',
  '.fslckout',
  '_FOSSIL_',
  '.p4config',
];
const VCS_EXACT = new Set(VCS_METADATA);
const VCS_LOWER = new Set(VCS_METADATA.map((n) => n.toLowerCase()));

/**
 * Whether an app-relative path (either separator) is, or lies inside, VCS
 * metadata.
 */
export function isVcsMetadataPath(rel: string, caseInsensitive = false): boolean {
  return rel
    .split(/[\\/]/)
    .some((seg) => (caseInsensitive ? VCS_LOWER.has(seg.toLowerCase()) : VCS_EXACT.has(seg)));
}

/**
 * Files that are never synced either way, whatever the app's .gitignore says:
 * the clutter an OS or an editor drops into any folder it opens (Finder's
 * .DS_Store, KDE's .directory, a Vim swap file), and .env files - secrets must
 * never reach the agent-readable work tree or the user's remote.
 * Without this, opening the folder in a file manager would keep offering a
 * ".DS_Store" to import.
 */
const NEVER_SYNC_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'ehthumbs.db',
  'desktop.ini',
  '.directory',
]);
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

export function isNeverSyncPath(rel: string): boolean {
  const name = (rel.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (NEVER_SYNC_NAMES.has(name)) return true;
  if (name.startsWith('._')) return true; // macOS AppleDouble (resource forks on non-APFS drives)
  // Vim, Emacs
  if (/^\..+\.sw[a-p]$/.test(name) || name.endsWith('~') || /^\.#|^#.*#$/.test(name)) return true;
  return (name === '.env' || name.startsWith('.env.')) && !ENV_EXAMPLES.has(name);
}

/**
 * `tweakable-data/` at the folder's top: the app's DATA written by the Core for
 * "Commit the data too" (data-dump.ts, linked-data.ts) - Core-owned, never app
 * source. Excluded in BOTH directions:
 * Import never brings it into the app (the caged agent must not read the data,
 * and Export would ship it as code), and an export never writes nor deletes it
 * (an app file of that name is not exported either). Matched without case: a
 * case-insensitive file system holds one folder for both spellings.
 */
export const DATA_DUMP_FOLDER = 'tweakable-data';

export function isDataDumpPath(rel: string): boolean {
  return (rel.split(/[\\/]/)[0] ?? '').toLowerCase() === DATA_DUMP_FOLDER;
}

/**
 * How many folders directly under a shared folder are looked into for a dump.
 */
const DUMP_SEARCH_MAX_CHILDREN = 2000;

/**
 * A data dump (a `tweakable-data/` folder holding its meta.json - what tells a
 * dump from any folder of that name: every row of an app's data, as text) in
 * or around `dir`, or null. A folder shared with
 * the assistant must hold none - a linked folder cannot be shared at all, but
 * a COPY of one can sit anywhere (a second clone of the repository, a folder
 * that was linked before, a backup). Found: `dir` is a dump or inside one, a
 * dump at its root, a dump in a folder directly under it (a clone inside a
 * shared "projects" folder). Not searched deeper (a whole tree walk at every
 * launch): "Commit the data too" says so in its own words. A link is never
 * followed: the cage refuses what it points to outside the shared folder.
 */
export function dataDumpNear(dir: string): string | null {
  const isDump = (p: string): boolean => {
    try {
      return fs.statSync(path.join(p, DATA_DUMP_META_FILE)).isFile();
    } catch {
      return false;
    }
  };
  for (let d = path.resolve(dir); ;) {
    if (path.basename(d).toLowerCase() === DATA_DUMP_FOLDER && isDump(d)) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const dumpIn = (folder: string, list: fs.Dirent[]): string | null => {
    for (const e of list) {
      if (!e.isDirectory() || e.name.toLowerCase() !== DATA_DUMP_FOLDER) continue;
      const p = path.join(folder, e.name);
      if (isDump(p)) return p;
    }
    return null;
  };
  const atRoot = dumpIn(dir, entries);
  if (atRoot) return atRoot;
  let looked = 0;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (++looked > DUMP_SEARCH_MAX_CHILDREN) break;
    const child = path.join(dir, e.name);
    try {
      const found = dumpIn(child, fs.readdirSync(child, { withFileTypes: true }));
      if (found) return found;
    } catch {
      /* a folder that cannot be listed: nothing the cage can read either */
    }
  }
  return null;
}

/**
 * The app manifest every Tweakable app carries at its root. A folder that holds
 * one already holds an app: linking it offers Import instead of a blind export
 * over it.
 */
export const APP_MANIFEST = 'tweakable.json';

/**
 * The `slug` (and display `name`) in `dir`'s manifest, or nulls when there is
 * none / it is unreadable. The slug is the installed app's (a "New app" made
 * from the starter keeps the starter's), so the same app on another computer
 * has the same one, and a different slug means a different app.
 */
export function readAppIdentity(dir: string): { slug: string | null; name: string | null } {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, APP_MANIFEST), 'utf8')) as Record<
      string,
      unknown
    >;
    return {
      slug: typeof j.slug === 'string' && j.slug ? j.slug : null,
      name: typeof j.name === 'string' && j.name ? j.name : null,
    };
  } catch {
    return { slug: null, name: null };
  }
}

/**
 * A Git merge / rebase / cherry-pick / revert stopped half-way in `folder`
 * (plain file checks in its `.git`, no git run - a `.git` FILE is a worktree's
 * "gitdir:" pointer). Its files are then a mix of both sides, so they are not
 * imported until the user finishes or aborts it with their Git tool.
 */
export type VcsOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export function vcsOperationInProgress(folder: string): VcsOperation | null {
  let gitDir = path.join(folder, '.git');
  try {
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(folder, m[1]);
    }
  } catch {
    return null;
  }
  const has = (n: string) => fs.existsSync(path.join(gitDir, n));
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  return null;
}

/**
 * A text file still holding a merge conflict's markers (left by Git, SVN,
 * Mercurial, a `git stash pop`): a "<<<<<<< ", a "=======" and a ">>>>>>> "
 * line, in that order.
 */
export function hasConflictMarkers(buf: Buffer): boolean {
  if (!isText(buf)) return false;
  return /^<{7}(?: |$)[^]*?^={7}$[^]*?^>{7}(?: |$)/m.test(
    buf.toString('utf8').replace(/\r\n/g, '\n'),
  );
}

/**
 * On a case-insensitive file system: the name `rel`'s last segment has ON DISK
 * under `root` when it differs only by case (`Foo.svelte` for `foo.svelte`),
 * else null. A case-only rename must rename that entry - a write would keep the
 * old name, and deleting the old name would delete the file itself.
 */
function caseMateOnDisk(root: string, rel: string): string | null {
  const segs = rel.split('/');
  const name = segs.pop() ?? '';
  try {
    const hit = fs
      .readdirSync(path.join(root, ...segs))
      .find((n) => n !== name && n.toLowerCase() === name.toLowerCase());
    return hit ? [...segs, hit].join('/') : null;
  } catch {
    return null;
  }
}

/**
 * Git's own binary heuristic: a NUL byte in the first 8000 bytes.
 */
function isText(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

const toLf = (buf: Buffer): Buffer =>
  Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

/**
 * Same content, ignoring CRLF vs LF in text files: a VCS that rewrites line
 * endings on checkout (SVN svn:eol-style=native, Mercurial's eol extension, Git
 * core.autocrlf) must not look like a user edit.
 */
export function sameContent(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  if (!isText(a) || !isText(b)) return false;
  return toLf(a).equals(toLf(b));
}

/**
 * The file at `abs`, or null when absent. A DIRECTORY where a file is expected
 * reads as a non-null marker the comparisons never match (so it surfaces as a
 * conflict, never as "absent").
 */
const DIR_MARKER = Buffer.from('\0<directory>');

function readOrNull(abs: string): Buffer | null {
  try {
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) return DIR_MARKER;
    if (st.isSymbolicLink()) return DIR_MARKER; // never follow (or overwrite through) a link
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

/**
 * A tracked blob of one commit: its blob oid + git mode ('100644' / '100755' /
 * ...).
 */
interface TreeFile {
  oid: string;
  mode: string;
}

async function treeFiles(repo: RepoRef, oid: string): Promise<Map<string, TreeFile>> {
  const { dir, gitdir } = repo;
  const out = new Map<string, TreeFile>();
  await git.walk({
    fs,
    dir,
    gitdir,
    trees: [git.TREE({ ref: oid })],
    map: async (filepath, [entry]) => {
      if (filepath === '.') return true;
      if (!entry) return null;
      const type = await entry.type();
      if (type === 'tree') return true;
      if (type !== 'blob') return null;
      out.set(filepath, { oid: await entry.oid(), mode: (await entry.mode()).toString(8) });
      return null;
    },
  });
  return out;
}

/**
 * Git's blob id of `content` - equal to a tree entry's oid exactly when the
 * bytes are equal, so a file unchanged since the last export is recognized
 * without reading its blob back from the repository.
 */
function blobOid(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

async function readBlob(repo: RepoRef, oid: string): Promise<Buffer> {
  const { blob } = await git.readBlob({ fs, dir: repo.dir, gitdir: repo.gitdir, oid });
  return Buffer.from(blob);
}

/**
 * `content` is the blob `file` (or the same text but for CRLF vs LF).
 */
async function sameAsBlob(repo: RepoRef, content: Buffer, file: TreeFile): Promise<boolean> {
  return blobOid(content) === file.oid || sameContent(content, await readBlob(repo, file.oid));
}

/**
 * Is commit `oid` in `tipOid`'s history (or `tipOid` itself)? False when it
 * can't tell (an unknown commit, a history too long to walk).
 */
export async function inHistory(
  repo: RepoRef,
  tipOid: string | null,
  oid: string,
): Promise<boolean> {
  if (!tipOid) return false;
  if (oid === tipOid) return true;
  try {
    return await git.isDescendent({
      fs,
      dir: repo.dir,
      gitdir: repo.gitdir,
      oid: tipOid,
      ancestor: oid,
      depth: 2000,
    });
  } catch {
    return false;
  }
}

/**
 * The trees of the IMPORTS (commits that brought the folder in, since the last
 * export) that `tipOid` builds on: the folder holds those versions too. A
 * discarded import (the branch was reset before it) is not in the tip's
 * history, so it does not count - the folder's change is new again.
 */
async function importTrees(
  repo: RepoRef,
  tipOid: string | null,
  importedOids: readonly string[],
): Promise<Map<string, TreeFile>[]> {
  const out: Map<string, TreeFile>[] = [];
  for (const oid of importedOids) {
    if (await inHistory(repo, tipOid, oid)) out.push(await treeFiles(repo, oid));
  }
  return out;
}

/**
 * Does the folder's `current` content of `rel` (null = absent) match one of the
 * `known` versions of it - the last export, then the imports since? Absent
 * matches a version that lacks the file.
 */
async function knownInFolder(
  repo: RepoRef,
  known: readonly Map<string, TreeFile>[],
  rel: string,
  current: Buffer | null,
): Promise<boolean> {
  for (const tree of known) {
    const file = tree.get(rel);
    if (!file) {
      if (current === null) return true;
    } else if (
      current !== null &&
      current !== DIR_MARKER &&
      (await sameAsBlob(repo, current, file))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Regular files only: a symlink (120000) or submodule (160000) never crosses
 * into the user's folder, mirroring the approval airgap's own refusal
 * (agent-git.ts promoteTreeToDir).
 */
const SAFE_MODES = new Set(['100644', '100755']);

/**
 * Resolve a tracked path inside the folder, refusing anything that escapes it.
 */
function insideAbs(context: Translate, root: string, rel: string): string {
  const abs = path.resolve(root, rel);
  if (abs === root || !abs.startsWith(root + path.sep)) {
    throw new Error(
      context.t(
        `refusing "${rel}": the path escapes the linked folder`,
        `refus de « ${rel} » : le chemin sort du dossier lié`,
        `„${rel}“ abgelehnt: Der Pfad führt aus dem verknüpften Ordner heraus`,
        `se rechaza “${rel}”: la ruta sale de la carpeta vinculada`,
        `「${rel}」を拒否しました：パスがリンクされたフォルダーの外を指しています`,
      ),
    );
  }
  return abs;
}

/**
 * Create `abs`'s parent dirs and make sure the real parent is still inside the
 * folder (a symlinked subfolder must not redirect a write outside it).
 */
function ensureParentInside(context: Translate, root: string, realRoot: string, abs: string): void {
  const parent = path.dirname(abs);
  fs.mkdirSync(parent, { recursive: true });
  const realParent = fs.realpathSync.native(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    const rel = path.relative(root, abs);
    throw new Error(
      context.t(
        `refusing "${rel}": its folder leads outside the linked folder`,
        `refus de « ${rel} » : son dossier mène hors du dossier lié`,
        `„${rel}“ abgelehnt: Der übergeordnete Ordner führt aus dem verknüpften Ordner heraus`,
        `se rechaza “${rel}”: su carpeta lleva fuera de la carpeta vinculada`,
        `「${rel}」を拒否しました：そのフォルダーがリンクされたフォルダーの外につながっています`,
      ),
    );
  }
}

function applyMode(abs: string, mode: string): void {
  if (process.platform === 'win32') return; // no POSIX exec bit to carry
  try {
    fs.chmodSync(abs, mode === '100755' ? 0o755 : 0o644);
  } catch {
    /*
     * best-effort: a mode the file system refuses is not worth failing the
     * export
     */
  }
}

export type ExportResult =
  | { ok: true; written: string[]; deleted: string[]; skipped: string[] }
  | { ok: false; conflicts: string[] };

/**
 * EXPORT the applied commit `toOid` into the linked folder, incrementally from
 * `fromOid` (the commit last exported there; null = never exported, so nothing
 * is known to delete). Only files that CHANGED between the two are touched -
 * unless `full`: then EVERY file of `toOid` is checked against the folder and a
 * missing one is restored (the user's "Update the folder now" after emptying
 * it, e.g. to run `git init` first). The automatic export after an Apply stays
 * incremental, so a file the user deleted in the folder on purpose (to import
 * that deletion later) is not brought back behind their back; a file whose
 * folder content matches neither its last-exported version nor the new one was
 * edited (or deleted) by the user and not imported - a CONFLICT. With conflicts
 * and no `force`, NOTHING is written (all-or-nothing, so the folder is never
 * left half-updated by a refused export). `force` = the user's explicit
 * "Overwrite the folder" - which still never removes a folder or link of the
 * user's standing where an app file goes (reported in `skipped`). Throws on an
 * I/O failure (a read-only file under Perforce, a full disk) with the offending
 * path in the message. `importedOids` = the commits that imported the folder
 * since `fromOid` was exported: the folder holds those versions too (the ones
 * `toOid` builds on - a discarded import is not), so a file still as imported
 * is the Core's, not a user edit (no conflict when the app changed it since),
 * and a file an import touched is checked even when `toOid` has it as `fromOid`
 * had (the app changed it back).
 */
export async function exportToFolder(opts: {
  context: Translate;
  repo: RepoRef;
  fromOid: string | null;
  toOid: string;
  folder: string;
  force?: boolean;
  full?: boolean;
  caseInsensitive?: boolean;
  importedOids?: readonly string[];
}): Promise<ExportResult> {
  const { context, repo, fromOid, toOid } = opts;
  const { force = false, full = false, caseInsensitive = false } = opts;
  const root = path.resolve(opts.folder);
  if (!fs.statSync(root).isDirectory())
    throw new Error(
      context.t(
        'the linked folder is not a folder',
        "le dossier lié n'est pas un dossier",
        'der verknüpfte Ordner ist kein Ordner',
        'la carpeta vinculada no es una carpeta',
        'リンクされたフォルダーがフォルダーではありません',
      ),
    );
  const realRoot = fs.realpathSync.native(root);
  const next = await treeFiles(repo, toOid);
  const prev = fromOid ? await treeFiles(repo, fromOid) : new Map<string, TreeFile>();
  const imported = await importTrees(repo, toOid, opts.importedOids ?? []);
  const known = [prev, ...imported];
  const sameIn = (tree: Map<string, TreeFile>, rel: string, file: TreeFile): boolean => {
    const f = tree.get(rel);
    return !!f && f.oid === file.oid && f.mode === file.mode;
  };

  const skipped: string[] = [];
  const writes: {
    rel: string;
    abs: string;
    file: TreeFile;
    content: Buffer;
    current: Buffer | null;
  }[] = [];
  const deletes: { rel: string; abs: string; current: Buffer }[] = [];
  const conflicts: string[] = [];

  // Case-insensitive file system: the lowercased paths of `toOid`, so a file
  // renamed only by case (Foo.svelte -> foo.svelte) is moved, never deleted as
  // "gone" (that would delete the file itself).
  const nextLower = new Set(caseInsensitive ? [...next.keys()].map((p) => p.toLowerCase()) : []);
  const gone = new Set(known.flatMap((tree) => [...tree.keys()]));
  for (const [rel, file] of next) {
    if (
      isVcsMetadataPath(rel, caseInsensitive) ||
      isNeverSyncPath(rel) ||
      isDataDumpPath(rel) ||
      !SAFE_MODES.has(file.mode)
    ) {
      skipped.push(rel);
      continue;
    }
    // Renamed only by case since a known version: the folder's file still has
    // the old name.
    const renamedFrom = caseInsensitive
      ? [...gone].find((p) => p !== rel && !next.has(p) && p.toLowerCase() === rel.toLowerCase())
      : undefined;
    // Incremental: not changed since the last export, nor since an import.
    const unchanged = known.every((tree) => sameIn(tree, rel, file));
    if (unchanged && !full && !renamedFrom) continue;
    const abs = insideAbs(context, root, rel);
    const content = await readBlob(repo, file.oid);
    const current = readOrNull(abs);
    // Already the new content (an import being applied back, or a re-run) -
    // nothing to resolve.
    const upToDate = current !== null && sameContent(current, content);
    // Still as last exported or imported (absent where that version lacked it),
    // or - in a full pass - a MISSING file, restored without asking: writing it
    // loses nothing of the user's.
    const untouched =
      (current === null && full) ||
      (await knownInFolder(repo, known, rel, current)) ||
      (!!renamedFrom && (await knownInFolder(repo, known, renamedFrom, current)));
    if (!upToDate && !untouched) conflicts.push(rel);
    writes.push({ rel, abs, file, content, current });
  }
  // Removed from the app: what was exported, or imported, and is not in
  // `toOid`.
  for (const rel of [...gone].sort()) {
    if (
      next.has(rel) ||
      isVcsMetadataPath(rel, caseInsensitive) ||
      isNeverSyncPath(rel) ||
      isDataDumpPath(rel)
    )
      continue;
    if (nextLower.has(rel.toLowerCase())) continue; // renamed only by case: moved by its write

    const abs = insideAbs(context, root, rel);
    const current = readOrNull(abs);
    if (current === null) continue; // already gone
    if (!(await knownInFolder(repo, known, rel, current))) conflicts.push(rel);
    deletes.push({ rel, abs, current });
  }

  if (conflicts.length > 0 && !force) return { ok: false, conflicts: conflicts.sort() };

  const written: string[] = [];
  const deleted: string[] = [];
  for (const w of writes) {
    // A folder (or link) of the user's where an app file goes: never removed,
    // even when forced - the file is reported as skipped instead.
    if (w.current === DIR_MARKER) {
      skipped.push(w.rel);
      continue;
    }
    // A case-insensitive file system holding the file under another case:
    // rename it first, so the folder ends up with the app's name (the user's
    // VCS then sees the rename).
    const mate = caseInsensitive && w.current !== null ? caseMateOnDisk(root, w.rel) : null;
    if (mate) {
      try {
        fs.renameSync(insideAbs(context, root, mate), w.abs);
      } catch (err) {
        const why = errorText(err, context);
        throw new Error(
          context.t(
            `could not rename "${mate}" in the linked folder: ${why}`,
            `impossible de renommer « ${mate} » dans le dossier lié : ${why}`,
            `„${mate}“ konnte im verknüpften Ordner nicht umbenannt werden: ${why}`,
            `no se pudo cambiar el nombre de “${mate}” en la carpeta vinculada: ${why}`,
            `リンクされたフォルダー内の「${mate}」の名前を変更できませんでした：${why}`,
          ),
          { cause: err },
        );
      }
      if (sameContent(w.current!, w.content)) {
        applyMode(w.abs, w.file.mode);
        written.push(w.rel);
        continue;
      }
    }
    // Equal bytes, or equal but for line endings the user's VCS chose: keep the
    // user's file as-is (and its mtime) - only a mode change still needs
    // applying.
    if (w.current !== null && sameContent(w.current, w.content)) {
      applyMode(w.abs, w.file.mode);
      continue;
    }
    try {
      ensureParentInside(context, root, realRoot, w.abs);
      fs.writeFileSync(w.abs, w.content);
    } catch (err) {
      const why = errorText(err, context);
      throw new Error(
        context.t(
          `could not write "${w.rel}" in the linked folder: ${why}`,
          `impossible d'écrire « ${w.rel} » dans le dossier lié : ${why}`,
          `„${w.rel}“ konnte nicht in den verknüpften Ordner geschrieben werden: ${why}`,
          `no se pudo escribir “${w.rel}” en la carpeta vinculada: ${why}`,
          `リンクされたフォルダーに「${w.rel}」を書き込めませんでした：${why}`,
        ),
        { cause: err },
      );
    }
    applyMode(w.abs, w.file.mode);
    written.push(w.rel);
  }
  for (const d of deletes) {
    if (d.current === DIR_MARKER) {
      skipped.push(d.rel); // the same: a user's folder/link is never deleted
      continue;
    }
    try {
      fs.rmSync(d.abs, { force: true });
    } catch (err) {
      const why = errorText(err, context);
      throw new Error(
        context.t(
          `could not delete "${d.rel}" in the linked folder: ${why}`,
          `impossible de supprimer « ${d.rel} » dans le dossier lié : ${why}`,
          `„${d.rel}“ konnte im verknüpften Ordner nicht gelöscht werden: ${why}`,
          `no se pudo eliminar “${d.rel}” en la carpeta vinculada: ${why}`,
          `リンクされたフォルダー内の「${d.rel}」を削除できませんでした：${why}`,
        ),
        { cause: err },
      );
    }
    pruneEmptyParents(root, d.abs);
    deleted.push(d.rel);
  }
  return { ok: true, written: written.sort(), deleted: deleted.sort(), skipped: skipped.sort() };
}

/**
 * What a folder holds, for the link step: whether it exists, whether it already
 * holds an app (its manifest) - and whether that is ANOTHER app than the one in
 * `ownDir` (its slug differs: Import is refused then) - and whether it holds
 * anything besides VCS metadata and never-synced clutter.
 */
export interface FolderSummary {
  exists: boolean;
  holdsApp: boolean;
  otherApp: { slug: string; name: string | null } | null;
  /**
   * nothing but VCS metadata / clutter (or nothing at all)
   */
  empty: boolean;
}

export function summarizeFolder(
  folder: string,
  caseInsensitive = false,
  ownDir?: string,
): FolderSummary {
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return { exists: false, holdsApp: false, otherApp: null, empty: true };
  }
  const own = names.filter(
    (n) => !isVcsMetadataPath(n, caseInsensitive) && !isNeverSyncPath(n) && !isDataDumpPath(n),
  );
  const holdsApp = fs.existsSync(path.join(folder, APP_MANIFEST));
  const theirs = holdsApp ? readAppIdentity(folder) : { slug: null, name: null };
  const ours = ownDir ? readAppIdentity(ownDir).slug : null;
  return {
    exists: true,
    holdsApp,
    otherApp:
      theirs.slug && ours && theirs.slug !== ours ? { slug: theirs.slug, name: theirs.name } : null,
    empty: own.length === 0,
  };
}

/**
 * Bounds for an import walk: a folder this big is almost surely the wrong one
 * (a home folder, a node_modules that slipped past .gitignore), and a single
 * huge file is not app source.
 */
export const IMPORT_MAX_FILES = 20_000;
export const IMPORT_MAX_FILE_BYTES = 50 * 1024 * 1024;

export type ImportResult =
  | {
      ok: true;
      written: string[];
      /**
       * the written paths the work tree did not hold before
       */
      added: string[];
      deleted: string[];
      /**
       * Written or deleted paths the APP changed too since the last export
       * (delta mode): the folder's version replaces the app's newer one, so the
       * UI says so before the user imports.
       */
      bothChanged: string[];
      skipped: { path: string; reason: 'symlink' | 'too-large' }[];
    }
  | { ok: false; reason: 'not-an-app' | 'too-many-files' }
  | { ok: false; reason: 'other-app'; slug: string; name: string | null }
  | { ok: false; reason: 'vcs-busy'; operation: VcsOperation }
  | { ok: false; reason: 'conflict-markers'; files: string[] };

/**
 * IMPORT the linked folder's files into the copy's WORK TREE, so they become a
 * pending change for the usual review + Apply. The folder IS the app: every
 * folder file is considered (the user's own README, LICENSE, CI config too)
 * except VCS metadata, what the folder's own .gitignore (the app's) ignores,
 * the never-tracked runtime files (data.db, ...), the never-synced clutter +
 * .env files (isNeverSyncPath) and symlinks; CRLF vs LF alone is never a
 * difference. Two modes, by `baseOid`:
 *   - baseOid = the commit LAST EXPORTED into the folder (the usual case): a
 *     DELTA. Only what changed in the folder SINCE that export comes in - a
 *     file edited or added there is written, a file deleted there is deleted -
 *     and everything else keeps the copy's own version. So an import never
 *     reverts the copy's newer applied changes that have not reached the folder
 *     yet (an export stopped by a conflict, or "Update the folder on every
 *     Apply" turned off). A file changed on BOTH sides takes the folder's
 *     version; it is listed in `bothChanged` so the UI warns first, and the
 *     review shows it.
 *   - baseOid = null (nothing exported there yet: a folder linked with
 *     "Import", e.g. cloned from the user's repo on another computer): a
 *     MIRROR - the copy's source becomes the folder's, and a file tracked at
 *     HEAD that is ABSENT from the folder is deleted.
 * In both, a path that is in the folder but was skipped (ignored, a symlink,
 * too large) is never deleted, and text files land with LF line endings unless
 * the work tree's own version uses CRLF. On a case-insensitive file system a
 * file renamed only by case in the folder is renamed in the work tree.
 * The changes are STAGED (git add/remove) so the caller's snapshot commits them
 * even inside one mtime tick (the "racy git" stat cache would otherwise hide a
 * same-size rewrite). Nothing is committed here.
 * Refused, touching nothing: a folder that holds no app manifest (importing an
 * unrelated folder would delete the app), or ANOTHER app's (its slug differs),
 * a Git merge / rebase / ... stopped half-way in it, and a file to import that
 * still holds conflict markers. `dryRun` = only report what an import would
 * write / delete, touching nothing (the "Git" button's probe and the Git
 * dialog's list of changes to import). `importedOids` = the earlier imports
 * since that export (exportToFolder's): a folder file still as one of them
 * brought it in (and a file it deleted) is not a new change - unless that
 * import was discarded since (not in HEAD's history), when it is offered again.
 */
export async function importFromFolder(opts: {
  repo: RepoRef;
  folder: string;
  baseOid?: string | null;
  importedOids?: readonly string[];
  caseInsensitive?: boolean;
  dryRun?: boolean;
  maxFiles?: number;
  maxFileBytes?: number;
}): Promise<ImportResult> {
  const { repo, caseInsensitive = false, dryRun = false } = opts;
  const maxFiles = opts.maxFiles ?? IMPORT_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? IMPORT_MAX_FILE_BYTES;
  const root = path.resolve(opts.folder);
  if (!fs.existsSync(path.join(root, APP_MANIFEST))) return { ok: false, reason: 'not-an-app' };
  const { dir, gitdir } = repo;
  const theirs = readAppIdentity(root);
  const ours = readAppIdentity(dir);
  if (theirs.slug && ours.slug && theirs.slug !== ours.slug) {
    return { ok: false, reason: 'other-app', slug: theirs.slug, name: theirs.name };
  }
  const operation = vcsOperationInProgress(root);
  if (operation) return { ok: false, reason: 'vcs-busy', operation };

  // Walk the folder (never following links), honoring its .gitignore files.
  const files = new Map<string, number>(); // rel -> mode bits
  const skipped: { path: string; reason: 'symlink' | 'too-large' }[] = [];
  const ignored = (rel: string, isDir: boolean): Promise<boolean> =>
    git.isIgnored({ fs, dir: root, gitdir, filepath: isDir ? `${rel}/` : rel });
  const walk = async (relDir: string): Promise<boolean> => {
    const absDir = relDir ? path.join(root, relDir) : root;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (isVcsMetadataPath(rel, caseInsensitive) || isNeverSyncPath(rel) || isDataDumpPath(rel))
        continue;
      if (ent.isSymbolicLink()) {
        skipped.push({ path: rel, reason: 'symlink' });
        continue;
      }
      if (ent.isDirectory()) {
        if (await ignored(rel, true)) continue;
        if (!(await walk(rel))) return false;
        continue;
      }
      if (!ent.isFile()) continue;
      if (NEVER_TRACK.has(rel) || (await ignored(rel, false))) continue;
      const st = fs.statSync(path.join(root, rel));
      if (st.size > maxFileBytes) {
        skipped.push({ path: rel, reason: 'too-large' });
        continue;
      }
      files.set(rel, st.mode);
      if (files.size > maxFiles) return false;
    }
    return true;
  };
  if (!(await walk(''))) return { ok: false, reason: 'too-many-files' };
  const base = opts.baseOid ? await treeFiles(repo, opts.baseOid) : null;
  const head = await git.resolveRef({ fs, dir, gitdir, ref: 'HEAD' }).catch(() => null);
  const imported = await importTrees(repo, head, opts.importedOids ?? []);
  // The versions the folder is known to hold: the app changed a file since when
  // its work-tree content matches none of them (delta mode only - a mirror
  // replaces everything by design).
  const known = base ? [base, ...imported] : [];
  const appChanged = async (rel: string, current: Buffer | null): Promise<boolean> =>
    !!base && !(await knownInFolder(repo, known, rel, current));

  // PLAN first (nothing is written until every refusal is ruled out), then
  // write.
  const plan: {
    rel: string;
    abs: string;
    mode: number;
    incoming: Buffer;
    current: Buffer | null;
    mate: string | null; // the work tree's name for it, renamed only by case
  }[] = [];
  const bothChanged: string[] = [];
  const markers: string[] = [];
  for (const [rel, mode] of files) {
    const abs = path.resolve(dir, rel);
    // defensive: walk paths never escape
    if (!abs.startsWith(path.resolve(dir) + path.sep)) continue;
    const incoming: Buffer = fs.readFileSync(path.join(root, rel));
    const mate = caseInsensitive ? caseMateOnDisk(dir, rel) : null;
    // Delta mode: a file the folder still holds as last exported was not
    // changed there - keep the copy's own (possibly newer) version.
    const was = base?.get(rel);
    if (was && !mate && (await sameAsBlob(repo, incoming, was))) continue;
    // Still as an earlier import brought it in: not a new change either.
    let asImported = false;
    for (const tree of imported) {
      const f = tree.get(rel);
      if (f && (await sameAsBlob(repo, incoming, f))) {
        asImported = true;
        break;
      }
    }
    if (asImported && !mate) continue;
    const current = readOrNull(abs);
    const same = current !== null && current !== DIR_MARKER && sameContent(current, incoming);
    if (same && !mate) continue;
    if (!same && (await appChanged(rel, current === DIR_MARKER ? null : current)))
      bothChanged.push(rel);
    if (hasConflictMarkers(incoming)) markers.push(rel);
    plan.push({ rel, abs, mode, incoming, current, mate });
  }
  if (markers.length > 0) return { ok: false, reason: 'conflict-markers', files: markers.sort() };

  const written: string[] = [];
  const added: string[] = [];
  for (const p of plan) {
    if (p.current === null) added.push(p.rel);
    written.push(p.rel);
    if (dryRun) continue;
    if (p.mate) {
      // Renamed only by case in the folder: rename the work tree's file, so the
      // history records it.
      fs.renameSync(path.resolve(dir, p.mate), p.abs);
      await git.remove({ fs, dir, gitdir, filepath: p.mate });
    }
    const keepCrlf = p.current !== null && p.current !== DIR_MARKER && p.current.includes('\r\n');
    const content = isText(p.incoming) && !keepCrlf ? toLf(p.incoming) : p.incoming;
    if (p.current === DIR_MARKER) fs.rmSync(p.abs, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(p.abs), { recursive: true });
    fs.writeFileSync(p.abs, content);
    if (process.platform !== 'win32' && p.mode & 0o111) fs.chmodSync(p.abs, 0o755);
    await git.add({ fs, dir, gitdir, filepath: p.rel });
  }

  const deleted: string[] = [];
  // Delete candidates: in delta mode, what was exported and is missing from the
  // folder now (the user deleted it there); in mirror mode, everything tracked
  // at HEAD (an empty history tracks nothing).
  const candidates: string[] = base
    ? [...base.keys()]
    : await git.listFiles({ fs, dir, gitdir, ref: 'HEAD' }).catch(() => []);
  // Absent = nothing at that path in the folder (lstat, so a symlink or an
  // ignored file still counts as present and is kept).
  const inFolder = (rel: string): boolean => {
    try {
      fs.lstatSync(path.join(root, rel));
      return true;
    } catch {
      return false;
    }
  };
  const renamedTo = new Set(plan.filter((p) => p.mate).map((p) => p.mate!));
  for (const rel of candidates) {
    if (files.has(rel) || NEVER_TRACK.has(rel) || isVcsMetadataPath(rel, caseInsensitive)) continue;
    if (isNeverSyncPath(rel) || isDataDumpPath(rel) || renamedTo.has(rel) || inFolder(rel))
      continue;
    // An earlier import already found it absent (imported its deletion, or the
    // app added it since).
    if (imported.some((tree) => !tree.has(rel))) continue;
    const abs = path.resolve(dir, rel);
    const current = readOrNull(abs);
    if (!abs.startsWith(path.resolve(dir) + path.sep) || current === null) continue;
    if (await appChanged(rel, current)) bothChanged.push(rel);
    deleted.push(rel);
    if (dryRun) continue;
    fs.rmSync(abs, { force: true });
    pruneEmptyParents(path.resolve(dir), abs); // like the export: no emptied folder left behind
    await git.remove({ fs, dir, gitdir, filepath: rel });
  }
  skipped.sort((x, y) => x.path.localeCompare(y.path));
  return {
    ok: true,
    written: written.sort(),
    added: added.sort(),
    deleted: deleted.sort(),
    bothChanged: bothChanged.sort(),
    skipped,
  };
}

/**
 * A ready-to-paste commit message for the user's VCS ("Copy the assistant's
 * latest commit message"), from the titles of the versions applied since they
 * last copied one, OLDEST first. One version -> its title; several -> a count
 * line plus one bullet per distinct title, in first-seen order - a title
 * repeated (the assistant often names small fixes alike) is one bullet with
 * "(×N)" - capped, so a long gap stays readable.
 */
export function commitMessageFromTitles(context: ContextServer, titles: string[]): string {
  const clean = titles.map((t) => String(t).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  const counts = new Map<string, number>();
  for (const t of clean) counts.set(t, (counts.get(t) ?? 0) + 1);
  if (counts.size === 1) return clean[0];
  const lines = [...counts].map(([t, n]) => (n > 1 ? `${t} (×${n})` : t));
  const MAX = 30;
  const shown = lines.slice(-MAX);
  const older = lines.length - MAX;
  const head = context.t(
    `${clean.length} changes`,
    `${clean.length} modifications`,
    `${clean.length} Änderungen`,
    `${clean.length} cambios`,
    `${clean.length}件の変更`,
  );
  const more =
    older > 0
      ? [
          context.t(
            `- (and ${older} older)`,
            `- (et ${older} plus anciennes)`,
            `- (und ${older} ältere)`,
            `- (y ${older} más antiguos)`,
            `- （ほかに古い変更${older}件）`,
          ),
        ]
      : [];
  return [head, '', ...more, ...shown.map((t) => `- ${t}`)].join('\n');
}

/**
 * The commit message when no applied version describes what is left to commit
 * (the user's own edits in the folder, the versions themselves committed
 * already): the one changed file's path, or their count.
 * The files of the data dump ("Commit the data too", tweakable-data/) are named
 * as "the data", never counted as files: a data-only commit is "Update the
 * data", a mixed one "Update README.md and the data".
 */
export function commitMessageFromFiles(context: ContextServer, paths: readonly string[]): string {
  const code = paths.filter((p) => !isDataDumpPath(p));
  const data = code.length < paths.length;
  if (code.length === 0)
    return data
      ? context.t(
          'Update the data',
          'Mise à jour des données',
          'Daten aktualisieren',
          'Actualizar los datos',
          'データを更新',
        )
      : '';
  const what =
    code.length === 1
      ? code[0]
      : context.t(
          `${code.length} files`,
          `${code.length} fichiers`,
          `${code.length} Dateien`,
          `${code.length} archivos`,
          `${code.length}件のファイル`,
        );
  const andData = data
    ? context.t(' and the data', ' et des données', ' und die Daten', ' y los datos', 'とデータ')
    : '';
  return context.t(
    `Update ${what}${andData}`,
    `Mise à jour de ${what}${andData}`,
    `${what}${andData} aktualisieren`,
    `Actualizar ${what}${andData}`,
    `${what}${andData}を更新`,
  );
}
