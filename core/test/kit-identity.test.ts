// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// resolveKitLicense - where every Kit builder takes the license text the core
// shows and requires accepting at first launch: --license, else the Kit's root
// LICENSE, else the build stops (never another text: users would accept the
// wrong one, and the next real build would change the hash and ask every app
// again).
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  bakedTrialDaysFromEnv,
  copyLicenseSet,
  isReservedAppSlug,
  licenseTranslations,
  paidLicensingFromEnv,
  resolveKitLicense,
} from '../tools/kit-packaging/kit-identity.mjs';

/**
 * A core dir and its Kit-root sibling, in a throwaway temp tree.
 */
function makeTree(): {
  coreRoot: string;
  rootLicense: string;
  cleanup: () => void;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-license-'));
  const coreRoot = path.join(base, 'core');
  fs.mkdirSync(coreRoot, { recursive: true });
  return {
    coreRoot,
    rootLicense: path.join(base, 'LICENSE'),
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('resolveKitLicense: an explicit --license path wins', () => {
  const t = makeTree();
  try {
    const explicit = path.join(os.tmpdir(), `explicit-${process.pid}.txt`);
    fs.writeFileSync(explicit, 'EXPLICIT\n');
    fs.writeFileSync(t.rootLicense, 'ROOT\n');
    assert.equal(resolveKitLicense(t.coreRoot, explicit), path.resolve(explicit));
    fs.rmSync(explicit, { force: true });
  } finally {
    t.cleanup();
  }
});

test('resolveKitLicense: without --license, the Kit root LICENSE', () => {
  const t = makeTree();
  try {
    fs.writeFileSync(t.rootLicense, 'ROOT\n');
    assert.equal(resolveKitLicense(t.coreRoot, ''), t.rootLicense);
  } finally {
    t.cleanup();
  }
});

test('resolveKitLicense: no root LICENSE and no --license stops the build', (ctx) => {
  const t = makeTree();
  const exit = ctx.mock.method(process, 'exit', ((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  ctx.mock.method(console, 'error', () => {});
  try {
    assert.throws(() => resolveKitLicense(t.coreRoot, ''), /exit 1/);
    assert.equal(exit.mock.callCount(), 1);
  } finally {
    t.cleanup();
  }
});

// isReservedAppSlug: a built/listed App may never claim the bundled starter's
// slug NOR the `local-` personal-app namespace the receiving Core installs a
// user's exports under (so an official app can never collide with a personal
// one). Mirrors the website's reservedSlugs.ts.
test('isReservedAppSlug: bars starter-app and the whole local- namespace, allows ordinary slugs', () => {
  assert.equal(isReservedAppSlug('starter-app'), true);
  assert.equal(isReservedAppSlug('STARTER-APP'), true); // case-insensitive
  assert.equal(isReservedAppSlug('local-mine'), true);
  assert.equal(isReservedAppSlug('local-'), true);
  assert.equal(isReservedAppSlug('LOCAL-Anything'), true);
  // Ordinary marketplace slugs (and lookalikes without the hyphen) are allowed.
  assert.equal(isReservedAppSlug('notes-garden'), false);
  assert.equal(isReservedAppSlug('local'), false);
  assert.equal(isReservedAppSlug('localize'), false);
  assert.equal(isReservedAppSlug('my-local-notes'), false);
});

// paidLicensingFromEnv: the paywall fact a build signs into kit.json /
// app.json:
// TWEAKABLE_PAID (only "1"/"true" mean paid) or an app manifest's
// `licensing.paid`, with its proSince from TWEAKABLE_PRO_SINCE, else the
// manifest. No price: the core only needs "Pro (or the trial) is required".
test('paidLicensingFromEnv: env or manifest mark paid, with proSince; the block carries no price', () => {
  assert.equal(paidLicensingFromEnv({}), null);
  assert.equal(paidLicensingFromEnv({ TWEAKABLE_PAID: '0' }), null);
  assert.equal(paidLicensingFromEnv({ TWEAKABLE_PAID: 'no' }), null);
  assert.deepEqual(paidLicensingFromEnv({ TWEAKABLE_PAID: '1' }), {
    paid: true,
    proSince: undefined,
  });
  assert.deepEqual(
    paidLicensingFromEnv({ TWEAKABLE_PAID: 'TRUE', TWEAKABLE_PRO_SINCE: '2026-11-15' }),
    { paid: true, proSince: '2026-11-15' },
  );
  // An app's own manifest declares it (the durable source in our paid apps'
  // repos); the env wins.
  const manifest = { licensing: { paid: true, proSince: '2027-02-01' } };
  assert.deepEqual(paidLicensingFromEnv({}, manifest), { paid: true, proSince: '2027-02-01' });
  assert.deepEqual(paidLicensingFromEnv({ TWEAKABLE_PRO_SINCE: '2027-03-01' }, manifest), {
    paid: true,
    proSince: '2027-03-01',
  });
  assert.equal(paidLicensingFromEnv({}, { licensing: { paid: false } }), null);
});

// bakedTrialDaysFromEnv: the dev / test trial length a core build bakes
// (TWEAKABLE_TRIAL_DAYS=N). It also sets the Claude Code terminal's free trial
// on the free Kit, so a RELEASE build refuses one left in the shell.
test('bakedTrialDaysFromEnv: a dev build bakes a whole number of days, a release build refuses any', () => {
  const dev = { release: false };
  assert.equal(bakedTrialDaysFromEnv({}, dev), null);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: ' ' }, dev), null);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: '0' }, dev), 0);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: '7' }, dev), 7);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: '-1' }, dev), null);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: 'abc' }, dev), null);
  const release = { release: true };
  assert.equal(bakedTrialDaysFromEnv({}, release), null);
  assert.equal(bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: '' }, release), null);
  for (const days of ['0', '14', '99999']) {
    assert.throws(
      () => bakedTrialDaysFromEnv({ TWEAKABLE_TRIAL_DAYS: days }, release),
      /release build: TWEAKABLE_TRIAL_DAYS/,
    );
  }
});

