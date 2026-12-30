// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The template + clone primitives (clones.ts).
//
// The pure slug logic (slugifyDisplayName / uniquifySlug) turns a display name
// into a stable, readable, unique on-disk `<slug>` (its charset + collision
// rules); the fs helpers copy a template into a new `user-apps/<slug>/` clone
// and list the clones already there. These pin the slug rules, the
// never-clobber refusal, and that a clone is a full independent copy of the
// template.
//==============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildInitialCloneMeta,
  createCloneFromTemplate,
  listCloneSlugs,
  pickAppCopy,
  readTemplateVersion,
  slugifyDisplayName,
  uniquifySlug,
} from '../src/clones.ts';
import { isValidCloneSlug } from '../src/app-location.ts';
import { translator } from '../src/i18n.ts';

/**
 * A throwaway app-major dir with a template/ seed. Returns { base, templateDir,
 * userAppsRoot }.
 */
function fixture(
  t: { after: (fn: () => void) => void },
  version = '1.0.0',
): {
  base: string;
  templateDir: string;
  userAppsRoot: string;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-clones-'));
  const templateDir = path.join(base, 'template');
  const userAppsRoot = path.join(base, 'user-apps');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.writeFileSync(
    path.join(templateDir, 'tweakable.json'),
    JSON.stringify({ id: 'app.demo', version }),
  );
  fs.writeFileSync(path.join(templateDir, 'data.db'), 'seed-bytes');
  fs.mkdirSync(path.join(templateDir, 'src'));
  fs.writeFileSync(path.join(templateDir, 'src', 'app.js'), 'console.log(1)');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, templateDir, userAppsRoot };
}

test('slugifyDisplayName: lowercases, hyphenates whitespace/underscores, strips the rest, collapses/trims', () => {
  assert.equal(slugifyDisplayName('My Copy'), 'my-copy');
  assert.equal(slugifyDisplayName('My_Copy'), 'my-copy');
  assert.equal(slugifyDisplayName('  Weird   Name!!  '), 'weird-name');
  assert.equal(slugifyDisplayName('a---b__c'), 'a-b-c');
  // non-ascii stripped (latin already lowercased)
  assert.equal(slugifyDisplayName('Café Déjà'), 'caf-dj');
  assert.equal(slugifyDisplayName('-leading-and-trailing-'), 'leading-and-trailing');
  // Empty / all-stripped falls back to `app`.
  assert.equal(slugifyDisplayName(''), 'app');
  assert.equal(slugifyDisplayName('   '), 'app');
  assert.equal(slugifyDisplayName('!!!'), 'app');
  // Capped, and never leaves a trailing hyphen the cap exposed.
  const long = slugifyDisplayName('x'.repeat(80));
  assert.ok(long.length <= 48);
  // Every output is a valid clone slug (so it is always a safe path segment +
  // store key).
  for (const name of ['My Copy', '!!!', 'a---b', 'X'.repeat(80)]) {
    assert.ok(isValidCloneSlug(slugifyDisplayName(name)), `"${name}" -> valid slug`);
  }
});

test('uniquifySlug: returns the base when free, else the first free -N suffix', () => {
  assert.equal(uniquifySlug('main', []), 'main');
  assert.equal(uniquifySlug('main', ['other']), 'main');
  assert.equal(uniquifySlug('main', ['main']), 'main-2');
  assert.equal(uniquifySlug('main', ['main', 'main-2']), 'main-3');
  // Gaps are filled by the lowest free suffix.
  assert.equal(uniquifySlug('main', ['main', 'main-3']), 'main-2');
});

test('listCloneSlugs: dir names that hold a tweakable.json; missing root -> []', (t) => {
  const { userAppsRoot } = fixture(t);
  assert.deepEqual(listCloneSlugs(userAppsRoot), []); // not created yet
  fs.mkdirSync(path.join(userAppsRoot, 'main'), { recursive: true });
  fs.writeFileSync(path.join(userAppsRoot, 'main', 'tweakable.json'), '{}');
  fs.mkdirSync(path.join(userAppsRoot, 'not-a-clone')); // no tweakable.json -> excluded
  assert.deepEqual(listCloneSlugs(userAppsRoot), ['main']);
});

