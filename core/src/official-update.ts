// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// official-update.ts - updating an app to a new OFFICIAL version (the one its
// publisher ships) while KEEPING the changes the user made to it.
//
// A three-way merge, file by file, on the copy's own history (history.git -
// never a Git folder the user links):
//   - BASE: the official version the copy was installed from or last updated
//     to, untouched (officialBaseOid);
//   - MINE: the copy as it is applied now;
//   - INCOMING: the new official version (the template the receiver verified
//     and placed), committed as its own commit (commitOfficialVersion).
// Every official version is kept as a commit on OFFICIAL_REF (outside the
// branch, so the History never lists it), and the update milestone names it
// in the OFFICIAL_COMMIT_TRAILER: after a merged update the milestone's tree is
// "the new version + the user's changes", and the NEXT update needs the
// untouched one as its base.
//
// planOfficialMerge only computes (nothing is written); writePlanIntoWorkTree
// lays a clean plan into the work tree, where it becomes an ordinary pending
// change for the user's review (app-update.ts updateCopyKeepingChanges).
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import git, { type WalkerEntry } from 'isomorphic-git';
import diff3Merge from 'diff3';
import {
  MILESTONE_TRAILER,
  NEVER_TRACK,
  OFFICIAL_COMMIT_TRAILER,
  TEMPLATE_VERSION_TRAILER,
  commitExists,
  ensureRepo,
  historyRootOid,
  isOid,
  restoredFrom,
  type RepoRef,
} from './agent-git';
import {
  VERSION_FILES,
  isVersionFile,
  readJsonVersion,
  sameCodeIgnoringVersion,
  sameTextIgnoringVersion,
  setVersionInJson,
} from './copy-version';
import { pruneEmptyParents, realParentDirs, underRealDirs } from './tree-copy';

export { OFFICIAL_COMMIT_TRAILER };

/**
 * The ref holding the chain of official versions this copy received (each
 * commit's parent = the previous one). Outside refs/heads, so neither the
 * branch nor the History ever shows it; it keeps the objects reachable.
 */
export const OFFICIAL_REF = 'refs/tweakable/official';

/**
 * The author of the official-version commits.
 */
const OFFICIAL_AUTHOR = { name: 'Tweakable', email: 'official@tweakable.local' };

/**
 * Every regular file under `root`, as POSIX paths relative to it. Skips
 * symlinks (never followed or copied), any `.git` dir, and the root-level
 * NEVER_TRACK runtime files (a template shipped "with my data" must not
 * overwrite the copy's own database).
 */
export function listTemplateFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== '.git') walk(path.join(dir, e.name), r);
      } else if (e.isFile() && !NEVER_TRACK.has(r)) {
        out.push(r);
      }
    }
  };
  walk(root, '');
  return out;
}

/**
 * The value of a `Key: value` trailer line in a commit message, or null.
 */
function trailerValue(message: string, key: string): string | null {
  for (const line of message.split('\n')) {
    if (line.startsWith(`${key}:`)) return line.slice(key.length + 1).trim() || null;
  }
  return null;
}

/**
 * The trailers of an update milestone: the version (the History's "installed
 * version" marker) and the official commit it brought.
 */
export function officialTrailers(version: string | null, officialOid: string): string[] {
  return [
    `${TEMPLATE_VERSION_TRAILER}: ${version ?? 'unknown'}`,
    `${OFFICIAL_COMMIT_TRAILER}: ${officialOid}`,
  ];
}

/**
 * The commit holding the UNTOUCHED official version `fromOid` descends from,
 * walking its first parents (a restore: on from the version it brought back,
 * RESTORED_FROM_TRAILER): the official commit an update milestone names
 * (OFFICIAL_COMMIT_TRAILER), else an update milestone made before official
 * commits existed (its tree is the template as shipped), else the first
 * baseline (the copy as installed). Null when there is none: the root is
 * itself a milestone, or the history cannot be read.
 */
export async function officialBaseOid(repo: RepoRef, fromOid: string): Promise<string | null> {
  const { dir, gitdir } = repo;
  try {
    let oid = fromOid;
    for (let i = 0; i < 100_000; i++) {
      const { commit } = await git.readCommit({ fs, dir, gitdir, oid });
      // A restore: based on what the version it brought back was based on.
      const restored = await restoredFrom(repo, commit.message);
      if (restored) {
        oid = restored;
        continue;
      }
      const official = trailerValue(commit.message, OFFICIAL_COMMIT_TRAILER);
      if (official && isOid(official) && (await commitExists(repo, official))) return official;
      if (commit.message.includes(`${TEMPLATE_VERSION_TRAILER}:`)) return oid;
      const parent = commit.parent[0];
      if (!parent) return commit.message.includes(MILESTONE_TRAILER) ? null : oid;
      oid = parent;
    }
  } catch {
    // unreadable: no base
  }
  return null;
}

