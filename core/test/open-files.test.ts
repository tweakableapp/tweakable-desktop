// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: "Open with <app>" (open-files.ts). The OS runs the app's launcher
// with the files as arguments; the core must pick exactly those out of its argv
// (never a flag or a flag's value), as absolute local paths, and pass them over
// its command channels without a path smuggling a second command line.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OPEN_FILES_MAX,
  decodeOpenFiles,
  documentArgs,
  encodeOpenFiles,
  launchDocuments,
  OPEN_URL_MAX_LENGTH,
  openableUrl,
  resolveDocumentArg,
  splitOpenItems,
  withOpenedDocuments,
  withOpenedUrls,
  withoutDocumentArgs,
} from '../src/open-files.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-open-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('documentArgs: positionals only - never a flag or a valued flag value', () => {
  assert.deepEqual(
    documentArgs([
      '--app=starter-app',
      '/music/a.mp3',
      '--no-sandbox',
      '--ozone-platform=x11',
      '--app-dir',
      '/apps/main',
      'file:///music/b%20c.flac',
      '--app',
      'other',
      '',
    ]),
    ['/music/a.mp3', 'file:///music/b%20c.flac'],
  );
  assert.deepEqual(documentArgs([]), []);
});

test('resolveDocumentArg: existing local paths + file:// URLs; never other schemes / missing files', (t) => {
  const dir = tmpDir(t);
  const song = path.join(dir, 'My song é.mp3');
  fs.writeFileSync(song, 'x');
  assert.equal(resolveDocumentArg(song, '/'), song);
  assert.equal(resolveDocumentArg(pathToFileURL(song).href, '/'), song, 'what %U passes');
  assert.equal(resolveDocumentArg('My song é.mp3', dir), song, 'relative to the cwd');
  assert.equal(resolveDocumentArg(dir, '/'), dir, 'a folder is fine too');
  assert.equal(resolveDocumentArg(path.join(dir, 'missing.mp3'), '/'), null);
  assert.equal(resolveDocumentArg('https://example.com/a.mp3', '/'), null);
  assert.equal(resolveDocumentArg('smb://host/share/a.mp3', '/'), null);
});

test('launchDocuments: dedupes, keeps the raw args a restart must drop, caps the count', (t) => {
  const dir = tmpDir(t);
  const a = path.join(dir, 'a.mp3');
  fs.writeFileSync(a, 'x');
  const r = launchDocuments(['--app=s', a, pathToFileURL(a).href, path.join(dir, 'gone.mp3')], dir);
  assert.deepEqual(r.paths, [a]);
  assert.equal(r.raw.length, 3);
  const many = Array.from({ length: OPEN_FILES_MAX + 5 }, () => a);
  assert.equal(launchDocuments(many, dir).paths.length, 1);
});

test('withOpenedDocuments: macOS open-file paths join the argv ones - existing absolute paths only, deduped, capped', (t) => {
  const dir = tmpDir(t);
  const a = path.join(dir, 'a.mp3');
  const b = path.join(dir, 'b é.txt');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(b, 'x');
  // A relative path, a URL and a missing file are not documents; an argv
  // duplicate is not added twice.
  assert.deepEqual(
    withOpenedDocuments([a], ['b.txt', pathToFileURL(b).href, path.join(dir, 'gone'), a, b, b]),
    [a, b],
  );
  assert.deepEqual(withOpenedDocuments([], []), []);
  const many = Array.from({ length: OPEN_FILES_MAX + 5 }, (_, i) => path.join(dir, `f${i}`));
  for (const f of many) fs.writeFileSync(f, 'x');
  assert.equal(withOpenedDocuments([], many).length, OPEN_FILES_MAX);
  assert.equal(withOpenedDocuments(many.slice(0, OPEN_FILES_MAX), [a]).length, OPEN_FILES_MAX);
});

test('encode/decodeOpenFiles: round-trips; drops relative / multi-line / non-string entries', () => {
  const paths = ['/music/a.mp3', '/music/b c.flac'];
  assert.deepEqual(decodeOpenFiles(encodeOpenFiles(paths)), paths);
  assert.deepEqual(
    decodeOpenFiles(JSON.stringify(['/ok.mp3', 'rel.mp3', '/a\ntweakable:focus', 42, null, ''])),
    ['/ok.mp3'],
  );
  assert.deepEqual(decodeOpenFiles('{ not json'), []);
  assert.deepEqual(decodeOpenFiles('{"a":1}'), []);
  const tooMany = Array.from({ length: OPEN_FILES_MAX + 10 }, (_, i) => `/f${i}.mp3`);
  assert.equal(decodeOpenFiles(JSON.stringify(tooMany)).length, OPEN_FILES_MAX);
  assert.ok(!encodeOpenFiles(['/a\nb']).includes('\n'), 'one line on the wire');
});

