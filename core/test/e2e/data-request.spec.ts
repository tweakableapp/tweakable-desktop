// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: what the built-in assistant may ask about the app's data, which
// it cannot open (data-request.ts, the data_request tool). A fake Anthropic
// Messages API (a DEV core sends the API-key calls to
// TWEAKABLE_DEV_ANTHROPIC_BASE_URL) scripts the model's turn: ask for the
// schema -> open the EMPTY database the answer names, from the caged `run` tool
// -> try to open the user's real database from there. Checked from the results
// the model receives: the shape is the real one (read by the core's own
// SQLite), no row of the user's is in the answer or in the empty database, the
// empty database works inside the cage (read + write) with the migration
// record in it, and the real database is refused by the cage and unchanged.
//
// Then a CHANGE request, decided by the user in the Assistant window: the
// banner, the dialog (the AI's words, the SQL), Try it (the rows before and
// after, on a copy - the data untouched), Run (the app restarts on the changed
// data, the model is told the rows per table and nothing else), a second
// request declined, the banner's Undo kept ("Keep it"), the banner closed, and
// the Undo from Settings > Containment "Your data" (the data back as it was,
// what it replaced set aside).
//
// Then a READ request: the banner, the rows the query finds shown in the
// dialog FIRST (read on a copy), Share with the AI (the model gets exactly
// those rows), a second one looked at and not shared (the model gets no row),
// and the notes unchanged.
//
// Then WITHOUT ASKING (data-access.ts): the user's choice in Settings >
// Containment is confirmed in a native box (Cancel keeps "Ask me every time");
// once allowed, a read gives the model its rows and two changes run at once -
// no request waits - and the banner says so afterwards, with ONE Undo that
// takes both changes back.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import {
  launchCore,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  APP_ID,
  dataDirFor,
} from './core-harness';

type Bridge = { assistant: { setConfig: (p: Record<string, unknown>) => Promise<unknown> } };

const PRIVATE_NOTE = 'e2e private note about the worms';
const CLOSING = 'I looked at the shape of your data, never at the data.';
const EMPTY_DB_RE = /^(.*[\\/]run-scratch[\\/]empty-data\.db)$/m;

/**
 * Run in the cage: the empty database, read then written.
 */
const TRY_EMPTY_DB = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
const count = (t) => db.prepare('select count(*) as n from ' + t).get().n;
const before = count('notes');
db.exec("insert into notes (title, color, board_w, created_at, updated_at) values ('tried', 'yellow', 200, 1, 1)");
console.log('EMPTYDB notes=' + before + ' migrations=' + count('_migrations') + ' after=' + count('notes'));
`;

/**
 * Run in the cage: the user's real database, by SQLite and as a plain file.
 */
const TRY_REAL_DB = `
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  console.log('OPENED ' + db.prepare('select count(*) as n from notes').get().n);
} catch (e) {
  console.log('SQLITE-REFUSED');
}
try {
  console.log('READ ' + fs.readFileSync(process.argv[1]).length);
} catch (e) {
  console.log('FILE-REFUSED');
}
`;

interface Step {
  tool: string;
  input: Record<string, unknown>;
}

/**
 * The model's turn: each step is built from the results so far (the second one
 * needs the path the first answered).
 */
const SCRIPT: ((results: string[]) => Step)[] = [
  () => ({ tool: 'data_request', input: { action: 'schema' } }),
  (r) => ({
    tool: 'run',
    input: { command: 'node', args: ['-e', TRY_EMPTY_DB, EMPTY_DB_RE.exec(r[0])?.[1] ?? ''] },
  }),
  (r) => {
    const empty = EMPTY_DB_RE.exec(r[0])?.[1] ?? '';
    const real = path.join(path.dirname(path.dirname(empty)), 'data', 'data.db');
    return { tool: 'run', input: { command: 'node', args: ['-e', TRY_REAL_DB, real] } };
  },
];

/**
 * The fake API: streams a tool_use for the next SCRIPT step (or the closing
 * text), and records the tool_result the model received for each step.
 */
function startFakeAnthropic(
  script: ((results: string[]) => Step)[] = SCRIPT,
  closing: string = CLOSING,
): Promise<{ url: string; results: string[]; close: () => void }> {
  const results: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const json = JSON.parse(body || '{}') as {
        stream?: boolean;
        messages?: { role: string; content: unknown }[];
        tools?: { name: string }[];
      };
      // A non-streamed call (the conversation title, a summary): a plain text
      // answer.
      if (!json.stream || !json.tools?.some((t) => t.name === 'data_request')) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'msg_t',
            type: 'message',
            role: 'assistant',
            model: 'fake',
            content: [{ type: 'text', text: 'Data request test' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
        return;
      }
      const toolResults: string[] = [];
      for (const m of json.messages ?? []) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content as { type: string; content?: unknown }[]) {
          if (part.type !== 'tool_result') continue;
          const inner = Array.isArray(part.content)
            ? (part.content as { type: string; text?: string }[])
            : [{ type: 'text', text: String(part.content ?? '') }];
          toolResults.push(
            inner
              .filter((p) => p.type === 'text')
              .map((p) => p.text ?? '')
              .join('\n'),
          );
        }
      }
      results.splice(0, results.length, ...toolResults);
      const step = toolResults.length;
      res.setHeader('content-type', 'text/event-stream');
      const ev = (type: string, data: Record<string, unknown>) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev('message_start', {
        message: {
          id: `msg_${step}`,
          type: 'message',
          role: 'assistant',
          model: 'fake',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      if (step < script.length) {
        const next = script[step](toolResults);
        ev('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: `toolu_${step}`, name: next.tool, input: {} },
        });
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.input) },
        });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', {
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 1 },
        });
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: closing } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 1 },
        });
      }
      ev('message_stop', {});
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}/v1`, results, close: () => server.close() });
    });
  });
}