/**
 * The version of the untouched official version `fromOid` descends from (its
 * manifest's `version`), or null (no official version, no readable
 * manifest). Never the copy's own manifest: that version is the user's own
 * number (copy-version.ts), unrelated to ours.
 */
export async function officialVersionOf(repo: RepoRef, fromOid: string): Promise<string | null> {
  return officialManifestField(repo, fromOid, 'version');
}

/**
 * The name of the untouched official version `fromOid` descends from (its
 * manifest's `name`: "Tweakable Alarms"), or null - the app the copy is based
 * on, whatever the user renamed the copy to.
 */
export async function officialNameOf(repo: RepoRef, fromOid: string): Promise<string | null> {
  return officialManifestField(repo, fromOid, 'name');
}

/**
 * The History's "Official version X" row (officialRestoreRow).
 */
export interface OfficialRow {
  /**
   * The commit to restore: the untouched official version (on OFFICIAL_REF,
   * or an older copy's update milestone).
   */
  oid: string;
  /**
   * Its version, as its publisher numbered it ("1.0.199").
   */
  version: string;
  /**
   * ms since epoch: when the copy received it.
   */
  timestamp: number;
}

/**
 * The History's way back to "the official version, without my changes" seen
 * from the applied version `appliedOid`: the NEWEST official version the copy
 * received - the nearest update milestone back along first parents (not
 * through a restore's RESTORED_FROM_TRAILER: a restore of an older version
 * does not undo an update in time), then the untouched official commit it
 * names (OFFICIAL_COMMIT_TRAILER - after an update that kept the user's
 * changes, no History row holds it), else that milestone (an update made
 * before official commits existed: its tree is the template as shipped).
 * The "Original version" row is the FIRST install, older than every update.
 * Null when there is none (never updated, an unreadable history or version)
 * or when its code is the first install's (the copy's own number aside): the
 * base row already brings it back.
 */
export async function officialRestoreRow(
  repo: RepoRef,
  appliedOid: string,
): Promise<OfficialRow | null> {
  const { dir, gitdir } = repo;
  try {
    let oid = appliedOid;
    for (let i = 0; i < 100_000; i++) {
      const { commit } = await git.readCommit({ fs, dir, gitdir, oid });
      const shipped = trailerValue(commit.message, TEMPLATE_VERSION_TRAILER);
      if (shipped && commit.message.includes(MILESTONE_TRAILER)) {
        const official = trailerValue(commit.message, OFFICIAL_COMMIT_TRAILER);
        const target =
          official && isOid(official) && (await commitExists(repo, official)) ? official : oid;
        const version =
          shipped !== 'unknown' ? shipped : await manifestField(repo, target, 'version');
        const root = await historyRootOid(repo);
        if (!version || !root || target === root) return null;
        if (await sameCodeIgnoringVersion(repo, target, root)) return null;
        const at =
          target === oid ? commit : (await git.readCommit({ fs, dir, gitdir, oid: target })).commit;
        return { oid: target, version, timestamp: at.author.timestamp * 1000 };
      }
      const parent = commit.parent[0];
      if (!parent) return null;
      oid = parent;
    }
  } catch {
    // unreadable: no row
  }
  return null;
}

/**
 * A string field of the official version's manifest (officialVersionOf), or
 * null (no official version, no readable manifest, not a non-empty string).
 */
async function officialManifestField(
  repo: RepoRef,
  fromOid: string,
  field: 'version' | 'name',
): Promise<string | null> {
  const base = await officialBaseOid(repo, fromOid);
  return base ? manifestField(repo, base, field) : null;
}

/**
 * A string field of commit `oid`'s tweakable.json, or null (no readable
 * manifest, not a non-empty string).
 */