test('readTemplateVersion: reads the manifest version, null when absent/unreadable', (t) => {
  const { templateDir, base } = fixture(t, '2.3.4');
  assert.equal(readTemplateVersion(templateDir), '2.3.4');
  assert.equal(readTemplateVersion(path.join(base, 'nope')), null);
});

test('buildInitialCloneMeta: display name defaults to the slug, carries created-at + template version', (t) => {
  const { templateDir, base } = fixture(t, '3.1.0');
  const meta = buildInitialCloneMeta('my-copy', templateDir, 1234);
  assert.deepEqual(meta, {
    displayName: 'my-copy',
    createdAt: 1234,
    fromTemplateVersion: '3.1.0',
  });
  // An unreadable template (e.g. a clone whose seed is gone) yields a null
  // version, never throws.
  assert.equal(buildInitialCloneMeta('main', path.join(base, 'nope'), 5).fromTemplateVersion, null);
});

test('createCloneFromTemplate: copies the whole template into user-apps/<slug> + reports the version', (t) => {
  const { templateDir, userAppsRoot } = fixture(t, '1.2.3');
  const res = createCloneFromTemplate({ templateDir, userAppsRoot, displayName: 'My Copy' });
  assert.equal(res.slug, 'my-copy');
  assert.equal(res.cloneDir, path.join(userAppsRoot, 'my-copy'));
  assert.equal(res.templateVersion, '1.2.3');
  // A full, independent copy: manifest, data.db seed, and nested source all
  // came across.
  assert.ok(fs.existsSync(path.join(res.cloneDir, 'tweakable.json')));
  assert.equal(fs.readFileSync(path.join(res.cloneDir, 'data.db'), 'utf8'), 'seed-bytes');
  assert.equal(fs.readFileSync(path.join(res.cloneDir, 'src', 'app.js'), 'utf8'), 'console.log(1)');
});

test('createCloneFromTemplate: a second clone of the same name gets a unique -N slug (never clobbers)', (t) => {
  const { templateDir, userAppsRoot } = fixture(t);
  const a = createCloneFromTemplate({ templateDir, userAppsRoot, displayName: 'Copy' });
  const b = createCloneFromTemplate({ templateDir, userAppsRoot, displayName: 'Copy' });
  assert.equal(a.slug, 'copy');
  assert.equal(b.slug, 'copy-2');
  assert.deepEqual(listCloneSlugs(userAppsRoot).sort(), ['copy', 'copy-2']);
  // The first clone's files are untouched by the second create.
  assert.ok(fs.existsSync(path.join(a.cloneDir, 'tweakable.json')));
});

test('createCloneFromTemplate: throws when the template is missing (a clone needs a seed)', (t) => {
  const { base, userAppsRoot } = fixture(t);
  assert.throws(
    () =>
      createCloneFromTemplate({
        templateDir: path.join(base, 'no-template'),
        userAppsRoot,
        displayName: 'X',
      }),
    /no template found/,
  );
});

test('createCloneFromTemplate: refuses to overwrite a stray dir squatting the slug name', (t) => {
  const { templateDir, userAppsRoot } = fixture(t);
  // A non-clone dir (no tweakable.json) squats the slug, so listCloneSlugs does
  // not see it, but the path exists - create must refuse rather than copy over
  // it.
  fs.mkdirSync(path.join(userAppsRoot, 'copy'), { recursive: true });
  assert.throws(
    () => createCloneFromTemplate({ templateDir, userAppsRoot, displayName: 'Copy' }),
    /already exists/,
  );
  // In the user's language when it reaches them (the launch's error box).
  assert.throws(
    () =>
      createCloneFromTemplate({
        templateDir,
        userAppsRoot,
        displayName: 'Copy',
        context: translator('fr'),
      }),
    /^Error: Impossible de créer une copie : .+ existe déjà$/,
  );
});

test('pickAppCopy: main wins, else the first by name, else null', () => {
  assert.equal(pickAppCopy(['work', 'main', 'alpha']), 'main');
  assert.equal(pickAppCopy(['work', 'alpha']), 'alpha');
  assert.equal(pickAppCopy([]), null);
});
