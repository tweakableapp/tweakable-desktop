// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The helpers the packaging tools share: tools/kit-packaging/cli-args.mjs (the
// default starter app) and tools/kit-packaging/dev-keys.mjs (where the dev
// signing keys are looked for).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultStarterApp } from '../tools/kit-packaging/cli-args.mjs';
import {
  DEV_KIT_SIGNING_KEY,
  DEV_SERIAL_SIGNING_KEY,
  devKeyCandidates,
  findDevKey,
} from '../tools/kit-packaging/dev-keys.mjs';

/**
 * A throwaway `<kit>/core` tree (the layout the helpers
 * walk up from).
 */
function fakeRepo(t: { after: (fn: () => void) => void }) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-tool-helpers-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const core = path.join(repo, 'core');
  fs.mkdirSync(core, { recursive: true });
  return { repo, core };
}

function withEnv(name: string, value: string | undefined, fn: () => void): void {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    fn();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
}

test('the default starter app: starter-app/, only when it carries a tweakable.json', (t) => {
  const { core } = fakeRepo(t);
  const electron = path.dirname(core);
  assert.equal(defaultStarterApp(core, { orNull: true }), null, 'none yet');
  assert.equal(
    defaultStarterApp(core),
    path.join(electron, 'starter-app'),
    'the starter-app/ path to name',
  );
  fs.mkdirSync(path.join(electron, 'starter-app'));
  assert.equal(
    defaultStarterApp(core, { orNull: true }),
    null,
    'a folder without a manifest is not an app',
  );
  fs.writeFileSync(path.join(electron, 'starter-app', 'tweakable.json'), '{}');
  assert.equal(defaultStarterApp(core, { orNull: true }), path.join(electron, 'starter-app'));
});

test("the dev keys: the core's .dev-keys", (t) => {
  const { core } = fakeRepo(t);
  withEnv(DEV_KIT_SIGNING_KEY.env, undefined, () => {
    const inCore = path.join(core, '.dev-keys', 'kit-signing.json');
    assert.deepEqual(devKeyCandidates(core, DEV_KIT_SIGNING_KEY), [inCore]);
    assert.equal(findDevKey(core, DEV_KIT_SIGNING_KEY).file, null);
    fs.mkdirSync(path.dirname(inCore), { recursive: true });
    fs.writeFileSync(inCore, '{}');
    assert.equal(findDevKey(core, DEV_KIT_SIGNING_KEY).file, inCore);
  });
});

test('an explicit dev key path (--key, else the environment variable) is the only place tried', (t) => {
  const { core } = fakeRepo(t);
  const inCore = path.join(core, '.dev-keys', 'serial-signing.json');
  fs.mkdirSync(path.dirname(inCore), { recursive: true });
  fs.writeFileSync(inCore, '{}');
  const missing = path.join(core, 'nowhere.json');
  withEnv(DEV_SERIAL_SIGNING_KEY.env, missing, () => {
    const found = findDevKey(core, DEV_SERIAL_SIGNING_KEY);
    assert.deepEqual(found, { file: null, tried: [missing] }, 'a mistyped path never falls back');
    const explicit = path.join(core, 'mine.json');
    fs.writeFileSync(explicit, '{}');
    assert.equal(findDevKey(core, DEV_SERIAL_SIGNING_KEY, explicit).file, explicit, '--key wins');
  });
  withEnv(DEV_SERIAL_SIGNING_KEY.env, undefined, () => {
    assert.equal(findDevKey(core, DEV_SERIAL_SIGNING_KEY).file, inCore);
  });
});