async function manifestField(
  repo: RepoRef,
  oid: string,
  field: 'version' | 'name',
): Promise<string | null> {
  try {
    const { blob } = await git.readBlob({
      fs,
      dir: repo.dir,
      gitdir: repo.gitdir,
      oid,
      filepath: 'tweakable.json',
    });
    const v = (JSON.parse(Buffer.from(blob).toString('utf8')) as Record<string, unknown>)[field];
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * One node of the tree being built: a sub-folder or a file blob.
 */
type TreeNode = Map<string, TreeNode | { oid: string; mode: string }>;

/**
 * Write `node` (and its sub-folders) as git tree objects; returns its oid.
 * Entries are sorted the way git sorts them (a folder compares as `name/`).
 */
async function writeTreeNode(repo: RepoRef, node: TreeNode): Promise<string> {
  const entries: { mode: string; path: string; oid: string; type: 'blob' | 'tree' }[] = [];
  for (const [name, child] of node) {
    if (child instanceof Map) {
      const oid = await writeTreeNode(repo, child);
      entries.push({ mode: '040000', path: name, oid, type: 'tree' });
    } else {
      entries.push({ mode: child.mode, path: name, oid: child.oid, type: 'blob' });
    }
  }
  const key = (e: { path: string; type: string }): string =>
    e.type === 'tree' ? `${e.path}/` : e.path;
  entries.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return git.writeTree({ fs, dir: repo.dir, gitdir: repo.gitdir, tree: entries });
}

/**
 * The tree oid of commit `oid`.
 */
export async function treeOf(repo: RepoRef, oid: string): Promise<string> {
  return (await git.readCommit({ fs, dir: repo.dir, gitdir: repo.gitdir, oid })).commit.tree;
}

/**
 * Commit the template as the newest official version on OFFICIAL_REF and
 * return that commit. Its tree holds what a copy's history would hold for it:
 * the template's files minus what its own .gitignore excludes and the
 * NEVER_TRACK runtime files. The same tree as the current tip = that tip (a
 * retried update adds nothing).
 */
export async function commitOfficialVersion(
  repo: RepoRef,
  templateDir: string,
  version: string | null,
): Promise<string> {
  const { dir, gitdir } = repo;
  await ensureRepo(repo);
  const root: TreeNode = new Map();
  for (const rel of listTemplateFiles(templateDir).sort()) {
    if (await git.isIgnored({ fs, dir: templateDir, gitdir, filepath: rel })) continue;
    const abs = path.join(templateDir, rel);
    const oid = await git.writeBlob({ fs, dir, gitdir, blob: fs.readFileSync(abs) });
    const mode =
      process.platform !== 'win32' && fs.statSync(abs).mode & 0o111 ? '100755' : '100644';
    const parts = rel.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.get(part);
      if (!(next instanceof Map)) {
        next = new Map();
        node.set(part, next);
      }
      node = next;
    }
    node.set(parts[parts.length - 1], { oid, mode });
  }
  const tree = await writeTreeNode(repo, root);
  let parent: string | null = null;
  try {
    parent = await git.resolveRef({ fs, dir, gitdir, ref: OFFICIAL_REF });
  } catch {
    // the first official version this copy receives
  }
  if (parent && (await treeOf(repo, parent)) === tree) return parent;
  const when = {
    ...OFFICIAL_AUTHOR,
    timestamp: Math.floor(Date.now() / 1000),
    timezoneOffset: 0,
  };
  const v = version ?? 'unknown';
  const oid = await git.writeCommit({
    fs,
    dir,
    gitdir,
    commit: {
      message: `Official version ${v}\n\n${TEMPLATE_VERSION_TRAILER}: ${v}`,
      tree,
      parent: parent ? [parent] : [],
      author: when,
      committer: when,
    },
  });
  await git.writeRef({ fs, dir, gitdir, ref: OFFICIAL_REF, value: oid, force: true });
  return oid;
}

/**
 * Every file of commit `oid`'s tree: path -> blob oid.
 */
async function treeFiles(repo: RepoRef, oid: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await git.walk({
    fs,
    dir: repo.dir,
    gitdir: repo.gitdir,
    trees: [git.TREE({ ref: oid })],
    map: async (filepath, [entry]) => {
      if (filepath === '.' || !entry) return true;
      if ((await entry.type()) === 'tree') return true;
      out.set(filepath, await entry.oid());
      return null;
    },
  });
  return out;
}

/**
 * Why a file could not be combined on its own.
 *   - `text`: both changed the same lines;
 *   - `binary`: both changed a file that is not text (an image, a font);
 *   - `deleted-by-you`: the user deleted a file the update changed;
 *   - `deleted-by-update`: the update deleted a file the user changed;
 *   - `lockfile`: both changed a lockfile and the user's packages differ from
 *     the update's (it must be regenerated by an install).
 */
export type ConflictKind = 'text' | 'binary' | 'deleted-by-you' | 'deleted-by-update' | 'lockfile';

/**
 * One file the update and the user's changes both touched in a way the merge
 * cannot combine on its own.
 */
export interface MergeConflict {
  path: string;
  kind: ConflictKind;
  /**
   * The file in the official version the copy came from (null: it did not
   * have it).
   */
  base: Uint8Array | null;
  /**
   * The file as the user has it now (null: deleted).
   */
  mine: Uint8Array | null;
  /**
   * The file in the new official version (null: deleted).
   */
  incoming: Uint8Array | null;
  /**
   * `text` only: the file with the usual conflict markers (yours / the
   * original / the new version) around each block both changed.
   */
  marked: string | null;
  /**
   * `lockfile` only: the package.json beside it, as the user has it and in
   * the new version - a lockfile is only valid with its own package.json, so
   * a choice for the one takes the other from the same side.
   */
  packageJson?: { path: string; mine: Uint8Array | null; incoming: Uint8Array | null };
}

/**
 * One file to change in the work tree (which holds MINE): its new content,
 * or null to delete it.
 */
export interface FileChange {
  path: string;
  content: Uint8Array | null;
}

/**
 * The computed merge. `changes` turn MINE into the combined version, except
 * for the `conflicts` (left as MINE until resolved). `combined` lists the
 * files both sides changed that were combined cleanly.
 */
export interface MergePlan {
  changes: FileChange[];
  conflicts: MergeConflict[];
  combined: string[];
}

/**
 * Lockfiles: never merged line by line (a valid lockfile is whatever an
 * install writes for the package.json beside it).
 */
const LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
]);

