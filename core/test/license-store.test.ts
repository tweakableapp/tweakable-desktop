// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license-store.ts unit tests: the per-computer license store.
//
// Proves: round-trip + atomic write; a missing/corrupt/foreign file starts
// empty (never bricks launch); serials dedup by sid; trial clocks start once
// and never restart on their own; the monotonic lastSeenAt resists a
// system-clock rollback; and remaining-time math is correct. All transforms are
// pure (return a new store), so most cases need no filesystem.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allSerialTokens,
  effectiveNow,
  emptyLicenseStore,
  isEmptyLicenseStore,
  licenseStorePath,
  loadLicenseStore,
  makeStoreCodec,
  mergeStores,
  putLineage,
  putSerial,
  saveLicenseStore,
  startTrialIfNew,
  touchTrial,
  trialKey,
  trialRemainingMs,
  type LicenseStore,
  type StoreCodec,
  type StoreSource,
} from '../src/license-store.ts';
import { licenseShadowPath } from '../src/app-location.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET = 'test-secret-abc';

// File names: a RELEASE build (release store secret) reads + writes its OWN
// copies, so a dev launch (dev secret) and an installed release never read each
// other's seal as tampered.
test('a release build uses its own store + shadow files; a dev build keeps the original names', () => {
  assert.equal(licenseStorePath('/k/.tweakable'), join('/k/.tweakable', 'licenses.json'));
  assert.equal(
    licenseStorePath('/k/.tweakable', true),
    join('/k/.tweakable', 'licenses-release.json'),
  );
  const home = '/home/u';
  const env = { XDG_CONFIG_HOME: '/home/u/.config' };
  assert.equal(
    licenseShadowPath('kit-x', 'linux', env, home),
    '/home/u/.config/tweakable/kit-x/.license-shadow.json',
  );
  assert.equal(
    licenseShadowPath('kit-x', 'linux', env, home, true),
    '/home/u/.config/tweakable/kit-x/.license-shadow-release.json',
  );
});

//==========================================
// Reading drops malformed entries (sanitizeStore, behind every codec open).
//==========================================
test('opening a store drops malformed entries but keeps the good ones', () => {
  const codec = makeStoreCodec({ secret: SECRET });
  const onDisk = {
    serials: {
      good: { token: 'twkb4good', enteredAt: 5 },
      bad: { token: 123, enteredAt: 'x' }, // wrong types -> dropped
    },
    trials: {
      'app:uuid:2': { firstLaunchAt: 10, lastSeenAt: 20 },
      broken: { firstLaunchAt: 'nope' }, // -> dropped
    },
  };
  const opened = codec.open(codec.seal(onDisk as unknown as LicenseStore));
  assert.equal(opened.status, 'ok');
  if (opened.status !== 'ok') return;
  assert.deepEqual(Object.keys(opened.store.serials), ['good']);
  assert.deepEqual(Object.keys(opened.store.trials), ['app:uuid:2']);
});

//==========================================
// Serials: dedup by sid, list. Pure transforms never mutate the input.
//==========================================
test('putSerial adds by sid and re-entering the same sid updates in place', () => {
  const base = emptyLicenseStore();
  const one = putSerial(base, 'sid-1', 'tokenA', 100);
  assert.deepEqual(base, emptyLicenseStore(), 'input store must not be mutated');
  assert.equal(Object.keys(one.serials).length, 1);

  const two = putSerial(one, 'sid-1', 'tokenA-refreshed', 200);
  assert.equal(Object.keys(two.serials).length, 1, 'same sid must not duplicate');
  assert.equal(two.serials['sid-1'].token, 'tokenA-refreshed');
  assert.equal(two.serials['sid-1'].enteredAt, 200);
});

test('allSerialTokens lists every stored token', () => {
  let store = emptyLicenseStore();
  store = putSerial(store, 'sid-1', 'tokA', 1);
  store = putSerial(store, 'sid-2', 'tokB', 2);
  assert.deepEqual(allSerialTokens(store).sort(), ['tokA', 'tokB']);
});

