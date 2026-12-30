// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the agents' UI names in the assistant's language
// (src/agent-ui-names.ts), from the interface's own labels.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shareFolderHint, uiNames, uiNamesPrompt } from '../src/agent-ui-names.ts';

test('uiNames: the English paths the instructions already use', () => {
  const en = uiNames('en');
  assert.equal(en.unconfined, 'Settings > Containment > Unconfined');
  assert.equal(en.shareFolder, 'Settings > Containment > Extended > "Share a folder…"');
  assert.equal(en.restartToApply, '"Restart to apply"');
  assert.equal(en.cleanUp, 'Settings > Malleability > "Clean up the code"');
  assert.equal(en.runTests, '"Run tests"');
});

test('uiNamesPrompt: nothing in English, each path mapped in another language', () => {
  assert.equal(uiNamesPrompt('en'), '');
  const fr = uiNamesPrompt('fr');
  assert.match(fr, /^# The interface in French/);
  assert.ok(
    fr.includes('- Settings > Containment > Unconfined = Paramètres > Confinement > Non confiné'),
  );
  const german = uiNamesPrompt('de');
  assert.match(german, /^# The interface in German/);
  assert.ok(german.includes('Einstellungen > Isolierung > Erweitert'), german);
  assert.ok(german.includes('"Zum Übernehmen neu starten"'), german);
  assert.ok(german.includes('Einstellungen > Formbarkeit > "Code aufräumen"'), german);
  assert.ok(uiNamesPrompt('ja').includes('設定 > 可変性 > "コードをクリーンアップ"'));
});

test("shareFolderHint: English only in English, plus the user's names otherwise", () => {
  assert.equal(
    shareFolderHint('en'),
    'in the assistant, Settings > Containment > Extended > "Share a folder…", then "Restart to apply"',
  );
  const hint = shareFolderHint('fr');
  assert.ok(hint.startsWith(shareFolderHint('en')));
  assert.ok(hint.includes('Paramètres > Confinement > Étendu > "Partager un dossier…"'));
  assert.ok(hint.includes('"Redémarrer pour appliquer"'));
});
