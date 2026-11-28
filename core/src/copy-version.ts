// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// copy-version.ts - the version of an installed copy of an app: the user's own
// number, separate from the official version the copy is based on (that one
// lives in the copy's History: official-update.ts officialVersionOf).
//
// A copy's numbering starts at 1.0.0 (its first launch) and the core raises it
// at every new applied state - an Apply (patch by default, the review offers
// minor / major), an update, a History restore - so it only goes up. The
// Assistant changes it only when the user asks; an applied change that raised
// it keeps that number. Our own repos are not copies: there the version is the
// official one we release, and a dev launch only raises it at each Apply.
//
// The number sits in three files: tweakable.json, package.json and
// package-lock.json (its root + packages[""]). Each is rewritten in place:
// only the version string changes, the file's layout stays as it was.
// Electron-free, so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import type { RepoRef } from './agent-git';
import type { CopyVersionChoice, VersionLevel } from './shell-bridge';
import { compareVersions } from './version-compare';

/**
 * Where a copy's own numbering starts.
 */
export const COPY_FIRST_VERSION = '1.0.0';

export type { CopyVersionChoice, VersionLevel };

/**
 * Whether `v` is a VersionLevel.
 */
export function isVersionLevel(v: unknown): v is VersionLevel {
  return v === 'patch' || v === 'minor' || v === 'major';
}

/**
 * The JSON paths of the version in each file holding it (at the app's root).
 */
const VERSION_PATHS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  'tweakable.json': [['version']],
  'package.json': [['version']],
  'package-lock.json': [['version'], ['packages', '', 'version']],
};

/**
 * The files holding the app's version, at the app's root.
 */
export const VERSION_FILES: readonly string[] = Object.keys(VERSION_PATHS);

/**
 * Whether `rel` (a POSIX path relative to the app) is one of VERSION_FILES.
 */
export function isVersionFile(rel: string): boolean {
  return Object.prototype.hasOwnProperty.call(VERSION_PATHS, rel);
}

/**
 * A version the core can raise: MAJOR.MINOR.PATCH, with an optional
 * pre-release / build suffix (dropped by a raise).
 */
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]*)?$/;

/**
 * Whether `v` is a version the core can raise.
 */
export function isCopyVersion(v: unknown): v is string {
  return typeof v === 'string' && SEMVER.test(v.trim());
}

/**
 * `v` raised at `level` (1.4.2: patch 1.4.3, minor 1.5.0, major 2.0.0); a
 * version that does not parse restarts at COPY_FIRST_VERSION.
 */
export function bumpVersion(v: string, level: VersionLevel): string {
  const m = SEMVER.exec(String(v).trim());
  if (!m) return COPY_FIRST_VERSION;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/**
 * The version an Apply gives the copy. `applied` = the version running now,
 * `reviewed` = the version in the change being applied. A change that RAISED
 * it (the user asked the Assistant for "1.1.0") keeps its number; otherwise
 * `applied` is raised at `level`, so the number never goes down.
 */
export function nextCopyVersion(
  applied: string | null,
  reviewed: string | null,
  level: VersionLevel,
): string {
  if (isCopyVersion(reviewed)) {
    if (!isCopyVersion(applied) || compareVersions(reviewed, applied) > 0) return reviewed.trim();
  }
  if (!isCopyVersion(applied)) return COPY_FIRST_VERSION;
  return bumpVersion(applied, level);
}

/**
 * The review's version choice for an Apply of `reviewed` over `applied`.
 */
export function copyVersionChoice(
  applied: string | null,
  reviewed: string | null,
): CopyVersionChoice {
  const next = (level: VersionLevel): string => nextCopyVersion(applied, reviewed, level);
  const raised =
    isCopyVersion(reviewed) && (!isCopyVersion(applied) || compareVersions(reviewed, applied) > 0);
  return {
    current: isCopyVersion(applied) ? applied.trim() : null,
    setByChange: raised ? reviewed.trim() : null,
    patch: next('patch'),
    minor: next('minor'),
    major: next('major'),
  };
}

/**
 * The span (from the opening quote to after the closing one) of every string
 * value of `text` at one of `targets` (each a key path from the top-level
 * object). Throws when `text` is not valid JSON. Only the first three levels
 * are tracked: no version path is deeper, and a lockfile is large.
 */
function stringValueSpans(
  text: string,
  targets: readonly (readonly string[])[],
): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let i = 0;
  const fail = (): never => {
    throw new Error(`invalid JSON at ${i}`);
  };
  const ws = (): void => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail();
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const hit = (p: readonly string[]): boolean =>
    targets.some((t) => t.length === p.length && t.every((s, k) => s === p[k]));
  const value = (p: string[] | null): void => {
    ws();
    const c = text[i];
    const child = (k: string): string[] | null => (p && p.length < 3 ? [...p, k] : null);
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const key = str();
        ws();
        if (text[i] !== ':') fail();
        i++;
        value(child(key));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return;
        }
        fail();
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (let n = 0; ; n++) {
        value(child(String(n)));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return;
        }
        fail();
      }
    }
    if (c === '"') {
      const start = i;
      str();
      if (p && hit(p)) out.push({ start, end: i });
      return;
    }
    const m = /^(?:-?\d[\d.eE+-]*|true|false|null)/.exec(text.slice(i, i + 64));
    if (!m) fail();
    i += m![0].length;
  };
  value([]);
  ws();
  if (i !== text.length) fail();
  return out;
}

