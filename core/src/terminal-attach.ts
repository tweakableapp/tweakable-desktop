// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// terminal-attach.ts - files the user pastes or drops into the terminal panel,
// for the coding agent in it.
//
// Claude Code reads clipboard images itself by running xclip / wl-paste /
// osascript / PowerShell - which cannot reach the desktop from our cage, and
// never attaches anything but an image. So the agent never touches the
// clipboard: the CORE reads it (Electron's clipboard, the same on every OS)
// when the user pastes in the panel, and for a dropped file the panel hands the
// core its path. The core copies each file into the app's terminal uploads
// folder (read-only in the cage, passed to Claude Code with --add-dir) and the
// panel pastes the copies' paths into the agent's prompt, the way a terminal
// pastes a dropped file's path. Claude Code attaches a pasted image path (bare
// or escaped, several at once; quoted only when alone - see quotePath) as the
// image itself, and its Read tool opens a PDF in an --add-dir folder as a
// document without asking.
//
// Electron-free (main.ts + terminal-agents.ts do the clipboard reads), so it
// unit-tests.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * Under the app's private store (next to the Assistant's uploads/, whose launch
 * reconcile deletes anything that is not a conversation folder). Kept until the
 * user deletes them.
 */
export const TERMINAL_UPLOADS_DIRNAME = 'terminal-uploads';
/**
 * The most files one paste / drop takes.
 */
export const MAX_ATTACH_FILES = 20;
const MAX_NAME = 100;

export type SkipReason = 'too-large' | 'not-a-file' | 'unreadable' | 'too-many';
export interface StageResult {
  /**
   * The staged copies, in order.
   */
  paths: string[];
  skipped: { name: string; reason: SkipReason }[];
}

/**
 * A `file://` URL -> a local path (null for anything else: http URLs, other
 * hosts).
 */
export function fileUrlToPath(
  url: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const m = /^file:\/\/([^/]*)(\/.*)$/i.exec(url.trim());
  if (!m || (m[1] && m[1].toLowerCase() !== 'localhost')) return null;
  let p: string;
  try {
    p = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (platform === 'win32') {
    // file:///C:/dir/x.pdf -> C:\dir\x.pdf
    if (!/^\/[A-Za-z]:\//.test(p)) return null;
    return p.slice(1).replace(/\//g, '\\');
  }
  return p;
}

/**
 * The files in a file manager's clipboard data, by format:
 * - 'text/uri-list' (KDE / most Linux, RFC 2483: one URL per line, '#'
 *   comments);
 * - 'x-special/gnome-copied-files' (GNOME: "copy" or "cut", then one URL per
 *   line);
 * - 'NSFilenamesPboardType' (macOS Finder: a plist array of paths);
 * - 'public.file-url' (macOS: one file URL).
 */
export function parseClipboardFiles(
  format: string,
  data: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!data) return [];
  if (format === 'NSFilenamesPboardType') {
    const out: string[] = [];
    for (const m of data.matchAll(/<string>([^<]*)<\/string>/g)) {
      const p = m[1]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
      if (path.isAbsolute(p)) out.push(p);
    }
    return out;
  }
  const lines = data.split(/\r?\n/).map((l) => l.trim());
  const urls =
    format === 'x-special/gnome-copied-files'
      ? lines.filter((l, i) => !(i === 0 && (l === 'copy' || l === 'cut')))
      : lines.filter((l) => !l.startsWith('#'));
  return urls
    .filter(Boolean)
    .map((u) => fileUrlToPath(u, platform))
    .filter((p): p is string => p !== null);
}

/**
 * Windows: the files copied in Explorer (CF_HDROP). Electron reads them as
 * 'text/uri-list'; Windows PowerShell's reading is the fallback when Electron's
 * list comes back empty (~0.2 s), one path per line, UTF-8.
 */
export const WIN_FILE_DROP_SCRIPT =
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }';

/**
 * That script's output: the absolute paths, in order.
 */
export function parseFileDropList(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.replace(/^\uFEFF/, '').trim())
    .filter((l) => path.win32.isAbsolute(l));
}

/**
 * A file name the agent can take as a bare word: letters, digits, '.', '_', '-'
 * (no spaces, quotes or shell characters), not hidden, not starting like an
 * option, extension kept, length capped.
 */
