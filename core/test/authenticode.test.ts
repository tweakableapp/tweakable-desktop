// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Windows Authenticode for the Kit build (tools/kit-packaging/authenticode.mjs
// + win-sign-hook.mjs): which signing setup the environment describes (none =
// an unsigned build, half a setup = an error), the signtool command lines, the
// PE certificate-table check that keeps an upstream signature (node.exe), and
// the hook leaving the installer to finalize-windows-kit.mjs. signtool itself
// only runs on Windows: here it is a recorded stand-in.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AZURE_TIMESTAMP_URL,
  authenticodeConfig,
  azureMetadata,
  compareVersions,
  hasCertificateTable,
  hasValidSignature,
  signFile,
  signtoolSignArgs,
} from '../tools/kit-packaging/authenticode.mjs';
import { isKitInstaller } from '../tools/kit-packaging/win-sign-hook.mjs';

const AZURE = {
  TWEAKABLE_WIN_AZURE_ENDPOINT: 'https://eus.codesigning.azure.net',
  TWEAKABLE_WIN_AZURE_ACCOUNT: 'exampleaccount',
  TWEAKABLE_WIN_AZURE_PROFILE: 'exampleprofile',
  TWEAKABLE_WIN_AZURE_DLIB: 'C:\\tools\\x64\\Azure.CodeSigning.Dlib.dll',
};
const noSigntool = () => 'signtool';
const config = (env: Record<string, string>) =>
  authenticodeConfig(env, { findSigntool: noSigntool });

/**
 * A minimal PE file (PE32+ when `pe32plus`, else PE32) whose security data
 * directory (entry 4) has `securitySize` bytes.
 */
function peFile(securitySize: number, pe32plus = true): string {
  const buf = Buffer.alloc(1024);
  buf.write('MZ', 0, 'latin1');
  const pe = 0x80;
  buf.writeUInt32LE(pe, 0x3c);
  buf.write('PE\0\0', pe, 'latin1');
  buf.writeUInt16LE(pe32plus ? 0x20b : 0x10b, pe + 24);
  const dirs = pe + 24 + (pe32plus ? 112 : 96);
  buf.writeUInt32LE(securitySize ? 0x300 : 0, dirs + 4 * 8);
  buf.writeUInt32LE(securitySize, dirs + 4 * 8 + 4);
  return tempFile('file.exe', buf);
}

