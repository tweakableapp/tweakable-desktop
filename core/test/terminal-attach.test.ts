// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: files pasted / dropped into the terminal panel for the coding
// agent (terminal-attach.ts): the file managers' clipboard formats per OS, safe
// names, copying into the uploads folder (size cap, folders and unreadable
// files skipped, never overwriting), a pasted image, and the quoting of the
// paths pasted into the agent's prompt.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseFileDropList,
  WIN_FILE_DROP_SCRIPT,
  fileUrlToPath,
  MAX_ATTACH_FILES,
  parseClipboardFiles,
  pasteTextForPaths,
  quotePath,
  safeUploadName,
  stageFiles,
  stageImage,
} from '../src/terminal-attach.ts';
import { freeFilePath } from '../src/free-file-path.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tw-attach-'));
}

test('fileUrlToPath: local file URLs only, percent-decoded, Windows drive paths', () => {
  assert.equal(fileUrlToPath('file:///home/u/a%20b.pdf', 'linux'), '/home/u/a b.pdf');
  assert.equal(fileUrlToPath('file://localhost/tmp/x', 'linux'), '/tmp/x');
  assert.equal(fileUrlToPath('file://otherhost/tmp/x', 'linux'), null);
  assert.equal(fileUrlToPath('https://example.com/x.pdf', 'linux'), null);
  assert.equal(fileUrlToPath('file:///tmp/%E0%A4', 'linux'), null);
  assert.equal(fileUrlToPath('file:///C:/Users/me/x.pdf', 'win32'), 'C:\\Users\\me\\x.pdf');
  assert.equal(fileUrlToPath('file:///tmp/x', 'win32'), null);
});

test('parseClipboardFiles: KDE, GNOME and macOS file-manager formats', () => {
  assert.deepEqual(
    parseClipboardFiles(
      'text/uri-list',
      '# comment\r\nfile:///tmp/a%20b.pdf\r\nhttps://example.com/x\r\nfile:///tmp/c.png\r\n',
      'linux',
    ),
    ['/tmp/a b.pdf', '/tmp/c.png'],
  );
  assert.deepEqual(
    parseClipboardFiles('x-special/gnome-copied-files', 'copy\nfile:///tmp/a.pdf', 'linux'),
    ['/tmp/a.pdf'],
  );
  assert.deepEqual(
    parseClipboardFiles('x-special/gnome-copied-files', 'cut\nfile:///tmp/a.pdf\n', 'linux'),
    ['/tmp/a.pdf'],
  );
  const plist =
    '<?xml version="1.0"?><plist version="1.0"><array>' +
    '<string>/Users/me/My &amp; Doc.pdf</string><string>relative.txt</string>' +
    '<string>/Users/me/b.png</string></array></plist>';
  assert.deepEqual(parseClipboardFiles('NSFilenamesPboardType', plist, 'darwin'), [
    '/Users/me/My & Doc.pdf',
    '/Users/me/b.png',
  ]);
  assert.deepEqual(parseClipboardFiles('public.file-url', 'file:///Users/me/x.pdf', 'darwin'), [
    '/Users/me/x.pdf',
  ]);
  assert.deepEqual(parseClipboardFiles('text/uri-list', '', 'linux'), []);
});

test("parseFileDropList: every file Explorer copied, from Windows PowerShell's output", () => {
  assert.deepEqual(
    parseFileDropList(
      '\uFEFFC:\\Users\\me\\first é.txt\r\nD:\\data\\second.pdf\r\n\\\\server\\share\\x.png\r\n\r\n',
    ),
    ['C:\\Users\\me\\first é.txt', 'D:\\data\\second.pdf', '\\\\server\\share\\x.png'],
  );
  // Noise (a PowerShell warning, a relative name) is never taken as a file.
  assert.deepEqual(parseFileDropList('WARNING: something\nrelative.txt\n'), []);
  assert.deepEqual(parseFileDropList(''), []);
  assert.match(WIN_FILE_DROP_SCRIPT, /Get-Clipboard -Format FileDropList/);
});

