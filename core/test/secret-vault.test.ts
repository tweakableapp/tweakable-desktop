// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// secret-vault.ts unit tests: the generic core.db-backed encrypted secret
// store. The real encryptor is Electron safeStorage; here we inject a fake
// (initVault) so the store/roundtrip/fallback logic runs under node --test over
// the shimmed core.db (freshCoreDb) - no electron needed.
//==============================================================================

import assert from 'node:assert/strict';
import { freshCoreDb, test } from './core-db-fixture.ts';
import { getDbClient } from '../src/db.ts';
import {
  initVault,
  setSecret,
  getSecret,
  hasSecret,
  deleteSecret,
  isVaultEncrypted,
} from '../src/secret-vault.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

/**
 * A fake encryptor: XORs the bytes (reversible) so the stored ciphertext
 * genuinely does NOT contain the plaintext, yet still round-trips. `available`
 * is a knob so tests can exercise the no-keychain fallback.
 */
function fakeEncryptor(available = true) {
  const xor = (buf: Buffer) => Buffer.from(buf.map((b) => b ^ 0x5a));
  return {
    available: () => available,
    encrypt: (plain: string) => xor(Buffer.from(plain, 'utf8')),
    decrypt: (blob: Buffer) => xor(Buffer.from(blob)).toString('utf8'),
  };
}

/**
 * Read the raw stored row (bypassing decryption) to assert on the ciphertext +
 * enc marker.
 */
function rawRow(name: string): { value: Uint8Array; enc: string } | undefined {
  return getDbClient().prepare('SELECT value, enc FROM core_secrets WHERE name = ?').get(name) as
    { value: Uint8Array; enc: string } | undefined;
}

test('setSecret encrypts at rest and getSecret round-trips', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor());
  setSecret(context, 'k', 'super-secret-value');

  assert.equal(
    getSecret(context, 'k'),
    'super-secret-value',
    'round-trips to the original plaintext',
  );
  const row = rawRow('k');
  assert.equal(row?.enc, 'safeStorage', 'marked as encrypted');
  const stored = Buffer.from(row!.value).toString('utf8');
  assert.ok(!stored.includes('super-secret-value'), 'the plaintext is NOT in the stored bytes');
  assert.notEqual(
    stored,
    'super-secret-value',
    'the stored bytes are ciphertext, not the plaintext',
  );
});

test('hasSecret / deleteSecret / missing return sane values', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor());
  assert.equal(hasSecret(context, 'nope'), false);
  assert.equal(getSecret(context, 'nope'), null, 'a missing secret reads as null');

  setSecret(context, 'k', 'v');
  assert.equal(hasSecret(context, 'k'), true);
  deleteSecret(context, 'k');
  assert.equal(hasSecret(context, 'k'), false);
  assert.equal(getSecret(context, 'k'), null);
});

test('setSecret with an empty value clears the secret', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor());
  setSecret(context, 'k', 'v');
  assert.equal(hasSecret(context, 'k'), true);
  setSecret(context, 'k', '');
  assert.equal(hasSecret(context, 'k'), false, 'empty write removes it');
});

test('setSecret overwrites an existing secret', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor());
  setSecret(context, 'k', 'first');
  setSecret(context, 'k', 'second');
  assert.equal(getSecret(context, 'k'), 'second');
});

test('with no keychain, secrets fall back to plain storage but still round-trip', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor(false)); // available() -> false
  assert.equal(isVaultEncrypted(), false);
  setSecret(context, 'k', 'plain-value');

  const row = rawRow('k');
  assert.equal(row?.enc, 'plain', 'marked as unencrypted');
  assert.equal(Buffer.from(row!.value).toString('utf8'), 'plain-value', 'stored as raw utf8');
  assert.equal(getSecret(context, 'k'), 'plain-value', 'still readable');
});

test('a secret sealed by a now-unavailable keychain reads as null (never throws)', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor(true));
  setSecret(context, 'k', 'v'); // stored enc=safeStorage
  initVault(fakeEncryptor(false)); // keychain gone
  assert.equal(getSecret(context, 'k'), null, 'cannot decrypt -> null, not a crash');
  assert.equal(hasSecret(context, 'k'), true, 'the row still exists');
});

test('isVaultEncrypted reflects the encryptor availability', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor(true));
  assert.equal(isVaultEncrypted(), true);
  initVault(fakeEncryptor(false));
  assert.equal(isVaultEncrypted(), false);
  initVault(null);
  assert.equal(isVaultEncrypted(), false, 'no encryptor installed -> not encrypted');
});
