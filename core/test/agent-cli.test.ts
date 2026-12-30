// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-cli.ts - the parts the agent CLIs' installs share: the move of a
// finished install into place (another core may have put the same version
// there first), the default signature check per build, the reading of a
// certificate's subject, the shape every sign-in page must have.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  commitStagedInstall,
  defaultSignerCheck,
  parseDistinguishedName,
  plainHttpsUrl,
} from '../src/agent-cli.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

/**
 * A tools folder with a finished install staged beside its place.
 */
function staged(t: { after: (fn: () => void) => void }) {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agent-cli-'));
  t.after(() => fs.rmSync(tools, { recursive: true, force: true }));
  const installDir = path.join(tools, '1.0.0');
  const staging = `${installDir}.partial-1`;
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, 'agent'), 'ours');
  const find = (dir: string) => {
    const bin = path.join(dir, 'agent');
    return fs.existsSync(bin) ? bin : null;
  };
  return { installDir, staging, find };
}

test('commitStagedInstall: the staged install moved into place', (t) => {
  const { installDir, staging, find } = staged(t);
  const r = commitStagedInstall(staging, installDir, find, 'agent', en);
  assert.deepEqual(r, { ok: true, binary: path.join(installDir, 'agent') });
  assert.equal(fs.readFileSync(path.join(installDir, 'agent'), 'utf8'), 'ours');
  assert.equal(fs.existsSync(staging), false);
});

test("commitStagedInstall: another core's install already there is kept, ours dropped", (t) => {
  const { installDir, staging, find } = staged(t);
  fs.mkdirSync(installDir);
  fs.writeFileSync(path.join(installDir, 'agent'), 'theirs');
  assert.deepEqual(commitStagedInstall(staging, installDir, find, 'agent', en), {
    ok: true,
    binary: path.join(installDir, 'agent'),
  });
  assert.equal(fs.readFileSync(path.join(installDir, 'agent'), 'utf8'), 'theirs');
  assert.equal(fs.existsSync(staging), false);
});

test('commitStagedInstall: a move that fails with no install in place is an error', (t) => {
  const { installDir, staging, find } = staged(t);
  fs.rmSync(staging, { recursive: true });
  const r = commitStagedInstall(staging, installDir, find, 'agent', en);
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /could not move the install into place/);
});

test('defaultSignerCheck: the system check for a build of this system only', () => {
  const mac = async () => null;
  const win = async () => null;
  const checks = { mac, win };
  assert.equal(defaultSignerCheck('darwin', checks), process.platform === 'darwin' ? mac : null);
  assert.equal(defaultSignerCheck('win32', checks), process.platform === 'win32' ? win : null);
  assert.equal(defaultSignerCheck('linux', checks), null);
});

test('parseDistinguishedName: attributes, quoted values kept whole, repeats kept', () => {
  const dn = parseDistinguishedName('CN=X Corp., O=X Corp., L=Bastrop, S=Texas, C=US');
  assert.deepEqual(dn.get('CN'), ['X Corp.']);
  assert.deepEqual(dn.get('O'), ['X Corp.']);
  assert.deepEqual(dn.get('C'), ['US']);
  const quoted = parseDistinguishedName('CN="X Corp., O=X Corp.", O=Other');
  assert.deepEqual(quoted.get('CN'), ['X Corp., O=X Corp.']);
  assert.deepEqual(quoted.get('O'), ['Other']);
  assert.deepEqual(parseDistinguishedName('CN=a, cn=b').get('CN'), ['a', 'b']);
});

test('plainHttpsUrl: https on its default port, no credentials, a sane length', () => {
  assert.equal(
    plainHttpsUrl('https://auth.example.com/authorize?x=1')?.hostname,
    'auth.example.com',
  );
  for (const bad of [
    'http://auth.example.com/authorize',
    'https://user:pass@auth.example.com/authorize',
    'https://auth.example.com:8443/authorize',
    'javascript:alert(1)',
    'not a url',
    `https://auth.example.com/${'a'.repeat(4000)}`,
  ]) {
    assert.equal(plainHttpsUrl(bad), null, bad);
  }
});
