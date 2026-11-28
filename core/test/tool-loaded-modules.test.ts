// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The builder tools import a few core modules straight into node (no bundler,
// no test resolver): tools/mint-dev-serial.mjs src/serial-token.ts +
// src/signing-manifest.ts, tools/kit-packaging/app-source.mjs
// src/app-source-skip.ts. An extensionless relative import in one breaks the
// tool - for the first two, with it devProSerial(), so every Pro e2e spec
// silently skips; for the last, every Kit and App build. Each must load in a
// plain node process.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const core = path.join(import.meta.dirname, '..');

for (const rel of ['src/serial-token.ts', 'src/signing-manifest.ts', 'src/app-source-skip.ts']) {
  test(`${rel} loads in plain node (as the builder tools load it)`, () => {
    const url = pathToFileURL(path.join(core, rel)).href;
    const r = spawnSync(
      process.execPath,
      [
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(url)});`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stderr);
  });
}