/**
 * `text` (the content of VERSION_FILES' `rel`) with its version set to
 * `version`, everything else byte for byte. Null when `rel` holds no version,
 * the text is not valid JSON or it has no version field (one is never added).
 */
export function setVersionInJson(rel: string, text: string, version: string): string | null {
  if (!isVersionFile(rel)) return null;
  let spans: { start: number; end: number }[];
  try {
    spans = stringValueSpans(text, VERSION_PATHS[rel]);
  } catch {
    return null;
  }
  if (!spans.length) return null;
  let out = text;
  for (const s of [...spans].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, s.start) + JSON.stringify(version) + out.slice(s.end);
  }
  return out;
}

/**
 * The top-level `version` of a JSON text, or null.
 */
export function readJsonVersion(text: string): string | null {
  try {
    const v = (JSON.parse(text) as { version?: unknown } | null)?.version;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether texts `a` and `b` of `rel` differ at most in their version (always
 * false for a file that is not one of VERSION_FILES and differs).
 */
export function sameTextIgnoringVersion(rel: string, a: string, b: string): boolean {
  if (a === b) return true;
  const norm = (t: string): string => setVersionInJson(rel, t, '0.0.0') ?? t;
  return isVersionFile(rel) && norm(a) === norm(b);
}

/**
 * Bytes as UTF-8 text.
 */
const utf8 = (b: Uint8Array): string => Buffer.from(b).toString('utf8');

/**
 * The app's version in commit `oid` (its tweakable.json), or null.
 */
export async function versionAt(repo: RepoRef, oid: string): Promise<string | null> {
  try {
    const { blob } = await git.readBlob({
      fs,
      dir: repo.dir,
      gitdir: repo.gitdir,
      oid,
      filepath: 'tweakable.json',
    });
    return readJsonVersion(utf8(blob));
  } catch {
    return null;
  }
}

/**
 * Tree `treeOid` with the version set to `version` in the VERSION_FILES it
 * holds at its root (the same oid when nothing changes).
 */
export async function stampTreeVersion(
  repo: RepoRef,
  treeOid: string,
  version: string,
): Promise<string> {
  const { dir, gitdir } = repo;
  const { tree } = await git.readTree({ fs, dir, gitdir, oid: treeOid });
  let changed = false;
  const entries = [];
  for (const e of tree) {
    if (e.type === 'blob' && isVersionFile(e.path)) {
      const text = utf8((await git.readBlob({ fs, dir, gitdir, oid: e.oid })).blob);
      const next = setVersionInJson(e.path, text, version);
      if (next !== null && next !== text) {
        const oid = await git.writeBlob({ fs, dir, gitdir, blob: Buffer.from(next, 'utf8') });
        entries.push({ ...e, oid });
        changed = true;
        continue;
      }
    }
    entries.push(e);
  }
  return changed ? git.writeTree({ fs, dir, gitdir, tree: entries }) : treeOid;
}

/**
 * Set the version to `version` in the work tree's VERSION_FILES and stage
 * them, so the work tree and the index match a milestone stamped with it
 * (stampTreeVersion): otherwise the next snapshot would read the old number
 * as a change. Only a regular file is rewritten (never through a symlink the
 * agent planted); the rest of each file is kept as it is on disk. Returns the
 * rewritten paths.
 */
export async function writeWorkTreeVersion(repo: RepoRef, version: string): Promise<string[]> {
  const written: string[] = [];
  for (const rel of VERSION_FILES) {
    const abs = path.join(repo.dir, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const next = setVersionInJson(rel, text, version);
    if (next !== null && next !== text) {
      fs.writeFileSync(abs, next);
      written.push(rel);
    }

    // Staged by CONTENT even when unchanged: the index may still hold the
    // previous number (a milestone committed with git.writeCommit does not
    // update it). git.add skips a file the app's .gitignore excludes.
    await git.add({ fs, dir: repo.dir, gitdir: repo.gitdir, filepath: rel });
  }
  return written;
}

/**
 * Whether commits `a` and `b` hold the same code, the version fields of
 * VERSION_FILES aside: a copy's number differs from the official version's
 * (and moves at every applied state) without being a change of the user's.
 */
export async function sameCodeIgnoringVersion(
  repo: RepoRef,
  a: string,
  b: string,
): Promise<boolean> {
  const { dir, gitdir } = repo;
  if (a === b) return true;
  const [ta, tb] = await Promise.all([
    git.readCommit({ fs, dir, gitdir, oid: a }),
    git.readCommit({ fs, dir, gitdir, oid: b }),
  ]);
  if (ta.commit.tree === tb.commit.tree) return true;
  let same = true;
  await git.walk({
    fs,
    dir,
    gitdir,
    trees: [git.TREE({ ref: a }), git.TREE({ ref: b })],
    map: async (filepath, [x, y]) => {
      if (!same) return null;
      if (filepath === '.') return true;
      const [xo, yo] = [await x?.oid(), await y?.oid()];

      // An identical file or folder: nothing to look at below it.
      if (xo === yo) return null;
      if ((await x?.type()) === 'tree' || (await y?.type()) === 'tree') {
        if ((await x?.type()) !== (await y?.type())) same = false;
        return same ? true : null;
      }
      if (!x || !y || !isVersionFile(filepath)) {
        same = false;
        return null;
      }
      const [xt, yt] = [utf8((await x.content())!), utf8((await y.content())!)];
      if (!sameTextIgnoringVersion(filepath, xt, yt)) same = false;
      return null;
    },
  });
  return same;
}

/**
 * `files` (changed between commits `from` and `to`) without the version files
 * whose only difference is the version: the number an Apply raises is not a
 * change the running app must restart or reload for (main.ts
 * applyToRunningApp - an edit-mode Apply keeps its live update).
 */
export async function withoutVersionOnlyChanges<T extends { path: string }>(
  repo: RepoRef,
  from: string,
  to: string,
  files: readonly T[],
): Promise<T[]> {
  const { dir, gitdir } = repo;
  const text = async (oid: string, filepath: string): Promise<string | null> => {
    try {
      return utf8((await git.readBlob({ fs, dir, gitdir, oid, filepath })).blob);
    } catch {
      return null;
    }
  };
  const out: T[] = [];
  for (const f of files) {
    if (isVersionFile(f.path)) {
      const [a, b] = [await text(from, f.path), await text(to, f.path)];
      if (a !== null && b !== null && sameTextIgnoringVersion(f.path, a, b)) continue;
    }
    out.push(f);
  }
  return out;
}
