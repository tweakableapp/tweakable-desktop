// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// secret-vault.ts - the core-owned secret vault: small secret strings (the
// assistant's provider API keys + subscription OAuth tokens) ENCRYPTED at rest
// with the OS keychain, in core.db's `core_secrets` table, outside every app
// folder - the agent can never reach it.
//
// The encryption is delegated to an injected `VaultEncryptor`, so this module
// stays Electron-free and unit-tests without a running core. Production injects
// an Electron `safeStorage` encryptor at launch (assistant.initAiSecrets);
// where the OS offers no encryption backend, a value is stored unencrypted
// (marked 'plain') so saving a key never fails.
//==============================================================================

import type { ContextServer } from './context-server';
import { execute, getRow } from './db-utils';

/**
 * How a secret's bytes were sealed. Recorded per row so getSecret knows whether
 * to decrypt.
 */
const ENC_SAFE = 'safeStorage';
const ENC_PLAIN = 'plain';

/**
 * The encryption backend. Production = Electron `safeStorage` (Keychain / DPAPI
 * / libsecret); tests inject a fake. `available()` gates whether encryption can
 * be used right now (a locked or absent keychain returns false, and the vault
 * then falls back to 'plain').
 */
export interface VaultEncryptor {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(blob: Buffer): string;
}

let encryptor: VaultEncryptor | null = null;
let warnedPlain = false;

/**
 * Install the encryption backend (once, at launch). Passing null clears it (the
 * vault then stores 'plain' - used only if the OS has no keychain).
 */
export function initVault(e: VaultEncryptor | null): void {
  encryptor = e;
}

/**
 * The encryptor to use right now, or null if none is installed / it reports
 * itself unavailable.
 * Defensive: an encryptor whose available() throws is treated as unavailable
 * rather than crashing.
 */
function usableEncryptor(): VaultEncryptor | null {
  if (!encryptor) return null;
  try {
    return encryptor.available() ? encryptor : null;
  } catch {
    return null;
  }
}

/**
 * Whether stored secrets are actually being encrypted (the OS keychain is
 * usable). Surfaced so the settings UI can warn when secrets are only stored
 * 'plain'.
 */
export function isVaultEncrypted(): boolean {
  return usableEncryptor() !== null;
}

/**
 * SQLite BLOB reads come back as a Buffer (better-sqlite3) or a Uint8Array (the
 * node:sqlite test shim); normalize to a Buffer so decryptString (which
 * requires a Buffer) works under both.
 */
function toBuffer(value: unknown): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
}

/**
 * Store (or replace) a secret. An empty value clears it ("save empty =
 * remove"). Encrypts with the OS keychain when available; otherwise stores the
 * raw bytes marked 'plain' and warns once. A DB error propagates (the caller
 * decides how loud).
 */
export function setSecret(context: ContextServer, name: string, value: string): void {
  const v = String(value ?? '');
  if (v === '') {
    deleteSecret(context, name);
    return;
  }
  const e = usableEncryptor();
  let blob: Buffer;
  let enc: string;
  if (e) {
    blob = e.encrypt(v);
    enc = ENC_SAFE;
  } else {
    if (!warnedPlain) {
      console.warn(
        '[core] secret vault: no OS encryption backend available; storing secrets unencrypted at rest',
      );
      warnedPlain = true;
    }
    blob = Buffer.from(v, 'utf8');
    enc = ENC_PLAIN;
  }
  execute(
    context,
    `INSERT INTO core_secrets (name, value, enc) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, enc = excluded.enc`,
    [name, blob, enc],
  );
}

/**
 * A secret's plaintext, or null if it is absent, cannot be decrypted (sealed
 * with a keychain that is now unavailable) or the DB is not open. Never throws.
 */
export function getSecret(context: ContextServer, name: string): string | null {
  try {
    const row = getRow<{ value: unknown; enc: string }>(
      context,
      'SELECT value, enc FROM core_secrets WHERE name = ?',
      [name],
    );
    if (!row) return null;
    if (row.enc === ENC_SAFE) {
      const e = usableEncryptor();
      return e ? e.decrypt(toBuffer(row.value)) : null;
    }
    return toBuffer(row.value).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Whether a secret is stored (without decrypting it). Never throws.
 */
export function hasSecret(context: ContextServer, name: string): boolean {
  try {
    return getRow(context, 'SELECT 1 FROM core_secrets WHERE name = ?', [name]) !== null;
  } catch {
    return false;
  }
}

/**
 * Remove a secret (a no-op if absent or the DB is not open).
 */
export function deleteSecret(context: ContextServer, name: string): void {
  try {
    execute(context, 'DELETE FROM core_secrets WHERE name = ?', [name]);
  } catch {
    // no DB yet: nothing stored
  }
}
