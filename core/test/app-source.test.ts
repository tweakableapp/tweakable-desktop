// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// tools/kit-packaging/app-source.mjs unit tests: the ONE list of what an app
// folder holds that is not app source, shared by the three Kit builders and
// build-app.mjs. A dev-launched app folder holds the developer's own state (the
// database, window geometry, app-prefs.json, the linked-folder data dump,
// .env): none of it may ship.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyAppSource, isSkippedAppEntry } from '../tools/kit-packaging/app-source.mjs';

function write(root: string, rel: string, body = 'x'): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function listFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(root, r));
    else out.push(r);
  }
  return out.sort();
}

test("a release copy leaves out the developer's local state, generated output and secrets", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twkb-app-source-'));
  try {
    const src = path.join(tmp, 'app');
    for (const rel of [
      // kept: the source
      'package.json',
      'tweakable.json',
      'src/routes/+page.svelte',
      'src/lib/settings/app-prefs.json', // an app file of that name below the top is source
      'src/lib/tweakable-data/readme.md',
      '.env.example',
      '.claude/settings.json', // the shared Claude Code project settings are source
      'src/.claude/settings.local.json', // only the app's top holds the person's own one
      'src/lib/.github/notes.md', // only the app's top holds the repo's GitHub settings
      // left out: local state at the top
      'app-prefs.json',
      'window-state.json',
      'tweakable-data/meta.json',
      // matched without case (one folder on a case-insensitive file system)
      'Tweakable-Data/other.json',
      '.claude/settings.local.json', // a person's own Claude Code grants ("always allow")
      // the app repo's GitHub settings (issue forms, PR template, workflows)
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/pull_request_template.md',
      // left out anywhere: the database, generated output, VCS, clutter,
      // secrets
      'data.db',
      'data.db-wal',
      'node_modules/x/index.js',
      'build/index.js',
      '.svelte-kit/x',
      '.react-router/types/x.ts',
      'test-results/.last-run.json',
      'playwright-report/index.html',
      '.git/HEAD',
      'src/.DS_Store',
      '.env',
      '.env.local',
      'src/lib/node_modules/y.js',
    ])
      write(src, rel);
    const dst = path.join(tmp, 'out');
    copyAppSource(src, dst);
    assert.deepEqual(listFiles(dst), [
      '.claude/settings.json',
      '.env.example',
      'package.json',
      'src/.claude/settings.local.json',
      'src/lib/.github/notes.md',
      'src/lib/settings/app-prefs.json',
      'src/lib/tweakable-data/readme.md',
      'src/routes/+page.svelte',
      'tweakable.json',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the top-only names are kept below the top; the anywhere names are not', () => {
  assert.equal(isSkippedAppEntry('app-prefs.json', ''), true);
  assert.equal(isSkippedAppEntry('app-prefs.json', 'src'), false);
  assert.equal(isSkippedAppEntry('window-state.json', ''), true);
  assert.equal(isSkippedAppEntry('data.db', 'src/lib'), true);
  assert.equal(isSkippedAppEntry('.env.production', 'src'), true);
  assert.equal(isSkippedAppEntry('.env.sample', ''), false);
  assert.equal(isSkippedAppEntry('.github', ''), true);
  assert.equal(isSkippedAppEntry('.GitHub', ''), true);
  assert.equal(isSkippedAppEntry('.github', 'src'), false);
});

test("Claude Code's local settings are left out at the app's top only, its shared ones are kept", () => {
  assert.equal(isSkippedAppEntry('settings.local.json', '.claude'), true);
  // one file on a case-insensitive disk
  assert.equal(isSkippedAppEntry('Settings.Local.json', '.Claude'), true);
  assert.equal(isSkippedAppEntry('settings.json', '.claude'), false);
  assert.equal(isSkippedAppEntry('.claude', ''), false);
  assert.equal(isSkippedAppEntry('settings.local.json', ''), false);
  assert.equal(isSkippedAppEntry('settings.local.json', 'src/.claude'), false);
});

test('every Kit builder and the App builder copy through app-source.mjs (no private skip list)', () => {
  const dir = path.join(import.meta.dirname, '..', 'tools', 'kit-packaging');
  for (const f of [
    'build-linux-kit.mjs',
    'build-mac-kit.mjs',
    'build-windows-kit.mjs',
    'build-app.mjs',
  ]) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.match(s, /import \{ copyAppSource \} from '\.\/app-source\.mjs';/, f);
    assert.doesNotMatch(s, /function copyAppSource|function copyDirRec/, f);
  }
});
