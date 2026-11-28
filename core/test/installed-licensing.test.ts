// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// installed-licensing.ts unit tests: the on-device READ side of publish-time
// licensing injection.
// Proves the core only honors a marker SIGNED by a ring key for THIS item +
// major, that an edited / unsigned / transplanted marker reads as `invalid`
// (treated paid), that a deleted one reads as `missing` (treated paid on a
// marketplace build, free in dev), and that nothing ever throws.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appLicensingPath,
  appLineagePath,
  coerceLineagePointer,
  kitMarkerPath,
  licensingMajorOf,
  markerImpliesPaid,
  readAppMarker,
  readKitMarker,
  readKitMarkerFile,
  planNewAppLineage,
  readAppLineage,
  writeAppLineage,
  writeAppMarker,
  type MarkerStatus,
} from '../src/installed-licensing.ts';
import {
  buildLicensingMarkerManifest,
  canonicalLicensingMarkerString,
  type KitSigningPublicKey,
} from '../src/signing-manifest.ts';

/**
 * A throwaway signing key + a ring that trusts only it (the embedded ring is
 * never used here).
 */
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const RING: KitSigningPublicKey[] = [
  {
    keyid: 'test-key',
    algorithm: 'ed25519',
    publicKeyDerB64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  },
];
/**
 * a key NOT in RING
 */
const OTHER = generateKeyPairSync('ed25519').privateKey;

/**
 * The day a paid test item's major first shipped (every signed PAID block
 * carries one).
 */
const PRO_DAY = '2026-11-15';

function signedBlock(
  fields: { itemType: 'kit' | 'app'; slug: string; kitSlug: string; version: string },
  paid: boolean,
  key = privateKey,
  // null = no proSince at all (an explicit undefined would take the default).
  proSinceArg: string | null = paid ? PRO_DAY : null,
) {
  const proSince = proSinceArg ?? undefined;
  const canonical = canonicalLicensingMarkerString(
    buildLicensingMarkerManifest({ ...fields, paid, proSince }),
  );
  return {
    paid,
    ...(proSince !== undefined ? { proSince } : {}),
    signature: {
      keyid: 'test-key',
      algorithm: 'ed25519',
      signature: cryptoSign(null, Buffer.from(canonical, 'utf-8'), key).toString('base64'),
    },
  };
}

const KIT = 'tweakable-desktop';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'twk-lic-'));
}

function placeKitJson(dir: string, major: number, obj: unknown): void {
  const file = kitMarkerPath(dir, major);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
}

function kitJson(version: string, licensing: unknown) {
  return { kind: 'kit', slug: KIT, version, os: 'win', arch: 'x64', licensing };
}

const kitMarker = (version: string, paid: boolean, key = privateKey) =>
  signedBlock({ itemType: 'kit', slug: KIT, kitSlug: '', version }, paid, key);

const readKit = (dir: string, major = 2): MarkerStatus =>
  readKitMarker(dir, { slug: KIT, major }, RING);

//==========================================
// Kit
//==========================================
test('readKitMarker: a signed PAID marker for this Kit + major is valid + paid', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, kitJson('2.0.21', kitMarker('2.0.21', true)));
  assert.deepEqual(readKit(dir), {
    state: 'valid',
    paid: true,
    proSince: PRO_DAY,
    keyid: 'test-key',
  });
});

test('readKitMarkerFile: the macOS core reads the marker sealed in its own .app (any kit.json path)', () => {
  // The .app's Contents/Resources/.tweakable/kit.json - not the
  // installer-placed per-major copy.
  const file = path.join(tmpDir(), 'Resources', '.tweakable', 'kit.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const read = () => readKitMarkerFile(file, { slug: KIT, major: 3 }, RING);
  assert.deepEqual(read(), { state: 'missing' }); // no kit.json at all
  fs.writeFileSync(
    file,
    JSON.stringify({ ...kitJson('3.0.0', kitMarker('3.0.0', true)), os: 'mac' }),
  );
  assert.deepEqual(read(), { state: 'valid', paid: true, proSince: PRO_DAY, keyid: 'test-key' });
  // Another major's .app (its marker signs 2.x) never passes as this major's.
  fs.writeFileSync(
    file,
    JSON.stringify({ ...kitJson('2.0.0', kitMarker('2.0.0', false)), os: 'mac' }),
  );
  assert.equal(read().state, 'invalid');
});

test('readKitMarker: a signed FREE marker is valid + free', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, kitJson('2.0.21', kitMarker('2.0.21', false)));
  const s = readKit(dir);
  assert.equal(s.state, 'valid');
  assert.equal(markerImpliesPaid(s, true), false);
});

