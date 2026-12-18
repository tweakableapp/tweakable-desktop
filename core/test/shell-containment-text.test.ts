// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: Settings > Containment's wording
// (shell/src/containment-text.ts) - the levels' names and why a folder can't be
// shared - in the panel's two languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EnforcementInfo, SharedFolderProblem } from '../src/shell-bridge.ts';
import {
  egressNote,
  enforcementText,
  folderProblemText,
  levelShort,
  levelTitle,
} from '../shell/src/containment-text.ts';

const en = { t: (enLabel: string) => enLabel };
const fr = { t: (_enLabel: string, frLabel: string) => frLabel };

test('levelTitle / levelShort: each level, in English and French', () => {
  assert.equal(levelTitle(en, 'confined'), 'Confined');
  assert.equal(levelTitle(en, 'extended'), 'Extended');
  assert.equal(levelTitle(en, 'unconfined'), 'Unconfined');
  assert.equal(levelTitle(fr, 'unconfined'), 'Non confiné');
  assert.equal(levelShort(en, 'confined'), 'this app folder only');
  assert.equal(levelShort(en, 'extended'), 'app folder + read-only folders you share');
  assert.equal(levelShort(en, 'unconfined'), 'full machine access');
  assert.equal(
    levelShort(fr, 'extended'),
    'dossier d’application + dossiers partagés en lecture seule',
  );
});

test('folderProblemText: the path problems', () => {
  assert.match(folderProblemText(en, { reason: 'missing' }), /can’t be found right now/);
  assert.equal(folderProblemText(en, { reason: 'not-absolute' }), 'Choose a full folder path.');
  assert.match(folderProblemText(en, { reason: 'whole-drive' }), /^A whole drive can’t be shared/);
  assert.match(folderProblemText(fr, { reason: 'missing' }), /^Ce dossier est introuvable/);
  assert.match(
    folderProblemText(en, { reason: 'data-dump' }),
    /holds a copy of an app’s data \(a tweakable-data folder.*the assistant has no access to your data/,
  );
  assert.match(
    folderProblemText(fr, { reason: 'data-dump' }),
    /copie des données d’une application.*« Valider aussi les données »/,
  );
});

test('folderProblemText: the very folder Tweakable keeps to itself, each named', () => {
  const same = (what: Extract<SharedFolderProblem, { what: unknown }>['what']) =>
    folderProblemText(en, { reason: 'same', what });
  assert.match(same('private-data'), /Tweakable’s private data folder/);
  assert.match(same('installed-apps'), /the folder of your installed apps/);
  assert.match(same('linked-folder'), /version control folder.*credentials/);
  assert.match(same('this-app'), /^This is this app’s own folder/);
});

test('folderProblemText: a folder inside / containing one of them names it in the sentence', () => {
  assert.equal(
    folderProblemText(en, { reason: 'inside', what: 'installed-apps' }),
    'This folder is inside your installed apps, which can’t be shared - choose another folder.',
  );
  assert.equal(
    folderProblemText(en, { reason: 'contains', what: 'this-app' }),
    'This folder contains this app, which can’t be shared - choose a more specific folder.',
  );
  assert.equal(
    folderProblemText(fr, { reason: 'inside', what: 'linked-folder' }),
    'Ce dossier se trouve dans le dossier de gestion de versions d’une application, qui ne peut pas être partagé - choisissez un autre dossier.',
  );
});

test('enforcementText: each cage state, in English and French', () => {
  const base = { ready: false, kind: 'info', mechanism: 'Landlock' } as const;
  const ok: EnforcementInfo = { ...base, ready: true, kind: 'ok', state: 'ok' };
  assert.match(enforcementText(en, ok), /^The Landlock cage is available on this machine\./);
  assert.match(enforcementText(fr, ok), /^La cage Landlock est disponible/);
  const open: EnforcementInfo = { ...base, kind: 'danger', state: 'unconfined' };
  assert.match(enforcementText(en, open), /^No sandbox - .*full access/);
  const filesOnly: EnforcementInfo = { ...base, state: 'files-only', abi: 3, netAbi: 4 };
  assert.match(enforcementText(en, filesOnly), /needs ABI 4 \/ Linux 6\.7\+; this kernel is ABI 3/);
  assert.match(enforcementText(fr, filesOnly), /ce noyau est en ABI 3/);
  const none: EnforcementInfo = { ...base, state: 'unavailable', problem: 'kernel-unsupported' };
  assert.match(
    enforcementText(en, none),
    /^Cage not available - Landlock is not available in this kernel\. /,
  );
  assert.match(enforcementText(fr, none), /^Cage non disponible - Landlock n’est pas disponible/);
  const helper: EnforcementInfo = { ...base, state: 'unavailable', problem: 'helper-not-built' };
  assert.match(
    enforcementText(en, helper),
    /the Landlock helper is missing from this installation\./,
  );
});

test('egressNote: not running, confined, unconfined', () => {
  assert.equal(egressNote(en, { running: false }), 'The egress proxy is not running.');
  assert.match(egressNote(en, { running: true, unconfined: false }), /only way to the web/);
  assert.match(egressNote(fr, { running: true, unconfined: true }), /^Non confiné/);
});
