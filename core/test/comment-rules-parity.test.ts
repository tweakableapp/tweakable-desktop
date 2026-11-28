// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test: the core's comment lint rules (eslint.comment-rules.mjs) are the
// starter app's copy, byte for byte. Each is a self-contained package (neither
// can import the other's files), so the rules are a copy; a change made in one
// fails this test until it is copied to the other. The other copies (the React
// starter, the apps) live in their own repos and are checked there.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const KIT_ROOT = path.join(import.meta.dirname, '..', '..');
const COMMENT_RULES = 'eslint.comment-rules.mjs';

test(`the core's ${COMMENT_RULES} is the starter's one`, () => {
  const core = fs.readFileSync(path.join(KIT_ROOT, 'core', COMMENT_RULES), 'utf8');
  const starter = fs.readFileSync(path.join(KIT_ROOT, 'starter-app', COMMENT_RULES), 'utf8');
  assert.ok(
    core === starter,
    `core/${COMMENT_RULES} and the starter's copy differ - copy the change`,
  );
});
