// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Apple code signing for the macOS Kit build
// (tools/kit-packaging/mac-codesign.mjs): which setup the environment
// describes (none = ad-hoc, an identity = the hardened runtime), the Mach-O
// check, the inside-out plan over a .app, the entitlements per role, the
// codesign command lines, the upstream signature kept (the official node) and
// notarytool's verdict. codesign itself runs in the real Kit build; here the
// keychain and codesign's output are recorded stand-ins.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAC_ENTITLEMENTS,
  TEST_IDENTITY_EXTRA,
  bundleRole,
  codesignArgs,
  entitlementsFor,
  entitlementsPlist,
  isMachO,
  keepsUpstreamSignature,
  macSignConfig,
  parseCodesignDisplay,
  parseIdentities,
  parseNotaryResult,
  planMacSigning,
} from '../tools/kit-packaging/mac-codesign.mjs';
import { SYMLINK_TEST } from './helpers.ts';

const DEV_ID = {
  hash: 'A'.repeat(40),
  name: 'Developer ID Application: Example Person (ABCDE12345)',
};
const TEST_ID = { hash: 'B'.repeat(40), name: 'Tweakable Test Signing' };
const keychain = () => [DEV_ID, TEST_ID];
const config = (env: Record<string, string>) => macSignConfig(env, { findIdentities: keychain });

/**
 * A thin 64-bit arm64 Mach-O header (enough for isMachO).
 */
const THIN = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01, 0, 0, 0, 0]);

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mac-codesign-'));
}

