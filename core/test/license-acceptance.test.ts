// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the kit-level license-acceptance store (license-acceptance.ts).
// The first-launch LICENSE gate records the accepted TEXT's sha256 here, at the
// KIT level (beside the placed LICENSE), NOT in the per-Kit+major core.db - so
// acceptance is SHARED ACROSS MAJORS. The policy: re-prompt ONLY when the
// license text changes, never merely because a new major installed.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isLicenseTextAcceptedByAny,
  licenseAcceptedStorePath,
  licenseTextHash,
  licenseNeedsAcceptance,
  placeInstallerAcceptedLicense,
  readLicenseAccepted,
  writeLicenseAccepted,
} from '../src/license-acceptance.ts';

/**
 * A throwaway `.tweakable/` dir standing in for `<kitRoot>/.tweakable`,
 * auto-removed after the test.
 */
function freshTweakableDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('pure hash + needs-acceptance decision (re-prompt only on text change)', () => {
  const a = licenseTextHash('LICENSE v1');
  const b = licenseTextHash('LICENSE v1');
  const c = licenseTextHash('LICENSE v2');
  assert.equal(a, b); // deterministic for the same text
  assert.notEqual(a, c); // a different license -> a different hash
  assert.equal(licenseNeedsAcceptance(undefined, 'LICENSE v1'), true); // never accepted
  assert.equal(licenseNeedsAcceptance(a, 'LICENSE v1'), false); // same text -> no prompt
  assert.equal(licenseNeedsAcceptance(a, 'LICENSE v2'), true); // text changed -> re-prompt
});

test('store path sits beside the LICENSE in the kit .tweakable dir', () => {
  assert.equal(
    licenseAcceptedStorePath('/data/tweakable/my-kit/.tweakable'),
    path.join('/data/tweakable/my-kit/.tweakable', 'license-accepted.json'),
  );
});

test('persists per app, isolates siblings, and re-prompts after a text change', (t) => {
  const store = licenseAcceptedStorePath(freshTweakableDir(t));
  // Never accepted -> undefined, and needs acceptance.
  assert.equal(readLicenseAccepted(store, 'app.a'), undefined);
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'app.a'), 'TEXT-1'), true);
  // Accept for app.a; it round-trips as the text's hash and then needs no
  // acceptance.
  const stored = writeLicenseAccepted(store, 'app.a', 'TEXT-1');
  assert.equal(stored, licenseTextHash('TEXT-1'));
  assert.equal(readLicenseAccepted(store, 'app.a'), stored);
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'app.a'), 'TEXT-1'), false);
  // A sibling app is unaffected (per-app keying) - it still must accept.
  assert.equal(readLicenseAccepted(store, 'app.b'), undefined);
  writeLicenseAccepted(store, 'app.b', 'TEXT-1');
  assert.equal(readLicenseAccepted(store, 'app.a'), stored); // accepting B didn't disturb A
  // A NEW license version for app.a re-prompts until re-accepted.
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'app.a'), 'TEXT-2'), true);
  writeLicenseAccepted(store, 'app.a', 'TEXT-2');
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'app.a'), 'TEXT-2'), false);
  // Both apps coexist in the persisted file.
  const onDisk = JSON.parse(fs.readFileSync(store, 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(onDisk).sort(), ['app.a', 'app.b']);
});

test('acceptance is SHARED ACROSS MAJORS: a new major with the SAME text does not re-prompt', (t) => {
  // The store lives at the KIT level (one `.tweakable/` per kit slug, shared by
  // every major), so both majors resolve to the SAME file. The bundled starter
  // keeps its appId (`starter-app`) across majors.
  const store = licenseAcceptedStorePath(freshTweakableDir(t));
  const LICENSE = 'The one and only kit license text.';
  // Major 1's first launch prompts + records acceptance.
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'starter-app'), LICENSE), true);
  writeLicenseAccepted(store, 'starter-app', LICENSE);
  // Major 2 installs (a fresh per-major core.db) but reads the SAME kit-level
  // store -> NO re-prompt.
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'starter-app'), LICENSE), false);
  // ...unless the license TEXT actually changes (then exactly one prompt).
  assert.equal(licenseNeedsAcceptance(readLicenseAccepted(store, 'starter-app'), 'NEW TEXT'), true);
});

test('a missing or corrupt store reads as empty (never bricks the gate)', (t) => {
  const dir = freshTweakableDir(t);
  const store = licenseAcceptedStorePath(dir);
  // Missing file -> undefined (the gate will prompt).
  assert.equal(readLicenseAccepted(store, 'app.a'), undefined);
  // Corrupt / non-object JSON -> treated as empty, not a throw.
  fs.writeFileSync(store, 'not json at all', 'utf8');
  assert.equal(readLicenseAccepted(store, 'app.a'), undefined);
  fs.writeFileSync(store, '[1,2,3]', 'utf8');
  assert.equal(readLicenseAccepted(store, 'app.a'), undefined);
  // A write over the corrupt file still lands (atomic replace).
  writeLicenseAccepted(store, 'app.a', 'TEXT-1');
  assert.equal(readLicenseAccepted(store, 'app.a'), licenseTextHash('TEXT-1'));
});

test('writeLicenseAccepted creates the .tweakable dir if it does not exist yet', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lic-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // Point at a not-yet-created nested dir - the writer mkdir -p's it.
  const store = licenseAcceptedStorePath(path.join(base, 'my-kit', '.tweakable'));
  writeLicenseAccepted(store, 'app.a', 'TEXT-1');
  assert.equal(readLicenseAccepted(store, 'app.a'), licenseTextHash('TEXT-1'));
  assert.ok(fs.existsSync(store));
});

