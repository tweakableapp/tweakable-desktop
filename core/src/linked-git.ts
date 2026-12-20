// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// linked-git.ts - the optional built-in "Commit and push" of a copy's LINKED
// FOLDER. The linked folder stays VCS-neutral (linked-folder.ts only writes
// plain files); this is an EXTRA for a folder that is a Git repository: commit
// the exported code and push it, from the Git dialog, without opening another
// tool.
//
// It runs the user's OWN installed `git` binary, never a bundled one: the push
// then uses whatever they already set up - SSH keys, a credential helper / Git
// Credential Manager, commit signing, their hooks, their author identity - and
// the Core stores no credential of its own unless they ask it to remember an
// HTTPS sign-in (below; kept in the Core's secret vault by
// linked-folder-actions.ts). Running their git in that folder is safe: the
// folder is outside every agent cage (linked-folder-actions.ts
// checkLinkedFolder) and the export never writes VCS metadata, so the agent can
// neither plant a hook nor read a token there.
//
// Guard rails: the linked folder must be the repository's TOP level (never
// commit into an enclosing repo, e.g. a dotfiles repo in the home folder); no
// commit during a merge / rebase / cherry-pick / revert or on a detached HEAD;
// NEVER a force push (a rejected push says to pull with their own tool, then
// Import); git can never wait on a terminal prompt (GIT_TERMINAL_PROMPT=0,
// stdin closed) and every call has a timeout.
//
// HTTPS sign-in: git's own credential helpers come first (Git Credential
// Manager, the macOS Keychain, libsecret...). When none holds a credential, the
// push fails as 'auth' with the remote's https origin, the dialog asks for a
// username + token, and the retry hands them to git for that push only - as an
// `Authorization` header scoped to that origin, set through git's
// config-by-environment variables (GIT_CONFIG_COUNT, git >= 2.31): never on a
// command line, never written to .git/config, no helper program.
//
// Electron-free (child_process + fs only) so it unit-tests under node --test
// against a real git.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { isDataDumpPath, isNeverSyncPath } from './linked-folder';
import { errorText } from './error-text';

// --- Finding git -------------------------------------------------------------

/**
 * macOS: the selected developer folder (`xcode-select -p`: Command Line Tools
 * or Xcode), read once; null when none is installed (or not on macOS). What
 * findGit's `macDeveloperDir` expects - the Core and the tests alike.
 */
let macDeveloperDirCache: string | null | undefined;

export function macDeveloperDir(): string | null {
  if (macDeveloperDirCache !== undefined) return macDeveloperDirCache;
  if (process.platform !== 'darwin') return (macDeveloperDirCache = null);
  const r = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5000 });
  const dir = r.status === 0 ? r.stdout.trim() : '';
  macDeveloperDirCache = dir && path.isAbsolute(dir) && fs.existsSync(dir) ? dir : null;
  return macDeveloperDirCache;
}

/**
 * The user's git, or null when none is installed. Looked up on PATH first, then
 * in the usual install folders a GUI-launched Core's PATH often lacks (Homebrew
 * on macOS, Git for Windows). macOS: /usr/bin/git is an xcrun stub that pops
 * the "install the command line developer tools" dialog when none are
 * installed, so the real git of the selected developer folder (`xcode-select
 * -p`) is used instead, and the stub never.
 */
export function findGit(
  opts: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    macDeveloperDir?: string | null;
  } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const win = platform === 'win32';
  const exe = win ? 'git.exe' : 'git';
  const pathVar = (win ? (env.Path ?? env.PATH) : env.PATH) ?? '';
  const sep = win ? ';' : ':';
  const candidates: string[] = [];
  if (platform === 'darwin' && opts.macDeveloperDir) {
    candidates.push(path.join(opts.macDeveloperDir, 'usr', 'bin', 'git'));
  }
  for (const dir of pathVar.split(sep)) {
    // A relative PATH entry would resolve against the Core's working
    // directory - never trusted.
    if (dir && path.isAbsolute(dir)) candidates.push(path.join(dir, exe));
  }
  if (platform === 'darwin') candidates.push('/opt/homebrew/bin/git', '/usr/local/bin/git');
  else if (win) {
    for (const base of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']]) {
      if (base) candidates.push(path.join(base, 'Git', 'cmd', 'git.exe'));
    }
    if (env.LOCALAPPDATA) {
      candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'));
    }
  } else candidates.push('/usr/bin/git', '/usr/local/bin/git');
  for (const c of candidates) {
    if (platform === 'darwin' && c === '/usr/bin/git') continue; // the xcrun stub (above)
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      // not there
    }
  }
  return null;
}