/**
 * The package.json fields a lockfile is derived from.
 */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
] as const;

/**
 * Whether `buf` is text we can merge line by line: no NUL byte in its first
 * 8000 bytes (git's own test) and valid UTF-8 (decoding does not change it).
 */
function isText(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return Buffer.from(Buffer.from(buf).toString('utf8'), 'utf8').equals(Buffer.from(buf));
}

/**
 * Text split into lines, each keeping its line break.
 */
function lines(text: string): string[] {
  return text.match(/^.*(\r?\n|$)/gm) ?? [];
}

/**
 * A block of a marked file, ending with a line break so the next marker
 * starts its own line.
 */
function block(xs: string[]): string {
  const s = xs.join('');
  return s === '' || s.endsWith('\n') ? s : `${s}\n`;
}

/**
 * Three-way merge of text: `mine` and `incoming` are two edits of `base`.
 * Clean = every block was changed by one side at most (or both the same way).
 * Otherwise `text` holds conflict markers around each block both changed.
 */
export function mergeText(
  base: string,
  mine: string,
  incoming: string,
): { clean: boolean; text: string } {
  let clean = true;
  let text = '';
  for (const b of diff3Merge(lines(mine), lines(base), lines(incoming))) {
    if (b.ok) {
      text += b.ok.join('');
      continue;
    }
    clean = false;
    text +=
      '<<<<<<< yours\n' +
      block(b.conflict.a) +
      '||||||| original\n' +
      block(b.conflict.o) +
      '=======\n' +
      block(b.conflict.b) +
      '>>>>>>> new version\n';
  }
  return { clean, text };
}

/**
 * A JSON value, as JSON.parse returns it.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * Whether `v` is a plain JSON object (not an array, not null).
 */
function isObject(v: Json | undefined): v is { [key: string]: Json } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deep equality of two JSON values (undefined = absent).
 */
function jsonEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => jsonEqual(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && jsonEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Three-way merge of JSON values (undefined = absent). Objects merge key by
 * key (the incoming key order first, then the user's new keys); anything else
 * both changed differently is a conflict.
 */
function mergeJsonValue(
  base: Json | undefined,
  mine: Json | undefined,
  incoming: Json | undefined,
): { ok: true; value: Json | undefined } | { ok: false } {
  if (jsonEqual(mine, incoming)) return { ok: true, value: mine };
  if (jsonEqual(base, mine)) return { ok: true, value: incoming };
  if (jsonEqual(base, incoming)) return { ok: true, value: mine };
  if (!isObject(mine) || !isObject(incoming)) return { ok: false };
  const b = isObject(base) ? base : {};
  const out: { [key: string]: Json } = {};
  const keys = [...Object.keys(incoming), ...Object.keys(mine).filter((k) => !(k in incoming))];
  for (const k of keys) {
    const r = mergeJsonValue(b[k], mine[k], incoming[k]);
    if (!r.ok) return r;
    if (r.value !== undefined) out[k] = r.value;
  }
  return { ok: true, value: out };
}

/**
 * Three-way merge of a JSON object file (package.json, the manifest): key by
 * key. Laid out like the incoming file (its indent, its final line break).
 * Null when one of the three is not a JSON object - the caller then merges it
 * as text. The copy's version never conflicts: planOfficialMerge gives the
 * other two the copy's own number first.
 */
export function mergeJson(
  base: string,
  mine: string,
  incoming: string,
): { clean: boolean; text: string } | null {
  let b: Json;
  let m: Json;
  let n: Json;
  try {
    b = JSON.parse(base) as Json;
    m = JSON.parse(mine) as Json;
    n = JSON.parse(incoming) as Json;
  } catch {
    return null;
  }
  if (!isObject(b) || !isObject(m) || !isObject(n)) return null;
  const r = mergeJsonValue(b, m, n);
  if (!r.ok) return { clean: false, text: '' };
  const indent = /^([ \t]+)"/m.exec(incoming)?.[1] ?? '  ';
  const eol = incoming.endsWith('\n') ? '\n' : '';
  return { clean: true, text: JSON.stringify(r.value, null, indent) + eol };
}

/**
 * The dependency fields of a package.json text (null: not a JSON object).
 */
function dependencyFields(text: string | null): Json | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Json;
    if (!isObject(v)) return null;
    const out: { [key: string]: Json } = {};
    for (const f of DEPENDENCY_FIELDS) if (f in v) out[f] = v[f];
    return out;
  } catch {
    return null;
  }
}

/**
 * Whether a file is merged key by key (mergeJson): the manifest and every
 * package.json.
 */
function mergedAsJson(rel: string): boolean {
  return rel === 'tweakable.json' || path.posix.basename(rel) === 'package.json';
}

