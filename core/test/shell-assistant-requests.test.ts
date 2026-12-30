// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the requests the panel hands the assistant
// (shell/src/assistant-requests.ts): the captured output fenced into the text,
// the cleanup pass's check paragraph per result, the "Undo just this" label,
// the brief that finishes combining a new official version, and each title in
// both languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyFixRequest,
  cleanupRequest,
  failingTestsRequest,
  officialUpdateRequest,
  typeCheckFixRequest,
  undoJustThisRequest,
} from '../shell/src/assistant-requests.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');
const ja = translator('ja');

test('typeCheckFixRequest: the trimmed output in a fenced block between the ask and the limits', () => {
  const req = typeCheckFixRequest(en, '\n  src/a.ts:1 error  \n');
  assert.equal(
    req.text,
    'The type-check / lint found these problems - please fix them:\n\n```\nsrc/a.ts:1 error\n```\n\n' +
      'Fix only these problems; keep the changes minimal and do not change the app version.',
  );
  assert.equal(req.title, 'Fix type-check problems');
  const f = typeCheckFixRequest(fr, 'x');
  assert.ok(f.text.includes('\n\n```\nx\n```\n\n'));
  assert.equal(f.title, 'Corriger les problèmes de vérification');
});

test('applyFixRequest: the build detail is appended as is', () => {
  const req = applyFixRequest(en, 'vite: boom\n  at x');
  assert.ok(req.text.startsWith("The change you just made couldn't be applied"));
  assert.ok(req.text.endsWith('The build failed with:\n\nvite: boom\n  at x'));
  assert.equal(req.title, 'Fix the build error');
  assert.ok(applyFixRequest(fr, 'd').text.endsWith('Échec de la compilation :\n\nd'));
  assert.equal(applyFixRequest(fr, 'd').title, 'Corriger l’erreur de compilation');
});

test('cleanupRequest: the check paragraph follows the result the core got', () => {
  const head = "Please tidy up this app's code without changing what it does.\n\n";
  const tail = 'Then remove code you are confident is dead';
  const failed = cleanupRequest(en, { ran: true, ok: false, output: ' e1\n' });
  assert.ok(
    failed.text.startsWith(
      head +
        'I ran the type-check and lint for you; here is what they reported - fix these:\n\n```\ne1\n```\n\n' +
        tail,
    ),
  );
  const passed = cleanupRequest(en, { ran: true, ok: true, output: '' });
  assert.ok(
    passed.text.startsWith(
      head +
        'I ran the type-check and lint for you and they passed - no type or lint errors to fix.\n\n' +
        tail,
    ),
  );
  // Nothing to say: the check could not run, did not run, or failed with no
  // output.
  for (const check of [
    null,
    { ran: false, ok: false, output: '' },
    { ran: true, ok: false, output: ' \n' },
  ])
    assert.ok(cleanupRequest(en, check).text.startsWith(head + tail));
  assert.equal(passed.title, 'Clean up the code');
  const f = cleanupRequest(fr, { ran: true, ok: true, output: '' });
  assert.ok(
    f.text.includes('ils passent - aucune erreur de type ou de lint à corriger.\n\nEnsuite'),
  );
  assert.equal(f.title, 'Nettoyer le code');
});

test('failingTestsRequest: the trimmed `npm test` output fenced', () => {
  const req = failingTestsRequest(en, 'not ok 1\n');
  assert.ok(
    req.text.startsWith(
      "I ran this app's unit tests (`npm test`) for you and some FAILED - here is the output:\n\n```\nnot ok 1\n```\n\nPlease look",
    ),
  );
  assert.equal(req.title, 'Fix the failing tests');
  assert.equal(failingTestsRequest(fr, 'x').title, 'Corriger les tests en échec');
});