//==========================================
// Trials: start once, never self-restart; monotonic clock resists rollback.
//==========================================
test('startTrialIfNew starts a clock once and leaves it untouched afterwards', () => {
  const key = trialKey('app', 'app-uuid', 2);
  const started = startTrialIfNew(emptyLicenseStore(), key, 1000);
  assert.deepEqual(started.trials[key], { firstLaunchAt: 1000, lastSeenAt: 1000 });

  // A later "first launch" must NOT move the clock (same object returned).
  const again = startTrialIfNew(started, key, 9999);
  assert.equal(again, started, 'an existing trial must not restart');
});

test('touchTrial advances lastSeenAt forward but never backward', () => {
  const key = trialKey('kit', 'kit-uuid', 2);
  let store = startTrialIfNew(emptyLicenseStore(), key, 1000);

  store = touchTrial(store, key, 1500); // clock moved forward
  assert.equal(store.trials[key].lastSeenAt, 1500);

  const rolledBack = touchTrial(store, key, 800); // system clock set back
  assert.equal(rolledBack, store, 'a backward clock must not change the store');
  assert.equal(rolledBack.trials[key].lastSeenAt, 1500, 'lastSeenAt must stay monotonic');
});

test('touchTrial is a no-op for an item with no trial record', () => {
  const store = emptyLicenseStore();
  assert.equal(touchTrial(store, trialKey('app', 'x', 1), 1000), store);
});

//==========================================
// Trial remaining-time math, including the rollback-resistant clock.
//==========================================
test('trialRemainingMs counts down and floors at zero', () => {
  const rec = { firstLaunchAt: 1000, lastSeenAt: 1000 };
  // 14-day trial, 0 elapsed -> full remaining.
  assert.equal(trialRemainingMs(rec, 14 * DAY_MS, 1000), 14 * DAY_MS);
  // 10 days later -> 4 days remaining.
  assert.equal(trialRemainingMs(rec, 14 * DAY_MS, 1000 + 10 * 86400), 4 * DAY_MS);
  // Past expiry -> 0, never negative.
  assert.equal(trialRemainingMs(rec, 14 * DAY_MS, 1000 + 30 * 86400), 0);
});

test('trialRemainingMs uses lastSeenAt so a rolled-back clock cannot extend the trial', () => {
  // The machine has already seen day 12 (lastSeenAt), then the user sets the
  // clock back to day 1.
  const rec = { firstLaunchAt: 1000, lastSeenAt: 1000 + 12 * 86400 };
  const rolledBackNow = 1000 + 1 * 86400; // pretend it is only day 1 again
  // effectiveNow stays at day 12 -> 2 days left, not 13.
  assert.equal(effectiveNow(rec, rolledBackNow), rec.lastSeenAt);
  assert.equal(trialRemainingMs(rec, 14 * DAY_MS, rolledBackNow), 2 * DAY_MS);
});

// TRIAL-RESET HARDENING. The signed/encrypted envelope makes hand-editing
// tamper-evident, and two copies merged earliest-wins mean deleting one cannot
// reset a trial.

/**
 * A fake safeStorage-style encryptor for the 'ss' codec tests: reversible
 * base64 (NOT real crypto - just exercises the alg 'ss' + decrypt path without
 * Electron). A null-returning decrypt simulates "keyring down".
 */
function b64Encrypt(plaintext: string): string {
  return Buffer.from(plaintext, 'utf8').toString('base64');
}

function b64Decrypt(b64: string): string | null {
  return Buffer.from(b64, 'base64').toString('utf8');
}

function sampleStore() {
  let store = emptyLicenseStore();
  store = putSerial(store, 'sid-1', 'twkb5token', 1000);
  store = startTrialIfNew(store, trialKey('kit', 'kit-uuid', 2), 2000);
  return store;
}