test('readKitMarker: editing paid true -> false breaks the signature (invalid, treated paid)', () => {
  const dir = tmpDir();
  const lic = kitMarker('2.0.21', true);
  lic.paid = false;
  placeKitJson(dir, 2, kitJson('2.0.21', lic));
  const s = readKit(dir);
  assert.equal(s.state, 'invalid');
  assert.equal(markerImpliesPaid(s, false), true, 'tamper is paid even when not required');
});

test('readKitMarker: a PAID block must carry a valid proSince, a FREE one none (both signed)', () => {
  const dir = tmpDir();
  const block = (paid: boolean, proSince: string | undefined) =>
    kitJson(
      '2.0.21',
      signedBlock(
        { itemType: 'kit', slug: KIT, kitSlug: '', version: '2.0.21' },
        paid,
        privateKey,
        proSince,
      ),
    );
  for (const [paid, proSince] of [
    [true, null],
    [true, '2026-13-01'],
    [false, PRO_DAY],
  ] as const) {
    placeKitJson(dir, 2, block(paid, proSince));
    assert.equal(readKit(dir).state, 'invalid', `paid=${paid} proSince=${proSince}`);
  }
});

test('readKitMarker: editing proSince to an earlier day breaks the signature', () => {
  const dir = tmpDir();
  const lic = kitMarker('2.0.21', true) as { proSince?: string };
  lic.proSince = '2026-01-01';
  placeKitJson(dir, 2, kitJson('2.0.21', lic));
  assert.equal(readKit(dir).state, 'invalid');
});

test('readKitMarker: an UNSIGNED licensing block (the old format / a hand edit) is invalid', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, kitJson('2.0.21', { paid: false }));
  assert.equal(readKit(dir).state, 'invalid');
});

test('readKitMarker: a marker signed by a key outside the ring is invalid', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, kitJson('2.0.21', kitMarker('2.0.21', false, OTHER)));
  assert.equal(readKit(dir).state, 'invalid');
});

test("readKitMarker: another Kit's (free) marker transplanted in is invalid", () => {
  const dir = tmpDir();
  const foreign = signedBlock(
    { itemType: 'kit', slug: 'free-kit', kitSlug: '', version: '2.0.0' },
    false,
  );
  placeKitJson(dir, 2, { ...kitJson('2.0.0', foreign), slug: 'free-kit' });
  assert.equal(readKit(dir).state, 'invalid');
});

test('readKitMarker: a marker for another MAJOR is invalid (its version major is pinned)', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, kitJson('1.4.0', kitMarker('1.4.0', false)));
  assert.equal(readKit(dir).state, 'invalid');
});

test('readKitMarker: an App marker cannot pass as a Kit marker', () => {
  const dir = tmpDir();
  const appSigned = signedBlock(
    { itemType: 'app', slug: KIT, kitSlug: '', version: '2.0.21' },
    false,
  );
  placeKitJson(dir, 2, kitJson('2.0.21', appSigned));
  assert.equal(readKit(dir).state, 'invalid');
});

test('readKitMarker: markers are per major - two coexisting majors each read their own', () => {
  const dir = tmpDir();
  placeKitJson(dir, 1, kitJson('1.9.0', kitMarker('1.9.0', false)));
  placeKitJson(dir, 2, kitJson('2.0.21', kitMarker('2.0.21', true)));
  assert.equal(markerImpliesPaid(readKit(dir, 1), true), false);
  assert.equal(markerImpliesPaid(readKit(dir, 2), true), true);
});

test('readKitMarker: a DELETED marker is missing -> paid when required, free in dev', () => {
  const s = readKit(tmpDir());
  assert.deepEqual(s, { state: 'missing' });
  assert.equal(markerImpliesPaid(s, true), true);
  assert.equal(markerImpliesPaid(s, false), false);
});

