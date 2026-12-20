// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end: the built-in assistant reproduces a bug itself with a THROWAWAY
// COPY of the app (app-repro.ts, repro-driver.ts, the app_repro tool). A fake
// Anthropic Messages API (a DEV core sends the API-key calls to
// TWEAKABLE_DEV_ANTHROPIC_BASE_URL) scripts the model's turn: start a copy ->
// screenshot -> close the first-launch welcome dialog (a fresh copy shows it,
// like the user's app does) and wait for it to close -> type a note title ->
// Enter -> read the page -> stop. Checked from the requests the model receives:
// the copy started inside the sandbox, the screenshot arrived as an IMAGE (a
// real PNG of the app), the typed note is on the copy's page - and the USER's
// app is untouched (its data.db has no such note), and nothing of the copy is
// left once it stopped. Linux (the copy runs in the Landlock cage's own network
// namespace), Windows (its own AppContainer + the cage-pipe-shim) and macOS
// (under sandbox-exec, from a clone of the app bundle).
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

const NOTE = 'E2E repro note';
/**
 * The model's turn, one tool call per request; then a closing text.
 */
const SCRIPT: Record<string, unknown>[] = [
  { action: 'start' },
  { action: 'screenshot' },
  { action: 'click', text: 'Explore first' },
  { action: 'wait', text: 'Explore first', gone: true },
  { action: 'type', selector: 'input[placeholder^="New note"]', value: NOTE },
  { action: 'press', key: 'Enter' },
  { action: 'text' },
  { action: 'logs' },
  { action: 'stop' },
];

interface ToolResult {
  text: string;
  images: string[];
}

/**
 * The fake API: streams a tool_use for the next SCRIPT step (or the closing
 * text), and records the tool_result the model received for each step.
 */
function startFakeAnthropic(script: Record<string, unknown>[] = SCRIPT): Promise<{
  url: string;
  results: ToolResult[];
  close: () => void;
}> {
  const results: ToolResult[] = [];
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
      if (!json.stream || !json.tools?.some((t) => t.name === 'app_repro')) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'msg_t',
            type: 'message',
            role: 'assistant',
            model: 'fake',
            content: [{ type: 'text', text: 'Repro test' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
        return;
      }
      const toolResults: ToolResult[] = [];
      for (const m of json.messages ?? []) {
        if (!Array.isArray(m.content)) continue;
        for (const part of m.content as { type: string; content?: unknown }[]) {
          if (part.type !== 'tool_result') continue;
          const inner = Array.isArray(part.content)
            ? (part.content as { type: string; text?: string; source?: { data?: string } }[])
            : [{ type: 'text', text: String(part.content ?? '') }];
          toolResults.push({
            text: inner
              .filter((p) => p.type === 'text')
              .map((p) => p.text ?? '')
              .join('\n'),
            images: inner.filter((p) => p.type === 'image').map((p) => p.source?.data ?? ''),
          });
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
        ev('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: `toolu_${step}`, name: 'app_repro', input: {} },
        });
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(script[step]) },
        });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', {
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 1 },
        });
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: 'I reproduced it in a throwaway copy.' },
        });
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

