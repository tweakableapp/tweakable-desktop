// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-request-flow.ts - a launched copy's data requests, from the agent's ask
// to the user's decision. The agent (the built-in Assistant's data_request
// tool, a terminal agent's tweakable-data) calls handle(); the user acts in the
// Assistant window (tryIt / run / share / decline / undo, wired to the shell
// by data-request-actions.ts); the state both sides see is pushed through
// `notify`.
//
// A CHANGE or a READ request waits for the user: ONE at a time (a newer one
// replaces it, and the older is answered "replaced"). handle() answers when
// the user decided, or after `waitMs` with "not decided yet" - the request
// then stays, and the agent asks for the `status` later. Short waits on
// purpose for the terminal agents: their own tools give a command a couple of
// minutes.
//
// What the agent hears back on a change (D5): ran + the rows per table,
// declined, or failed + the error. Never a row, and never what a try showed: a
// try is the user's own look - only when they decline after a try that failed
// is the error passed on, so the agent can write a request that works.
//
// A read request's query runs on a copy when the user looks (tryIt); the agent
// gets exactly the rows the user saw, and only when they share them (share).
// Shared once: the next question asks again, and `status` hands rows over once
// only (to an agent whose wait ended before the user decided).
//
// A request is never run on its own: not by the agent, not by the apply mode
// "hot" (D6) - unless the USER allows it for this app (`access`,
// data-access.ts): a read is then answered at once ('read', 'all'), and a
// change runs at once ('all'), with the same rules, the same copy for Undo and
// the same "your data was changed" banner afterwards. Run and Undo happen with
// the app stopped (`withAppStopped`).
//
// One exception to "at once" (outside-guard.ts): an agent that has read text a
// stranger may have written (`guarded`) gets no change run without asking - it
// waits for the user like any other, and its dialog says why. A row can be a
// setting the app acts on (a forwarding rule), and an Undo comes too late for
// that. Reads still pass: their rows only go to the AI service.
//
// Electron-free: the app, the snapshot and the runner are injected, so the
// whole flow unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { SnapshotDb } from './app-data-dir';
import type { DataAccessMode } from './data-access';
import {
  changeRequestProblem,
  hideUndo,
  readUndo,
  runChange,
  tryChange,
  undoChange,
  UNDO_KEEP_MS,
  type ChangeRunner,
  type ReadRunner,
  type UndoInfo,
} from './data-change';
import type { ChangeOutcome, ReadOutcome, TableEffect } from './data-change-runner';
import {
  readQuery,
  readRequestProblem,
  rowsCountText,
  sharedRowsText,
  type CleanReadOutcome,
} from './data-read';
import { NO_DATABASE, parseDataRequest, runDataSchema, type DataResult } from './data-request';
import { errorText } from './error-text';
import { translator, type Translate } from './i18n';
import type {
  DataChangePending,
  DataReadPending,
  DataReadResult,
  DataRequestActionResult,
  DataRequestsState,
  DataTryResult,
} from './shell-bridge';

export interface DataRequestFlowDeps {
  /**
   * The launched copy's database, its store and its agents' run scratch.
   */
  dbPath: () => string;
  storeDir: () => string;
  scratchDir: () => string;
  snapshot: SnapshotDb;
  runner: ChangeRunner;
  /**
   * Runs a read request's query (the same runner program, a read job).
   */
  reader: ReadRunner;
  /**
   * Stop the app, run `fn`, start the app again. null = not now (an apply or
   * another stop is in progress): `fn` did not run.
   */
  withAppStopped: <T>(fn: () => Promise<T>) => Promise<T | null>;
  /**
   * What the user lets the assistant do on this app's data without asking.
   * Absent = 'ask'.
   */
  access?: () => DataAccessMode;
  /**
   * The state changed: tell the Assistant window.
   */
  notify: (state: DataRequestsState) => void;
  /**
   * What happened to the data, for the app's log (a run, an undo and where the
   * data it replaced was set aside).
   */
  log?: (text: string) => void;
  now?: () => number;
  /**
   * The language of the texts the user reads in the Assistant window (an
   * error on a request), asked each time: the user may change it. Absent =
   * English. What the agent is told stays English.
   */
  context?: () => Translate;
}