test('readKitMarker: a kit.json with no licensing block (a local build) is missing', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, { kind: 'kit', slug: KIT, version: '2.0.21' });
  assert.deepEqual(readKit(dir), { state: 'missing' });
});

test('readKitMarker: a corrupted kit.json is invalid (never throws)', () => {
  const dir = tmpDir();
  placeKitJson(dir, 2, '{ not json');
  assert.equal(readKit(dir).state, 'invalid');
});

/**
 * App (write + read round-trip)
 */
const appRecord = (version: string, paid: boolean, kitSlug = KIT) => ({
  slug: 'notes',
  kitSlug,
  version,
  licensing: signedBlock({ itemType: 'app', slug: 'notes', kitSlug, version }, paid),
});

const readApp = (dir: string, major = 3) =>
  readAppMarker(dir, { appSlug: 'notes', kitSlug: KIT, major }, RING);

test('writeAppMarker + readAppMarker round-trips a signed paid app record', () => {
  const dir = tmpDir();
  writeAppMarker(dir, 'notes', 3, appRecord('3.1.0', true));
  assert.ok(fs.existsSync(appLicensingPath(dir, 'notes', 3)));
  assert.deepEqual(readApp(dir), {
    state: 'valid',
    paid: true,
    proSince: PRO_DAY,
    keyid: 'test-key',
  });
});

test('a FREE app record is written too, and reads valid + free', () => {
  const dir = tmpDir();
  writeAppMarker(dir, 'notes', 3, appRecord('3.1.0', false));
  assert.equal(markerImpliesPaid(readApp(dir), true), false);
});

test('an edited app record (paid -> false) is invalid', () => {
  const dir = tmpDir();
  const rec = appRecord('3.1.0', true);
  rec.licensing.paid = false;
  writeAppMarker(dir, 'notes', 3, rec);
  assert.equal(readApp(dir).state, 'invalid');
});

test('an app record signed for another Kit is invalid', () => {
  const dir = tmpDir();
  writeAppMarker(dir, 'notes', 3, appRecord('3.1.0', false, 'other-kit'));
  assert.equal(readApp(dir).state, 'invalid');
});

test('app records are per (app, major); a deleted record is missing', () => {
  const dir = tmpDir();
  writeAppMarker(dir, 'notes', 3, appRecord('3.1.0', true));
  assert.equal(readApp(dir, 3).state, 'valid');
  assert.deepEqual(readApp(dir, 4), { state: 'missing' });
});

test('writeAppMarker(null) removes any stale record', () => {
  const dir = tmpDir();
  writeAppMarker(dir, 'notes', 3, appRecord('3.1.0', true));
  writeAppMarker(dir, 'notes', 3, null);
  assert.equal(fs.existsSync(appLicensingPath(dir, 'notes', 3)), false);
  assert.deepEqual(readApp(dir), { state: 'missing' });
});

//==========================================
// Licensing lineage ("New app" from a paid app)
//==========================================

/**
 * A marketplace app `paid-mail` v2 installed with its signed marker; returns
 * the kit .tweakable dir.
 */
function installedSource(paid: boolean, version = '2.3.0', key = privateKey): string {
  const dir = tmpDir();
  writeAppMarker(dir, 'paid-mail', 2, {
    slug: 'paid-mail',
    kitSlug: KIT,
    version,
    licensing: signedBlock(
      { itemType: 'app', slug: 'paid-mail', kitSlug: KIT, version },
      paid,
      key,
    ),
  });
  return dir;
}

const fromPaidMail = (dir: string, kind: 'marketplace' | 'personal' | 'starter' = 'marketplace') =>
  planNewAppLineage(
    {
      tweakableDir: dir,
      kitSlug: KIT,
      source: {
        slug: kind === 'personal' ? 'local-src' : 'paid-mail',
        kind,
        major: 2,
        name: 'Paid Mail',
      },
    },
    RING,
  );

/**
 * Write a planned lineage for `local-new` the way "New app" does: the record +
 * the template pointer.
 */