test('the assistant starts, sees, drives and stops a throwaway copy of the app', async () => {
  test.skip(
    process.platform !== 'linux' && process.platform !== 'win32' && process.platform !== 'darwin',
    'the throwaway app copy runs on Linux, Windows and macOS',
  );
  test.setTimeout(240_000);
  const fake = await startFakeAnthropic();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-app-repro-e2e-'));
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
    await composer.fill('Adding a note does nothing - can you check?');
    await composer.press('Enter');

    await expect(a.getByText('I reproduced it in a throwaway copy.')).toBeVisible({
      timeout: 180_000,
    });
    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.text.slice(0, 600)}`).join('\n---\n');
    expect(r.length, steps).toBe(SCRIPT.length);
    // start: inside the sandbox, from the current files, the user's app
    // untouched.
    expect(r[0].text).toContain('Started a throwaway copy of the app');
    expect(r[0].text).toContain('inside the sandbox');
    expect(r[0].text).toMatch(/window \d+: "Tweakable starter app"/);
    // screenshot: the model got an IMAGE (a real PNG), not text.
    expect(r[1].images.length).toBe(1);
    const png = Buffer.from(r[1].images[0], 'base64');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.length).toBeGreaterThan(10_000);
    expect(r[2].text, steps).toContain('Clicked <button> "Explore first"');
    // What the copy answers comes as a block of outside text (outside-text.ts).
    expect(r[3].text, steps).toMatch(
      /^<outside-text-[0-9a-f]{12} from="the app copy">\nGone: the text "Explore first"/,
    );
    expect(r[4].text).toContain('Typed 14 character(s)');
    expect(r[4].text).toContain(`holding "${NOTE}"`);
    expect(r[5].text).toContain('Pressed Enter');
    // The note exists on the COPY's page...
    expect(r[6].text, steps).toContain(NOTE);
    // "Started" waited for the page to settle (hydrated), so the click above
    // was not lost.
    expect(r[7].text, steps).toMatch(/\[repro\] the page settled after \d+ ms/);
    expect(r[8].text).toContain('Stopped the app copy');
    // ...and never in the user's own data.
    const db = new DatabaseSync(path.join(dataDirFor(userData), 'data.db'), { readOnly: true });
    try {
      const row = db.prepare('select count(*) as n from notes where title = ?').get(NOTE) as {
        n: number;
      };
      expect(row.n).toBe(0);
    } finally {
      db.close();
    }
    // Nothing of the copy is left: its instance folder + its temp folder are
    // removed. macOS keeps the clone of the app bundle the copies run from
    // (app-repro.ts macReproBundle) and uses /tmp.
    const reproRoot = path.join(userData, 'apps', APP_ID, 'repro');
    const left = fs.existsSync(reproRoot) ? fs.readdirSync(reproRoot) : [];
    expect(left.filter((n) => n !== 'bundle')).toEqual([]);
    if (process.platform === 'darwin') {
      expect(fs.readdirSync(path.join(reproRoot, 'bundle')).some((n) => n.endsWith('.app'))).toBe(
        true,
      );
    }
    const tmpRoot = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
    expect(fs.readdirSync(tmpRoot).filter((n) => n.startsWith('twk-repro-'))).toEqual([]);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/**
 * The assistant has no access to the app's data (app-data-dir.ts): its copy
 * starts empty, and a copy of the data is the USER's to give, asked in a native
 * box at every start.
 */
const PRIVATE_NOTE = 'e2e private note';
const DATA_SCRIPT: Record<string, unknown>[] = [
  { action: 'start', data: 'copy' }, // the user says no
  { action: 'start', data: 'copy' }, // the user says yes
  { action: 'logs' },
];

test('a copy of the data in the throwaway copy: only with the user yes, asked each time', async () => {
  test.skip(
    process.platform !== 'linux' && process.platform !== 'win32' && process.platform !== 'darwin',
    'the throwaway app copy runs on Linux, Windows and macOS',
  );
  test.setTimeout(240_000);
  const fake = await startFakeAnthropic(DATA_SCRIPT);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-app-repro-data-'));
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
    const userDb = new DatabaseSync(path.join(dataDirFor(userData), 'data.db'));
    try {
      userDb
        .prepare(
          'insert into notes (title, color, board_w, created_at, updated_at) values (?, ?, ?, ?, ?)',
        )
        .run(PRIVATE_NOTE, 'yellow', 200, Date.now(), Date.now());
    } finally {
      userDb.close();
    }
    // The "copy of your data?" box: the user says no the first time, yes the
    // second (button 1 = Allow once), never "always".
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { e2eDataAsks: string[] };
      g.e2eDataAsks = [];
      (dialog as unknown as { showMessageBox: unknown }).showMessageBox = async (
        ...args: unknown[]
      ) => {
        const opts = (args.length > 1 ? args[1] : args[0]) as { message?: string };
        g.e2eDataAsks.push(opts.message ?? '');
        return { response: g.e2eDataAsks.length === 1 ? 0 : 1, checkboxChecked: false };
      };
    });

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
    await composer.fill('My notes look wrong - can you check with my data?');
    await composer.press('Enter');
    await expect(a.getByText('I reproduced it in a throwaway copy.')).toBeVisible({
      timeout: 180_000,
    });

    const r = fake.results;
    const steps = r.map((x, i) => `#${i} ${x.text.slice(0, 600)}`).join('\n---\n');
    expect(r.length, steps).toBe(DATA_SCRIPT.length);
    // No: nothing starts, and the agent is told to go on without the data.
    expect(r[0].text, steps).toContain('The user did not allow a copy of their data');
    // Yes: the copy runs on a copy of the data.
    expect(r[1].text, steps).toContain('Started a throwaway copy of the app');
    expect(r[1].text, steps).toContain('with a copy of its data');
    expect(r[2].text, steps).toContain("a copy of the app's data, allowed by the user: data.db");
    // Asked both times, in the core's own box.
    const asks = await app.evaluate(
      () => (globalThis as unknown as { e2eDataAsks: string[] }).e2eDataAsks,
    );
    expect(asks.length, steps).toBe(2);
    expect(asks[0]).toContain('copy of your data');

    // The running copy holds the note - in ITS database, a copy made by the
    // core: the agent's own folder (the work tree) still has no data file.
    const reproRoot = path.join(userData, 'apps', APP_ID, 'repro');
    const instances = fs.readdirSync(reproRoot).filter((n) => /^r-[0-9a-f]+$/.test(n));
    expect(instances.length, steps).toBe(1);
    const copyDb = new DatabaseSync(path.join(reproRoot, instances[0], 'app', 'data.db'), {
      readOnly: true,
    });
    try {
      const row = copyDb
        .prepare('select count(*) as n from notes where title = ?')
        .get(PRIVATE_NOTE) as { n: number };
      expect(row.n).toBe(1);
    } finally {
      copyDb.close();
    }
    for (const name of ['data.db', 'app-prefs.json', 'window-state.json'])
      expect(fs.existsSync(path.join(home, 'app', name)), name).toBe(false);

    // The per-app "always allow": off by default, kept once set, and only the
    // assistant window (the shell) can set it.
    type ShellData = {
      getReproDataCopy(): Promise<boolean>;
      setReproDataCopy(on: boolean): Promise<boolean>;
    };
    expect(
      await a.evaluate(() => (window as unknown as { shell: ShellData }).shell.getReproDataCopy()),
    ).toBe(false);
    expect(
      await a.evaluate(() =>
        (window as unknown as { shell: ShellData }).shell.setReproDataCopy(true),
      ),
    ).toBe(true);
    expect(
      await a.evaluate(() => (window as unknown as { shell: ShellData }).shell.getReproDataCopy()),
    ).toBe(true);
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
