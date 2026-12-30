// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: what the Git dialog decides and says (shell/src/git-dialog.ts)
// and the linked-folder wording it shares with Settings > Version control
// (shell/src/linked-folder-text.ts), in the panel's two languages.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  IncomingData,
  LinkedFolderState,
  LinkedGitInfo,
  LinkedGitResult,
  LinkedGitView,
} from '../src/shell-bridge.ts';
import {
  type GitDlg,
  gitDoneText,
  gitPlan,
  gitResultError,
  gitStepLater,
  gitStrip,
} from '../shell/src/git-dialog.ts';
import {
  dataSizeText,
  dataUsable,
  importFailText,
  importResultText,
  linkProblemText,
  terminalFailText,
} from '../shell/src/linked-folder-text.ts';
import { translator } from '../src/i18n';

const en = translator('en');
const fr = translator('fr');

type GitOk = Extract<LinkedGitInfo, { ok: true }>;
type Status = GitOk['status'];

const folder = (over: Partial<LinkedFolderState> = {}): LinkedFolderState => ({
  linked: true,
  folder: '/home/user/my-app',
  folderMissing: false,
  exportOnApply: true,
  offerCommit: true,
  isGit: true,
  lastExportAt: null,
  upToDate: true,
  firstExport: false,
  status: 'ok',
  conflicts: [],
  conflictCount: 0,
  problem: null,
  error: '',
  written: 0,
  deleted: 0,
  pending: false,
  pro: true,
  commitData: false,
  hasDataDb: false,
  dataWrittenAt: null,
  ...over,
});

const repo = (status: Partial<Status> = {}, over: Partial<GitOk> = {}): GitOk => ({
  ok: true,
  status: {
    initial: false,
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    files: [],
    unmerged: false,
    ...status,
  },
  inProgress: null,
  remote: 'origin',
  remoteUrl: 'https://example.com/me/my-app.git',
  pushRef: null,
  identity: { name: 'Me', email: 'me@example.com' },
  ...over,
});

const view = (
  over: Partial<Extract<LinkedGitView, { ok: true }>> = {},
): Extract<LinkedGitView, { ok: true }> => ({
  ok: true,
  appName: 'My app',
  ready: true,
  git: repo(),
  message: '',
  count: 0,
  origin: null,
  savedSignIn: null,
  vaultEncrypted: true,
  incoming: { files: [], refused: null, data: null },
  pending: false,
  linked: folder(),
  data: null,
  ...over,
});

const dlg = (v: LinkedGitView | null, over: Partial<GitDlg> = {}): GitDlg => ({
  view: v,
  message: '',
  draft: '',
  name: '',
  email: '',
  busy: '',
  error: '',
  errorStep: null,
  notice: '',
  noticeWarn: false,
  signIn: null,
  pushBehind: false,
  commitFirst: false,
  imported: false,
  overwriteConfirm: false,
  unfolded: [],
  dataChoice: null,
  ...over,
});

const edited = (n: number): Status['files'] =>
  Array.from({ length: n }, (_, i) => ({ path: `src/f${i}.ts`, kind: 'modified' as const }));

const data = (over: Partial<IncomingData> = {}): IncomingData => ({
  hash: 'h',
  savedAt: null,
  machine: null,
  appVersion: null,
  newer: false,
  suggested: 'keep',
  problem: null,
  ...over,
});

test('gitPlan: a blocker comes alone', () => {
  assert.deepEqual(gitPlan(dlg(null)), ['not-linked']);
  assert.deepEqual(gitPlan(dlg(view({ linked: folder({ folderMissing: true }) }))), ['missing']);
  assert.deepEqual(gitPlan(dlg(view({ linked: folder({ status: 'error' }) }))), ['export-error']);
  assert.deepEqual(gitPlan(dlg(view({ git: repo({}, { inProgress: 'merge' }) }))), ['in-progress']);
  assert.deepEqual(gitPlan(dlg(view({ git: repo({ branch: null }) }))), ['detached']);
  const noRepo = view({ git: { ok: false, reason: 'not-a-repo' } });
  assert.deepEqual(gitPlan(dlg(noRepo)), ['no-repo']);
  noRepo.incoming = {
    files: [{ path: 'a.ts', kind: 'added', both: false }],
    refused: null,
    data: null,
  };
  assert.deepEqual(
    gitPlan(dlg(noRepo)),
    ['no-repo', 'import'],
    'an import still works without Git',
  );
});

