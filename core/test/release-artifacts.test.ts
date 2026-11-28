// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the Kit RELEASE outputs the website imports.
// (1) sign-artifacts.mjs writes a `.minisig` beside the ring sidecar, with the
//     SAME key, that a stock-minisign style verifier accepts (prehashed
//     Ed25519 + the global signature over the trusted comment) - the website's
//     releases sync refuses a release without it.
// (2) source-snapshot.mjs lists git's view of the tree (ignored files out),
//     drops the prebuilt binaries under core/native/ but keeps their BUILD.md,
//     and builds a deterministic zip whose entries inflate back.
//==============================================================================

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, verify as edVerify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { buildZip, listSourceFiles } from '../tools/kit-packaging/source-snapshot.mjs';

const CORE_ROOT = path.resolve(import.meta.dirname, '..');
const DEV_KEY = path.join(CORE_ROOT, '.dev-keys', 'kit-signing.json');
const HAS_SIGNING_DEPS =
  fs.existsSync(DEV_KEY) && fs.existsSync(path.join(CORE_ROOT, 'dist', 'signing-manifest.js'));

/**
 * Verify a minisign PREHASHED signature file the way `minisign -V` does.
 */
function verifyMinisig(text: string, fileBytes: Buffer, spkiDerB64: string): string {
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 4);
  const sigBlob = Buffer.from(lines[1], 'base64');
  assert.equal(sigBlob.subarray(0, 2).toString('latin1'), 'ED');
  const signature = sigBlob.subarray(10);
  const publicKey = createPublicKey({
    key: Buffer.from(spkiDerB64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const prehash = createHash('blake2b512').update(fileBytes).digest();
  assert.ok(edVerify(null, prehash, publicKey, signature), 'artifact signature');
  const trusted = lines[2].replace(/^trusted comment: /, '');
  const globalSig = Buffer.from(lines[3], 'base64');
  assert.ok(
    edVerify(null, Buffer.concat([signature, Buffer.from(trusted, 'utf8')]), publicKey, globalSig),
    'global signature',
  );
  return trusted;
}

test(
  'sign-artifacts writes a .minisig (same key) beside the ring sidecar',
  { skip: !HAS_SIGNING_DEPS },
  () => {
    // The signer reads the ring from dist/; a RELEASE build there
    // (TWKB_SIGNING_KEY = the prod kit signing key) drops the dev kit signing
    // key, so a dev signature is rightly refused.
    const mode = fs.readFileSync(path.join(CORE_ROOT, 'dist', 'license-store-mode'), 'utf8').trim();
    assert.equal(
      mode,
      'dev',
      'dist/ is a RELEASE build (no dev kit signing key): run `npm run build` first',
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-sign-'));
    try {
      const file = path.join(dir, 'tweakable-x-1.2.3-linux-x64.tar.gz');
      fs.writeFileSync(file, Buffer.from('not really a tarball, but bytes to sign'));
      const manifest = path.join(dir, 'manifest.json');
      const tools = path.join(CORE_ROOT, 'tools', 'core-packaging');
      execFileSync('node', [
        path.join(tools, 'generate-manifest.mjs'),
        '--slug',
        'tweakable-x',
        '--version',
        '1.2.3',
        '--out',
        manifest,
        `${file}:linux:x64`,
      ]);
      const env = { ...process.env };
      delete env.TWKB_SIGNING_KEY;
      execFileSync(
        'node',
        [path.join(tools, 'sign-artifacts.mjs'), '--manifest', manifest, '--dev'],
        {
          env,
        },
      );

      assert.ok(fs.existsSync(`${file}.tweakable-sig.json`));
      const dev = JSON.parse(fs.readFileSync(DEV_KEY, 'utf8')) as { privateKeyDerB64: string };
      const spki = createPublicKey(
        createPrivateKey({
          key: Buffer.from(dev.privateKeyDerB64, 'base64'),
          format: 'der',
          type: 'pkcs8',
        }),
      )
        .export({ format: 'der', type: 'spki' })
        .toString('base64');
      const trusted = verifyMinisig(
        fs.readFileSync(`${file}.minisig`, 'utf8'),
        fs.readFileSync(file),
        spki,
      );
      assert.equal(trusted, 'tweakable kit tweakable-x 1.2.3 linux x64');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('listSourceFiles: git view of the tree, prebuilt binaries under core/native/ left out', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-src-'));
  try {
    const write = (rel: string, content: string | Buffer) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    };
    write('core/src/main.ts', 'export {};\n');
    write('core/native/node/BUILD.md', '# how to rebuild\n');
    write('core/native/node/node-linux.tar.gz', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
    write(
      'core/native/toolbox/README.md',
      'Fetched via version https://git-lfs.github.com/spec/v1 pointers.\n',
    );
    write(
      'core/native/toolchain/zig.tar.xz',
      'version https://git-lfs.github.com/spec/v1\noid sha256:ab\n',
    );
    write('core/node_modules/dep/index.js', 'ignored\n');
    write('core/.gitignore', 'node_modules/\n');
    write('starter-app/src/app.ts', 'app\n');
    write('other-app/src/app.ts', 'not the starter\n');
    write('tweakable.json', '{}\n');
    write('LICENSE', 'license\n');
    write('notes.txt', 'outside the snapshot roots\n');
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'add', 'core/src/main.ts', 'core/.gitignore']);
    // The rest stays UNTRACKED (not ignored), as on a dev tree before a commit:
    // still in the snapshot.

    const { files, excluded } = listSourceFiles(root, 'starter-app');
    assert.deepEqual(files, [
      'LICENSE',
      'core/.gitignore',
      'core/native/node/BUILD.md',
      'core/native/toolbox/README.md',
      'core/src/main.ts',
      'starter-app/src/app.ts',
      'tweakable.json',
    ]);
    assert.deepEqual(
      excluded.map((e: { rel: string }) => e.rel),
      ['core/native/node/node-linux.tar.gz', 'core/native/toolchain/zig.tar.xz'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildZip is deterministic and its entries inflate back to the input', () => {
  const entries = [
    { name: 'top/a.txt', bytes: Buffer.from('hello hello hello hello\n') },
    { name: 'top/dir/b.bin', bytes: Buffer.from([0, 1, 2, 3, 255]) },
  ];
  const zip = buildZip(entries);
  assert.deepEqual(zip, buildZip(entries));

  // Walk the local headers (no data descriptors: sizes are in each header).
  let off = 0;
  for (const e of entries) {
    assert.equal(zip.readUInt32LE(off), 0x04034b50);
    const compSize = zip.readUInt32LE(off + 18);
    const nameLen = zip.readUInt16LE(off + 26);
    const name = zip.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const data = zip.subarray(off + 30 + nameLen, off + 30 + nameLen + compSize);
    assert.equal(name, e.name);
    assert.deepEqual(inflateRawSync(data), e.bytes);
    off += 30 + nameLen + compSize;
  }
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length - 22 + 10), entries.length);
});