function createFrom(dir: string, plan: ReturnType<typeof planNewAppLineage>) {
  assert.ok(plan);
  if (plan.record !== null) writeAppLineage(dir, 'local-new', plan.record);
  return plan.pointer;
}

const readNew = (dir: string, pointer: unknown) =>
  readAppLineage(dir, 'local-new', pointer, KIT, { slug: 'local-new', major: 1 }, RING);

test('lineage: a new app from a PAID marketplace app is gated as the source (slug + major), paid', () => {
  const dir = installedSource(true);
  const pointer = createFrom(dir, fromPaidMail(dir));
  assert.deepEqual(pointer, { slug: 'paid-mail', major: 2 });
  const l = readNew(dir, pointer);
  assert.ok(l);
  assert.equal(l.slug, 'paid-mail');
  assert.equal(l.major, 2);
  assert.equal(l.sourceName, 'Paid Mail');
  assert.equal(l.status.state, 'valid');
  assert.equal(markerImpliesPaid(l.status, true), true);
  // It survives the source's uninstall: the record is a verbatim copy, not a
  // reference.
  fs.rmSync(appLicensingPath(dir, 'paid-mail', 2));
  assert.equal(readNew(dir, pointer)?.status.state, 'valid');
});

test('lineage: none from the starter, from a FREE marketplace app, or from a plain personal app', () => {
  assert.equal(fromPaidMail(installedSource(true), 'starter'), null);
  assert.equal(fromPaidMail(installedSource(false)), null);
  assert.equal(fromPaidMail(tmpDir(), 'personal'), null);
  // And an app with neither a record nor a pointer has no lineage (an ordinary
  // free personal app).
  assert.equal(readNew(tmpDir(), undefined), null);
});

test('lineage: a source with a MISSING or INVALID marker still writes one, judged like the source', () => {
  // Missing marker: paid on a marketplace build, free in dev - exactly like the
  // source itself.
  const none = tmpDir();
  const p1 = createFrom(none, fromPaidMail(none));
  const l1 = readNew(none, p1);
  assert.equal(l1?.status.state, 'missing');
  assert.equal(markerImpliesPaid(l1!.status, true), true);
  assert.equal(markerImpliesPaid(l1!.status, false), false);
  // A marker signed by a key outside the ring: invalid -> paid, everywhere.
  const forged = installedSource(false, '2.3.0', OTHER);
  const l2 = readNew(forged, createFrom(forged, fromPaidMail(forged)));
  assert.equal(l2?.status.state, 'invalid');
  assert.equal(markerImpliesPaid(l2!.status, false), true);
});

test('lineage: fails closed when the record is deleted, edited, or swapped for another app', () => {
  // Deleted record, pointer kept: missing -> paid on a marketplace build.
  const del = installedSource(true);
  const pointer = createFrom(del, fromPaidMail(del));
  fs.rmSync(appLineagePath(del, 'local-new'));
  const l1 = readNew(del, pointer);
  assert.equal(l1?.status.state, 'missing');
  assert.equal(markerImpliesPaid(l1!.status, true), true);

  // `paid` edited to false in the record: the signature does not match ->
  // invalid.
  const edit = installedSource(true);
  createFrom(edit, fromPaidMail(edit));
  const file = appLineagePath(edit, 'local-new');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.marker.licensing.paid = false;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.equal(readNew(edit, pointer)?.status.state, 'invalid');

  // Swapped for ANOTHER app's genuine free record: it does not match the
  // pointer -> invalid.
  const swap = installedSource(true);
  createFrom(swap, fromPaidMail(swap));
  const freeOther = {
    marker: {
      slug: 'free-notes',
      kitSlug: KIT,
      version: '2.0.0',
      licensing: signedBlock(
        { itemType: 'app', slug: 'free-notes', kitSlug: KIT, version: '2.0.0' },
        false,
      ),
    },
  };
  writeAppLineage(swap, 'local-new', freeOther);
  const l3 = readNew(swap, pointer);
  assert.equal(l3?.slug, 'paid-mail');
  assert.equal(l3?.status.state, 'invalid');

  // Garbage in the record: invalid, never a throw.
  fs.writeFileSync(appLineagePath(swap, 'local-new'), '{not json');
  assert.equal(readNew(swap, pointer)?.status.state, 'invalid');
});

