// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The ambient-secret scrub (env-scrub.ts). The app BUILD (app-build.ts) and the
// app RUNTIME (app-process.ts) are UNCONFINED and run agent-authored code
// (build hooks; in `hot` mode the whole app is unreviewed), so they must not
// inherit the core's launch-env secrets. scrubSecretEnv drops secret-looking
// vars while preserving the desktop/system environment a GUI app needs - these
// lock in both halves of that contract (right things dropped, right things
// kept), since over-scrubbing would silently break rendering on a real machine.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSecretEnvName, scrubSecretEnv } from '../src/env-scrub.ts';

test('drops the realistic ambient secrets', () => {
  const secrets = [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'NPM_TOKEN',
    'HF_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'DATABASE_PASSWORD',
    'MY_APP_SECRET',
    'CLIENT_SECRET',
    'SOME_PASSPHRASE',
    'STRIPE_SECRET_KEY',
    'signing_key', // lowercase must match too
    'TWEAKABLE_SERIAL', // a license serial must never reach an app
  ];
  for (const k of secrets)
    assert.equal(isSecretEnvName(k), true, `${k} should be treated as secret`);
});

test('KEEPS the desktop / session vars a GUI app needs (never over-scrubs)', () => {
  // These carry AUTH / SESSION / KEY(RING) substrings but are NOT secrets -
  // stripping them would break X11/Wayland rendering, the session bus,
  // ssh-agent, or the working dir.
  const keep = [
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY', // contains AUTH
    'XDG_SESSION_TYPE', // contains SESSION
    'XDG_SESSION_ID',
    'SESSION_MANAGER', // contains SESSION
    'DBUS_SESSION_BUS_ADDRESS',
    'SSH_AUTH_SOCK', // contains AUTH
    'GNOME_KEYRING_CONTROL', // contains KEY
    'GDK_BACKEND',
    'HOME',
    'PATH',
    'PWD', // must NOT match PASSWD
    'LANG',
    'TERM',
    'SystemRoot',
    'COMSPEC',
    'LOCALAPPDATA',
  ];
  for (const k of keep) assert.equal(isSecretEnvName(k), false, `${k} must be preserved`);
});

test('scrubSecretEnv returns a clean copy: secrets gone, everything else intact', () => {
  const input: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    DISPLAY: ':0',
    XAUTHORITY: '/home/u/.Xauthority',
    ANTHROPIC_API_KEY: 'sk-secret',
    AWS_SESSION_TOKEN: 'tok',
    MISSING: undefined, // undefined values are dropped
  };
  const out = scrubSecretEnv(input);
  assert.deepEqual(out, { PATH: '/usr/bin', DISPLAY: ':0', XAUTHORITY: '/home/u/.Xauthority' });
  // Does not mutate the input.
  assert.equal(input.ANTHROPIC_API_KEY, 'sk-secret');
});

// =============================================================================
// EDGE CASES: what would fail at the ambient-secret scrub's boundaries.

test('drops more real-world secret names (broader provider + key coverage)', () => {
  for (const k of [
    'PRIVATE_KEY',
    'SSH_PRIVATE_KEY',
    'ENCRYPTION_KEY',
    'STRIPE_SECRET_KEY',
    'SESSION_TOKEN', // *_TOKEN: SESSION_TOKEN is a secret; note SESSION alone is kept (below)
    'VAULT_TOKEN',
    'CF_API_TOKEN',
    'SLACK_APP_TOKEN',
    'AZURE_CLIENT_SECRET',
    'DOCKER_PASSWORD',
    'DB_PASSPHRASE',
    'API_CREDENTIAL',
    'MYAPIKEY', // APIKEY substring (no underscore)
  ]) {
    assert.equal(isSecretEnvName(k), true, `${k} should be treated as secret`);
  }
});

test('scrub keeps EMPTY-string values (only undefined is dropped) and scrubs lowercase keys', () => {
  const out = scrubSecretEnv({
    EMPTY: '', // present but empty -> kept (it is defined)
    api_key: 'x', // lowercase secret -> dropped
    PATH: '/bin',
    GONE: undefined, // dropped
  });
  assert.deepEqual(out, { EMPTY: '', PATH: '/bin' });
});

test('the KEY suffix rule is anchored: it never scrubs a KEY/KEYRING word in the MIDDLE', () => {
  // Only a trailing *_KEY (or the explicit substrings) counts. A desktop var
  // that merely CONTAINS "KEY" in the middle (KEYRING/KEYBOARD/KEYMAP) must
  // survive - over-scrubbing these would break the GUI session, which is the
  // whole risk this deny-list is tuned against.
  for (const keep of [
    'GPG_KEY_ID',
    'KEYBOARD_LAYOUT',
    'GNOME_KEYRING_CONTROL',
    'XKB_DEFAULT_LAYOUT',
  ]) {
    assert.equal(isSecretEnvName(keep), false, `${keep} must be preserved`);
  }
  // But a true trailing _KEY is caught.
  assert.equal(isSecretEnvName('GPG_KEY'), true);
});