test('safeUploadName: a bare word, extension kept, never hidden or option-like', () => {
  assert.equal(safeUploadName('My Report (final).pdf'), 'My-Report-final-.pdf');
  assert.equal(safeUploadName('/some/dir/été 2026.png'), 'été-2026.png');
  assert.equal(safeUploadName('C:\\dir\\x.txt'), 'x.txt');
  assert.equal(safeUploadName('.bashrc'), 'bashrc');
  assert.equal(safeUploadName('--rm -rf'), 'rm-rf');
  assert.equal(safeUploadName("it's $(x);`y`.md"), 'it-s-x-y-.md');
  assert.equal(safeUploadName('...'), 'file');
  assert.equal(safeUploadName(''), 'file');
  const long = safeUploadName('a'.repeat(300) + '.pdf');
  assert.equal(long.length, 100);
  assert.ok(long.endsWith('.pdf'));
});

test('freeFilePath: never reuses a name', () => {
  // Built with path.join like the function, so the separators match on Windows
  // too.
  const d = path.join(path.sep, 'd');
  const taken = new Set([path.join(d, 'x.pdf'), path.join(d, 'x-2.pdf')]);
  assert.equal(
    freeFilePath(d, 'x.pdf', (p) => taken.has(p)),
    path.join(d, 'x-3.pdf'),
  );
  assert.equal(
    freeFilePath(d, 'y', (p) => taken.has(p)),
    path.join(d, 'y'),
  );
});

test('stageFiles copies files, skips folders, missing and oversized ones, and the excess', () => {
  const src = tmpDir();
  const dest = path.join(tmpDir(), 'terminal-uploads');
  try {
    fs.writeFileSync(path.join(src, 'Doc 1.pdf'), '%PDF-1.4 small');
    fs.writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(2048));
    fs.mkdirSync(path.join(src, 'folder'));
    const r = stageFiles(
      [
        path.join(src, 'Doc 1.pdf'),
        path.join(src, 'big.bin'),
        path.join(src, 'folder'),
        path.join(src, 'gone.txt'),
        path.join(src, 'Doc 1.pdf'),
      ],
      dest,
      1024,
    );
    assert.deepEqual(r.paths, [path.join(dest, 'Doc-1.pdf'), path.join(dest, 'Doc-1-2.pdf')]);
    assert.equal(fs.readFileSync(r.paths[0], 'utf8'), '%PDF-1.4 small');
    assert.deepEqual(r.skipped, [
      { name: 'big.bin', reason: 'too-large' },
      { name: 'folder', reason: 'not-a-file' },
      { name: 'gone.txt', reason: 'unreadable' },
    ]);
    const many = Array.from({ length: MAX_ATTACH_FILES + 2 }, () => path.join(src, 'Doc 1.pdf'));
    const r2 = stageFiles(many, dest, 1024);
    assert.equal(r2.paths.length, MAX_ATTACH_FILES);
    assert.deepEqual(
      r2.skipped.map((s) => s.reason),
      ['too-many', 'too-many'],
    );
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(path.dirname(dest), { recursive: true, force: true });
  }
});

