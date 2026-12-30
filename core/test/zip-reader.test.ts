// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The strict zip reader (src/zip-reader.ts): stored + deflated members come
// back byte for byte with their exec bits, a pick keeps only what is asked
// for, and every refusal (unsafe names, duplicates, links that leave the
// folder alone or through a chain, members below a link, a bad CRC,
// encryption, another method, ZIP64, the limits) writes NOTHING.
//==============================================================================

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { translator } from '../src/i18n';
import { isSafeZipName, readZipMembers, resolveInsideZip, unpackZip } from '../src/zip-reader';
import { SYMLINK_TEST } from './helpers.ts';
import { makeZip, type FixtureMember } from './zip-fixture';

const rmTree = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

/**
 * The temp folders this file made, removed once its tests are done.
 */
const made: string[] = [];
after(() => {
  for (const dir of made) rmTree(dir);
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-reader-test-'));
  made.push(dir);
  return dir;
}

function zipFile(dir: string, members: FixtureMember[], opts?: Parameters<typeof makeZip>[1]) {
  const file = path.join(dir, 'a.zip');
  fs.writeFileSync(file, makeZip(members, opts));
  return file;
}

const en = translator('en');
const LIMITS = { maxMembers: 100, maxBytes: 10 * 1024 * 1024, tr: en };

test('stored and deflated members come back byte for byte, with folders and exec bits', async () => {
  const dir = tmp();
  const big = Buffer.alloc(300_000, 'abc');
  const file = zipFile(dir, [
    { name: 'tool', data: 'ELF?', mode: 0o100755 },
    { name: '_internal/' },
    { name: '_internal/lib.so', data: big, deflate: true, mode: 0o100644 },
    { name: '_internal/empty.txt', data: '' },
    { name: '_internal/sub/x.py', data: 'print(1)\n', deflate: true },
  ]);
  const out = path.join(dir, 'out');
  const r = await unpackZip(file, out, LIMITS);
  assert.deepEqual(r, { files: 4, bytes: 4 + big.length + 0 + 9, links: 0 });
  assert.equal(fs.readFileSync(path.join(out, 'tool'), 'utf8'), 'ELF?');
  assert.ok(fs.readFileSync(path.join(out, '_internal', 'lib.so')).equals(big));
  assert.equal(fs.readFileSync(path.join(out, '_internal', 'empty.txt'), 'utf8'), '');
  // (Windows keeps no exec bits: nothing to compare there.)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(out, 'tool')).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(out, '_internal', 'lib.so')).mode & 0o777, 0o644);
  }
});

test('a Windows-made archive has no modes', () => {
  const dir = tmp();
  const file = zipFile(dir, [{ name: 'a.exe', data: 'MZ' }, { name: 'd/' }], { unix: false });
  const members = readZipMembers(file, 10, en);
  assert.deepEqual(
    members.map((m) => [m.name, m.kind, m.mode]),
    [
      ['a.exe', 'file', null],
      ['d/', 'dir', null],
    ],
  );
});

test('a pick keeps only what it names, where it says', async () => {
  const dir = tmp();
  const file = zipFile(dir, [
    { name: 'vibe-acp', data: 'other' },
    { name: '_internal/vibe/_bin/vibe-rs', data: 'ui', mode: 0o100755, deflate: true },
    { name: '_internal/other.so', data: 'x' },
  ]);
  const out = path.join(dir, 'out');
  const r = await unpackZip(file, out, {
    ...LIMITS,
    pick: (m) => (m.name === '_internal/vibe/_bin/vibe-rs' ? 'vibe-rs' : null),
  });
  assert.equal(r.files, 1);
  assert.deepEqual(fs.readdirSync(out), ['vibe-rs']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(out, 'vibe-rs')).mode & 0o777, 0o755);
  }
});

test(
  'links: kept when allowed and inside (chains followed), as the macOS Python framework',
  SYMLINK_TEST,
  async () => {
    const dir = tmp();
    const L = 0o120777;
    const file = zipFile(dir, [
      { name: 'F/Versions/3.12/Python', data: 'lib' },
      { name: 'F/Versions/Current', data: '3.12', mode: L },
      { name: 'F/Python', data: 'Versions/Current/Python', mode: L },
      { name: 'Python', data: 'F/Versions/3.12/Python', mode: L },
    ]);
    const out = path.join(dir, 'out');
    const r = await unpackZip(file, out, { ...LIMITS, allowLinks: true });
    assert.equal(r.links, 3);
    // (Windows stores a link's target with its own separator.)
    assert.equal(
      fs.readlinkSync(path.join(out, 'F', 'Python')),
      path.join('Versions', 'Current', 'Python'),
    );
    assert.equal(fs.readFileSync(path.join(out, 'F', 'Python'), 'utf8'), 'lib');
    assert.equal(fs.readFileSync(path.join(out, 'Python'), 'utf8'), 'lib');
    // Not allowed: the archive is refused.
    await assert.rejects(unpackZip(file, path.join(dir, 'out2'), LIMITS), /is a link/);
    assert.equal(fs.existsSync(path.join(dir, 'out2')), false);
  },
);