/**
 * Give the official versions' version files (`base` and `incoming`: path ->
 * blob oid, changed in place) the copy's own number, the one `mine` holds:
 * the copy's version is the user's (copy-version.ts), so an update never
 * changes it and it never conflicts. The version is then the only difference
 * the merge does not see, and every file it writes keeps the user's number.
 */
async function keepCopyVersion(
  repo: RepoRef,
  mine: ReadonlyMap<string, string>,
  others: Map<string, string>[],
): Promise<void> {
  const { dir, gitdir } = repo;
  const text = async (oid: string): Promise<string> =>
    Buffer.from((await git.readBlob({ fs, dir, gitdir, oid })).blob).toString('utf8');
  for (const rel of VERSION_FILES) {
    const mineOid = mine.get(rel);
    if (!mineOid) continue;
    const version = readJsonVersion(await text(mineOid));
    if (!version) continue;
    for (const files of others) {
      const oid = files.get(rel);
      if (!oid) continue;
      const before = await text(oid);
      const after = setVersionInJson(rel, before, version);
      if (after === null || after === before) continue;
      files.set(rel, await git.writeBlob({ fs, dir, gitdir, blob: Buffer.from(after, 'utf8') }));
    }
  }
}

/**
 * Compute the three-way merge of `mineOid` (the applied copy) and
 * `incomingOid` (the new official version), two descendants of `baseOid` (the
 * official version the copy came from). Nothing is written to the work tree
 * (the official files given the copy's number are new blobs in the history's
 * store, keepCopyVersion).
 */
export async function planOfficialMerge(
  repo: RepoRef,
  oids: { baseOid: string; mineOid: string; incomingOid: string },
): Promise<MergePlan> {
  const { dir, gitdir } = repo;
  const [base, mine, incoming] = await Promise.all([
    treeFiles(repo, oids.baseOid),
    treeFiles(repo, oids.mineOid),
    treeFiles(repo, oids.incomingOid),
  ]);
  await keepCopyVersion(repo, mine, [base, incoming]);
  const read = async (oid: string | undefined): Promise<Uint8Array | null> =>
    oid ? (await git.readBlob({ fs, dir, gitdir, oid })).blob : null;
  const decode = (buf: Uint8Array | null): string => Buffer.from(buf ?? []).toString('utf8');
  const changes = new Map<string, Uint8Array | null>();
  const conflicts: MergeConflict[] = [];
  const combined: string[] = [];
  // Lockfiles both sides changed: decided once every package.json is merged.
  const lockfiles: string[] = [];
  const paths = [...new Set([...base.keys(), ...mine.keys(), ...incoming.keys()])].sort();
  for (const rel of paths) {
    const b = base.get(rel);
    const m = mine.get(rel);
    const n = incoming.get(rel);
    if (m === n || b === n) continue; // the same on both sides / the update left it
    if (b === m) {
      changes.set(rel, await read(n)); // only the update changed it
      continue;
    }
    if (LOCKFILES.has(path.posix.basename(rel)) && m && n) {
      lockfiles.push(rel);
      continue;
    }
    const [bb, mb, nb] = await Promise.all([read(b), read(m), read(n)]);
    const conflict = (kind: ConflictKind, marked: string | null = null): void => {
      conflicts.push({ path: rel, kind, base: bb, mine: mb, incoming: nb, marked });
    };
    if (!mb) {
      conflict('deleted-by-you');
      continue;
    }
    if (!nb) {
      conflict('deleted-by-update');
      continue;
    }
    if (!isText(mb) || !isText(nb) || (bb && !isText(bb))) {
      conflict('binary');
      continue;
    }
    const [bt, mt, nt] = [decode(bb), decode(mb), decode(nb)];
    const json = mergedAsJson(rel) && bb ? mergeJson(bt, mt, nt) : null;
    if (json?.clean) {
      changes.set(rel, Buffer.from(json.text, 'utf8'));
      combined.push(rel);
      continue;
    }
    const merged = mergeText(bt, mt, nt);
    if (merged.clean) {
      changes.set(rel, Buffer.from(merged.text, 'utf8'));
      combined.push(rel);
    } else {
      conflict('text', merged.text);
    }
  }
  for (const rel of lockfiles) {
    // The update's lockfile fits when the merged package.json beside it asks
    // for the same packages as the update's.
    const pkg = path.posix.join(path.posix.dirname(rel), 'package.json');
    const pending = conflicts.some((c) => c.path === pkg);
    const merged = changes.has(pkg) ? changes.get(pkg)! : await read(mine.get(pkg) ?? undefined);
    const mergedDeps = dependencyFields(merged ? decode(merged) : null);
    const incomingPkg = await read(incoming.get(pkg));
    const incomingDeps = dependencyFields(incomingPkg ? decode(incomingPkg) : null);
    if (!pending && mergedDeps && incomingDeps && jsonEqual(mergedDeps, incomingDeps)) {
      changes.set(rel, await read(incoming.get(rel)));
      combined.push(rel);
    } else {
      const [bb, mb, nb] = await Promise.all([
        read(base.get(rel)),
        read(mine.get(rel)),
        read(incoming.get(rel)),
      ]);
      conflicts.push({
        path: rel,
        kind: 'lockfile',
        base: bb,
        mine: mb,
        incoming: nb,
        marked: null,
        packageJson: { path: pkg, mine: await read(mine.get(pkg)), incoming: incomingPkg },
      });
    }
  }
  return {
    changes: [...changes].map(([p, content]) => ({ path: p, content })),
    conflicts: conflicts.sort((x, y) => x.path.localeCompare(y.path)),
    combined: combined.sort(),
  };
}