function write(file: string, bytes: Buffer | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

test('no identity = ad-hoc; a notary profile alone is refused', () => {
  assert.equal(config({}), null);
  assert.throws(
    () => config({ TWEAKABLE_MAC_NOTARY_PROFILE: 'p' }),
    /TWEAKABLE_MAC_SIGN_IDENTITY is not/,
  );
});

test('an identity is found by name, hash or part of the name', () => {
  for (const wanted of [DEV_ID.name, DEV_ID.hash, DEV_ID.hash.toLowerCase(), 'Example Person']) {
    const c = config({ TWEAKABLE_MAC_SIGN_IDENTITY: wanted });
    assert.equal(c?.hash, DEV_ID.hash);
    assert.equal(c?.identity, DEV_ID.hash);
    assert.equal(c?.developerId, true);
    assert.equal(c?.teamId, 'ABCDE12345');
  }
  const t = config({ TWEAKABLE_MAC_SIGN_IDENTITY: 'Tweakable Test Signing' });
  assert.equal(t?.developerId, false);
  assert.equal(t?.teamId, null);
});

test('an unknown, ambiguous or non-Developer-ID notarizing identity is refused', () => {
  assert.throws(
    () => config({ TWEAKABLE_MAC_SIGN_IDENTITY: 'Nobody' }),
    /no code-signing identity/,
  );
  assert.throws(() => config({ TWEAKABLE_MAC_SIGN_IDENTITY: 'i' }), /matches 2 identities/);
  assert.throws(
    () =>
      config({
        TWEAKABLE_MAC_SIGN_IDENTITY: TEST_ID.name,
        TWEAKABLE_MAC_NOTARY_PROFILE: 'p',
      }),
    /notarization needs a "Developer ID Application:/,
  );
  const ok = config({
    TWEAKABLE_MAC_SIGN_IDENTITY: DEV_ID.name,
    TWEAKABLE_MAC_NOTARY_PROFILE: 'p',
  });
  assert.equal(ok?.notaryProfile, 'p');
});

test('security find-identity output is parsed, duplicates once', () => {
  const text = [
    'Policy: Code Signing',
    '  Matching identities',
    `  1) ${DEV_ID.hash} "${DEV_ID.name}"`,
    `  2) ${TEST_ID.hash} "${TEST_ID.name}" (CSSMERR_TP_NOT_TRUSTED)`,
    '     2 identities found',
    '',
    '  Valid identities only',
    `  1) ${DEV_ID.hash} "${DEV_ID.name}"`,
    '     1 valid identities found',
  ].join('\n');
  assert.deepEqual(parseIdentities(text), [DEV_ID, TEST_ID]);
});

test('isMachO: thin and fat Mach-O yes, a Java class or text no', () => {
  const dir = tempDir();
  const file = (name: string, bytes: Buffer) => {
    write(path.join(dir, name), bytes);
    return path.join(dir, name);
  };
  assert.equal(isMachO(file('thin', THIN)), true);
  const fat = Buffer.alloc(16);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  assert.equal(isMachO(file('fat', fat)), true);
  const klass = Buffer.alloc(16);
  klass.writeUInt32BE(0xcafebabe, 0);
  klass.writeUInt32BE(0x34, 4);
  assert.equal(isMachO(file('A.class', klass)), false);
  assert.equal(isMachO(file('a.js', Buffer.from('console.log(1)\n'))), false);
  assert.equal(isMachO(path.join(dir, 'missing')), false);
});

// The fixture is a real framework layout, with its `Versions/Current` symlinks.
test(
  'the plan: every Mach-O + bundle deepest first, main executables with their bundle, the .app last',
  SYMLINK_TEST,
  () => {
    const app = path.join(tempDir(), 'Kit v1.app');
    const c = path.join(app, 'Contents');
    write(path.join(c, 'MacOS', 'tweakable'), THIN);
    write(
      path.join(c, 'Frameworks', 'Tweakable Helper.app', 'Contents', 'MacOS', 'Tweakable Helper'),
      THIN,
    );
    const plugin = path.join(c, 'Frameworks', 'Tweakable Helper (Plugin).app');
    write(path.join(plugin, 'Contents', 'MacOS', 'Tweakable Helper (Plugin)'), THIN);
    const fw = path.join(c, 'Frameworks', 'Electron Framework.framework');
    write(path.join(fw, 'Versions', 'A', 'Electron Framework'), THIN);
    write(path.join(fw, 'Versions', 'A', 'Libraries', 'libffmpeg.dylib'), THIN);
    fs.symlinkSync('A', path.join(fw, 'Versions', 'Current'));
    fs.symlinkSync('Versions/Current/Electron Framework', path.join(fw, 'Electron Framework'));
    write(path.join(c, 'Resources', 'native', 'toolbox', 'darwin-arm64', 'sed'), THIN);
    write(path.join(c, 'Resources', 'app.asar.unpacked', 'dist', 'claude-hook.js'), 'x');
    write(path.join(c, 'Resources', 'icon.icns'), Buffer.from('icns'));

    const exeOf = (bundle: string) =>
      bundle === app ? 'tweakable' : path.basename(bundle, '.app');
    const steps = planMacSigning(app, { exeOf });
    // POSIX names, whatever OS runs the test.
    const rel = steps.map((s: { path: string; kind: string; role: string | null }) => [
      path.relative(app, s.path).split(path.sep).join('/') || '.',
      s.kind,
      s.role,
    ]);

    assert.deepEqual(rel.at(-1), ['.', 'bundle', 'main']);
    const paths = rel.map((r: unknown[]) => r[0]);
    // Main executables are signed with their bundle, never alone.
    assert.ok(!paths.includes('Contents/MacOS/tweakable'));
    assert.ok(!paths.some((p: string) => p.endsWith('MacOS/Tweakable Helper')));
    assert.ok(
      !paths.includes(
        'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
      ),
    );
    // Loose Mach-O under Resources are in; non-Mach-O files and symlinks are
    // not.
    assert.ok(paths.includes('Contents/Resources/native/toolbox/darwin-arm64/sed'));
    assert.ok(!paths.some((p: string) => p.endsWith('.js') || p.endsWith('.icns')));
    assert.ok(
      !paths.includes('Contents/Frameworks/Electron Framework.framework/Electron Framework'),
    );
    // A library is signed before the framework holding it.
    const lib = paths.indexOf(
      'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
    );
    const framework = paths.indexOf('Contents/Frameworks/Electron Framework.framework');
    assert.ok(lib >= 0 && framework > lib);
    // Roles.
    const roleOf = (p: string) => rel.find((r: unknown[]) => r[0] === p)?.[2];
    assert.equal(roleOf('Contents/Frameworks/Tweakable Helper.app'), 'helper');
    assert.equal(roleOf('Contents/Frameworks/Tweakable Helper (Plugin).app'), 'plugin');
    assert.equal(roleOf('Contents/Frameworks/Electron Framework.framework'), null);
  },
);

test('bundleRole names the helpers by their Electron suffix', () => {
  const app = '/x/Kit.app';
  assert.equal(bundleRole(app, app), 'main');
  assert.equal(
    bundleRole('/x/Kit.app/Contents/Frameworks/Tweakable Helper (GPU).app', app),
    'helper',
  );
  assert.equal(
    bundleRole('/x/Kit.app/Contents/Frameworks/Tweakable Helper (Renderer).app', app),
    'helper',
  );
  assert.equal(
    bundleRole('/x/Kit.app/Contents/Frameworks/Tweakable Helper (Plugin).app', app),
    'plugin',
  );
  assert.equal(bundleRole('/x/Kit.app/Contents/Frameworks/Squirrel.framework', app), null);
});

test('entitlements: none ad-hoc, the role set with a Developer ID, + library validation off for a test identity', () => {
  const dev = config({ TWEAKABLE_MAC_SIGN_IDENTITY: DEV_ID.name });
  const testId = config({ TWEAKABLE_MAC_SIGN_IDENTITY: TEST_ID.name });
  assert.equal(entitlementsFor('main', null), null);
  assert.equal(entitlementsFor(null, dev), null);
  assert.deepEqual(entitlementsFor('main', dev), MAC_ENTITLEMENTS.main);
  assert.deepEqual(entitlementsFor('helper', dev), MAC_ENTITLEMENTS.helper);
  assert.ok(!entitlementsFor('main', dev).includes(TEST_IDENTITY_EXTRA));
  assert.ok(entitlementsFor('main', testId).includes(TEST_IDENTITY_EXTRA));
  assert.deepEqual(entitlementsFor('plugin', testId), MAC_ENTITLEMENTS.plugin);
  const xml = entitlementsPlist(MAC_ENTITLEMENTS.plugin);
  for (const k of MAC_ENTITLEMENTS.plugin)
    assert.match(xml, new RegExp(`<key>${k}</key>\\s*<true/>`));
});

test('codesign arguments: ad-hoc, a Developer ID (timestamp), a test identity (none)', () => {
  const step = { path: '/x/Kit.app', kind: 'bundle', role: 'main' };
  assert.deepEqual(codesignArgs(null, step), ['--force', '--sign', '-', '/x/Kit.app']);
  const dev = config({ TWEAKABLE_MAC_SIGN_IDENTITY: DEV_ID.name });
  assert.deepEqual(codesignArgs(dev, step, '/tmp/main.plist'), [
    '--force',
    '--sign',
    DEV_ID.hash,
    '--options',
    'runtime',
    '--timestamp',
    '--entitlements',
    '/tmp/main.plist',
    '/x/Kit.app',
  ]);
  const testId = config({ TWEAKABLE_MAC_SIGN_IDENTITY: TEST_ID.name });
  assert.ok(codesignArgs(testId, step).includes('--timestamp=none'));
  assert.ok(!codesignArgs(testId, step).includes('--entitlements'));
});

/**
 * What `codesign -dvv` prints for the official node (abridged).
 */
const NODE_DISPLAY = [
  'Executable=/x/node',
  'Identifier=node',
  'CodeDirectory v=20500 size=875696 flags=0x10000(runtime) hashes=27355+7 location=embedded',
  'Authority=Developer ID Application: Node.js Foundation (HX7739G8FX)',
  'Authority=Developer ID Certification Authority',
  'Authority=Apple Root CA',
  'TeamIdentifier=HX7739G8FX',
].join('\n');
const ADHOC_DISPLAY = [
  'Executable=/x/sed',
  'CodeDirectory v=20400 size=5093 flags=0x2(adhoc) hashes=153+2 location=embedded',
  'Signature=adhoc',
  'TeamIdentifier=not set',
].join('\n');

test('codesign -dvv is parsed', () => {
  assert.deepEqual(parseCodesignDisplay(NODE_DISPLAY), {
    signed: true,
    adhoc: false,
    runtime: true,
    authority: 'Developer ID Application: Node.js Foundation (HX7739G8FX)',
  });
  assert.deepEqual(parseCodesignDisplay(ADHOC_DISPLAY), {
    signed: true,
    adhoc: true,
    runtime: false,
    authority: null,
  });
  assert.equal(parseCodesignDisplay('/x/a: code object is not signed at all').signed, false);
});

test("another publisher's valid Developer ID + runtime signature is kept; ours, ad-hoc or broken ones are redone", () => {
  const dev = config({ TWEAKABLE_MAC_SIGN_IDENTITY: DEV_ID.name });
  const yes = () => true;
  const keep = (text: string, cfg: unknown, verify = yes) =>
    keepsUpstreamSignature('/x/f', cfg, { display: () => text, verify });
  assert.equal(keep(NODE_DISPLAY, dev), true);
  assert.equal(keep(NODE_DISPLAY, null), true);
  assert.equal(
    keep(NODE_DISPLAY, dev, () => false),
    false,
  );
  assert.equal(keep(ADHOC_DISPLAY, dev), false);
  assert.equal(keep(NODE_DISPLAY.replace('(runtime)', '(none)'), dev), false);
  const ours = NODE_DISPLAY.replace(
    'Node.js Foundation (HX7739G8FX)',
    'Example Person (ABCDE12345)',
  );
  assert.equal(keep(ours, dev), false);
});

test('notarytool verdict: the last JSON object of its output', () => {
  const ok =
    'Conducting pre-submission checks...\n{"id":"abc","status":"Accepted","message":"Processing complete"}\n';
  assert.deepEqual(parseNotaryResult(ok), {
    id: 'abc',
    status: 'Accepted',
    message: 'Processing complete',
  });
  assert.equal(parseNotaryResult('{"id":"d","status":"Invalid"}').status, 'Invalid');
  assert.deepEqual(parseNotaryResult('Error: no network'), {
    id: null,
    status: null,
    message: null,
  });
});