test('lineage: the pointer removed, the record alone still gates (e.g. a copy kept after Remove)', () => {
  const dir = installedSource(true);
  createFrom(dir, fromPaidMail(dir));
  const l = readNew(dir, undefined);
  assert.equal(l?.slug, 'paid-mail');
  assert.equal(l?.major, 2);
  assert.equal(l?.status.state, 'valid');
});

test('lineage: a new app from a PERSONAL app carries the source lineage over verbatim', () => {
  // `local-src` was itself made from paid-mail; a new app from it inherits the
  // same gate.
  const dir = installedSource(true);
  const plan0 = fromPaidMail(dir);
  assert.ok(plan0);
  writeAppLineage(dir, 'local-src', plan0.record);
  const plan = planNewAppLineage(
    {
      tweakableDir: dir,
      kitSlug: KIT,
      source: {
        slug: 'local-src',
        kind: 'personal',
        major: 1,
        name: 'My mail',
        pointerRaw: plan0.pointer,
      },
    },
    RING,
  );
  const l = readNew(dir, createFrom(dir, plan));
  assert.equal(l?.slug, 'paid-mail');
  assert.equal(l?.status.state, 'valid');
  assert.equal(markerImpliesPaid(l!.status, true), true);

  // A personal source whose record is unreadable passes it on as invalid (never
  // laundered into "missing").
  fs.writeFileSync(appLineagePath(dir, 'local-src'), 'garbage');
  const bad = planNewAppLineage(
    {
      tweakableDir: dir,
      kitSlug: KIT,
      source: {
        slug: 'local-src',
        kind: 'personal',
        major: 1,
        name: null,
        pointerRaw: plan0.pointer,
      },
    },
    RING,
  );
  assert.equal(readNew(dir, createFrom(dir, bad))?.status.state, 'invalid');

  // A personal source with only a pointer (its record deleted) passes the
  // pointer on alone.
  fs.rmSync(appLineagePath(dir, 'local-src'));
  fs.rmSync(appLineagePath(dir, 'local-new'));
  const ptrOnly = planNewAppLineage(
    {
      tweakableDir: dir,
      kitSlug: KIT,
      source: {
        slug: 'local-src',
        kind: 'personal',
        major: 1,
        name: null,
        pointerRaw: plan0.pointer,
      },
    },
    RING,
  );
  assert.equal(ptrOnly?.record, null);
  assert.equal(readNew(dir, createFrom(dir, ptrOnly))?.status.state, 'missing');
});

test('coerceLineagePointer: only a well-formed {slug, major}', () => {
  assert.deepEqual(coerceLineagePointer({ slug: 'paid-mail', major: 2 }), {
    slug: 'paid-mail',
    major: 2,
  });
  assert.equal(coerceLineagePointer({ slug: '../x', major: 2 }), null);
  assert.equal(coerceLineagePointer({ slug: 'a', major: 1.5 }), null);
  assert.equal(coerceLineagePointer({ slug: 'a', major: -1 }), null);
  assert.equal(coerceLineagePointer('paid-mail'), null);
  assert.equal(coerceLineagePointer(null), null);
});

// The licensing major comes from the installed TEMPLATE, never the work tree
// the agent edits (a bump there would be a new item with a fresh trial, or lock
// a Pro user out).
test('licensingMajorOf: the template version wins over the work tree', () => {
  assert.equal(licensingMajorOf('1.4.2', '2.0.0', 7), 1);
  assert.equal(licensingMajorOf('3.0.0', '1.0.0', 7), 3);
});

test('licensingMajorOf: the work tree only without a usable template version, then the fallback', () => {
  assert.equal(licensingMajorOf(null, '2.1.0', 7), 2); // dev launch / template removed
  assert.equal(licensingMajorOf('garbage', '2.1.0', 7), 2);
  assert.equal(licensingMajorOf(null, undefined, 7), 7);
  assert.equal(licensingMajorOf('0.9.0', '0.1.0', 7), 7); // a 0 major is not a licensing major
});