/**
 * The user's pick for one conflicted file: keep their version, or take the
 * new version's (which may be "deleted").
 */
export type ConflictChoice = 'mine' | 'new';

/**
 * The changes of a conflicted plan with every conflict decided by `choices`
 * (path -> pick; a missing pick throws). A lockfile and its package.json
 * always come from the same side.
 */
export function resolveWithChoices(
  plan: MergePlan,
  choices: Readonly<Record<string, ConflictChoice>>,
): FileChange[] {
  const out = new Map(plan.changes.map((c) => [c.path, c.content] as const));
  for (const c of plan.conflicts) {
    const pick = choices[c.path];
    if (pick !== 'mine' && pick !== 'new') throw new Error(`no choice for ${c.path}`);
    if (pick === 'new') out.set(c.path, c.incoming);
    else out.delete(c.path);
    if (c.packageJson) {
      if (pick === 'new') out.set(c.packageJson.path, c.packageJson.incoming);
      else out.delete(c.packageJson.path);
    }
  }
  return [...out].map(([p, content]) => ({ path: p, content }));
}

/**
 * The changes of a conflicted plan laid out for the Assistant to finish:
 * everything combined, and each conflict left where it can see and resolve it
 * - a text file holds its conflict markers; a file the user deleted is back
 * with the new version's content; a file the update deleted, a binary file
 * and the user's lockfile keep the user's version (the lockfile is
 * regenerated by an install once package.json is settled).
 */
export function placeForAssistant(plan: MergePlan): FileChange[] {
  const out = new Map(plan.changes.map((c) => [c.path, c.content] as const));
  for (const c of plan.conflicts) {
    if (c.kind === 'text' && c.marked !== null) out.set(c.path, Buffer.from(c.marked, 'utf8'));
    else if (c.kind === 'deleted-by-you') out.set(c.path, c.incoming);
  }
  return [...out].map(([p, content]) => ({ path: p, content }));
}

/**
 * One of the user's own applied changes (changesSince).
 */
export interface OwnChange {
  /**
   * The change's milestone commit.
   */
  oid: string;
  /**
   * The milestone's stored title.
   */
  title: string;
  /**
   * The commit the change starts from - the previous milestone, an update or
   * the first baseline (the root) - or null when unknown: filesOfChange
   * compares the two.
   */
  since: string | null;
}

/**
 * The user's own applied changes in `fromOid`, newest first: the milestones
 * walking back to the untouched official version the copy came from. An
 * update that KEPT the user's changes is walked through (the changes before
 * it are still the user's); a plain update or the first baseline ends the
 * walk. A restore is no change of its own: the walk goes on from the version it
 * brought back (RESTORED_FROM_TRAILER).
 */
export async function changesSince(repo: RepoRef, fromOid: string): Promise<OwnChange[]> {
  const { dir, gitdir } = repo;
  const out: OwnChange[] = [];
  try {
    let oid: string | undefined = fromOid;
    for (let i = 0; oid && i < 1000; i++) {
      const { commit } = await git.readCommit({ fs, dir, gitdir, oid });
      const update = commit.message.includes(`${TEMPLATE_VERSION_TRAILER}:`);
      const milestone = !update && commit.message.includes(MILESTONE_TRAILER);
      // A restore is not a change of its own: the changes are those of the
      // version it brought back, the walk goes on from there.
      const restored = milestone ? await restoredFrom(repo, commit.message) : null;

      // The newest change found so far starts from this boundary.
      if ((update || milestone) && out.length && out[out.length - 1].since === null) {
        out[out.length - 1].since = oid;
      }
      if (update) {
        // A plain update (its code is the official version's, the copy's
        // number aside) ends the walk; one that kept the user's changes does
        // not.
        const official = trailerValue(commit.message, OFFICIAL_COMMIT_TRAILER);
        if (!official || !isOid(official) || !(await commitExists(repo, official))) break;
        if (await sameCodeIgnoringVersion(repo, official, oid)) break;
      } else if (milestone && !restored) {
        out.push({ oid, title: commit.message.split('\n', 1)[0].trim(), since: null });
      }
      const parent: string | undefined = restored ?? commit.parent[0];

      // The first baseline, the root: where the oldest change starts.
      if (!parent && out.length && out[out.length - 1].since === null && !milestone) {
        out[out.length - 1].since = oid;
      }
      oid = parent;
    }
  } catch {
    // an unreadable history: the changes found so far
  }
  return out;
}

