// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The app's editable AGENTS.md read/write (app-instructions.ts). Its text is
// appended to the assistant's system prompt (readAppInstructionsForPrompt, in
// assistant.ts buildSystemPrompt), and readAppInstructions /
// writeAppInstructions back the settings "edit instructions" IPC
// (assistant-actions.ts). AGENTS.md sits in the agent-writable app folder, so
// the confined `run` tool can replace it with a SYMLINK whose target the cage
// never validates. So every access goes through the SAME canonicalizing scope
// gate as the file tools (agent-tools.ts), and a symlinked AGENTS.md that
// escapes the app folder is refused - the READ never splices an out-of-cage
// file (SSH key, core.db, another app's data) into the system prompt, and the
// WRITE never lands outside the cage.
//
// This module is Electron-free on purpose (separate from assistant.ts) so it
// unit-tests here rather than only via the Playwright end-to-end tests.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readAppInstructions,
  readAppInstructionsForPrompt,
  writeAppInstructions,
  APP_INSTRUCTIONS_FILENAME,
  MAX_IMPORT_DEPTH,
} from '../src/app-instructions.ts';
import { SYMLINK_TEST } from './helpers.ts';

function tmpApp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-instr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A secret OUTSIDE the app folder (stands in for ~/.ssh/id_rsa, core.db,
 * /etc/passwd, ...).
 */
function outsideSecret(t: { after: (fn: () => void) => void }): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-OUTSIDE-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'id_rsa');
  fs.writeFileSync(file, 'BEGIN PRIVATE KEY SECRETKEYMATERIAL END\n');
  return { dir, file };
}

test('a normal AGENTS.md is read and written in the app folder', (t) => {
  const app = tmpApp(t);
  writeAppInstructions(app, 'This app is a todo list.');
  assert.equal(
    fs.readFileSync(path.join(app, APP_INSTRUCTIONS_FILENAME), 'utf8'),
    'This app is a todo list.\n',
  );
  assert.equal(readAppInstructions(app), 'This app is a todo list.');
});

test(
  'readAppInstructions does NOT follow a symlinked AGENTS.md out of the app folder (no secret in the system prompt)',
  SYMLINK_TEST,
  (t) => {
    const app = tmpApp(t);
    const secret = outsideSecret(t);
    // The confined `run` tool planted this (Landlock grants make-symlink; the
    // target is unchecked).
    fs.symlinkSync(secret.file, path.join(app, APP_INSTRUCTIONS_FILENAME));
    const out = readAppInstructions(app);
    assert.ok(
      !out.includes('SECRETKEYMATERIAL'),
      'an out-of-cage file must never be spliced into the app instructions / system prompt',
    );
    assert.equal(out, '', 'a symlink escaping the app folder resolves to no instructions');
  },
);

test(
  'readAppInstructions also refuses a DANGLING symlinked AGENTS.md pointing outside',
  SYMLINK_TEST,
  (t) => {
    const app = tmpApp(t);
    const secret = outsideSecret(t);
    fs.symlinkSync(
      path.join(secret.dir, 'not-created-yet'),
      path.join(app, APP_INSTRUCTIONS_FILENAME),
    );
    assert.equal(readAppInstructions(app), '');
  },
);

test(
  'writeAppInstructions refuses a symlinked AGENTS.md and does not write outside the app folder',
  SYMLINK_TEST,
  (t) => {
    const app = tmpApp(t);
    const secret = outsideSecret(t);
    const seed = fs.readFileSync(secret.file, 'utf8');
    fs.symlinkSync(secret.file, path.join(app, APP_INSTRUCTIONS_FILENAME));
    assert.throws(
      () => writeAppInstructions(app, 'landing outside the cage'),
      /resolves outside the app folder/,
    );
    assert.equal(
      fs.readFileSync(secret.file, 'utf8'),
      seed,
      'the out-of-cage file was not overwritten',
    );
  },
);

test(
  'writeAppInstructions refuses a DANGLING symlinked AGENTS.md (creates nothing outside)',
  SYMLINK_TEST,
  (t) => {
    const app = tmpApp(t);
    const secret = outsideSecret(t);
    const victim = path.join(secret.dir, 'planted');
    fs.symlinkSync(victim, path.join(app, APP_INSTRUCTIONS_FILENAME));
    assert.throws(() => writeAppInstructions(app, 'x'), /resolves outside the app folder/);
    assert.ok(!fs.existsSync(victim), 'no file was created outside the cage');
  },
);

// ---- `@<path>` imports (readAppInstructionsForPrompt) ----
// The agent CLIs never expand AGENTS.md imports themselves, so the core does -
// but only for files the agent may already read: the app folder and the user's
// read-only shared folders.