function tempFile(name: string, bytes: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authenticode-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

test('authenticodeConfig: no setup = null (an unsigned build)', () => {
  assert.equal(config({}), null);
  assert.equal(config({ TWEAKABLE_WIN_TIMESTAMP_URL: 'http://ts.example.com' }), null);
});

test('authenticodeConfig: Azure Artifact Signing, Microsoft timestamp by default', () => {
  const c = config(AZURE);
  assert.equal(c.mode, 'azure');
  assert.equal(c.account, 'exampleaccount');
  assert.equal(c.profile, 'exampleprofile');
  assert.equal(c.timestampUrl, AZURE_TIMESTAMP_URL);
  assert.equal(c.signtool, 'signtool');
  assert.equal(
    config({ ...AZURE, TWEAKABLE_WIN_TIMESTAMP_URL: 'http://ts.example.com' }).timestampUrl,
    'http://ts.example.com',
  );
  assert.equal(config({ ...AZURE, TWEAKABLE_WIN_SIGNTOOL: 'D:\\st.exe' }).signtool, 'D:\\st.exe');
});

test('authenticodeConfig: half an Azure setup is an error naming what is missing', () => {
  const partial = { ...AZURE } as Record<string, string>;
  delete partial.TWEAKABLE_WIN_AZURE_DLIB;
  delete partial.TWEAKABLE_WIN_AZURE_PROFILE;
  assert.throws(() => config(partial), /TWEAKABLE_WIN_AZURE_PROFILE, TWEAKABLE_WIN_AZURE_DLIB/);
});

test('authenticodeConfig: two setups at once is an error', () => {
  assert.throws(
    () => config({ ...AZURE, TWEAKABLE_WIN_CERT_SUBJECT: 'Example' }),
    /more than one signing setup .*azure \+ subject/,
  );
});

test('authenticodeConfig: a certificate file or subject needs a timestamp server', () => {
  assert.throws(() => config({ TWEAKABLE_WIN_CERT_FILE: 'c.pfx' }), /TIMESTAMP_URL is required/);
  const ts = { TWEAKABLE_WIN_TIMESTAMP_URL: 'http://ts.example.com' };
  const file = config({ ...ts, TWEAKABLE_WIN_CERT_FILE: 'c.pfx' });
  assert.deepEqual(
    { mode: file.mode, certFile: file.certFile, password: file.password },
    { mode: 'certFile', certFile: 'c.pfx', password: null },
  );
  const subject = config({ ...ts, TWEAKABLE_WIN_CERT_SUBJECT: 'Example' });
  assert.equal(subject.mode, 'subject');
  assert.equal(subject.subject, 'Example');
});

test('signtoolSignArgs: SHA-256 digest + RFC 3161 timestamp, the file last', () => {
  const azure = signtoolSignArgs(config(AZURE), 'a.exe', 'meta.json');
  assert.deepEqual(azure, [
    'sign',
    '/fd',
    'sha256',
    '/tr',
    AZURE_TIMESTAMP_URL,
    '/td',
    'sha256',
    '/dlib',
    AZURE.TWEAKABLE_WIN_AZURE_DLIB,
    '/dmdf',
    'meta.json',
    'a.exe',
  ]);
  assert.throws(() => signtoolSignArgs(config(AZURE), 'a.exe'), /metadata file/);

  const ts = { TWEAKABLE_WIN_TIMESTAMP_URL: 'http://ts.example.com' };
  const file = signtoolSignArgs(config({ ...ts, TWEAKABLE_WIN_CERT_FILE: 'c.pfx' }), 'a.exe');
  assert.deepEqual(file.slice(-3), ['/f', 'c.pfx', 'a.exe']);
  const withPw = config({
    ...ts,
    TWEAKABLE_WIN_CERT_FILE: 'c.pfx',
    TWEAKABLE_WIN_CERT_PASSWORD: 'x',
  });
  assert.deepEqual(signtoolSignArgs(withPw, 'a.exe').slice(-5), [
    '/f',
    'c.pfx',
    '/p',
    'x',
    'a.exe',
  ]);
  const subject = signtoolSignArgs(config({ ...ts, TWEAKABLE_WIN_CERT_SUBJECT: 'Ex' }), 'a.exe');
  assert.deepEqual(subject.slice(-3), ['/n', 'Ex', 'a.exe']);
});

test('azureMetadata: the account + profile, every credential but the az login one excluded', () => {
  const m = azureMetadata(config(AZURE));
  assert.equal(m.Endpoint, AZURE.TWEAKABLE_WIN_AZURE_ENDPOINT);
  assert.equal(m.CodeSigningAccountName, 'exampleaccount');
  assert.equal(m.CertificateProfileName, 'exampleprofile');
  assert.ok(!m.ExcludeCredentials.includes('AzureCliCredential'));
  assert.ok(m.ExcludeCredentials.includes('InteractiveBrowserCredential'));
  assert.ok(m.ExcludeCredentials.includes('ManagedIdentityCredential'));
});

test('hasCertificateTable: reads the PE security directory (PE32 + PE32+), false for anything else', () => {
  assert.equal(hasCertificateTable(peFile(0x2000)), true);
  assert.equal(hasCertificateTable(peFile(0x2000, false)), true);
  assert.equal(hasCertificateTable(peFile(0)), false);
  assert.equal(hasCertificateTable(tempFile('x.node', Buffer.from('not a PE file at all'))), false);
  assert.equal(hasCertificateTable(tempFile('empty.dll', Buffer.alloc(0))), false);
});

test('hasValidSignature: an upstream signature is kept only when it still verifies', () => {
  const c = config(AZURE);
  const calls: string[][] = [];
  const verify = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return true;
  };
  assert.equal(hasValidSignature(c, peFile(0), { verify }), false);
  assert.equal(calls.length, 0, 'no table: signtool is not even asked');

  const signed = peFile(0x2000);
  assert.equal(hasValidSignature(c, signed, { verify }), true);
  assert.deepEqual(calls[0], ['signtool', 'verify', '/pa', '/q', signed]);
  assert.equal(hasValidSignature(c, signed, { verify: () => false }), false);
});

test('signFile: sign, then verify; Azure writes its metadata.json once', () => {
  const c = config(AZURE);
  const calls: string[][] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
  };
  signFile(c, 'one.exe', { run });
  signFile(c, 'two.dll', { run });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[1], ['signtool', 'verify', '/pa', '/q', 'one.exe']);
  const meta1 = calls[0][calls[0].indexOf('/dmdf') + 1];
  const meta2 = calls[2][calls[2].indexOf('/dmdf') + 1];
  assert.equal(meta1, meta2);
  assert.deepEqual(JSON.parse(fs.readFileSync(meta1, 'utf8')), azureMetadata(c));

  assert.throws(() =>
    signFile(c, 'bad.exe', {
      run: () => {
        throw new Error('signtool failed');
      },
    }),
  );
});

test('isKitInstaller: only the installer in release/ is left for finalize', () => {
  const releaseDir = path.join(os.tmpdir(), 'release');
  const id = { releaseDir, slug: 'tweakable-desktop', version: '1.0.0' };
  const at = (...p: string[]) => path.join(releaseDir, ...p);
  assert.equal(isKitInstaller(at('tweakable-desktop-1.0.0-win-x64.exe'), id), true);
  assert.equal(isKitInstaller(at('tweakable-desktop-1.0.0-win-arm64.exe'), id), true);
  assert.equal(
    isKitInstaller(at('tweakable-desktop-1.0.0-win-x64.__uninstaller.exe'), id),
    false,
    'the uninstaller is signed by the hook',
  );
  assert.equal(
    isKitInstaller(at('win-unpacked', 'tweakable-desktop-1.0.0-win-x64.exe'), id),
    false,
  );
  assert.equal(isKitInstaller(at('tweakable-desktop-0.9.0-win-x64.exe'), id), false);
  assert.equal(isKitInstaller(at('win-unpacked', 'tweakable.exe'), id), false);
});

test('compareVersions: numeric order of Windows SDK folders', () => {
  const v = ['10.0.9.0', '10.0.22621.0', '10.0.19041.0', '10.0.26100.0'];
  v.sort(compareVersions);
  assert.deepEqual(v, ['10.0.9.0', '10.0.19041.0', '10.0.22621.0', '10.0.26100.0']);
});