/**
 * The files one of the user's changes touched (added, changed or deleted),
 * sorted: its milestone compared with the commit it starts from. A version
 * file whose only difference is the version is left out: the core stamps the
 * copy's number at every Apply (copy-version.ts), which is no part of the
 * user's change - the brief must not have the Assistant undo it. None when
 * that commit is unknown or the history is unreadable.
 */
export async function filesOfChange(repo: RepoRef, change: OwnChange): Promise<string[]> {
  if (!change.since) return [];
  const out: string[] = [];
  const text = async (entry: WalkerEntry): Promise<string> =>
    Buffer.from((await entry.content()) ?? new Uint8Array()).toString('utf8');
  try {
    await git.walk({
      fs,
      dir: repo.dir,
      gitdir: repo.gitdir,
      trees: [git.TREE({ ref: change.since }), git.TREE({ ref: change.oid })],
      map: async (filepath, [a, b]) => {
        if (filepath === '.') return true;
        const [aOid, bOid] = [await a?.oid(), await b?.oid()];

        // An identical file or folder: nothing to look at below it.
        if (aOid === bOid) return null;
        const tree = (await a?.type()) === 'tree' || (await b?.type()) === 'tree';
        if (tree) return true;
        if (
          a &&
          b &&
          isVersionFile(filepath) &&
          sameTextIgnoringVersion(filepath, await text(a), await text(b))
        ) {
          return null;
        }
        out.push(filepath);
        return true;
      },
    });
  } catch {
    return [];
  }
  return out.sort();
}

/**
 * What Settings > Changes history and the app's About say about a copy of an
 * official app.
 */
export interface OfficialStatus {
  /**
   * The official version the copy is based on (officialVersionOf).
   */
  version: string;
  /**
   * How many of the user's own applied changes it carries: 0 when its code is
   * the official version's (the copy's own number aside), else the milestones
   * changesSince lists - those made before an update that kept them count
   * too, they are still in the app.
   */
  changes: number;
}

/**
 * The official version `fromOid` is based on and the number of the user's own
 * changes it carries, or null (no official version, no readable manifest).
 */
export async function officialStatus(
  repo: RepoRef,
  fromOid: string,
): Promise<OfficialStatus | null> {
  const version = await officialVersionOf(repo, fromOid);
  if (!version) return null;
  const base = await officialBaseOid(repo, fromOid);
  try {
    if (base && (await sameCodeIgnoringVersion(repo, base, fromOid))) {
      return { version, changes: 0 };
    }
  } catch {
    // unreadable: count the milestones
  }
  return { version, changes: (await changesSince(repo, fromOid)).length };
}

/**
 * The official version a copy is based on, kept in its core-owned store each
 * time the core reads it from the History (main.ts notifyAppOfficial): the
 * licensing gate is synchronous, and a copy whose template is gone has no
 * other trustworthy source (its own manifest version is the user's number).
 */
export const OFFICIAL_VERSION_CACHE_FILE = 'official-version.json';

export function writeOfficialVersionCache(storeDir: string, version: string): void {
  try {
    if (readOfficialVersionCache(storeDir) === version) return;
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(
      path.join(storeDir, OFFICIAL_VERSION_CACHE_FILE),
      JSON.stringify({ version }) + '\n',
    );
  } catch {
    // best-effort: the gate then falls back to the Core major
  }
}

/**
 * The cached official version (writeOfficialVersionCache), or null.
 */
export function readOfficialVersionCache(storeDir: string): string | null {
  try {
    const v = (
      JSON.parse(fs.readFileSync(path.join(storeDir, OFFICIAL_VERSION_CACHE_FILE), 'utf8')) as {
        version?: unknown;
      }
    ).version;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * The record of an update that could not be combined on its own, in the
 * copy's core-owned store: what the user decides on (the Assistant, a choice
 * per file, or cancel). Recomputed from the three commits when acted on.
 */
export const OFFICIAL_CONFLICTS_FILE = 'official-update-conflicts.json';

export interface OfficialConflicts {
  version: string | null;
  officialOid: string;
  baseOid: string;
  /**
   * The applied baseline it was computed against: once another version is
   * applied, the record is stale.
   */
  appliedOid: string;
  conflicts: { path: string; kind: ConflictKind }[];
  createdAt: number;
}

export function writeOfficialConflicts(
  storeDir: string,
  rec: Omit<OfficialConflicts, 'createdAt'>,
): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const full: OfficialConflicts = { ...rec, createdAt: Date.now() };
  fs.writeFileSync(path.join(storeDir, OFFICIAL_CONFLICTS_FILE), JSON.stringify(full) + '\n');
}

/**
 * The update waiting for the user's decision, or null (none / unreadable).
 */