test('the assistant asks for the schema, works on the empty database, never opens the data', async () => {
  test.skip(
    process.platform !== 'linux' && process.platform !== 'win32' && process.platform !== 'darwin',
    'the caged run tool exists on Linux, Windows and macOS',
  );
  test.setTimeout(240_000);
  const fake = await startFakeAnthropic();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-request-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_DEV_ANTHROPIC_BASE_URL: fake.url },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    // The user's own data: a note only their database holds.
    const realDbPath = path.join(dataDirFor(userData), 'data.db');
    const userDb = new DatabaseSync(realDbPath);
    let migrations = 0;
    let shape: string[] = [];
    try {
      userDb
        .prepare(
          'insert into notes (title, color, board_w, created_at, updated_at) values (?, ?, ?, ?, ?)',
        )
        .run(PRIVATE_NOTE, 'yellow', 200, Date.now(), Date.now());
      migrations = (userDb.prepare('select count(*) as n from _migrations').get() as { n: number })
        .n;
      shape = (
        userDb
          .prepare(
            "select sql from sqlite_schema where sql is not null and name not like 'sqlite_%'",
          )
          .all() as { sql: string }[]
      ).map((o) => o.sql);
    } finally {
      userDb.close();
    }
    expect(migrations).toBeGreaterThan(0);

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({
        billing: 'key',
        provider: 'anthropic',
        key: 'sk-e2e-test-key',
        techLevel: 'developer',
      }),
    );
    await a.reload();
    const composer = a.locator('textarea.a-composebox');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill('Add a "pinned" column to my notes.');
    await composer.press('Enter');
    await expect(a.getByText(CLOSING)).toBeVisible({ timeout: 180_000 });

    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.slice(0, 1500)}`).join('\n---\n');
    expect(r.length, steps).toBe(SCRIPT.length);
    // schema: every statement of the real database (read by the core's own
    // SQLite), the path of the empty database, and no row.
    for (const sql of shape) expect(r[0], steps).toContain(`${sql};`);
    expect(r[0], steps).toContain('-- table: "notes"');
    const emptyDb = path.join(userData, 'apps', APP_ID, 'run-scratch', 'empty-data.db');
    expect(EMPTY_DB_RE.exec(r[0])?.[1], steps).toBe(emptyDb);
    expect(r[0], steps).toContain(`only the ${migrations} _migrations row`);
    expect(r[0], steps).not.toContain('Not in the empty database');
    expect(r.join('\n'), steps).not.toContain(PRIVATE_NOTE);
    // The empty database works inside the cage: read, then written, with the
    // migration record in it and no note.
    // (A result quotes its command first: the printed lines are matched whole.)
    expect(r[1], steps).toMatch(
      new RegExp(`^EMPTYDB notes=0 migrations=${migrations} after=1$`, 'm'),
    );
    // The real one is refused there, by SQLite and as a file.
    expect(r[2], steps).toMatch(/^SQLITE-REFUSED$/m);
    expect(r[2], steps).toMatch(/^FILE-REFUSED$/m);
    expect(r[2], steps).not.toMatch(/^OPENED \d/m);
    expect(r[2], steps).not.toMatch(/^READ \d/m);

    // On disk: the empty database holds what the agent entered and nothing of
    // the user's; the user's database holds their note and nothing of the
    // agent's.
    expect(fs.readFileSync(emptyDb).includes(PRIVATE_NOTE)).toBe(false);
    const titles = (file: string): string[] => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return (db.prepare('select title from notes order by id').all() as { title: string }[]).map(
          (n) => n.title,
        );
      } finally {
        db.close();
      }
    };
    expect(titles(emptyDb)).toEqual(['tried']);
    expect(titles(realDbPath)).toContain(PRIVATE_NOTE);
    expect(titles(realDbPath)).not.toContain('tried');
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const RENAMED = 'Renamed on request';
const CHANGE_CLOSING = 'One request ran, the other you declined.';
/**
 * The model's turn: a change request the user runs, then one they decline.
 */
const CHANGE_SCRIPT: ((results: string[]) => Step)[] = [
  () => ({
    tool: 'data_request',
    input: {
      action: 'change',
      title: 'Rename your private note',
      explanation:
        'You asked for a clearer title. This renames that one note; nothing else changes.',
      sql: `UPDATE notes SET title = '${RENAMED}' WHERE title = '${PRIVATE_NOTE}'`,
    },
  }),
  () => ({
    tool: 'data_request',
    input: {
      action: 'change',
      title: 'Delete every note',
      explanation: 'This removes all your notes.',
      sql: 'DELETE FROM notes',
    },
  }),
];

test('a change request: the user tries it, runs it, declines another, and undoes the first', async () => {
  test.setTimeout(300_000);
  const fake = await startFakeAnthropic(CHANGE_SCRIPT, CHANGE_CLOSING);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-change-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_DEV_ANTHROPIC_BASE_URL: fake.url },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const realDbPath = path.join(dataDirFor(userData), 'data.db');
    const store = path.join(userData, 'apps', APP_ID);
    const titles = (): string[] => {
      const db = new DatabaseSync(realDbPath, { readOnly: true });
      try {
        return (db.prepare('select title from notes order by id').all() as { title: string }[]).map(
          (n) => n.title,
        );
      } finally {
        db.close();
      }
    };
    const userDb = new DatabaseSync(realDbPath);
    try {
      userDb
        .prepare(
          'insert into notes (title, color, board_w, created_at, updated_at) values (?, ?, ?, ?, ?)',
        )
        .run(PRIVATE_NOTE, 'yellow', 200, Date.now(), Date.now());
    } finally {
      userDb.close();
    }
    const before = titles();
    expect(before).toContain(PRIVATE_NOTE);

    let conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({
        billing: 'key',
        provider: 'anthropic',
        key: 'sk-e2e-test-key',
        techLevel: 'developer',
      }),
    );
    await a.reload();
    const composer = a.locator('textarea.a-composebox');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill('Give my private note a clearer title.');
    await composer.press('Enter');

    // The request waits in the Assistant window, in the AI's words; nothing
    // has changed.
    const banner = a.locator('.a-data-request');
    await expect(banner).toBeVisible({ timeout: 60_000 });
    await expect(banner).toContainText('The assistant asks to change your data');
    await expect(banner).toContainText('Rename your private note');
    expect(titles()).toEqual(before);
    await banner.getByRole('button', { name: 'Review the request' }).click();
    const dialog = a.getByRole('alertdialog');
    await expect(dialog).toContainText('The assistant asks to change your data');
    await expect(dialog).toContainText('Written by the AI');
    await expect(dialog).toContainText('This renames that one note; nothing else changes.');
    // The X of the top bar decides nothing: the request stays, with its banner.
    await dialog.getByRole('button', { name: 'Close - decide later' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(banner).toContainText('Rename your private note');
    expect(titles()).toEqual(before);
    await banner.getByRole('button', { name: 'Review the request' }).click();
    await dialog.locator('.a-dr-sql summary').click();
    await expect(dialog.locator('.a-dr-sql pre')).toHaveText(
      `UPDATE notes SET title = '${RENAMED}' WHERE title = '${PRIVATE_NOTE}'`,
    );

    // Try it: the rows it would change, before and after - on a copy.
    await dialog.getByRole('button', { name: 'Try it' }).click();
    const tried = dialog.locator('.a-dr-tried');
    await expect(tried).toContainText('nothing is changed yet', { timeout: 60_000 });
    await expect(tried).toContainText('notes: 1 changed');
    await expect(tried.locator('tr.a-dr-was')).toContainText(PRIVATE_NOTE);
    await expect(tried.locator('tr.a-dr-now')).toContainText(RENAMED);
    await expect(tried.locator('tr.a-dr-now td.a-dr-diff')).toHaveText(RENAMED);
    expect(titles()).toEqual(before);
    expect(fs.existsSync(path.join(store, 'data-request-undo'))).toBe(false);

    // Run: the data saved, the app restarted on the changed data.
    await appBrowser.close().catch(() => {});
    appBrowser = null;
    await dialog.getByRole('button', { name: 'Run', exact: true }).click();
    const doneBanner = a.locator('.a-data-done');
    await expect(doneBanner).toBeVisible({ timeout: 120_000 });
    await expect(doneBanner).toContainText('Your data was changed');
    await expect(doneBanner).toContainText('notes: 1 changed');
    expect(titles()).toEqual(before.map((t) => (t === PRIVATE_NOTE ? RENAMED : t)));
    expect(fs.existsSync(path.join(store, 'data-request-undo', 'data.db'))).toBe(true);
    conn = await connectAppPage(debugPort, 90_000);
    appBrowser = conn.browser;
    await expect(conn.page.getByText(RENAMED).first()).toBeVisible({ timeout: 60_000 });

    // The model's second request: the user declines it.
    await expect(banner).toContainText('Delete every note', { timeout: 60_000 });
    await banner.getByRole('button', { name: 'Review the request' }).click();
    await expect(dialog).toContainText('This removes all your notes.');
    await dialog.getByRole('button', { name: "Don't run" }).click();
    await expect(banner).toHaveCount(0);
    await expect(a.getByText(CHANGE_CLOSING)).toBeVisible({ timeout: 60_000 });

    // What the model was told: the rows per table, the decline - and no row.
    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.slice(0, 800)}`).join('\n---\n');
    expect(r.length, steps).toBe(CHANGE_SCRIPT.length);
    expect(r[0], steps).toContain('The user ran the data request "Rename your private note"');
    expect(r[0], steps).toContain('Rows: notes: 1 changed.');
    expect(r[0], steps).not.toContain('yellow');
    expect(r[1], steps).toContain('The user DECLINED the data request "Delete every note"');
    expect(r[1], steps).toContain('nothing was changed');
    expect(titles().length).toBe(before.length);

    // The banner's Undo asks first: "Keep it" changes nothing.
    await doneBanner.getByRole('button', { name: 'Undo...' }).click();
    await expect(dialog).toContainText('Undo this change to your data?');
    await expect(dialog).toContainText('Everything entered in the app since then');
    await dialog.getByRole('button', { name: 'Keep it' }).click();
    await expect(dialog).toHaveCount(0);
    expect(titles()).toEqual(before.map((t) => (t === PRIVATE_NOTE ? RENAMED : t)));
    // OK closes the banner; the Undo stays in Settings > Containment.
    await doneBanner.getByRole('button', { name: 'OK' }).click();
    await expect(doneBanner).toHaveCount(0);
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Containment$/ }).click();
    const lastChange = a.locator('.a-data-last');
    await expect(lastChange).toContainText('Last change to your data', { timeout: 15_000 });
    await expect(lastChange).toContainText('"Rename your private note", run on');
    await expect(lastChange).toContainText('at the request of the assistant. It can be undone');
    await expect(lastChange.locator('.a-data-effect')).toHaveText('notes: 1 changed');
    await expect(lastChange).toContainText('It can be undone until');

    // Undo it from there: the data is back as it was, and what it replaced is
    // set aside.
    await appBrowser.close().catch(() => {});
    appBrowser = null;
    await lastChange.getByRole('button', { name: 'Undo...' }).click();
    await expect(dialog).toContainText('Undo this change to your data?');
    await dialog.getByRole('button', { name: 'Undo the change' }).click();
    await expect(lastChange).toHaveCount(0, { timeout: 120_000 });
    await expect(dialog).toHaveCount(0);
    expect(titles()).toEqual(before);
    expect(fs.existsSync(path.join(store, 'data-request-undo'))).toBe(false);
    const aside = fs.readdirSync(path.join(store, 'data-before-move'));
    expect(aside.length).toBeGreaterThan(0);
    conn = await connectAppPage(debugPort, 90_000);
    appBrowser = conn.browser;
    await expect(conn.page.getByText(PRIVATE_NOTE).first()).toBeVisible({ timeout: 60_000 });
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const READ_CLOSING = 'I saw only the rows you shared.';