test('gitPlan: the steps in their fixed order; [] = in sync', () => {
  assert.deepEqual(gitPlan(dlg(view())), []);
  const all = view({
    linked: folder({ upToDate: false }),
    git: repo({ behind: 2, files: edited(1) }),
    incoming: {
      files: [{ path: 'a.ts', kind: 'modified', both: false }],
      refused: null,
      data: null,
    },
  });
  // Behind the remote: the commit can't push, so Push stays a step of its own.
  assert.deepEqual(gitPlan(dlg(all)), ['update', 'pull', 'import', 'commit', 'push']);
  // A pull refused for uncommitted edits: commit them first.
  assert.deepEqual(gitPlan(dlg(all, { commitFirst: true })), [
    'update',
    'commit',
    'pull',
    'import',
    'push',
  ]);
  // Not behind: the commit step pushes too.
  assert.deepEqual(gitPlan(dlg(view({ git: repo({ files: edited(3) }) }))), ['commit']);
  assert.deepEqual(gitPlan(dlg(view({ git: repo({ ahead: 1 }) }))), ['push']);
  assert.deepEqual(gitPlan(dlg(view({ git: repo({ upstream: null }) }))), ['push'], 'never pushed');
  // No remote: commit only.
  assert.deepEqual(gitPlan(dlg(view({ git: repo({ files: edited(1) }, { remote: null }) }))), [
    'commit',
  ]);
});

test('gitPlan: imported changes wait for review; the folder data counts as an import', () => {
  const imported = view({
    pending: true,
    incoming: {
      files: [{ path: 'a.ts', kind: 'modified', both: false }],
      refused: null,
      data: null,
    },
  });
  assert.deepEqual(gitPlan(dlg(imported)), ['review']);
  assert.deepEqual(gitPlan(dlg(view({ pending: true }), { imported: true })), ['review']);
  // The conflict's "Import the folder's version" done here: its review comes
  // next, not the conflict card again (its Import is disabled while pending).
  const conflict = folder({ status: 'conflict', conflictCount: 3 });
  assert.deepEqual(gitPlan(dlg(view({ linked: conflict, pending: true }))), ['conflict']);
  assert.deepEqual(gitPlan(dlg(view({ linked: conflict, pending: true }), { imported: true })), [
    'review',
  ]);
  const reviewing = gitStrip(
    en,
    dlg(view({ linked: conflict, pending: true }), { imported: true }),
  );
  assert.equal(reviewing.app, 'behind');
  assert.deepEqual(reviewing.a, { cls: 'todo', text: 'waiting for your review', dir: 'left' });
  const dataOnly = view({ incoming: { files: [], refused: null, data: data() } });
  assert.deepEqual(gitPlan(dlg(dataOnly)), ['import']);
  const newer = view({ incoming: { files: [], refused: null, data: data({ newer: true }) } });
  assert.deepEqual(gitPlan(dlg(newer)), [], 'data from newer code is not importable');
  assert.equal(dataUsable(data({ problem: 'unreadable' })), false);
  assert.equal(dataUsable(null), false);
});

test('gitStrip: the three copies and what moves between them', () => {
  const sync = gitStrip(en, dlg(view()));
  assert.deepEqual([sync.app, sync.folder, sync.remote], ['ok', 'ok', 'ok']);
  assert.deepEqual(sync.a, { cls: 'ok', text: 'same version' });
  assert.deepEqual(sync.b, { cls: 'ok', text: 'pushed' });

  const toCommit = gitStrip(fr, dlg(view({ git: repo({ files: edited(2) }) })));
  assert.deepEqual(toCommit.b, { cls: 'todo', text: '2 fichiers à valider', dir: 'right' });
  assert.equal(toCommit.remote, 'behind');

  const local = gitStrip(en, dlg(view({ git: repo({ files: edited(2) }, { remote: null }) })));
  assert.equal(local.remote, 'none');
  assert.equal(local.folder, 'behind', 'uncommitted with no remote: the folder is behind');
  assert.equal(local.b.dir, undefined);

  const conflict = gitStrip(
    en,
    dlg(view({ linked: folder({ status: 'conflict', conflictCount: 3 }) })),
  );
  assert.equal(conflict.app, 'bad');
  assert.deepEqual(conflict.a, { cls: 'bad', text: '3 files changed on both sides' });
  const one = gitStrip(fr, dlg(view({ git: repo({ files: edited(1) }) })));
  assert.deepEqual(one.b, { cls: 'todo', text: '1 fichier à valider', dir: 'right' });

  const merging = gitStrip(fr, dlg(view({ git: repo({}, { inProgress: 'rebase' }) })));
  assert.deepEqual(merging.b, { cls: 'bad', text: 'rebasage en cours' });
});