/**
 * The environment git runs with: the Core's own (their HOME, SSH agent,
 * credential helper, display for a GUI askpass / Git Credential Manager), minus
 * anything that would point git at ANOTHER repository, plus
 * GIT_TERMINAL_PROMPT=0 - there is no terminal, so a missing credential fails
 * at once instead of hanging.
 */
const REPO_POINTING_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  for (const k of REPO_POINTING_ENV) delete out[k];
  return out;
}

export interface GitRun {
  /**
   * null = killed (timeout) or failed to start
   */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface GitCtx {
  /**
   * the binary (findGit)
   */
  git: string;
  /**
   * the linked folder = the repository's top level
   */
  folder: string;
  /**
   * defaults to gitEnv(process.env)
   */
  env?: NodeJS.ProcessEnv;
}

function runGit(
  ctx: GitCtx,
  args: string[],
  opts: { timeoutMs?: number; input?: string; readOnly?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<GitRun> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const env = { ...(ctx.env ?? gitEnv()), ...opts.env };
    // A read (status, config) must not take the index lock the user's own tool
    // may want meanwhile.
    if (opts.readOnly) env.GIT_OPTIONAL_LOCKS = '0';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(ctx.git, args, {
        cwd: ctx.folder,
        env,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: errorText(e) });
      return;
    }
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 30_000);
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    // A git that ended before it read its input (a refused command): the
    // write fails as an 'error' on the pipe, which must not go uncaught - the
    // 'close' above answers with git's own code and output.
    child.stdin?.on('error', () => {});
    if (opts.input !== undefined) child.stdin?.end(opts.input, 'utf8');
  });
}

// --- Reading the repository --------------------------------------------------

export type GitFileKind = 'added' | 'modified' | 'deleted' | 'renamed';
export interface GitFileChange {
  path: string;
  kind: GitFileKind;
  /**
   * a case-only rename git can't see: the name it still tracks
   * (caseOnlyRenames)
   */
  from?: string;
  /**
   * A file of the data dump (tweakable-data/) that one of the repository's
   * ignore rules matches: listed and committed anyway (staged with `git add
   * -f`) - "Commit the data too" is an explicit choice, and a dump missing one
   * file cannot be restored. readIgnoredDataDumpFiles.
   */
  force?: true;
}

export interface GitStatus {
  /**
   * no commit yet
   */
  initial: boolean;
  /**
   * null = detached HEAD
   */
  branch: string | null;
  /**
   * e.g. "origin/main"
   */
  upstream: string | null;
  /**
   * null when there is no upstream
   */
  ahead: number | null;
  /**
   * as of the last fetch
   */
  behind: number | null;
  files: GitFileChange[];
  unmerged: boolean;
}

function kindOf(xy: string): GitFileKind {
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('A')) return 'added';
  return 'modified';
}

/**
 * `git status --porcelain=v2 --branch -z --untracked-files=all` -> branch
 * facts + the changed files.
 */
export function parseStatusV2(out: string): GitStatus {
  const st: GitStatus = {
    initial: false,
    branch: null,
    upstream: null,
    ahead: null,
    behind: null,
    files: [],
    unmerged: false,
  };
  const recs = out.split('\0');
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r) continue;
    if (r.startsWith('# ')) {
      const [key, ...rest] = r.slice(2).split(' ');
      const val = rest.join(' ');
      if (key === 'branch.oid') st.initial = val === '(initial)';
      else if (key === 'branch.head') st.branch = val === '(detached)' ? null : val;
      else if (key === 'branch.upstream') st.upstream = val;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(val);
        if (m) {
          st.ahead = Number(m[1]);
          st.behind = Number(m[2]);
        }
      }
    } else if (r.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI <path>
      const parts = r.split(' ');
      st.files.push({ path: parts.slice(8).join(' '), kind: kindOf(parts[1]) });
    } else if (r.startsWith('2 ')) {
      // 2 XY sub mH mI mW hH hI Xscore <path> NUL <origPath>
      const parts = r.split(' ');
      st.files.push({ path: parts.slice(9).join(' '), kind: 'renamed' });
      i++; // the original path
    } else if (r.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 <path>
      st.unmerged = true;
      st.files.push({ path: r.split(' ').slice(10).join(' '), kind: 'modified' });
    } else if (r.startsWith('? ')) {
      st.files.push({ path: r.slice(2), kind: 'added' });
    }
  }
  return st;
}

