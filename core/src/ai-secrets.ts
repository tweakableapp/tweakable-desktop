// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai-secrets.ts - the assistant's secrets in the core secret vault
// (secret-vault.ts): the naming scheme (one secret per provider API key) over
// the generic vault.
//
// Electron-free so it unit-tests without a running core; the vault's encryptor
// is injected at launch (assistant.initAiSecrets).
//==============================================================================

import type { ContextServer } from './context-server';
import { getSecret, setSecret, hasSecret } from './secret-vault';

/**
 * The vault name for a provider's API key (every provider, anthropic included).
 */
export function aiKeyName(provider: string): string {
  return `aiKey:${String(provider || '').trim()}`;
}

/**
 * Read / write / presence for a provider's API key. An empty write clears the
 * key.
 */
export function readAiKey(context: ContextServer, provider: string): string {
  return getSecret(context, aiKeyName(provider)) ?? '';
}

export function writeAiKey(context: ContextServer, provider: string, key: string): void {
  setSecret(context, aiKeyName(provider), String(key ?? ''));
}

export function hasAiKey(context: ContextServer, provider: string): boolean {
  return hasSecret(context, aiKeyName(provider));
}