test('hmac codec: seal then open round-trips a store', () => {
  const codec = makeStoreCodec({ secret: SECRET });
  const store = sampleStore();
  const r = codec.open(codec.seal(store));
  assert.equal(r.status, 'ok');
  if (r.status === 'ok') assert.deepEqual(r.store, store);
});

test('hmac codec: editing any field inside the sealed blob is detected as tampered', () => {
  const codec = makeStoreCodec({ secret: SECRET });
  const sealed = JSON.parse(codec.seal(sampleStore())) as { data: string; mac: string };
  // Forge a later firstLaunchAt in the (plaintext) data without updating the
  // mac.
  const forged = JSON.stringify({
    ...sealed,
    data: sealed.data.replace('"firstLaunchAt":2000', '"firstLaunchAt":999999999'),
  });
  assert.equal(codec.open(forged).status, 'tampered');
});

test('hmac codec: a wrong secret does not verify (tampered)', () => {
  const good = makeStoreCodec({ secret: SECRET });
  const other = makeStoreCodec({ secret: 'different-secret' });
  assert.equal(other.open(good.seal(sampleStore())).status, 'tampered');
});

test('codec: legacy bare JSON and garbage both read as tampered (never a silent reset)', () => {
  const codec = makeStoreCodec({ secret: SECRET });
  // a plaintext (unsealed) store
  assert.equal(codec.open(JSON.stringify(sampleStore())).status, 'tampered');
  assert.equal(codec.open('not json {{{').status, 'tampered');
  assert.equal(codec.open('{"v":1,"alg":"nope","data":"x","mac":"y"}').status, 'tampered');
});

test('ss codec: seals encrypted (numbers not readable) and round-trips through decrypt', () => {
  const codec = makeStoreCodec({ secret: SECRET, encrypt: b64Encrypt, decrypt: b64Decrypt });
  const store = sampleStore();
  const sealed = codec.seal(store);
  assert.ok(
    !sealed.includes('firstLaunchAt'),
    'the plaintext fields must not appear in an ss blob',
  );
  const r = codec.open(sealed);
  assert.equal(r.status, 'ok');
  if (r.status === 'ok') assert.deepEqual(r.store, store);
});

test('ss codec: an authentic blob that cannot be decrypted now reads as unavailable (not tampered)', () => {
  const writer = makeStoreCodec({ secret: SECRET, encrypt: b64Encrypt, decrypt: b64Decrypt });
  const sealed = writer.seal(sampleStore());
  // Same secret (MAC verifies) but decrypt is down -> unavailable, so the gate
  // ignores this copy safely.
  const keyringDown = makeStoreCodec({ secret: SECRET, encrypt: b64Encrypt, decrypt: () => null });
  assert.equal(keyringDown.open(sealed).status, 'unavailable');
  // An hmac-only codec meeting an ss blob also cannot decrypt -> unavailable,
  // never tampered.
  const hmacOnly = makeStoreCodec({ secret: SECRET });
  assert.equal(hmacOnly.open(sealed).status, 'unavailable');
});

test('ss codec: an EDITED ss blob is still tampered even though it is encrypted', () => {
  const codec = makeStoreCodec({ secret: SECRET, encrypt: b64Encrypt, decrypt: b64Decrypt });
  const sealed = JSON.parse(codec.seal(sampleStore())) as { data: string; mac: string };
  const forged = JSON.stringify({ ...sealed, data: b64Encrypt('{"serials":{},"trials":{}}') });
  assert.equal(codec.open(forged).status, 'tampered');
});

test('mergeStores: earliest firstLaunchAt and latest lastSeenAt win (anti-reset + anti-rollback)', () => {
  const key = trialKey('kit', 'k', 2);
  const a = { serials: {}, trials: { [key]: { firstLaunchAt: 1000, lastSeenAt: 1500 } } };
  const b = { serials: {}, trials: { [key]: { firstLaunchAt: 1200, lastSeenAt: 1800 } } };
  const merged = mergeStores([a, b]);
  assert.deepEqual(merged.trials[key], { firstLaunchAt: 1000, lastSeenAt: 1800 });
});