/**
 * The tracked files whose name on disk differs from git's only by letter case.
 * On a case-insensitive file system (Windows, macOS) git runs with
 * core.ignorecase=true and never notices such a rename: `README.md` ->
 * `Readme.md` shows as at most a content change, `src/Lib` -> `src/lib` as
 * nothing, so a plain commit keeps the old name in the repository. Each path is
 * resolved one segment at a time against the real directory listings (read once
 * per directory). A target git already tracks too (two names differing only by
 * case, committed from a case-sensitive system) is left alone.
 */
export function caseOnlyRenames(folder: string, tracked: string[]): { from: string; to: string }[] {
  const listings = new Map<string, string[] | null>();
  const list = (dir: string): string[] | null => {
    if (!listings.has(dir)) {
      let names: string[] | null = null;
      try {
        names = fs.readdirSync(path.join(folder, dir));
      } catch {
        // not a directory (any more) - the file is simply gone
      }
      listings.set(dir, names);
    }
    return listings.get(dir) ?? null;
  };
  const known = new Set(tracked);
  const out: { from: string; to: string }[] = [];
  for (const from of tracked) {
    const real: string[] = [];
    for (const seg of from.split('/')) {
      const names = list(real.join('/'));
      if (!names) break;
      if (names.includes(seg)) {
        real.push(seg);
        continue;
      }
      const lower = seg.toLowerCase();
      const matches = names.filter((n) => n.toLowerCase() === lower);
      if (matches.length !== 1) break;
      real.push(matches[0]);
    }
    const to = real.join('/');
    if (real.length === from.split('/').length && to !== from && !known.has(to)) {
      out.push({ from, to });
    }
  }
  return out;
}

/**
 * A remote URL fit to show (and to put in an error): any user:password@ /
 * token@ part removed.
 */
export function stripUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1');
}

export type GitInfo =
  | {
      ok: false;
      reason: 'no-git' | 'not-a-repo' | 'not-repo-top' | 'error';
      top?: string;
      error?: string;
    }
  | {
      ok: true;
      status: GitStatus;
      inProgress: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null;
      /**
       * where a push goes (the upstream's remote, else origin / the only
       * remote)
       */
      remote: string | null;
      /**
       * credentials stripped
       */
      remoteUrl: string | null;
      /**
       * the remote branch a push updates (refs/heads/...)
       */
      pushRef: string | null;
      /**
       * null = git doesn't know who commits
       */
      identity: { name: string; email: string } | null;
    };