export function safeUploadName(name: string): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).normalize('NFC');
  let n = base
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '');
  if (!n || /^\.*$/.test(n)) n = 'file';
  if (n.length > MAX_NAME) {
    const ext = path.extname(n).slice(0, 16);
    n = n.slice(0, MAX_NAME - ext.length) + ext;
  }
  return n;
}

/**
 * `name` in `dir`, or name-2.ext, name-3.ext... when taken.
 */
export function uniqueUploadPath(dir: string, name: string, exists = fs.existsSync): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, i === 1 ? name : `${stem}-${i}${ext}`);
    if (!exists(candidate)) return candidate;
  }
}

/**
 * Copy `sources` (paths the user pasted or dropped) into `dir`. Folders,
 * unreadable files and files over `maxBytes` are skipped (reported), so is
 * anything past MAX_ATTACH_FILES.
 */
export function stageFiles(sources: string[], dir: string, maxBytes: number): StageResult {
  const result: StageResult = { paths: [], skipped: [] };
  fs.mkdirSync(dir, { recursive: true });
  sources.forEach((src, i) => {
    const name = path.basename(src);
    if (i >= MAX_ATTACH_FILES) {
      result.skipped.push({ name, reason: 'too-many' });
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(src);
    } catch {
      result.skipped.push({ name, reason: 'unreadable' });
      return;
    }
    if (!st.isFile()) {
      result.skipped.push({ name, reason: 'not-a-file' });
      return;
    }
    if (st.size > maxBytes) {
      result.skipped.push({ name, reason: 'too-large' });
      return;
    }
    const dest = uniqueUploadPath(dir, safeUploadName(name));
    try {
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
      result.paths.push(dest);
    } catch {
      result.skipped.push({ name, reason: 'unreadable' });
    }
  });
  return result;
}

/**
 * Save a pasted image (PNG bytes) into `dir` as
 * pasted-image-<date>-<time>.png - or as `fileName` (a screenshot of the app:
 * app-screenshot-<date>-<time>.png, app-capture.ts).
 */
export function stageImage(
  png: Buffer,
  dir: string,
  maxBytes: number,
  now = new Date(),
  fileName?: string,
): StageResult {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const name = fileName ? safeUploadName(fileName) : `pasted-image-${stamp}.png`;
  if (png.length > maxBytes) return { paths: [], skipped: [{ name, reason: 'too-large' }] };
  fs.mkdirSync(dir, { recursive: true });
  const dest = uniqueUploadPath(dir, name);
  fs.writeFileSync(dest, png, { flag: 'wx' });
  return { paths: [dest], skipped: [] };
}

/**
 * One path as the agent's prompt takes it: bare when it is plain, else on POSIX
 * backslash-escaped (what a macOS / Linux terminal types for a dropped file),
 * on Windows always bare. Claude Code splits a paste into paths only at a space
 * followed by `/` (or a drive letter) and at `\n`, then strips ONE pair of
 * outer quotes - so `'/a b/x.png' '/a b/y.png'` stays one bogus path and no
 * image attaches (on macOS every upload path has a space: `Application
 * Support`). Escaped paths split and unescape cleanly. A path holding a newline
 * keeps the quotes (an escaped newline would split there). On Windows the same
 * quoted pair stays one path too, but its build does not undo backslash escapes
 * and a Windows path has no `/`, `:` past the drive or newline, so bare paths
 * split exactly - even with a space (a user name like `Jo Ann`). One path per
 * line does not help: xterm's paste() sends a line break as `\r`, which Claude
 * Code does not split at.
 */
export function quotePath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32' || /^[\p{L}\p{N}_/\\.:+,@%=-]+$/u.test(p)) return p;
  if (/[\r\n]/.test(p)) return `'${p.replace(/'/g, `'\\''`)}'`;
  return p.replace(/[^\p{L}\p{N}_/.:+,@%=-]/gu, (c) => `\\${c}`);
}

/**
 * What the panel pastes for staged files: the quoted paths, space-separated,
 * plus a trailing space so the user goes on typing their request.
 */
export function pasteTextForPaths(
  paths: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  return paths.length ? paths.map((p) => quotePath(p, platform)).join(' ') + ' ' : '';
}