test('stageImage saves a dated PNG, never overwriting, and refuses one over the cap', () => {
  const dir = tmpDir();
  try {
    const when = new Date(2026, 9, 5, 14, 3, 9);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const a = stageImage(png, dir, 1024, when);
    const b = stageImage(png, dir, 1024, when);
    assert.deepEqual(a.paths, [path.join(dir, 'pasted-image-20261005-140309.png')]);
    assert.deepEqual(b.paths, [path.join(dir, 'pasted-image-20261005-140309-2.png')]);
    assert.deepEqual(fs.readFileSync(a.paths[0]), png);
    assert.deepEqual(stageImage(png, dir, 2, when), {
      paths: [],
      skipped: [{ name: 'pasted-image-20261005-140309.png', reason: 'too-large' }],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stageImage: a screenshot of the app keeps its own name (app-capture.ts), never overwriting', () => {
  const dir = tmpDir();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const name = 'app-screenshot-20261108-091500.png';
    const a = stageImage(png, dir, 1024, new Date(), name);
    const b = stageImage(png, dir, 1024, new Date(), name);
    assert.deepEqual(a.paths, [path.join(dir, name)]);
    assert.deepEqual(b.paths, [path.join(dir, 'app-screenshot-20261108-091500-2.png')]);
    // A name is made safe for the agent's prompt like any other upload.
    assert.deepEqual(stageImage(png, dir, 1024, new Date(), '../x y.png').paths, [
      path.join(dir, 'x-y.png'),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quotePath / pasteTextForPaths: bare when plain (always on Windows), else escaped, a trailing space', () => {
  assert.equal(quotePath('/home/u/.config/x/a.png', 'linux'), '/home/u/.config/x/a.png');
  assert.equal(
    quotePath('/Users/me/Library/Application Support/T/a.pdf', 'darwin'),
    '/Users/me/Library/Application\\ Support/T/a.pdf',
  );
  assert.equal(quotePath("/tmp/it's/a.pdf", 'linux'), "/tmp/it\\'s/a.pdf");
  assert.equal(quotePath('/tmp/Éléphant (1)/a.png', 'darwin'), '/tmp/Éléphant\\ \\(1\\)/a.png');
  assert.equal(quotePath('/tmp/a\nb/c.png', 'linux'), "'/tmp/a\nb/c.png'");
  assert.equal(quotePath('C:\\Users\\Jo Ann\\a.pdf', 'win32'), 'C:\\Users\\Jo Ann\\a.pdf');
  assert.equal(quotePath('C:\\Users\\me\\a.pdf', 'win32'), 'C:\\Users\\me\\a.pdf');
  assert.equal(pasteTextForPaths(['/a.png', '/b c.pdf'], 'linux'), '/a.png /b\\ c.pdf ');
  assert.equal(
    pasteTextForPaths(['C:\\Jo Ann\\a.png', 'C:\\Jo Ann\\b.pdf'], 'win32'),
    'C:\\Jo Ann\\a.png C:\\Jo Ann\\b.pdf ',
  );
  assert.equal(pasteTextForPaths([], 'linux'), '');
});

/**
 * Claude Code's own reading of a paste (2.1.287, its prompt input's paste
 * handler): split at a space followed by `/` or a drive letter and at `\n`,
 * then per piece strip one pair of outer quotes and - on macOS / Linux only,
 * the Windows build's unescape is a no-op (read in its claude.exe) - undo
 * backslash escapes before testing for an image extension. Our paste must
 * survive it.
 */
function claudeCodePastePaths(text: string, platform: NodeJS.Platform): string[] {
  return text
    .split(/ (?=\/|[A-Za-z]:\\)/)
    .flatMap((piece) => piece.split('\n'))
    .filter((piece) => piece.trim())
    .map((piece) => {
      const t = piece.trim();
      const unquoted =
        (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
          ? t.slice(1, -1)
          : t;
      return platform === 'win32' ? unquoted : unquoted.replace(/\\(.)/g, '$1');
    });
}

test('pasteTextForPaths: Claude Code reads back every path, spaces included (macOS uploads)', () => {
  const dir = '/Users/me/Library/Application Support/tweakable-x/apps/a/terminal-uploads';
  const paths = [`${dir}/Éléphant-and-Calf.jpg`, `${dir}/ai-analysis.pdf`, `${dir}/shot (2).png`];
  assert.deepEqual(claudeCodePastePaths(pasteTextForPaths(paths, 'darwin'), 'darwin'), paths);
  assert.deepEqual(claudeCodePastePaths(pasteTextForPaths(paths, 'linux'), 'linux'), paths);
});

test('pasteTextForPaths: Claude Code reads back every path on Windows, spaces included', () => {
  const dir = 'C:\\Users\\Jo Ann\\AppData\\Roaming\\tweakable-x\\apps\\a\\terminal-uploads';
  const paths = [`${dir}\\Éléphant-and-Calf.jpg`, `${dir}\\ai-analysis.pdf`, `${dir}\\shot_2.png`];
  assert.deepEqual(claudeCodePastePaths(pasteTextForPaths(paths, 'win32'), 'win32'), paths);
  // A quoted form ("<path>" "<path>") reads back as one bogus path.
  const quoted = paths.map((p) => `"${p}"`).join(' ');
  assert.equal(claudeCodePastePaths(quoted, 'win32').length, 1);
});