function sharedFolder(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-SHARED-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('an @<path> line imports a file from a shared folder, nested imports relative to it', (t) => {
  const app = tmpApp(t);
  const shared = sharedFolder(t);
  fs.mkdirSync(path.join(shared, 'notes'));
  fs.writeFileSync(path.join(shared, 'notes', 'INDEX.md'), '# Index\nPELICAN\n@rules.md\n');
  fs.writeFileSync(path.join(shared, 'notes', 'rules.md'), 'No em dash. OTTER\n');
  fs.writeFileSync(
    path.join(app, APP_INSTRUCTIONS_FILENAME),
    `# Audio player\n\n@${shared}/notes/INDEX.md\n\nWALRUS\n`,
  );
  const r = readAppInstructionsForPrompt(app, [shared], os.homedir());
  assert.match(r.text, /^# Audio player/);
  assert.match(r.text, /PELICAN/);
  assert.match(r.text, /OTTER/, 'the nested import resolves relative to the importing file');
  assert.match(r.text, /WALRUS/);
  assert.ok(!r.text.split('\n').some((l) => l.startsWith('@')), 'no raw import line left');
  assert.match(r.text, /\[Imported from `[^`]*INDEX\.md`/);
  assert.equal(r.imports.length, 1, 'only the top-level import is listed');
  assert.match(r.imports[0], /PELICAN[\s\S]*OTTER/);
  // The settings editor keeps the raw file. (The temp path is escaped: on
  // Windows its `\` would otherwise read as regex escapes.)
  const sharedRe = shared.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(readAppInstructions(app), new RegExp(`^@${sharedRe}/notes/INDEX\\.md$`, 'm'));
});

test('an @<path> line imports from the app folder (relative) and ~/ resolves to the home dir', (t) => {
  const app = tmpApp(t);
  const home = sharedFolder(t);
  fs.mkdirSync(path.join(app, 'docs'));
  fs.writeFileSync(path.join(app, 'docs', 'style.md'), 'HERON\n');
  fs.writeFileSync(path.join(home, 'notes.md'), 'GULL\n');
  fs.writeFileSync(path.join(app, APP_INSTRUCTIONS_FILENAME), '@docs/style.md\n@~/notes.md\n');
  const r = readAppInstructionsForPrompt(app, [home], home);
  assert.match(r.text, /HERON/);
  assert.match(r.text, /GULL/);
});

test('an import outside the app + shared folders is NOT loaded, and says why', (t) => {
  const app = tmpApp(t);
  const secret = outsideSecret(t);
  fs.writeFileSync(
    path.join(app, APP_INSTRUCTIONS_FILENAME),
    `@${secret.file}\n@../../etc/passwd\n@missing.md\n`,
  );
  const r = readAppInstructionsForPrompt(app, [], os.homedir());
  assert.doesNotMatch(r.text, /SECRETKEYMATERIAL/);
  assert.match(r.text, /\[Not loaded: `@[^`]*id_rsa` - [^\]]*outside the app folder/);
  assert.match(r.text, /\[Not loaded: `@missing\.md` - no such file\]/);
  assert.equal(r.imports.length, 3);
});

test(
  'an import through a symlink in a shared folder that points outside it is NOT loaded',
  SYMLINK_TEST,
  (t) => {
    const app = tmpApp(t);
    const shared = sharedFolder(t);
    const secret = outsideSecret(t);
    fs.symlinkSync(secret.file, path.join(shared, 'link.md'));
    fs.writeFileSync(path.join(app, APP_INSTRUCTIONS_FILENAME), `@${shared}/link.md\n`);
    const r = readAppInstructionsForPrompt(app, [shared], os.homedir());
    assert.doesNotMatch(r.text, /SECRETKEYMATERIAL/);
    assert.match(r.text, /\[Not loaded:/);
  },
);

test('import loops and over-deep nesting stop; fenced and inline @ lines are left alone', (t) => {
  const app = tmpApp(t);
  fs.writeFileSync(path.join(app, 'a.md'), 'A-TEXT\n@b.md\n');
  fs.writeFileSync(path.join(app, 'b.md'), 'B-TEXT\n@a.md\n');
  for (let i = 0; i <= MAX_IMPORT_DEPTH + 1; i++)
    fs.writeFileSync(path.join(app, `d${i}.md`), `D${i}\n@d${i + 1}.md\n`);
  fs.writeFileSync(
    path.join(app, APP_INSTRUCTIONS_FILENAME),
    '@a.md\n@d0.md\n```\n@a.md\n```\nsee @a.md here\n@svelte/kit\n',
  );
  const r = readAppInstructionsForPrompt(app, [], os.homedir());
  assert.match(
    r.text,
    /A-TEXT[\s\S]*B-TEXT[\s\S]*\[Not loaded: `@a\.md` - it imports itself \(a loop\)\]/,
  );
  assert.match(r.text, new RegExp(`D${MAX_IMPORT_DEPTH - 1}\\b`));
  assert.match(r.text, /imports nest deeper than/);
  assert.match(r.text, /```\n@a\.md\n```/, 'a fenced line stays as written');
  assert.match(r.text, /see @a\.md here/, 'an inline mention stays as written');
  assert.match(r.text, /\[Not loaded: `@svelte\/kit` - no such file\]/);
});

test('readAppInstructionsForPrompt: no AGENTS.md -> empty', (t) => {
  const app = tmpApp(t);
  assert.deepEqual(readAppInstructionsForPrompt(app, [], os.homedir()), { text: '', imports: [] });
});

test('a shared folder that no longer exists does not break the prompt', (t) => {
  const app = tmpApp(t);
  fs.writeFileSync(path.join(app, APP_INSTRUCTIONS_FILENAME), 'KEEP\n@/nowhere/gone/INDEX.md\n');
  const r = readAppInstructionsForPrompt(app, ['/nowhere/gone'], os.homedir());
  assert.match(r.text, /^KEEP\n\[Not loaded: `@\/nowhere\/gone\/INDEX\.md` - no such file\]$/);
});
