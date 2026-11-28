// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests (source guard): the OS badge (the macOS Dock, the Windows taskbar
// button) shows the number of changes to apply only once they are READY - not
// while a turn runs (the count grew mid-turn on the ARM64 Windows VM) nor
// during an apply.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const MAIN = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');

/**
 * The body of `function <name>(...)` in main.ts, up to its closing brace at
 * column 0.
 */
function body(name: string): string {
  const m = new RegExp(`\\nfunction ${name}\\([^)]*\\)[^{]*\\{\\n([\\s\\S]*?)\\n\\}\\n`).exec(MAIN);
  assert.ok(m, `no function ${name} in main.ts`);
  return m[1];
}

test('the badge is set in one place only: updateBadge', () => {
  assert.equal(MAIN.split('app.setBadgeCount(').length - 1, 1);
  assert.match(body('updateBadge'), /app\.setBadgeCount\(count\)/);
});

test('updateBadge shows the count only with changes pending, no turn running, no apply under way', () => {
  const b = body('updateBadge');
  for (const term of [
    /session\.pendingApply/,
    /!session\.applying/,
    /session\.activeRuns\.size === 0/,
    /!session\.terminalBusy/,
    /ready \? pendingCount : 0/,
  ]) {
    assert.match(b, term);
  }
});

test('the badge follows both the pending set and the busy state', () => {
  assert.match(body('notifyApplyState'), /\n {2}updateBadge\(\);/);
  assert.match(body('notifyAppBusy'), /\n {2}updateBadge\(\);/);
});
