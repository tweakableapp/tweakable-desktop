// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai-secrets.ts unit tests: the AI-key naming + typed helpers. Electron-free
// (the vault's encryptor is injected as a fake), run over the shimmed core.db
// (freshCoreDb).
//==============================================================================

import assert from 'node:assert/strict';
import { freshCoreDb, test } from './core-db-fixture.ts';
import { initVault } from '../src/secret-vault.ts';
import { aiKeyName, readAiKey, writeAiKey, hasAiKey } from '../src/ai-secrets.ts';
import { ContextServer } from '../src/context-server.ts';

const context = ContextServer.createBasic();

function fakeEncryptor() {
  return {
    available: () => true,
    encrypt: (plain: string) => Buffer.from(`SEALED:${plain}`, 'utf8'),
    decrypt: (blob: Buffer) =>
      Buffer.from(blob)
        .toString('utf8')
        .replace(/^SEALED:/, ''),
  };
}

test('aiKeyName scopes the secret per provider', () => {
  assert.equal(aiKeyName('anthropic'), 'aiKey:anthropic');
  assert.equal(aiKeyName('openrouter'), 'aiKey:openrouter');
});

test('writeAiKey / readAiKey / hasAiKey round-trip per provider', (t) => {
  freshCoreDb(t);
  initVault(fakeEncryptor());
  assert.equal(hasAiKey(context, 'openai'), false);
  assert.equal(readAiKey(context, 'openai'), '', 'a missing key reads as empty string');

  writeAiKey(context, 'openai', 'sk-openai');
  writeAiKey(context, 'anthropic', 'sk-ant');
  assert.equal(readAiKey(context, 'openai'), 'sk-openai');
  assert.equal(readAiKey(context, 'anthropic'), 'sk-ant');
  assert.equal(hasAiKey(context, 'openai'), true);
  // Providers are independent.
  assert.equal(readAiKey(context, 'xai'), '');
});