test('mergeStores: serials union by sid, earliest entry kept', () => {
  const a = putSerial(emptyLicenseStore(), 'sid-1', 'tokA', 100);
  const b = putSerial(putSerial(emptyLicenseStore(), 'sid-1', 'tokA', 50), 'sid-2', 'tokB', 200);
  const merged = mergeStores([a, b]);
  assert.deepEqual(Object.keys(merged.serials).sort(), ['sid-1', 'sid-2']);
  assert.equal(merged.serials['sid-1'].enteredAt, 50, 'earliest entry kept');
});

test('isEmptyLicenseStore is true only for a store with no serials and no trials', () => {
  assert.equal(isEmptyLicenseStore(emptyLicenseStore()), true);
  assert.equal(isEmptyLicenseStore(sampleStore()), false);
});

/**
 * A two-copy source list backed by temp files, both hmac-signed (the shadow is
 * always hmac in production).
 */
function tempSources(): {
  sources: StoreSource[];
  primary: string;
  shadow: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'license-sources-'));
  const primary = join(dir, 'primary', 'licenses.json');
  const shadow = join(dir, 'shadow', '.license-shadow.json');
  const codec: StoreCodec = makeStoreCodec({ secret: SECRET });
  return {
    sources: [
      { path: primary, codec },
      { path: shadow, codec },
    ],
    primary,
    shadow,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('save writes every copy and load merges them; a clean load has no tamper flags', () => {
  const t = tempSources();
  try {
    const store = sampleStore();
    assert.equal(saveLicenseStore(t.sources, store), true);
    const loaded = loadLicenseStore(t.sources);
    assert.deepEqual(loaded.store, store);
    assert.equal(loaded.tampered, false);
    assert.equal(loaded.unreadable, false);
    assert.equal(loaded.needsReseed, false);
  } finally {
    t.cleanup();
  }
});

test('deleting ONE copy does not lose the trial: the other survives, load flags needsReseed', () => {
  const t = tempSources();
  try {
    const store = sampleStore();
    saveLicenseStore(t.sources, store);
    rmSync(t.primary); // attacker deletes the obvious data-dir copy
    const loaded = loadLicenseStore(t.sources);
    assert.deepEqual(loaded.store, store, 'the shadow still carries the original trial');
    assert.equal(loaded.tampered, false, 'a missing copy is not tampering');
    assert.equal(loaded.needsReseed, true, 'a missing copy should be re-seeded on the next save');
  } finally {
    t.cleanup();
  }
});

test('a copy that EXISTS but cannot be read (a folder in its place) is tampered, never missing', () => {
  const t = tempSources();
  try {
    // Both copies replaced by folders: tampered, never read as a fresh machine
    // (which would grant new trials).
    mkdirSync(t.primary, { recursive: true });
    mkdirSync(t.shadow, { recursive: true });
    const loaded = loadLicenseStore(t.sources);
    assert.deepEqual(loaded.copies, ['tampered', 'tampered']);
    assert.equal(loaded.tampered, true, 'the gate then refuses any brand-new trial');
    assert.equal(
      saveLicenseStore(t.sources, sampleStore()),
      false,
      'and the save reports the failure',
    );
  } finally {
    t.cleanup();
  }
});

test('a tampered copy is flagged and dropped; a good copy still provides the store', () => {
  const t = tempSources();
  try {
    const store = sampleStore();
    saveLicenseStore(t.sources, store);
    // bad mac
    writeFileSync(t.primary, '{"v":1,"alg":"hmac","data":"{}","mac":"deadbeef"}', 'utf8');
    const loaded = loadLicenseStore(t.sources);
    assert.equal(loaded.tampered, true);
    assert.deepEqual(loaded.store, store, 'the untampered shadow still yields the real trial');
  } finally {
    t.cleanup();
  }
});

/**
 * The production layout: an ENCRYPTED primary (safeStorage) + an hmac shadow.
 * `decryptable` = whether THIS core's safeStorage key can open the primary -
 * false for another Kit major's core, whose key lives in its own Electron
 * profile.
 */
function productionSources(dir: string, decryptable: boolean): StoreSource[] {
  return [
    {
      path: join(dir, 'primary', 'licenses.json'),
      codec: makeStoreCodec({
        secret: SECRET,
        encrypt: b64Encrypt,
        decrypt: decryptable ? b64Decrypt : () => null,
      }),
    },
    {
      path: join(dir, 'shadow', '.license-shadow.json'),
      codec: makeStoreCodec({ secret: SECRET }),
    },
  ];
}

test('a NEW major: another major encrypted the primary, the shadow reads -> not unreadable (a new trial may start)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'license-sources-'));
  try {
    const store = sampleStore();
    saveLicenseStore(productionSources(dir, true), store); // written by the major-3 core
    const loaded = loadLicenseStore(productionSources(dir, false)); // read by the major-4 core
    assert.equal(loaded.unreadable, false, 'the shadow carries the whole store: nothing is lost');
    assert.equal(loaded.tampered, false);
    assert.deepEqual(loaded.copies, ['unavailable', 'ok'], 'primary: other key; shadow: readable');
    assert.deepEqual(loaded.store, store);
    assert.equal(
      loaded.needsReseed,
      true,
      'the primary is re-encrypted with this major key on save',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an undecryptable primary with NO readable shadow is still unreadable (no fresh trial handed out)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'license-sources-'));
  try {
    const sources = productionSources(dir, true);
    saveLicenseStore(sources, sampleStore());
    rmSync(sources[1].path); // the shadow deleted
    const loaded = loadLicenseStore(productionSources(dir, false));
    assert.equal(loaded.unreadable, true);
    assert.deepEqual(loaded.copies, ['unavailable', 'missing']);
    assert.equal(isEmptyLicenseStore(loaded.store), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('load of a fresh machine (no copies) is empty and not tampered (a real first launch)', () => {
  const t = tempSources();
  try {
    const loaded = loadLicenseStore(t.sources);
    assert.equal(isEmptyLicenseStore(loaded.store), true);
    assert.equal(loaded.tampered, false);
    assert.equal(loaded.needsReseed, true, 'nothing on disk yet -> seed on first save');
  } finally {
    t.cleanup();
  }
});

//==========================================
// Sealed lineages: a personal app's lineage pointer kept in both store copies.
//==========================================
test('putLineage records a pointer once; a sealed store round-trips it and drops a malformed one', () => {
  const s1 = putLineage(emptyLicenseStore(), 'local-x', { slug: 'audio-player', major: 1 });
  assert.deepEqual(s1.lineages, { 'local-x': { slug: 'audio-player', major: 1 } });
  assert.equal(putLineage(s1, 'local-x', { slug: 'audio-player', major: 1 }), s1, 'unchanged');
  assert.equal(isEmptyLicenseStore(s1), false, 'a store with only a lineage is not empty');

  const codec = makeStoreCodec({ secret: SECRET });
  const opened = codec.open(codec.seal(s1));
  assert.equal(opened.status, 'ok');
  assert.deepEqual(opened.status === 'ok' && opened.store.lineages, s1.lineages);

  const bad = codec.open(
    codec.seal({
      serials: {},
      trials: {},
      lineages: { 'local-y': { slug: '../evil', major: 1 } },
    } as never),
  );
  assert.deepEqual(bad.status === 'ok' && bad.store.lineages, {});
});

test('mergeStores keeps a lineage present in only one copy (a copy losing it cannot free the app)', () => {
  const withIt = putLineage(emptyLicenseStore(), 'local-x', { slug: 'audio-player', major: 1 });
  const merged = mergeStores([emptyLicenseStore(), withIt]);
  assert.deepEqual(merged.lineages, { 'local-x': { slug: 'audio-player', major: 1 } });
});