test('undoJustThisRequest: the shown label (custom name, original version, title) in text and title', () => {
  const named = undoJustThisRequest(en, { name: 'My tweak', base: false, title: 'Add tags' });
  assert.equal(
    named.text,
    `Please undo just this one change - "My tweak" - and keep every change I've made since then.`,
  );
  assert.equal(named.title, 'Undo: My tweak');
  assert.equal(
    undoJustThisRequest(en, { name: ' ', base: false, title: 'Add tags' }).title,
    'Undo: Add tags',
  );
  const base = undoJustThisRequest(fr, { name: '', base: true, title: 'x' });
  assert.equal(
    base.text,
    `Peux-tu annuler uniquement ce changement - « Version d'origine » - en gardant tous les changements faits depuis ?`,
  );
  assert.equal(base.title, "Annulation : Version d'origine");
});

test('officialUpdateRequest: one line per conflicted file, my changes, the rule, the update title', () => {
  const req = officialUpdateRequest(en, {
    version: '1.4.0',
    conflicts: [
      { path: 'src/a.ts', kind: 'text' },
      { path: 'old.ts', kind: 'deleted-by-you' },
      { path: 'gone.ts', kind: 'deleted-by-update' },
      { path: 'logo.png', kind: 'binary' },
      { path: 'package-lock.json', kind: 'lockfile' },
    ],
    changes: [
      { title: 'Keep the calendar on the chosen day', files: ['src/cal.ts', 'e2e/cal.spec.ts'] },
      { title: 'Bigger title', files: [] },
    ],
  });
  assert.ok(req.text.startsWith('A new official version of this app (1.4.0)'));
  assert.ok(req.text.includes('- `src/a.ts`: we both changed the same lines'));
  assert.ok(req.text.includes('<<<<<<< yours, ||||||| original, =======, >>>>>>> new version'));
  assert.ok(
    req.text.includes('- `old.ts`: I had deleted this file and the new version changed it'),
  );
  assert.ok(req.text.includes('- `gone.ts`: the new version deleted this file'));
  assert.ok(req.text.includes('- `logo.png`: a binary file'));
  assert.ok(req.text.includes('- `package-lock.json`: my packages differ'));
  assert.ok(
    req.text.includes(
      'The changes I made to the app, newest first, with the files each one touched:\n' +
        '- Keep the calendar on the chosen day (files: `src/cal.ts`, `e2e/cal.spec.ts`)\n' +
        '- Bigger title\n\n',
    ),
  );
  assert.ok(req.text.includes("keep BOTH the new version's changes and mine"));
  assert.ok(
    req.text.includes('A change of mine that you drop goes with all its parts'),
    'the rule for the other parts of a dropped change',
  );
  assert.ok(req.text.includes('Do not change the app version.'));
  assert.equal(req.title, 'Update to version 1.4.0 (your changes kept)');

  // A long list of files is cut, in the conversation's language.
  const many = Array.from({ length: 15 }, (_, i) => `f${i}.ts`);
  const long = officialUpdateRequest(fr, {
    version: '2',
    conflicts: [],
    changes: [{ title: 'Tout', files: many }],
  });
  assert.ok(long.text.includes('- Tout (fichiers : `f0.ts`, '));
  assert.ok(long.text.includes('`f11.ts` et 3 autres)'));
  assert.ok(!long.text.includes('`f12.ts`'));
  const longJa = officialUpdateRequest(ja, {
    version: '2',
    conflicts: [],
    changes: [{ title: 'すべて', files: many }],
  });
  assert.ok(longJa.text.includes('- すべて（ファイル：`f0.ts`、`f1.ts`、'));
  assert.ok(longJa.text.includes('`f11.ts`ほか3件）'));

  const none = officialUpdateRequest(fr, { version: null, conflicts: [], changes: [] });
  assert.ok(!none.text.includes('du plus récent'), 'no changes paragraph without changes');
  assert.ok(!none.text.includes('toutes ses parties'), 'no parts rule without changes');
  assert.ok(none.text.includes('redemander. Ne change pas'), 'the sentences still join');
  assert.equal(none.title, 'Mise à jour vers la version ? (vos modifications gardées)');
});
