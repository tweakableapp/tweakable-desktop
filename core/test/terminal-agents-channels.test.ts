// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agents' IPC channels are registered in a loop over
// TERMINAL_AGENTS (main.ts: `shell:${a.id}-<suffix>`), and the shell preload
// builds each agent's bridge with agentCliIpc (`shell:${agent}-<suffix>`). A
// source check keeps the two in step: every registered suffix is one
// agentCliIpc uses, and every agent id gets its bridge from it.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const core = path.join(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(core, rel), 'utf8');

test('every terminal agent channel registered in a loop is one the preload uses', () => {
  const idType = /export type TerminalAgentId = ([^;]+);/.exec(read('src/terminal-agents.ts'));
  assert.ok(idType, 'TerminalAgentId not found');
  const ids = [...idType[1].matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['claude-code', 'codex', 'grok-build', 'antigravity', 'vibe']);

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
  const preloadSuffixes = [...preload.matchAll(/`shell:\$\{agent\}-([a-z-]+)`/g)].map((m) => m[1]);
  for (const suffix of suffixes) {
    assert.ok(preloadSuffixes.includes(suffix), `agentCliIpc does not use shell:<agent>-${suffix}`);
  }
  for (const id of ids) {
    assert.ok(
      preload.includes(`agentCliIpc('${id}')`),
      `the preload does not call agentCliIpc('${id}')`,
    );
  }
});