test('copyLicenseSet (build tools): places LICENSE + its LICENSE.<lang> translations, drops stale ones', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-license-set-'));
  try {
    const src = path.join(base, 'kit', 'LICENSE');
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, 'EN\n');
    fs.writeFileSync(`${src}.fr`, 'FR\n');
    fs.writeFileSync(`${src}.orig`, 'not a translation');
    assert.deepEqual(
      licenseTranslations(src).map((x: { lang: string }) => x.lang),
      ['fr'],
    );

    const dest = path.join(base, 'stage', '.tweakable', 'LICENSE');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(`${dest}.de`, 'stale DE from a previous build\n');
    assert.deepEqual(copyLicenseSet(src, dest), ['en', 'fr']);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'EN\n');
    assert.equal(fs.readFileSync(`${dest}.fr`, 'utf8'), 'FR\n');
    assert.ok(!fs.existsSync(`${dest}.de`));
    assert.ok(!fs.existsSync(`${dest}.orig`));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('our Kit root ships the real license, one file per language', () => {
  // The builder's canonical copy (every Kit and app build ships these); they
  // must match the website's kitLicenseText.ts byte-for-byte.
  const kitRoot = path.resolve(import.meta.dirname, '..', '..');
  const en = fs.readFileSync(path.join(kitRoot, 'LICENSE'), 'utf8');
  const fr = fs.readFileSync(path.join(kitRoot, 'LICENSE.fr'), 'utf8');
  assert.ok(en.startsWith('Tweakable License 1.0.0\n'));
  assert.ok(fr.startsWith('Licence Tweakable 1.0.0\n'));
  assert.ok(!en.includes('Licence Tweakable'), 'LICENSE is English only');
  assert.ok(!fr.includes('## Selling Apps'), 'LICENSE.fr is French only');
});

test('the core and the starter declare the Tweakable License, at the version of the Kit root LICENSE', () => {
  // A package.json license field other than the Kit's own license would
  // contradict it.
  const kitRoot = path.resolve(import.meta.dirname, '..', '..');
  const version = /^Tweakable License (\d+\.\d+\.\d+)\n/.exec(
    fs.readFileSync(path.join(kitRoot, 'LICENSE'), 'utf8'),
  )?.[1];
  assert.ok(version, 'the LICENSE starts with its version');
  for (const dir of ['core', 'starter-app']) {
    const pkg = JSON.parse(fs.readFileSync(path.join(kitRoot, dir, 'package.json'), 'utf8')) as {
      license?: string;
    };
    assert.equal(pkg.license, `LicenseRef-Tweakable-${version}`, `${dir}/package.json license`);
  }
});