// isLicenseTextAcceptedByAny: lets a PERSONAL (exported) app inherit the Kit's
// existing acceptance so it does not re-prompt. True iff SOME appId already
// accepted that exact text; a different text (or an empty store) is false, so
// an un-accepted license still gates.
test('isLicenseTextAcceptedByAny: matches any app that accepted the same text', (t) => {
  const dir = freshTweakableDir(t);
  const store = licenseAcceptedStorePath(dir);
  // Empty store: nothing accepted yet.
  assert.equal(isLicenseTextAcceptedByAny(store, 'KIT LICENSE'), false);
  // The recipient accepted the Kit license for their starter app.
  writeLicenseAccepted(store, 'starter-app', 'KIT LICENSE');
  // A personal app under the SAME license text inherits it (any appId counts).
  assert.equal(isLicenseTextAcceptedByAny(store, 'KIT LICENSE'), true);
  // A DIFFERENT license text is not covered -> would still gate.
  assert.equal(isLicenseTextAcceptedByAny(store, 'OTHER LICENSE'), false);
});

// placeInstallerAcceptedLicense: a Kit installer with its OWN license page
// (Windows NSIS) hands its license set to the Core, which places it beside the
// store and records it accepted for the app that installer lays down.
// Without it, the first App install places ITS LICENSE at the Kit root, arming
// the gate, and the bundled starter asks again for the license already accepted
// in the installer.
test('placeInstallerAcceptedLicense: places the license set + records it for the installed app only', (t) => {
  const src = freshTweakableDir(t);
  // not created yet: the helper mkdir -p's it
  const kitTweak = path.join(freshTweakableDir(t), '.tweakable');
  fs.writeFileSync(path.join(src, 'LICENSE'), 'KIT LICENSE\n');
  fs.writeFileSync(path.join(src, 'LICENSE.fr'), 'LICENCE DU KIT\n');

  const hash = placeInstallerAcceptedLicense(path.join(src, 'LICENSE'), kitTweak, 'starter-app');
  assert.equal(hash, licenseTextHash('KIT LICENSE\n'));
  assert.equal(fs.readFileSync(path.join(kitTweak, 'LICENSE'), 'utf8'), 'KIT LICENSE\n');
  assert.equal(fs.readFileSync(path.join(kitTweak, 'LICENSE.fr'), 'utf8'), 'LICENCE DU KIT\n');
  const store = licenseAcceptedStorePath(kitTweak);
  // The starter: accepted in the installer -> the gate stays silent.
  assert.equal(
    licenseNeedsAcceptance(readLicenseAccepted(store, 'starter-app'), 'KIT LICENSE\n'),
    false,
  );
  // Any other app still accepts once (per-app records are untouched).
  assert.equal(readLicenseAccepted(store, 'some-app'), undefined);

  // A later App install placing the SAME text keeps the starter silent; a
  // sibling's record survives a re-place.
  writeLicenseAccepted(store, 'some-app', 'KIT LICENSE\n');
  placeInstallerAcceptedLicense(path.join(src, 'LICENSE'), kitTweak, 'starter-app');
  assert.equal(readLicenseAccepted(store, 'some-app'), licenseTextHash('KIT LICENSE\n'));

  // A new Kit version with a CHANGED text: placed + recorded for the starter,
  // the sibling re-prompts.
  fs.writeFileSync(path.join(src, 'LICENSE'), 'KIT LICENSE v2\n');
  placeInstallerAcceptedLicense(path.join(src, 'LICENSE'), kitTweak, 'starter-app');
  assert.equal(
    licenseNeedsAcceptance(readLicenseAccepted(store, 'starter-app'), 'KIT LICENSE v2\n'),
    false,
  );
  assert.equal(
    licenseNeedsAcceptance(readLicenseAccepted(store, 'some-app'), 'KIT LICENSE v2\n'),
    true,
  );
});

test('placeInstallerAcceptedLicense: a missing source places and records nothing', (t) => {
  const kitTweak = freshTweakableDir(t);
  assert.equal(
    placeInstallerAcceptedLicense(path.join(kitTweak, 'nope', 'LICENSE'), kitTweak, 'starter-app'),
    null,
  );
  assert.equal(fs.existsSync(path.join(kitTweak, 'LICENSE')), false);
  assert.equal(fs.existsSync(licenseAcceptedStorePath(kitTweak)), false);
});

// The Windows wiring of the above, pinned together: the NSIS template asks the
// Core to place the license, the Kit build ships the set where the Core reads
// it, and the Core dispatches the flag. Dropping any one piece silently brings
// back the second license prompt, which only a desktop install would show.
test('Windows Kit: installer step, staged license set and Core CLI stay wired together', () => {
  const core = path.join(import.meta.dirname, '..');
  const read = (rel: string) => fs.readFileSync(path.join(core, rel), 'utf8');
  assert.match(
    read('tools/kit-packaging/templates/win-installer.nsh'),
    /"\$appExe" --place-kit-license'/,
  );
  assert.match(
    read('tools/kit-packaging/build-windows-kit.mjs'),
    /copyLicenseSet\(\s*licenseSrc,\s*path\.join\(STAGING_DIR, 'kit-license', 'LICENSE'\),?\s*\)/,
  );
  assert.match(read('src/main.ts'), /process\.argv\.includes\('--place-kit-license'\)/);
  assert.match(
    read('src/cli-modes.ts'),
    /path\.join\(\s*process\.resourcesPath,\s*'kit-license',\s*'LICENSE'\s*\)/,
  );
});