/**
 * The model's turn for the read requests: the titles of the notes (shared),
 * then their colors (not shared).
 */
const READ_SCRIPT: ((results: string[]) => Step)[] = [
  () => ({
    tool: 'data_request',
    input: {
      action: 'read',
      title: 'The titles of your notes',
      explanation: 'To find the note whose title shows as a blank line.',
      sql: 'SELECT id, title FROM notes ORDER BY id',
    },
  }),
  () => ({
    tool: 'data_request',
    input: {
      action: 'read',
      title: 'The color of every note',
      explanation: 'To check the colors too.',
      sql: 'SELECT title, color FROM notes',
    },
  }),
];

test('a read request: the user sees the rows first, shares them, and does not share another', async () => {
  test.setTimeout(300_000);
  const fake = await startFakeAnthropic(READ_SCRIPT, READ_CLOSING);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-read-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_DEV_ANTHROPIC_BASE_URL: fake.url },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const realDbPath = path.join(dataDirFor(userData), 'data.db');
    const userDb = new DatabaseSync(realDbPath);
    try {
      userDb
        .prepare(
          'insert into notes (title, color, board_w, created_at, updated_at) values (?, ?, ?, ?, ?)',
        )
        .run(PRIVATE_NOTE, 'yellow', 200, Date.now(), Date.now());
    } finally {
      userDb.close();
    }
    const allRows = (): string => {
      const db = new DatabaseSync(realDbPath, { readOnly: true });
      try {
        return JSON.stringify(db.prepare('select * from notes order by id').all());
      } finally {
        db.close();
      }
    };
    const rowsBefore = allRows();

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({
        billing: 'key',
        provider: 'anthropic',
        key: 'sk-e2e-test-key',
        techLevel: 'developer',
      }),
    );
    await a.reload();
    const composer = a.locator('textarea.a-composebox');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill('One of my notes shows a blank title.');
    await composer.press('Enter');

    // The request waits, in the AI's words; nothing reached the model yet.
    const banner = a.locator('.a-data-request');
    await expect(banner).toBeVisible({ timeout: 60_000 });
    await expect(banner).toContainText('The assistant asks to see some of your data');
    await expect(banner).toContainText('The titles of your notes');
    await expect(banner).toContainText('Nothing is shared until you decide.');
    await banner.getByRole('button', { name: 'Review the request' }).click();
    const dialog = a.getByRole('alertdialog');
    await expect(dialog).toContainText('Written by the AI');
    await expect(dialog).toContainText('To find the note whose title shows as a blank line.');
    await dialog.locator('.a-dr-sql summary').click();
    await expect(dialog.locator('.a-dr-sql pre')).toHaveText(
      'SELECT id, title FROM notes ORDER BY id',
    );

    // The rows, read on a copy as the dialog opened: the user sees them first.
    const rowsTable = dialog.locator('.a-dr-read-rows');
    await expect(rowsTable).toContainText(PRIVATE_NOTE, { timeout: 60_000 });
    await expect(rowsTable.locator('th')).toHaveText(['id', 'title']);
    await expect(dialog.locator('.a-dr-read strong')).toContainText(/\d+ rows? found\./);
    await expect(dialog).toContainText('Sharing sends exactly these rows');
    expect(fake.results.length, 'the model waits: nothing given yet').toBe(0);
    await dialog.getByRole('button', { name: 'Share with the AI' }).click();
    await expect(dialog).toHaveCount(0);

    // The second request: looked at, not shared.
    await expect(banner).toContainText('The color of every note', { timeout: 60_000 });
    await banner.getByRole('button', { name: 'Review the request' }).click();
    await expect(dialog.locator('.a-dr-read-rows')).toContainText('yellow', { timeout: 60_000 });
    await dialog.getByRole('button', { name: "Don't share" }).click();
    await expect(banner).toHaveCount(0);
    await expect(a.getByText(READ_CLOSING)).toBeVisible({ timeout: 60_000 });

    // What the model was told: the rows the user saw and shared, then a no.
    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.slice(0, 800)}`).join('\n---\n');
    expect(r.length, steps).toBe(READ_SCRIPT.length);
    expect(r[0], steps).toContain(
      'The user SHARED the rows of the read request "The titles of your notes"',
    );
    expect(r[0], steps).toContain('Columns: ["id","title"]');
    expect(r[0], steps).toContain(JSON.stringify(PRIVATE_NOTE));
    expect(r[0], steps).not.toContain('yellow');
    expect(r[1], steps).toContain(
      'The user did NOT share the rows of the read request "The color of every note"',
    );
    expect(r[1], steps).not.toContain('yellow');
    expect(r[1], steps).not.toContain(PRIVATE_NOTE);
    // A read never changes the data.
    expect(allRows()).toBe(rowsBefore);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const AUTO_CLOSING = 'I read one row and made two changes, without asking.';
/**
 * The model's turn once the user lets its requests pass: a read, two changes.
 */
const AUTO_SCRIPT: ((results: string[]) => Step)[] = [
  () => ({
    tool: 'data_request',
    input: {
      action: 'read',
      title: 'Your private note',
      explanation: 'To see its title before renaming it.',
      sql: `SELECT title, color FROM notes WHERE title = '${PRIVATE_NOTE}'`,
    },
  }),
  () => ({
    tool: 'data_request',
    input: {
      action: 'change',
      title: 'Rename your private note',
      explanation: 'A clearer title for that one note.',
      sql: `UPDATE notes SET title = '${RENAMED}' WHERE title = '${PRIVATE_NOTE}'`,
    },
  }),
  () => ({
    tool: 'data_request',
    input: {
      action: 'change',
      title: 'Make it green',
      explanation: 'The color you asked for.',
      sql: `UPDATE notes SET color = 'green' WHERE title = '${RENAMED}'`,
    },
  }),
];

test('without asking: the choice is confirmed in a native box; then a read and two changes pass at once, with one Undo', async () => {
  test.setTimeout(300_000);
  const fake = await startFakeAnthropic(AUTO_SCRIPT, AUTO_CLOSING);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-data-auto-e2e-'));
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_DEV_ANTHROPIC_BASE_URL: fake.url },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;
  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));
    const realDbPath = path.join(dataDirFor(userData), 'data.db');
    const notes = (): { title: string; color: string }[] => {
      const db = new DatabaseSync(realDbPath, { readOnly: true });
      try {
        return (
          db.prepare('select title, color from notes order by id').all() as {
            title: string;
            color: string;
          }[]
        ).map((n) => ({ ...n }));
      } finally {
        db.close();
      }
    };
    const userDb = new DatabaseSync(realDbPath);
    try {
      userDb
        .prepare(
          'insert into notes (title, color, board_w, created_at, updated_at) values (?, ?, ?, ?, ?)',
        )
        .run(PRIVATE_NOTE, 'yellow', 200, Date.now(), Date.now());
    } finally {
      userDb.close();
    }
    const before = notes();
    // The native confirmation: Cancel the first time, Allow the second.
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { e2eAccessAsks: string[] };
      g.e2eAccessAsks = [];
      (dialog as unknown as { showMessageBox: unknown }).showMessageBox = async (
        ...args: unknown[]
      ) => {
        const opts = (args.length > 1 ? args[1] : args[0]) as { message?: string };
        g.e2eAccessAsks.push(opts.message ?? '');
        return { response: g.e2eAccessAsks.length === 1 ? 0 : 1, checkboxChecked: false };
      };
    });
    const asks = (): Promise<string[]> =>
      app.evaluate(() => (globalThis as unknown as { e2eAccessAsks: string[] }).e2eAccessAsks);

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const a = await assistantPage(app);
    await a.evaluate(() =>
      (window as unknown as Bridge).assistant.setConfig({
        billing: 'key',
        provider: 'anthropic',
        key: 'sk-e2e-test-key',
        techLevel: 'developer',
      }),
    );
    await a.reload();

    // Settings > Containment "Your data": "Ask me every time" until the user
    // says otherwise AND confirms it.
    await a.locator('button.a-icon[aria-label="Settings"]').click();
    await a.locator('.a-set-nav-item', { hasText: /^Containment$/ }).click();
    const choice = a.getByRole('radiogroup', {
      name: 'When the assistant asks to see or change your data',
    });
    const ask = choice.getByRole('radio', { name: /^Ask me every time/ });
    const all = choice.getByRole('radio', { name: /^Let it read and change without asking/ });
    await expect(ask).toBeChecked({ timeout: 15_000 });
    await all.click();
    await expect
      .poll(asks)
      .toEqual(["Let the assistant read and change this app's data without asking?"]);
    await expect(ask, 'Cancel in the box keeps the choice').toBeChecked();
    await expect(all).not.toBeChecked();
    await all.click();
    await expect.poll(async () => (await asks()).length).toBe(2);
    await expect(all).toBeChecked();
    // Narrowing it asks nothing; widening it again does.
    await choice.getByRole('radio', { name: /^Let it read without asking/ }).click();
    await expect(choice.getByRole('radio', { name: /^Let it read without asking/ })).toBeChecked();
    expect((await asks()).length).toBe(2);
    await all.click();
    await expect.poll(async () => (await asks()).length).toBe(3);
    await expect(all).toBeChecked();
    await a.getByRole('button', { name: 'Close settings' }).click();

    const composer = a.locator('textarea.a-composebox');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill('Rename my private note and make it green.');
    await composer.press('Enter');
    await expect(a.getByText(AUTO_CLOSING)).toBeVisible({ timeout: 120_000 });

    // No request waited; the model got the row and the two outcomes.
    await expect(a.locator('.a-data-request')).toHaveCount(0);
    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.slice(0, 800)}`).join('\n---\n');
    expect(r.length, steps).toBe(AUTO_SCRIPT.length);
    expect(r[0], steps).toContain('given without asking the user');
    expect(r[0], steps).toContain(JSON.stringify([PRIVATE_NOTE, 'yellow']));
    expect(r[1], steps).toContain('The data request "Rename your private note" ran without asking');
    expect(r[1], steps).toContain('Rows: notes: 1 changed.');
    expect(r[2], steps).toContain('The data request "Make it green" ran without asking');
    expect(notes()).toEqual(
      before.map((n) => (n.title === PRIVATE_NOTE ? { title: RENAMED, color: 'green' } : n)),
    );

    // The user is told afterwards: one banner for the two changes, one Undo.
    const doneBanner = a.locator('.a-data-done');
    await expect(doneBanner).toContainText('Your data was changed 2 times without asking');
    await expect(doneBanner).toContainText('The last change: "Make it green"');
    await expect(doneBanner).toContainText('Undo takes all 2 back');
    await appBrowser.close().catch(() => {});
    appBrowser = null;
    await doneBanner.getByRole('button', { name: 'Undo...' }).click();
    const dialog = a.getByRole('alertdialog');
    await expect(dialog).toContainText('Undo these 2 changes to your data?');
    await expect(dialog).toContainText('"Rename your private note" - notes: 1 changed');
    await expect(dialog).toContainText('"Make it green" - notes: 1 changed');
    await dialog.getByRole('button', { name: 'Undo the changes' }).click();
    await expect(doneBanner).toHaveCount(0, { timeout: 120_000 });
    expect(notes()).toEqual(before);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