test('gitStepLater: one line per later step', () => {
  assert.equal(gitStepLater(en, 'commit', dlg(view())), 'Commit and push.');
  assert.equal(
    gitStepLater(en, 'commit', dlg(view({ git: repo({}, { remote: null }) }))),
    'Commit.',
  );
  assert.equal(
    gitStepLater(fr, 'pull', dlg(view())),
    'Récupérer les nouvelles validations de origin.',
  );
  assert.equal(gitStepLater(en, 'missing', dlg(view())), '');
});

test('gitResultError: refusals, sign-in, a commit that was not pushed; "" when all succeeded', () => {
  const ok: LinkedGitResult = { commit: { ok: true, oid: 'abcdef123456' }, push: null };
  assert.equal(gitResultError(en, ok), '');
  assert.match(
    gitResultError(en, { refused: 'not-ready', commit: null, push: null }),
    /update it first/,
  );
  assert.match(
    gitResultError(fr, { refused: 'no-git', commit: null, push: null }),
    /^Git est introuvable/,
  );
  assert.match(
    gitResultError(en, { refused: 'missing', commit: null, push: null }),
    /can’t be used right now/,
  );
  const auth: LinkedGitResult = {
    pull: { ok: false, reason: 'auth', origin: 'https://example.com', error: 'fatal: no' },
    commit: null,
    push: null,
  };
  assert.equal(
    gitResultError(en, auth),
    'Git has no sign-in for example.com on this computer. Enter your username and a token below.\n\nfatal: no',
  );
  assert.match(
    gitResultError(en, { ...auth, forgotSignIn: true }),
    /^example\.com refused the remembered sign-in/,
  );
  // A push refused as 'behind' is the next Pull step's to explain.
  assert.equal(gitResultError(en, { ...ok, push: { ok: false, reason: 'behind' } }), '');
  assert.match(
    gitResultError(en, { ...ok, push: { ok: false, reason: 'no-remote' } }),
    /^Committed abcdef1, but it was not pushed\. This repository has no remote/,
  );
  assert.equal(
    gitResultError(en, { commit: { ok: false, reason: 'nothing' }, push: null }),
    'Nothing to commit - the repository already holds this version.',
  );
});

test('gitDoneText: the success line, with the remembered sign-in', () => {
  const d = dlg(view());
  assert.equal(
    gitDoneText(en, d, { pull: { ok: true, upToDate: true }, commit: null, push: null }, null),
    'Already up to date - nothing new on origin.',
  );
  const pushed: LinkedGitResult = {
    commit: { ok: true, oid: '1234567890' },
    push: { ok: true, remote: 'origin', branch: 'main', upToDate: false },
    savedSignIn: true,
  };
  const signIn = { origin: 'https://example.com', username: 'me', token: 't', remember: true };
  assert.equal(
    gitDoneText(en, d, pushed, signIn),
    'Committed 1234567 and pushed it to origin/main. Sign-in for example.com remembered.',
  );
  assert.equal(
    gitDoneText(
      fr,
      d,
      { ...pushed, push: { ok: false, reason: 'behind' }, savedSignIn: false },
      null,
    ),
    'Validé 1234567, mais origin a refusé la poussée : il a des validations que ce dossier n’a pas encore.',
  );
});

test('linked-folder-text: sizes, import results and refusals, the terminal', () => {
  assert.equal(dataSizeText(en, 10), '1 KB');
  assert.equal(dataSizeText(fr, 2048), '2 Ko');
  assert.equal(dataSizeText(en, 1.5 * 1024 * 1024), '1.5 MB');
  assert.equal(dataSizeText(fr, 1.5 * 1024 * 1024), '1,5 Mo');

  const done = { ok: true as const, written: 2, deleted: 1, skipped: 0 };
  assert.match(importResultText(en, done, false), /^Imported 3 file changes\. Review them/);
  assert.match(
    importResultText(en, { ...done, written: 1, deleted: 0 }, false),
    /^Imported 1 file change\. Review it/,
  );
  assert.match(importResultText(en, done, true), /applying them now/);
  assert.equal(
    importResultText(en, { ...done, written: 0, deleted: 0, data: 'kept' }, false),
    'Your current data is kept.',
  );

  const inside = { reason: 'inside' as const, what: 'installed-apps' as const };
  assert.equal(
    linkProblemText(en, inside),
    'This folder is inside your installed apps, which can’t be linked - choose another folder.',
  );
  assert.equal(
    importFailText(en, { ok: false, reason: 'refused', problem: inside }),
    linkProblemText(en, inside),
  );
  assert.match(
    importFailText(fr, { ok: false, reason: 'vcs-busy', operation: 'rebase' }),
    /\(rebase\)/,
  );

  assert.match(
    terminalFailText(en, { ok: false, reason: 'not-found', program: 'kitty' }),
    /^“kitty” was not found/,
  );
});