const sameDir = (a: string, b: string): boolean => {
  const norm = (p: string) => {
    let r = p;
    try {
      r = fs.realpathSync.native(p);
    } catch {
      // keep as given
    }
    r = path.resolve(r);
    return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
};

async function configGet(ctx: GitCtx, key: string): Promise<string> {
  const r = await runGit(ctx, ['config', '--get', key], { readOnly: true });
  return r.code === 0 ? r.stdout.trim() : '';
}

function gitError(r: GitRun): string {
  const text = (r.stderr.trim() || r.stdout.trim() || 'git failed').slice(-1500);
  return stripUrlCredentials(text);
}

type GitStatusRead =
  | Extract<GitInfo, { ok: false }>
  | { ok: true; status: GitStatus; inProgress: Extract<GitInfo, { ok: true }>['inProgress'] };

/**
 * The folder's status alone (repository top check + `git status` + an operation
 * in progress) - the cheap part of readGitInfo, enough to tell whether there is
 * something to commit.
 */
async function readGitStatus(ctx: GitCtx): Promise<GitStatusRead> {
  const top = await runGit(ctx, ['rev-parse', '--show-toplevel'], { readOnly: true });
  if (top.code !== 0) {
    if (top.code === null && !top.stdout)
      return { ok: false, reason: 'error', error: gitError(top) };
    return /not a git repository/i.test(top.stderr)
      ? { ok: false, reason: 'not-a-repo' }
      : { ok: false, reason: 'error', error: gitError(top) };
  }
  const topDir = top.stdout.trim();
  if (!sameDir(topDir, ctx.folder)) return { ok: false, reason: 'not-repo-top', top: topDir };

  const st = await runGit(
    ctx,
    ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
    { readOnly: true, timeoutMs: 60_000 },
  );
  if (st.code !== 0) return { ok: false, reason: 'error', error: gitError(st) };
  const status = parseStatusV2(st.stdout);
  // A NEW file that never syncs (OS / editor clutter, a .env - linked-folder.ts
  // isNeverSyncPath) is not the app's: never listed, never committed (gitCommit
  // stages only the listed files). One the user's repository already tracks
  // stays their business.
  status.files = status.files.filter((f) => !(f.kind === 'added' && isNeverSyncPath(f.path)));
  // The data dump's files an ignore rule hides (git status never lists them):
  // committed anyway, by force.
  for (const { path: p } of await readIgnoredDataDumpFiles(ctx)) {
    if (!status.files.some((f) => f.path === p))
      status.files.push({ path: p, kind: 'added', force: true });
  }
  // A case-only rename git can't see on a case-insensitive file system: listed
  // (and committed) as a rename.
  if (!status.unmerged && /^true$/i.test(await configGet(ctx, 'core.ignorecase'))) {
    const ls = await runGit(ctx, ['ls-files', '-z'], { readOnly: true, timeoutMs: 60_000 });
    const renames =
      ls.code === 0 ? caseOnlyRenames(ctx.folder, ls.stdout.split('\0').filter(Boolean)) : [];
    for (const { from, to } of renames) {
      status.files = status.files.filter((f) => f.path !== from && f.path !== to);
      status.files.push({ path: to, kind: 'renamed', from });
    }
  }

  const gd = await runGit(ctx, ['rev-parse', '--absolute-git-dir'], { readOnly: true });
  const gitDir = gd.code === 0 ? gd.stdout.trim() : '';
  const has = (n: string) => !!gitDir && fs.existsSync(path.join(gitDir, n));
  const inProgress =
    has('rebase-merge') || has('rebase-apply')
      ? 'rebase'
      : has('MERGE_HEAD') || status.unmerged
        ? 'merge'
        : has('CHERRY_PICK_HEAD')
          ? 'cherry-pick'
          : has('REVERT_HEAD')
            ? 'revert'
            : null;
  return { ok: true, status, inProgress };
}

export interface IgnoredDataDumpFile {
  /**
   * relative to the folder, e.g. "tweakable-data/app-prefs.json"
   */
  path: string;
  /**
   * the ignore rule that hides it: "<pattern>" (<source>:<line>), e.g.
   * "app-prefs.json" (.gitignore:27)
   */
  rule: string;
}

/**
 * The untracked files of the folder's data dump (a top-level `tweakable-data/`,
 * any case) that an ignore rule hides - e.g. an app .gitignore with an
 * unanchored `app-prefs.json`, which also matches the dump's copy. A tracked
 * file is never hidden (ignore rules only apply to untracked files). Empty when
 * there is no dump, the folder is not a git repository, or git fails: never
 * throws.
 */
export async function readIgnoredDataDumpFiles(ctx: GitCtx): Promise<IgnoredDataDumpFile[]> {
  let dumpDir: string | undefined;
  try {
    dumpDir = fs
      .readdirSync(ctx.folder, { withFileTypes: true })
      .find((e) => e.isDirectory() && isDataDumpPath(e.name))?.name;
  } catch {
    return [];
  }
  if (!dumpDir) return [];
  // --ignored=traditional + --untracked-files=all: each ignored file on its own
  // "! <path>" record.
  const st = await runGit(
    ctx,
    [
      '--literal-pathspecs',
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=all',
      '--ignored=traditional',
      '--',
      dumpDir,
    ],
    { readOnly: true, timeoutMs: 60_000 },
  );
  if (st.code !== 0) return [];
  const paths = st.stdout
    .split('\0')
    .filter((r) => r.startsWith('! '))
    .map((r) => r.slice(2))
    .filter((p) => isDataDumpPath(p) && !p.endsWith('/'));
  if (!paths.length) return [];
  // Which rule hides each one (-v -z: <source> NUL <line> NUL <pattern> NUL
  // <path> NUL, per path). Plain path names, not pathspecs (check-ignore
  // refuses --literal-pathspecs).
  const ci = await runGit(ctx, ['check-ignore', '-v', '-z', '--stdin'], {
    readOnly: true,
    input: paths.join('\0') + '\0',
  });
  const rules = new Map<string, string>();
  if (ci.code === 0) {
    const f = ci.stdout.split('\0');
    for (let i = 0; i + 3 < f.length; i += 4) {
      if (f[i]) rules.set(f[i + 3], `"${f[i + 2]}" (${f[i]}:${f[i + 1]})`);
    }
  }
  return paths.map((p) => ({ path: p, rule: rules.get(p) ?? '?' }));
}

export async function readGitInfo(ctx: GitCtx): Promise<GitInfo> {
  const read = await readGitStatus(ctx);
  if (!read.ok) return read;
  const { status, inProgress } = read;

  let remote: string | null = null;
  let pushRef: string | null = null;
  if (status.branch) {
    const up = await configGet(ctx, `branch.${status.branch}.remote`);
    const merge = await configGet(ctx, `branch.${status.branch}.merge`);
    if (up && up !== '.' && merge) {
      remote = up;
      pushRef = merge;
    } else {
      const rl = await runGit(ctx, ['remote'], { readOnly: true });
      const remotes = rl.code === 0 ? rl.stdout.split(/\r?\n/).filter(Boolean) : [];
      remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
      pushRef = remote ? `refs/heads/${status.branch}` : null;
    }
  }
  let remoteUrl: string | null = null;
  if (remote) {
    const u = await runGit(ctx, ['remote', 'get-url', '--push', remote], { readOnly: true });
    remoteUrl = u.code === 0 ? stripUrlCredentials(u.stdout.trim()) : null;
  }
  const name = await configGet(ctx, 'user.name');
  const email = await configGet(ctx, 'user.email');
  return {
    ok: true,
    status,
    inProgress,
    remote,
    remoteUrl,
    pushRef,
    identity: name && email ? { name, email } : null,
  };
}

/**
 * True when "Commit and push" has something to commit: changed files on a
 * checked-out branch, no merge / rebase / ... in progress. Whoever made the
 * changes - an export of an approved version, or the user's own editor / tools
 * in the folder. The toolbar "Git" button's periodic probe (3 read-only git
 * runs, 1-2 more when the folder holds a data dump).
 */
export async function gitHasChangesToCommit(ctx: GitCtx): Promise<boolean> {
  const read = await readGitStatus(ctx);
  return read.ok && !read.inProgress && read.status.branch !== null && read.status.files.length > 0;
}

// --- Committing + pushing ----------------------------------------------------

export type GitCommitResult =
  | { ok: true; oid: string }
  | { ok: false; reason: 'nothing' | 'empty-message' | 'error'; error?: string };

/**
 * Stage everything changed in the folder - exactly the files the dialog lists
 * (readGitStatus: never the never-synced clutter / .env) - and commit it with
 * `message`. `identity` (asked in the dialog when git has none) is saved in
 * THIS repository's own config, so it is asked once per folder and never
 * touches the user's global settings. Their hooks run (they are theirs).
 */
export async function gitCommit(
  ctx: GitCtx,
  message: string,
  identity?: { name: string; email: string } | null,
): Promise<GitCommitResult> {
  const msg = message.replace(/\r\n/g, '\n').trim();
  if (!msg) return { ok: false, reason: 'empty-message' };
  if (identity) {
    for (const [k, v] of [
      ['user.name', identity.name.trim()],
      ['user.email', identity.email.trim()],
    ] as const) {
      if (!v) continue;
      const r = await runGit(ctx, ['config', k, v]);
      if (r.code !== 0) return { ok: false, reason: 'error', error: gitError(r) };
    }
  }
  const read = await readGitStatus(ctx);
  if (!read.ok) return { ok: false, reason: 'error', error: read.error ?? read.reason };
  if (read.status.files.length === 0) return { ok: false, reason: 'nothing' };
  // A case-only rename: drop the old name from the index first, so the add
  // below records the new one.
  const oldNames = read.status.files.flatMap((f) => (f.from ? [f.from] : []));
  if (oldNames.length) {
    const rm = await runGit(
      ctx,
      [
        '--literal-pathspecs',
        'rm',
        '--cached',
        '--quiet',
        '--ignore-unmatch',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      { input: oldNames.join('\0') },
    );
    if (rm.code !== 0) return { ok: false, reason: 'error', error: gitError(rm) };
  }
  // The paths on stdin (any characters, any count), taken literally (a "[" or
  // "*" in a name is no glob). The data dump's ignored files go in a second,
  // forced add (a plain add refuses an ignored path).
  for (const forced of [false, true]) {
    const paths = read.status.files.filter((f) => !!f.force === forced).map((f) => f.path);
    if (!paths.length) continue;
    const add = await runGit(
      ctx,
      [
        '--literal-pathspecs',
        'add',
        '--all',
        ...(forced ? ['--force'] : []),
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      { input: paths.join('\0'), timeoutMs: 120_000 },
    );
    if (add.code !== 0) return { ok: false, reason: 'error', error: gitError(add) };
  }
  const staged = await runGit(ctx, ['diff', '--cached', '--quiet']);
  if (staged.code === 0) return { ok: false, reason: 'nothing' };
  // The message comes on stdin (any length, any characters); 'whitespace' keeps
  // a line starting with '#'.
  const commit = await runGit(ctx, ['commit', '--cleanup=whitespace', '--file=-'], {
    input: msg + '\n',
    timeoutMs: 300_000, // pre-commit hooks (lint, tests) can take a while
  });
  if (commit.code !== 0) return { ok: false, reason: 'error', error: gitError(commit) };
  const head = await runGit(ctx, ['rev-parse', 'HEAD'], { readOnly: true });
  return { ok: true, oid: head.stdout.trim() };
}

// --- HTTPS credentials -------------------------------------------------------

export interface GitHttpsCredential {
  username: string;
  /**
   * a personal access token / app password (the account password is refused by
   * most hosts)
   */
  token: string;
}

/**
 * The https ORIGIN ("https://host[:port]", lowercase, no user info) of a remote
 * URL, or null for anything else (SSH, a local path, plain http - a credential
 * is never sent unencrypted).
 */
export function httpsOrigin(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.host ? `https://${u.host.toLowerCase()}` : null;
  } catch {
    return null;
  }
}

/**
 * The environment that makes git send `cred` to `origin` (and nowhere else): an
 * http.<origin>/.extraHeader entry added through GIT_CONFIG_COUNT /
 * GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n>, appended after any such entries
 * `baseEnv` already carries.
 */
export function credentialEnv(
  origin: string,
  cred: GitHttpsCredential,
  baseEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const n = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? '0', 10);
  const i = Number.isFinite(n) && n > 0 ? n : 0;
  const basic = Buffer.from(`${cred.username}:${cred.token}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: String(i + 1),
    [`GIT_CONFIG_KEY_${i}`]: `http.${origin}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${i}`]: `Authorization: Basic ${basic}`,
  };
}

export type GitPushResult =
  | { ok: true; remote: string; branch: string; upToDate: boolean }
  | {
      ok: false;
      reason: 'no-remote' | 'detached' | 'behind' | 'auth' | 'error';
      error?: string;
      /**
       * 'auth' on an https remote: its origin, so the dialog can ask for a
       * username + token.
       */
      origin?: string | null;
      /**
       * 'auth' while sending a credential (typed or saved): the host refused
       * THAT credential.
       */
      refusedCredential?: boolean;
    };

/**
 * Push the current branch to `info.remote` - NEVER forced. No upstream yet =
 * set it (-u), like the first `git push -u origin main`. A rejection because
 * the remote moved on is reported as 'behind'. `credential(origin)` = a
 * username + token to send to an https remote (typed in the dialog or saved);
 * null = git's own credential helpers only.
 */
export async function gitPush(
  ctx: GitCtx,
  opts: { credential?: (origin: string) => GitHttpsCredential | null } = {},
): Promise<GitPushResult> {
  const info = await readGitInfo(ctx);
  if (!info.ok) return { ok: false, reason: 'error', error: info.error ?? info.reason };
  const branch = info.status.branch;
  if (!branch) return { ok: false, reason: 'detached' };
  if (!info.remote || !info.pushRef) return { ok: false, reason: 'no-remote' };
  const hasUpstream = info.status.upstream !== null;
  const args = hasUpstream
    ? ['push', '--porcelain', info.remote, `refs/heads/${branch}:${info.pushRef}`]
    : ['push', '--porcelain', '--set-upstream', info.remote, branch];
  const origin = httpsOrigin(info.remoteUrl);
  const cred = origin ? (opts.credential?.(origin) ?? null) : null;
  const r = await runGit(ctx, args, {
    timeoutMs: 180_000,
    env: cred && origin ? credentialEnv(origin, cred, ctx.env ?? process.env) : undefined,
  });
  const shortRef = info.pushRef.replace(/^refs\/heads\//, '');
  // --porcelain: one "<flag>\t<from>:<to>\t<summary>" line per ref; '!' =
  // rejected, '=' = up to date.
  const refLine = r.stdout.split(/\r?\n/).find((l) => /^[ +\-*=!]\t/.test(l)) ?? '';
  if (r.code === 0) {
    return { ok: true, remote: info.remote, branch: shortRef, upToDate: refLine.startsWith('=') };
  }
  if (refLine.startsWith('!') && /fetch first|non-fast-forward/.test(refLine)) {
    return { ok: false, reason: 'behind' };
  }
  const error = gitError(r);
  if (
    /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|host key verification failed|access denied|returned error: 40[13]|\b40[13]\b/i.test(
      error,
    )
  ) {
    return { ok: false, reason: 'auth', error, origin, refusedCredential: !!cred };
  }
  return { ok: false, reason: 'error', error };
}

export type GitPullResult =
  | { ok: true; upToDate: boolean }
  | {
      ok: false;
      /**
       * 'conflict' = both sides changed the same lines: git stopped the merge
       * half-way (MERGE_HEAD), for the user to finish or abort with their Git
       * tool. 'local-changes' = uncommitted edits in the folder that the pulled
       * commits would overwrite: commit them first.
       */
      reason: 'no-remote' | 'detached' | 'conflict' | 'local-changes' | 'auth' | 'error';
      error?: string;
      origin?: string | null;
      refusedCredential?: boolean;
    };

/**
 * Pull the current branch from `info.remote` with the user's own git: a MERGE
 * (--no-rebase), fast-forward when possible (--ff overrides a pull.ff=only
 * setting), never a rebase or anything forced - the folder's commits are never
 * rewritten. A conflict leaves the merge for the user's Git tool, like their
 * own `git pull`. `identity` (asked in the dialog when git has none - a merge
 * commit needs one) is saved in this repository.
 */
export async function gitPull(
  ctx: GitCtx,
  opts: {
    credential?: (origin: string) => GitHttpsCredential | null;
    identity?: { name: string; email: string } | null;
  } = {},
): Promise<GitPullResult> {
  const info = await readGitInfo(ctx);
  if (!info.ok) return { ok: false, reason: 'error', error: info.error ?? info.reason };
  const branch = info.status.branch;
  if (!branch) return { ok: false, reason: 'detached' };
  if (!info.remote || !info.pushRef) return { ok: false, reason: 'no-remote' };
  if (opts.identity) {
    for (const [k, v] of [
      ['user.name', opts.identity.name.trim()],
      ['user.email', opts.identity.email.trim()],
    ] as const) {
      if (!v) continue;
      const r = await runGit(ctx, ['config', k, v]);
      if (r.code !== 0) return { ok: false, reason: 'error', error: gitError(r) };
    }
  }
  const before = await runGit(ctx, ['rev-parse', 'HEAD'], { readOnly: true });
  const origin = httpsOrigin(info.remoteUrl);
  const cred = origin ? (opts.credential?.(origin) ?? null) : null;
  const r = await runGit(
    ctx,
    [
      'pull',
      '--no-rebase',
      '--ff',
      '--no-edit',
      info.remote,
      info.pushRef.replace(/^refs\/heads\//, ''),
    ],
    {
      timeoutMs: 180_000,
      env: cred && origin ? credentialEnv(origin, cred, ctx.env ?? process.env) : undefined,
    },
  );
  if (r.code === 0) {
    const after = await runGit(ctx, ['rev-parse', 'HEAD'], { readOnly: true });
    return { ok: true, upToDate: before.stdout.trim() === after.stdout.trim() };
  }
  const error = gitError(r);
  const read = await readGitStatus(ctx);
  if (read.ok && read.inProgress === 'merge') return { ok: false, reason: 'conflict', error };
  if (/would be overwritten by merge|commit your changes or stash them/i.test(error)) {
    return { ok: false, reason: 'local-changes', error };
  }
  if (
    /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|host key verification failed|access denied|returned error: 40[13]|\b40[13]\b/i.test(
      error,
    )
  ) {
    return { ok: false, reason: 'auth', error, origin, refusedCredential: !!cred };
  }
  return { ok: false, reason: 'error', error };
}
