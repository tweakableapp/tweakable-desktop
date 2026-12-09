// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agents' IPC channels are registered in a loop over
// TERMINAL_AGENTS (main.ts: `shell:${a.id}-<suffix>`), while the shell preload
// names each one literally. A source check keeps the two in step: every agent
// id x every registered suffix is a channel the preload uses.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const core = path.join(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(core, rel), 'utf8');

test('every terminal agent channel registered in a loop is the one the preload uses', () => {
  const idType = /export type TerminalAgentId = ([^;]+);/.exec(read('src/terminal-agents.ts'));
  assert.ok(idType, 'TerminalAgentId not found');
  const ids = [...idType[1].matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['claude-code', 'codex', 'grok-build', 'antigravity']);

  const main = read('src/main.ts');
  const suffixes = [...main.matchAll(/`shell:\$\{a\.id\}-([a-z-]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(suffixes)].sort(), [
    'check-update',
    'install',
    'install-output',
    'rollback',
    'status',
  ]);

  const preload = read('src/shell-preload.ts');
  for (const id of ids) {
    for (const suffix of suffixes) {
      assert.ok(
        preload.includes(`'shell:${id}-${suffix}'`),
        `the preload does not use shell:${id}-${suffix}`,
      );
    }
  }
});