export interface DataRequestFlow {
  /**
   * One request from an agent. `agent` = who asks, as the user reads it ('' =
   * the built-in assistant);
   * `waitMs` = how long a change or a read request waits for the user's
   * decision before it answers "not decided yet"; `signal` = the agent's turn
   * was stopped; `guarded` = does this agent hold text a stranger may have
   * written (asked when the request arrives)?
   */
  handle(
    raw: unknown,
    opts: { agent: string; waitMs: number; signal?: AbortSignal; guarded?: () => boolean },
  ): Promise<DataResult>;
  state(): DataRequestsState;
  tryIt(id: string): Promise<DataRequestActionResult>;
  run(id: string): Promise<DataRequestActionResult>;
  /**
   * A read request: give the agent the rows the user saw.
   */
  share(id: string): DataRequestActionResult;
  decline(id: string): DataRequestActionResult;
  undo(id: string): Promise<DataRequestActionResult>;
  hideDone(id: string): void;
}

interface Waiting {
  waiters: ((result: DataResult) => void)[];
}

/**
 * A change request waiting, with its statements one by one.
 */
type PendingChange = DataChangePending & Waiting & { list: string[] };
/**
 * What running a change request takes of it: by the user's Run, or without
 * asking.
 */
type ChangeToRun = Pick<PendingChange, 'id' | 'title' | 'explanation' | 'sql' | 'agent' | 'list'>;
/**
 * A read request waiting, with its one query as checked.
 */
type PendingRead = DataReadPending & Waiting & { query: string };
type Pending = PendingChange | PendingRead;

/**
 * "notes: 2 added, 1 changed" - what a request did, for the agent.
 */
export function effectText(tables: TableEffect[]): string {
  if (tables.length === 0) return 'no row changed';
  return tables
    .map((t) => {
      const parts = [
        t.added ? `${t.added} added` : '',
        t.changed ? `${t.changed} changed` : '',
        t.deleted ? `${t.deleted} deleted` : '',
      ].filter(Boolean);
      return `${t.table}: ${parts.join(', ')}${t.exact ? '' : ' (writes counted, not rows)'}`;
    })
    .join('; ');
}

/**
 * Why a try or a run failed, in words for the user (in `context`'s language)
 * or the agent (English). SQLite's own error stays as it wrote it.
 */
export function failureText(
  context: Translate,
  outcome: Extract<ChangeOutcome, { ok: false }> | Extract<ReadOutcome, { ok: false }>,
): string {
  const error = outcome.error;
  if (outcome.code === 'not-a-query')
    return context.t(
      `${error}: a read request is one SELECT, and a change goes in a "change" request`,
      `${error} : une demande de lecture est un seul SELECT, et une modification passe par une demande « change »`,
      `${error}: Eine Leseanfrage ist ein einziges SELECT, eine Änderung gehört in eine „change“-Anfrage`,
      `${error}: una solicitud de lectura es un solo SELECT, y un cambio va en una solicitud “change”`,
      `${error}：読み取りリクエストに使えるのは1つのSELECTだけで、変更は「change」リクエストで行います`,
    );
  if (outcome.code === 'shape')
    return context.t(
      `${error}: that is a migration's job, never a data request's`,
      `${error} : c'est le rôle d'une migration, jamais d'une demande de données`,
      `${error}: Das ist Aufgabe einer Migration, nie einer Datenanfrage`,
      `${error}: eso es tarea de una migración, nunca de una solicitud de datos`,
      `${error}：これはマイグレーションの役割で、データリクエストの役割ではありません`,
    );
  if (outcome.code !== 'sql') return error;
  const statement = 'statement' in outcome ? outcome.statement : undefined;
  const failed = statement
    ? context.t(
        `statement ${statement} failed: ${error}`,
        `l'instruction ${statement} a échoué : ${error}`,
        `Anweisung ${statement} fehlgeschlagen: ${error}`,
        `la sentencia ${statement} falló: ${error}`,
        `${statement}番目の文が失敗しました：${error}`,
      )
    : error;
  const fn = /no such function: (\S+)/.exec(error)?.[1];
  if (!fn) return failed;
  return context.t(
    `${failed} (${fn} is an SQL function the app defines on its own connection, which a data request cannot use: change these rows through the app's own code instead)`,
    `${failed} (${fn} est une fonction SQL que l'application définit sur sa propre connexion, qu'une demande de données ne peut pas utiliser : modifiez plutôt ces lignes par le code de l'application)`,
    `${failed} (${fn} ist eine SQL-Funktion, die die App auf ihrer eigenen Verbindung definiert und die eine Datenanfrage nicht nutzen kann: Ändere diese Zeilen stattdessen über den Code der App)`,
    `${failed} (${fn} es una función SQL que la app define en su propia conexión, y una solicitud de datos no puede usarla: cambia estas filas con el propio código de la app)`,
    `${failed}（${fn}はアプリが自身の接続で定義しているSQL関数で、データリクエストでは使えません。代わりにアプリ自身のコードでこれらの行を変更してください）`,
  );
}