export function readOfficialConflicts(storeDir: string): OfficialConflicts | null {
  try {
    const rec = JSON.parse(
      fs.readFileSync(path.join(storeDir, OFFICIAL_CONFLICTS_FILE), 'utf8'),
    ) as Partial<OfficialConflicts>;
    if (
      !rec ||
      !isOid(rec.officialOid) ||
      !isOid(rec.baseOid) ||
      !isOid(rec.appliedOid) ||
      !Array.isArray(rec.conflicts)
    ) {
      return null;
    }
    return {
      version: typeof rec.version === 'string' && rec.version ? rec.version : null,
      officialOid: rec.officialOid,
      baseOid: rec.baseOid,
      appliedOid: rec.appliedOid,
      conflicts: rec.conflicts
        .filter((c) => c && typeof c.path === 'string' && typeof c.kind === 'string')
        .map((c) => ({ path: c.path, kind: c.kind })),
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearOfficialConflicts(storeDir: string): void {
  fs.rmSync(path.join(storeDir, OFFICIAL_CONFLICTS_FILE), { force: true });
}

/**
 * Write `changes` into the work tree (which holds MINE): each file written or
 * removed only through REAL directories (the work tree is agent-writable and
 * this runs in the unconfined core - never through a planted symlink).
 * Returns the written and removed paths.
 */
export function writePlanIntoWorkTree(
  repo: RepoRef,
  changes: readonly FileChange[],
): { written: string[]; removed: string[] } {
  const { dir } = repo;
  const written: string[] = [];
  const removed: string[] = [];
  for (const { path: rel, content } of changes) {
    if (NEVER_TRACK.has(rel)) continue;
    const dst = path.join(dir, rel);
    if (content === null) {
      if (!underRealDirs(dir, rel)) continue;
      fs.rmSync(dst, { recursive: true, force: true });
      pruneEmptyParents(dir, dst);
      removed.push(rel);
      continue;
    }
    realParentDirs(dir, rel);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(dst);
    } catch {
      // missing: written below
    }
    if (st) fs.rmSync(dst, { recursive: true, force: true });
    fs.writeFileSync(dst, content);
    written.push(rel);
  }
  return { written, removed };
}

/**
 * The record of a merged update waiting for the user's review, in the copy's
 * core-owned store: the Apply that takes it in makes it the update milestone.
 */
export const OFFICIAL_REVIEW_FILE = 'official-update-review.json';

export interface OfficialReview {
  /**
   * The new official version (null if unknown).
   */
  version: string | null;
  /**
   * Its commit on OFFICIAL_REF.
   */
  officialOid: string;
  /**
   * The commit that put the combined version in the work tree.
   */
  reviewOid: string;
  /**
   * The applied baseline it was combined with: once another version is
   * applied, the record is stale.
   */
  appliedOid: string;
  createdAt: number;
}

export function writeOfficialReview(
  storeDir: string,
  rec: Omit<OfficialReview, 'createdAt'>,
): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const full: OfficialReview = { ...rec, createdAt: Date.now() };
  fs.writeFileSync(path.join(storeDir, OFFICIAL_REVIEW_FILE), JSON.stringify(full) + '\n');
}

/**
 * The merged update waiting for review, or null (none / unreadable).
 */
export function readOfficialReview(storeDir: string): OfficialReview | null {
  try {
    const rec = JSON.parse(
      fs.readFileSync(path.join(storeDir, OFFICIAL_REVIEW_FILE), 'utf8'),
    ) as Partial<OfficialReview>;
    if (!rec || !isOid(rec.officialOid) || !isOid(rec.reviewOid) || !isOid(rec.appliedOid)) {
      return null;
    }
    return {
      version: typeof rec.version === 'string' && rec.version ? rec.version : null,
      officialOid: rec.officialOid,
      reviewOid: rec.reviewOid,
      appliedOid: rec.appliedOid,
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearOfficialReview(storeDir: string): void {
  fs.rmSync(path.join(storeDir, OFFICIAL_REVIEW_FILE), { force: true });
}

/**
 * The merged update an Apply of `headOid` takes in, or null: the record is
 * honored only while the applied baseline is the one it was combined with and
 * `headOid` is its commit or descends from it (the user or the Assistant may
 * have changed more on top). A stale record is removed, so it can never name
 * an unrelated Apply.
 */
export async function currentOfficialReview(
  repo: RepoRef,
  storeDir: string,
  appliedOid: string | null,
  headOid: string,
): Promise<OfficialReview | null> {
  const rec = readOfficialReview(storeDir);
  if (!rec) return null;
  let ok = rec.appliedOid === appliedOid && (await commitExists(repo, rec.officialOid));
  if (ok && headOid !== rec.reviewOid) {
    try {
      ok = await git.isDescendent({
        fs,
        dir: repo.dir,
        gitdir: repo.gitdir,
        oid: headOid,
        ancestor: rec.reviewOid,
        depth: -1,
      });
    } catch {
      ok = false;
    }
  }
  if (!ok) clearOfficialReview(storeDir);
  return ok ? rec : null;
}
