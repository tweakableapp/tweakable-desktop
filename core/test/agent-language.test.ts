// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: every agent (the built-in Assistant, the Claude Code + Codex
// terminals) is told to write to the user in the language of their latest
// message, progress notes included - without it, a French request got English
// notes mid-turn and a French closing summary (ARM64 Windows VM, 2026-11-26).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const ASSETS = path.resolve(import.meta.dirname, '..', 'assets');

/**
 * The language rule, line breaks folded to spaces.
 */
const RULE =
  /\*\*Language\.\*\* Write to the user in the language of their latest message - every word you address to them, from the first progress note to the closing summary, including the short description of each command you run - /;

// built-in-agents.md = the built-in Assistant; agent-cli-instructions.md = the
// Claude Code (every OS: Windows only appends its PowerShell part) + Codex
// terminals (assistant.ts readClaudeCodeInstructions / readCodexInstructions).
for (const file of ['built-in-agents.md', 'agent-cli-instructions.md']) {
  test(`${file} carries the language rule`, () => {
    const text = fs.readFileSync(path.join(ASSETS, file), 'utf8');
    assert.match(text.replace(/\s*\n\s*/g, ' '), RULE);
  });
}