/**
 * What the agent is told stays English.
 */
const AGENT_TEXT = translator('en');

/**
 * For the app's log: hidden characters were removed from the rows the AI got.
 */
function hiddenNote(hidden: number): string {
  return hidden ? ` - ${hidden} hidden character${hidden === 1 ? '' : 's'} removed` : '';
}

/**
 * Said to the agent after a plain no (not one that follows a failed try, which
 * calls for a corrected request): a task with several requests must not put
 * one dialog after another in front of a user who just declined.
 */
const AFTER_A_NO =
  ' Send no other data request for now either: tell them what you did not do, and let them ' +
  'say how to go on.';

export function createDataRequestFlow(deps: DataRequestFlowDeps): DataRequestFlow {
  const now = deps.now ?? Date.now;
  // The user's language, asked when a text for them is written.
  const user = (): Translate => deps.context?.() ?? AGENT_TEXT;
  let pending: Pending | null = null;
  /**
   * What became of the last request the user decided, for `status`; and
   * what `status` says once it has handed shared rows over.
   */
  let lastResult: DataResult | null = null;
  let lastAfter: DataResult | null = null;

  // Before the launch has set the copy's store, there is nothing to read.
  const done = (): UndoInfo | null => (deps.storeDir() ? readUndo(deps.storeDir(), now()) : null);

  const state = (): DataRequestsState => {
    const d = done();
    const p = pending;
    return {
      pending: !p
        ? null
        : p.kind === 'read'
          ? {
              kind: 'read',
              id: p.id,
              title: p.title,
              explanation: p.explanation,
              sql: p.sql,
              agent: p.agent,
              askedAt: p.askedAt,
              result: p.result,
              busy: p.busy,
            }
          : {
              kind: 'change',
              id: p.id,
              title: p.title,
              explanation: p.explanation,
              sql: p.sql,
              statements: p.statements,
              agent: p.agent,
              askedAt: p.askedAt,
              tried: p.tried,
              busy: p.busy,
              guarded: p.guarded,
            },
      done: d && {
        id: d.id,
        title: d.title,
        agent: d.agent,
        ranAt: d.ranAt,
        tables: d.tables,
        undoUntil: d.ranAt + UNDO_KEEP_MS,
        hidden: d.hidden === true,
        auto: d.auto === true,
        count: d.count ?? 1,
        firstRanAt: d.firstRanAt ?? d.ranAt,
        earlier: (d.earlier ?? []).map((e) => ({
          title: e.title,
          agent: e.agent,
          ranAt: e.ranAt,
          tables: e.tables,
        })),
      },
    };
  };
  const notify = (): void => deps.notify(state());

  /**
   * The request is decided (or replaced): answer everyone who waits for it.
   * `remember` = what `status` repeats; `afterDelivery` = what it says
   * instead once the answer reached the agent (shared rows go once).
   */
  const settle = (
    p: Pending,
    result: DataResult,
    opts: { remember?: boolean; afterDelivery?: DataResult } = {},
  ): void => {
    if (pending === p) pending = null;
    if (opts.remember !== false) {
      const delivered = p.waiters.length > 0;
      lastResult = delivered && opts.afterDelivery ? opts.afterDelivery : result;
      lastAfter = delivered ? null : (opts.afterDelivery ?? null);
    }
    for (const w of p.waiters.splice(0)) w(result);
  };

  const waiting = (p: Pending): DataResult => ({
    ok: true,
    text:
      p.kind === 'read'
        ? `The user has not decided yet on the read request "${p.title}": it waits for them in ` +
          'the Assistant window, and nothing was shared. Tell them it is there, then ask for its ' +
          '"status" to learn what they decided - never guess what the rows hold.'
        : `The user has not decided yet on the data request "${p.title}": it waits for them in ` +
          'the Assistant window, and nothing has changed. Tell them it is there, then ask for its ' +
          '"status" to learn what they decided - never assume it ran.',
  });

  const wait = (p: Pending, waitMs: number, signal?: AbortSignal): Promise<DataResult> =>
    new Promise((resolve) => {
      let over = false;
      const answer = (result: DataResult): void => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const k = p.waiters.indexOf(answer);
        if (k >= 0) p.waiters.splice(k, 1);
        resolve(result);
      };
      const onAbort = (): void => answer(waiting(p));
      const timer = setTimeout(() => answer(waiting(p)), waitMs);
      p.waiters.push(answer);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort);
    });

  const current = (id: string): Pending | null => (pending && pending.id === id ? pending : null);

  /**
   * Run a change request on the real data, the app stopped. null = not now
   * (the app is being applied or restarted): nothing ran.
   */
  const runOnData = async (r: ChangeToRun, auto: boolean): Promise<ChangeOutcome | null> => {
    // A run without asking is reported to the agent only: its texts in
    // English.
    const lang = (auto ? AGENT_TEXT : user()).getCurrentLang();
    try {
      return await deps.withAppStopped(() =>
        runChange({
          lang,
          dbPath: deps.dbPath(),
          storeDir: deps.storeDir(),
          statements: r.list,
          info: {
            id: r.id,
            title: r.title,
            explanation: r.explanation,
            sql: r.sql,
            agent: r.agent,
          },
          snapshot: deps.snapshot,
          runner: deps.runner,
          now: now(),
          auto,
        }),
      );
    } catch (err) {
      return { ok: false, code: 'error', error: errorText(err) };
    }
  };

  /**
   * A read the user lets pass without asking: the query runs on a copy, and
   * its rows are the answer.
   */
  const readNow = async (title: string, query: string): Promise<DataResult> => {
    let outcome: CleanReadOutcome;
    try {
      outcome = await readQuery({
        dbPath: deps.dbPath(),
        sql: query,
        snapshot: deps.snapshot,
        reader: deps.reader,
      });
    } catch (err) {
      outcome = { ok: false, code: 'error', error: errorText(err) };
    }
    if (!outcome.ok) {
      const failed = {
        ok: false,
        text: `The read request "${title}" FAILED: ${failureText(AGENT_TEXT, outcome)}.`,
      };
      lastResult = failed;
      lastAfter = null;
      return failed;
    }
    deps.log?.(
      `Data read by the AI without asking: "${title}" (${rowsCountText(outcome)})` +
        `${hiddenNote(outcome.hidden)}.`,
    );
    lastResult = {
      ok: true,
      text:
        `The rows of the read request "${title}" were given to you in an earlier answer. To ` +
        'see them again, make a new read request.',
    };
    lastAfter = null;
    return { ok: true, text: sharedRowsText(title, outcome, true) };
  };

  /**
   * A change the user lets run without asking. They are told afterwards (the
   * "data changed" banner), and can undo it.
   */
  const changeNow = async (r: ChangeToRun): Promise<DataResult> => {
    const outcome = await runOnData(r, true);
    if (outcome === null)
      return {
        ok: false,
        text:
          `The data request "${r.title}" did NOT run: the app is being updated or restarted ` +
          'right now. Nothing was changed - ask again in a moment.',
      };
    let result: DataResult;
    if (!outcome.ok) {
      result = {
        ok: false,
        text: `The data request "${r.title}" FAILED - nothing was changed: ${failureText(AGENT_TEXT, outcome)}.`,
      };
    } else {
      deps.log?.(`Data request run without asking: "${r.title}" (${effectText(outcome.tables)}).`);
      // How far the user's Undo reaches, so the agent never promises one undo
      // per change.
      const count = done()?.count ?? 1;
      result = {
        ok: true,
        text:
          `The data request "${r.title}" ran without asking the user, who allows it for this ` +
          `app. Rows: ${effectText(outcome.tables)}. The app was restarted on the changed data, ` +
          'and the user is told what changed. ' +
          (count > 1
            ? `${count} changes in a row have now run without asking: the user has ONE undo, ` +
              `which takes back all ${count} together - never one change alone.`
            : 'They can undo it; if more changes follow without asking, their one undo takes ' +
              'them all back together.'),
      };
    }
    lastResult = result;
    lastAfter = null;
    notify();
    return result;
  };

  return {
    state,

    async handle(raw, opts) {
      const req = parseDataRequest(raw);
      if ('error' in req) return { ok: false, text: `data request: ${req.error}` };
      if (!fs.existsSync(deps.dbPath())) return { ok: false, text: NO_DATABASE };
      if (req.action === 'schema')
        return runDataSchema({ dbPath: deps.dbPath(), scratchDir: deps.scratchDir() });
      if (req.action === 'status') {
        if (pending) return wait(pending, opts.waitMs, opts.signal);
        const last = lastResult ?? { ok: true, text: 'There is no data request to report on.' };
        if (lastAfter) {
          lastResult = lastAfter;
          lastAfter = null;
        }
        return last;
      }
      let p: Pending;
      const asked = {
        id: randomUUID(),
        title: req.title,
        explanation: req.explanation,
        sql: req.sql,
        agent: opts.agent,
        askedAt: now(),
        waiters: [],
      };
      // What the user lets pass without asking is answered here: the rules
      // above everything else, and the request the user may still be looking
      // at stays theirs to decide.
      const access = deps.access?.() ?? 'ask';
      if (req.action === 'read') {
        const checked = readRequestProblem(req.sql);
        if ('problem' in checked)
          return { ok: false, text: `Read request refused: ${checked.problem}.` };
        if (access !== 'ask') return readNow(req.title, checked.statement);
        p = { ...asked, kind: 'read', query: checked.statement, result: null, busy: null };
      } else {
        const checked = changeRequestProblem(req.sql);
        if ('problem' in checked)
          return { ok: false, text: `Data request refused: ${checked.problem}.` };
        // Asked although the user lets changes run: the agent read outside
        // text.
        const guarded = access === 'all' && opts.guarded?.() === true;
        if (access === 'all' && !guarded) return changeNow({ ...asked, list: checked.statements });
        if (guarded)
          deps.log?.(
            `Data request "${req.title}" waits for you although changes may run without ` +
              'asking: the AI has read text from outside in this conversation.',
          );
        p = {
          ...asked,
          kind: 'change',
          statements: checked.statements.length,
          list: checked.statements,
          tried: null,
          busy: null,
          guarded,
        };
      }
      if (pending) {
        const before = pending;
        settle(
          before,
          {
            ok: true,
            text:
              before.kind === 'read'
                ? `The read request "${before.title}" was replaced by a newer one before the user decided: nothing was shared.`
                : `The data request "${before.title}" was replaced by a newer one before the user decided: it changed nothing.`,
          },
          { remember: false },
        );
      }
      pending = p;
      notify();
      return wait(p, opts.waitMs, opts.signal);
    },

    async tryIt(id) {
      const p = current(id);
      if (!p) return { ok: false, reason: 'gone' };
      if (p.busy) return { ok: false, reason: 'busy' };
      if (p.kind === 'read') {
        // The query, on a copy: what the user looks at before sharing.
        p.busy = 'read';
        notify();
        let result: DataReadResult;
        const context = user();
        try {
          const outcome = await readQuery({
            lang: context.getCurrentLang(),
            dbPath: deps.dbPath(),
            sql: p.query,
            snapshot: deps.snapshot,
            reader: deps.reader,
          });
          result = outcome.ok
            ? {
                ok: true,
                columns: outcome.columns,
                rows: outcome.rows,
                total: outcome.total,
                cut: outcome.cut,
                textsCut: outcome.textsCut,
                hidden: outcome.hidden,
                hasText: outcome.hasText,
              }
            : { ok: false, error: failureText(context, outcome) };
        } catch (err) {
          result = { ok: false, error: errorText(err) };
        }
        p.busy = null;
        p.result = result;
        if (pending === p) notify();
        return { ok: true };
      }
      p.busy = 'try';
      notify();
      let tried: DataTryResult;
      const context = user();
      try {
        const outcome = await tryChange({
          lang: context.getCurrentLang(),
          dbPath: deps.dbPath(),
          statements: p.list,
          snapshot: deps.snapshot,
          runner: deps.runner,
        });
        tried = outcome.ok
          ? { ok: true, tables: outcome.tables }
          : { ok: false, error: failureText(context, outcome) };
      } catch (err) {
        tried = { ok: false, error: errorText(err) };
      }
      p.busy = null;
      p.tried = tried;
      if (pending === p) notify();
      return { ok: true };
    },

    async run(id) {
      const p = current(id);
      if (!p) return { ok: false, reason: 'gone' };
      if (p.busy) return { ok: false, reason: 'busy' };
      if (p.kind !== 'change')
        return { ok: false, reason: 'failed', error: 'a read request is shared, never run' };
      p.busy = 'run';
      notify();
      const outcome = await runOnData(p, false);
      p.busy = null;
      if (outcome === null) {
        if (pending === p) notify();
        return { ok: false, reason: 'busy' };
      }
      if (!outcome.ok) {
        const error = failureText(user(), outcome);
        // The agent is told, and the request is over: it can ask again with
        // one that works.
        settle(p, {
          ok: false,
          text: `The user ran the data request "${p.title}", and it FAILED - nothing was changed: ${failureText(AGENT_TEXT, outcome)}.`,
        });
        notify();
        return { ok: false, reason: 'failed', error };
      }
      deps.log?.(`Data request run: "${p.title}" (${effectText(outcome.tables)}).`);
      settle(p, {
        ok: true,
        text:
          `The user ran the data request "${p.title}". Rows: ${effectText(outcome.tables)}. ` +
          'The app was restarted on the changed data; the user can still undo the request.',
      });
      notify();
      return { ok: true };
    },

    share(id) {
      const p = current(id);
      if (!p) return { ok: false, reason: 'gone' };
      if (p.busy) return { ok: false, reason: 'busy' };
      if (p.kind !== 'read' || !p.result?.ok)
        return {
          ok: false,
          reason: 'failed',
          error: user().t(
            'there are no rows to share: the query has not run, or it failed',
            "il n'y a aucune ligne à partager : la requête n'a pas été exécutée, ou elle a échoué",
            'es gibt keine Zeilen zum Teilen: Die Abfrage wurde nicht ausgeführt oder ist fehlgeschlagen',
            'no hay filas que compartir: la consulta no se ejecutó o falló',
            '共有する行がありません：クエリが実行されていないか、失敗しました',
          ),
        };
      deps.log?.(
        `Data read shared with the AI: "${p.title}" (${rowsCountText(p.result)})` +
          `${hiddenNote(p.result.hidden)}.`,
      );
      settle(
        p,
        { ok: true, text: sharedRowsText(p.title, p.result) },
        {
          afterDelivery: {
            ok: true,
            text:
              `The user shared the rows of the read request "${p.title}" with you in an earlier ` +
              'answer. To see them again, make a new read request.',
          },
        },
      );
      notify();
      return { ok: true };
    },

    decline(id) {
      const p = current(id);
      if (!p) return { ok: false, reason: 'gone' };
      if (p.busy) return { ok: false, reason: 'busy' };
      if (p.kind === 'read') {
        const failed = p.result && !p.result.ok ? p.result.error : '';
        settle(p, {
          ok: true,
          text:
            `The user did NOT share the rows of the read request "${p.title}": you have none of them.` +
            (failed
              ? ` They looked first, and the query fails on a copy of their data: ${failed}.`
              : ' Do not ask for the same rows again unless they tell you to.' + AFTER_A_NO),
        });
        notify();
        return { ok: true };
      }
      const failedTry = p.tried && !p.tried.ok ? p.tried.error : '';
      settle(p, {
        ok: true,
        text:
          `The user DECLINED the data request "${p.title}": nothing was changed.` +
          (failedTry
            ? ` They tried it first on a copy of the data, and it failed: ${failedTry}.`
            : ' Do not ask for the same change again unless they tell you to.' + AFTER_A_NO),
      });
      notify();
      return { ok: true };
    },

    async undo(id) {
      const d = done();
      if (!d || d.id !== id) return { ok: false, reason: 'gone' };
      if (pending?.busy) return { ok: false, reason: 'busy' };
      let aside: string | null;
      try {
        aside = await deps.withAppStopped(() =>
          undoChange({
            lang: user().getCurrentLang(),
            dbPath: deps.dbPath(),
            storeDir: deps.storeDir(),
            snapshot: deps.snapshot,
            now: new Date(now()),
          }),
        );
      } catch (err) {
        notify();
        return { ok: false, reason: 'failed', error: errorText(err) };
      }
      if (aside === null) return { ok: false, reason: 'busy' };
      deps.log?.(
        `Data request undone: "${d.title}". The data as it was before the undo is kept 30 days in ${aside}`,
      );
      lastAfter = null;
      lastResult = {
        ok: true,
        text: `The user UNDID the data request "${d.title}": the data is as it was before it ran.`,
      };
      notify();
      return { ok: true };
    },

    hideDone(id) {
      const d = done();
      if (!d || d.id !== id) return;
      hideUndo(deps.storeDir(), now());
      notify();
    },
  };
}