// Windows: what the "Open with" ProgID's `--app=<slug> "%1"` hands the core -
// drive paths with spaces, a file:/// URL, and what an untrusted channel must
// refuse.
test(
  'win32: Explorer-style arguments + drive paths',
  { skip: process.platform !== 'win32' && 'Windows paths' },
  (t) => {
    const dir = tmpDir(t);
    const song = path.join(dir, 'a file (1).mp3');
    fs.writeFileSync(song, 'x');
    assert.deepEqual(documentArgs(['--app=starter-app', song]), [song]);
    assert.match(song, /^[A-Za-z]:\\/);
    assert.equal(resolveDocumentArg(song, 'C:\\Windows\\System32'), song);
    assert.equal(resolveDocumentArg(pathToFileURL(song).href, 'C:\\'), song, 'file:///C:/...');
    assert.equal(resolveDocumentArg('a file (1).mp3', dir), song, 'relative to the cwd');
    assert.deepEqual(launchDocuments(['--app=starter-app', song], 'C:\\Windows\\System32').paths, [
      song,
    ]);
    assert.deepEqual(
      decodeOpenFiles(
        JSON.stringify([
          'C:\\music\\a.mp3',
          '\\\\server\\share\\b.mp3',
          'C:relative.mp3',
          'C:\\a\r\nb.mp3',
        ]),
      ),
      ['C:\\music\\a.mp3', '\\\\server\\share\\b.mp3'],
      'drive-relative and multi-line paths are refused',
    );
  },
);

test('withoutDocumentArgs: a core restart replays everything but the documents', () => {
  assert.deepEqual(
    withoutDocumentArgs(['--app=s', '/m/a.mp3', '--no-sandbox', '/m/a.mp3'], ['/m/a.mp3']),
    ['--app=s', '--no-sandbox', '/m/a.mp3'],
    'only as many occurrences as were documents',
  );
});

// Links the app is registered for (`urlSchemes`): a `mailto:` click runs the
// launcher with the link, which travels beside the paths.
test('openableUrl: a declarable scheme, one line, bounded; never file / web / a drive', () => {
  const mail = 'mailto:ann@example.com?subject=Hi%20there&body=Line%201%0ALine%202';
  assert.equal(openableUrl(mail), mail);
  assert.equal(openableUrl('MAILTO:ann@example.com'), 'MAILTO:ann@example.com');
  for (const bad of [
    'file:///etc/passwd',
    'https://example.com',
    'javascript:alert(1)',
    'C:\\Users\\a.txt',
    'c:x',
    'mailto:a\nb',
    'mailto:a\u0000b',
    'not a link',
    '',
    `mailto:${'a'.repeat(OPEN_URL_MAX_LENGTH)}`,
  ]) {
    assert.equal(openableUrl(bad), null, bad);
  }
});

test('launchDocuments: a link argument that is not a local file is kept as a link', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'a.eml');
  fs.writeFileSync(file, 'x');
  const r = launchDocuments(
    ['--app=mail', file, 'mailto:ann@example.com', 'https://example.com', 'mailto:ann@example.com'],
    dir,
  );
  assert.deepEqual(r.paths, [file, 'mailto:ann@example.com']);
  assert.deepEqual(r.raw, [
    file,
    'mailto:ann@example.com',
    'https://example.com',
    'mailto:ann@example.com',
  ]);
});

test('withOpenedUrls + splitOpenItems: macOS open-url links join; items split back by kind', () => {
  const items = withOpenedUrls(
    ['/m/a.eml'],
    ['mailto:b@example.com', 'file:///x', 'mailto:b@example.com'],
  );
  assert.deepEqual(items, ['/m/a.eml', 'mailto:b@example.com']);
  assert.deepEqual(splitOpenItems([...items, 'rel.txt', 'C:\\a\\b.eml']), {
    paths: ['/m/a.eml', 'C:\\a\\b.eml'],
    urls: ['mailto:b@example.com'],
  });
});

test('decodeOpenFiles: links survive the instance-lock channel; unsafe ones do not', () => {
  const items = ['/m/a.eml', 'mailto:ann@example.com?subject=Hi'];
  assert.deepEqual(decodeOpenFiles(encodeOpenFiles(items)), items);
  assert.deepEqual(
    decodeOpenFiles(
      JSON.stringify(['mailto:a\ntweakable:focus', 'https://x.example', 'file:///y']),
    ),
    [],
  );
});