test('resolveInsideZip: the system resolution, chains that climb out caught', () => {
  const links = new Map([
    ['a/b/u', '../../c'],
    ['y', 'a/b/u/../../w'],
    ['ok', 'a/b/u/z'],
    ['loop1', 'loop2'],
    ['loop2', 'loop1'],
  ]);
  assert.deepEqual(resolveInsideZip('ok', links), ['c', 'z']);
  // Its text says "a/w"; the system goes c/../../w = outside.
  assert.equal(resolveInsideZip('y', links), null);
  assert.equal(resolveInsideZip('loop1', links), null);
  assert.equal(resolveInsideZip('../x', new Map()), null);
  assert.deepEqual(resolveInsideZip('d/../e', new Map()), ['e']);
});

test('refused, nothing written: links pointing out, alone or through a chain, or a member below a link', async () => {
  const L = 0o120777;
  const cases: [string, FixtureMember[]][] = [
    ['absolute', [{ name: 'l', data: '/etc/passwd', mode: L }]],
    ['climbing', [{ name: 'd/l', data: '../../x', mode: L }]],
    ['to the root itself', [{ name: 'd/l', data: '..', mode: L }]],
    [
      'a chain',
      [
        { name: 'a/b/u', data: '../../c', mode: L },
        { name: 'y', data: 'a/b/u/../../w', mode: L },
      ],
    ],
    [
      'below a link',
      [
        { name: 'l', data: 'd', mode: L },
        { name: 'd/' },
        { name: 'l/x', data: 'written through the link' },
      ],
    ],
  ];
  for (const [what, members] of cases) {
    const dir = tmp();
    const file = zipFile(dir, members);
    const out = path.join(dir, 'out');
    await assert.rejects(
      unpackZip(file, out, { ...LIMITS, allowLinks: true }),
      /points outside|below a link/,
      what,
    );
    assert.deepEqual(fs.existsSync(out) ? fs.readdirSync(out) : [], [], what);
  }
});

test('refused, nothing written: unsafe names, a name twice, special files', () => {
  for (const name of ['/abs', '../up', 'a/../../b', 'a\\b', 'c:x', 'a//b', './a', 'nul\0']) {
    assert.equal(isSafeZipName(name), false, name);
  }
  assert.equal(isSafeZipName('_internal/a b.txt'), true);
  assert.equal(isSafeZipName('dir/'), true);
  const bad: [RegExp, FixtureMember[]][] = [
    [/unsafe member name/, [{ name: '../evil', data: 'x' }]],
    [
      /twice/,
      [
        { name: 'a', data: '1' },
        { name: 'a', data: '2' },
      ],
    ],
    [/twice/, [{ name: 'd/' }, { name: 'd', data: 'x' }]],
    [/special file/, [{ name: 'fifo', data: '', mode: 0o010644 }]],
    [/encrypted/, [{ name: 'a', data: 'x', flags: 0x1 }]],
    [/compression method 12/, [{ name: 'a', data: 'x', method: 12 }]],
  ];
  for (const [why, members] of bad) {
    const dir = tmp();
    assert.throws(() => readZipMembers(zipFile(dir, members), 10, en), why);
  }
});

test('refused: a wrong CRC, ZIP64, not a zip, the limits', async () => {
  const dir = tmp();
  const crc = zipFile(dir, [{ name: 'a', data: 'hello', crc: 1, deflate: true }]);
  await assert.rejects(unpackZip(crc, path.join(dir, 'o1'), LIMITS), /fails its CRC/);
  const dir2 = tmp();
  const z64 = zipFile(dir2, [{ name: 'a', data: 'x' }], { zip64Count: true });
  assert.throws(() => readZipMembers(z64, 10, en), /ZIP64/);
  const notZip = path.join(dir2, 'b.zip');
  fs.writeFileSync(notZip, Buffer.alloc(100, 1));
  assert.throws(() => readZipMembers(notZip, 10, en), /not a zip archive/);
  const dir3 = tmp();
  const many = zipFile(
    dir3,
    Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, data: 'x'.repeat(1000) })),
  );
  assert.throws(() => readZipMembers(many, 4, en), /more than 4 members/);
  await assert.rejects(
    unpackZip(many, path.join(dir3, 'o'), { maxMembers: 10, maxBytes: 4000, tr: en }),
    /more than/,
  );
  assert.equal(fs.existsSync(path.join(dir3, 'o')), false);
});

test('never overwrites what is in the folder already', async () => {
  const dir = tmp();
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'a'), 'mine');
  const file = zipFile(dir, [{ name: 'a', data: 'theirs' }]);
  await assert.rejects(unpackZip(file, out, LIMITS), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(out, 'a'), 'utf8'), 'mine');
});

test("a refusal is worded in the install's language (Japanese, German)", async () => {
  const dir = tmp();
  const twice = zipFile(dir, [
    { name: 'a', data: '1' },
    { name: 'a', data: '2' },
  ]);
  assert.throws(
    () => readZipMembers(twice, 10, translator('ja')),
    /^Error: 「a」がアーカイブに2回含まれています$/,
  );
  const crc = zipFile(tmp(), [{ name: 'b', data: 'hello', crc: 1 }]);
  await assert.rejects(
    unpackZip(crc, path.join(dir, 'o'), { ...LIMITS, tr: translator('de') }),
    /„b“ besteht seine CRC-Prüfung nicht/,
  );
});
