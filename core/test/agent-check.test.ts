// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-check.ts - the parts every agent's version test shares: one caged run
// (runCheckLaunch), launched again when the Windows in-cage forwarder lost its
// port; the fake Chat Completions API's reading of a request and its answer
// (requestToolNames, answerChatCompletion) and the strings of a tool's answer
// (stringsIn); and which files and folders no AppContainer may open
// (closedToContainers on an `icacls /save` listing, winItemsClosedToContainers
// on a real folder - Windows only).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import {
  CHECK_REPLY,
  answerChatCompletion,
  closedToContainers,
  parseChatRequest,
  requestToolNames,
  flagsUnknown,
  judgeCheck,
  runCheckLaunch,
  stringsIn,
  winItemsClosedToContainers,
} from '../src/agent-check.ts';
import { WIN_FORWARDER_FAILURE } from '../src/claude-code.ts';
import { translator } from '../src/i18n.ts';
import { removeDir } from './helpers.ts';

const en = translator('en');

test('runCheckLaunch: one run, cleaned up; a lost forwarder is launched again, three times at most', async () => {
  const cwd = os.tmpdir();
  const node = (code: string) => ({ file: process.execPath, args: ['-e', code], env: {} });
  const lost = `process.stderr.write(${JSON.stringify(`${WIN_FORWARDER_FAILURE} taken`)}); process.exit(8)`;
  let launches = 0;
  let cleanups = 0;
  const once = await runCheckLaunch({
    launch: () => ({
      ...node('console.log(process.env.DBG_MARK); process.exit(3)'),
      cleanup: () => cleanups++,
    }),
    cwd,
    timeoutMs: 20_000,
    tr: en,
    prepare: (cmd) => ({ ...cmd, env: { ...cmd.env, DBG_MARK: 'prepared' } }),
  });
  assert.deepEqual(once, { code: 3, output: 'prepared\n' });
  assert.equal(cleanups, 1);
  // An exit 8 without the forwarder's words is an answer, not a retry.
  const plain = await runCheckLaunch({
    launch: () => (launches++, node('process.exit(8)')),
    cwd,
    timeoutMs: 20_000,
    tr: en,
  });
  assert.equal(plain.code, 8);
  assert.equal(launches, 1);
  launches = 0;
  cleanups = 0;
  const second = await runCheckLaunch({
    launch: () => ({
      ...node(++launches === 1 ? lost : 'console.log("up")'),
      cleanup: () => cleanups++,
    }),
    cwd,
    timeoutMs: 20_000,
    tr: en,
  });
  assert.deepEqual(second, { code: 0, output: 'up\n' });
  assert.deepEqual([launches, cleanups], [2, 2]);
  launches = 0;
  const never = await runCheckLaunch({
    launch: () => (launches++, node(lost)),
    cwd,
    timeoutMs: 20_000,
    tr: en,
  });
  assert.equal(never.code, 8);
  assert.equal(launches, 3);
  const none = await runCheckLaunch({
    launch: () => {
      throw new Error('no helper');
    },
    cwd,
    timeoutMs: 20_000,
    tr: en,
  });
  const why = 'could not prepare the sandbox: Error: no helper';
  assert.deepEqual(none, { code: null, output: why, error: why });
});

test('closedToContainers: the names whose permission list names no AppContainer', () => {
  const cage = 'S-1-15-2-562490852-1822708671-1341556554-967198827-471425790-2358003464-3416408341';
  const listing = [
    // Inherited from a folder the cage was granted.
    'home',
    `D:AI(A;;0x1301ff;;;${cage})(A;OICIIO;DTSDGXGWGR;;;${cage})(A;OICIID;FA;;;SY)`,
    'home\\oidc_tokens.json',
    `D:AI(A;ID;0x1301ff;;;${cage})(A;ID;FA;;;SY)(A;ID;FA;;;BA)`,
    // Python's private folder and filelock's lock file, as they are made.
    'home\\pending-callbacks',
    'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)',
    'home\\.oidc_tokens.json.lock',
    'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)',
    // The same two with the cage shim's entry.
    'home\\private',
    `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)(A;OICI;0x1301ff;;;${cage})`,
    'home\\private.lock',
    `D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)(A;;0x1301ff;;;${cage})`,
    // All app packages; a user's SID is no container.
    'home\\shared',
    'D:(A;;0x1200a9;;;AC)(A;;FA;;;SY)',
    'home\\mine',
    'D:P(A;;FA;;;S-1-5-21-1111111111-2222222222-3333333333-1001)',
    '',
  ].join('\r\n');
  assert.deepEqual(closedToContainers(listing), [
    'home\\pending-callbacks',
    'home\\.oidc_tokens.json.lock',
    'home\\mine',
  ]);
  assert.deepEqual(closedToContainers(''), []);
});

test('winItemsClosedToContainers (Windows): a real folder, before and after app packages are let in', (t) => {
  if (process.platform !== 'win32') return t.skip('icacls and AppContainers are Windows-only');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-acl-test-'));
  t.after(() => removeDir(dir));
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'f.txt'), 'x');
  const base = path.basename(dir);

  // The temp folder's own list names the user, SYSTEM and Administrators.
  assert.deepEqual(winItemsClosedToContainers(dir), [base, `${base}\\sub`, `${base}\\sub\\f.txt`]);

  // "All application packages" (S-1-15-2-1) on the sub folder and below.
  const g = spawnSync('icacls', [path.join(dir, 'sub'), '/grant', '*S-1-15-2-1:(OI)(CI)RX'], {
    encoding: 'utf8',
  });
  assert.equal(g.status, 0, `${g.stdout}${g.stderr}`);
  assert.deepEqual(winItemsClosedToContainers(dir), [base]);
  assert.throws(() => winItemsClosedToContainers(path.join(dir, 'absent')), /icacls/);
});

test('parseChatRequest / requestToolNames: a JSON object only, the offered tool names', () => {
  const body = JSON.stringify({
    tools: [
      { function: { name: 'bash' } },
      { function: { name: 7 } },
      {},
      null,
      { function: { name: 'read_file' } },
    ],
  });
  assert.deepEqual(requestToolNames(body), ['bash', 'read_file']);
  for (const bad of ['not json', 'null', '5', '"text"', '{"tools": {"a": 1}}', '{}']) {
    assert.deepEqual(requestToolNames(bad), [], bad);
  }
  assert.equal(parseChatRequest('null'), null);
  assert.equal(parseChatRequest('5'), null);
  assert.deepEqual(parseChatRequest('{"stream": true}'), { stream: true });
});

test('stringsIn: every non-empty string of a value, one per line', () => {
  assert.equal(stringsIn('plain'), 'plain');
  assert.equal(stringsIn({ stdout: '/app\n', stderr: '', code: 0 }), '/app\n');
  assert.equal(stringsIn({ a: ['x', { b: 'y' }], c: null, d: {} }), 'x\ny');
  assert.equal(stringsIn(42), '');
  assert.equal(stringsIn(null), '');
});

/**
 * A ServerResponse stand-in that keeps what was written.
 */
function recorder(): { res: http.ServerResponse; status: () => number; text: () => string } {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
      return res;
    },
    write: (chunk: string) => {
      text += chunk;
      return true;
    },
    end: (chunk?: string) => {
      text += chunk ?? '';
      return res;
    },
  };
  return { res: res as unknown as http.ServerResponse, status: () => status, text: () => text };
}

/**
 * The JSON objects of an event stream's `data:` lines ([DONE] left out).
 */
function events(text: string): Record<string, unknown>[] {
  assert.ok(text.endsWith('data: [DONE]\n\n'));
  return text
    .split('\n\n')
    .filter((e) => e.startsWith('data: {'))
    .map((e) => JSON.parse(e.slice('data: '.length)) as Record<string, unknown>);
}

const CALL = { id: 'call-1', name: 'bash', args: { command: 'pwd' } };
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

test('answerChatCompletion: one JSON answer - the reply, or the scripted tool call', () => {
  const reply = recorder();
  answerChatCompletion(reply.res, '{}', { id: 'r1', model: 'm', call: null });
  assert.equal(reply.status(), 200);
  assert.deepEqual(JSON.parse(reply.text()), {
    id: 'r1',
    created: 1,
    model: 'm',
    object: 'chat.completion',
    choices: [
      { index: 0, message: { role: 'assistant', content: CHECK_REPLY }, finish_reason: 'stop' },
    ],
    usage: USAGE,
  });
  const tool = recorder();
  answerChatCompletion(tool.res, 'not json', { id: 'r2', model: 'm', call: CALL });
  const choice = (JSON.parse(tool.text()) as { choices: Record<string, unknown>[] }).choices[0];
  assert.deepEqual(choice, {
    index: 0,
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"pwd"}' },
        },
      ],
    },
    finish_reason: 'tool_calls',
  });
});

test('answerChatCompletion: streamed when asked, the usage on the last choice or in its own chunk', () => {
  const stream = JSON.stringify({ stream: true });
  const last = recorder();
  answerChatCompletion(last.res, stream, { id: 's1', model: 'm', call: CALL });
  const [first, end, ...more] = events(last.text());
  assert.deepEqual(more, []);
  assert.equal(first.object, 'chat.completion.chunk');
  assert.deepEqual((first.choices as Record<string, unknown>[])[0], {
    index: 0,
    delta: {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          index: 0,
          id: 'call-1',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"pwd"}' },
        },
      ],
    },
    finish_reason: null,
  });
  assert.deepEqual(end.choices, [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
  assert.deepEqual(end.usage, USAGE);

  const own = recorder();
  answerChatCompletion(own.res, stream, { id: 's2', model: 'm', call: null, usageChunk: true });
  const chunks = events(own.text());
  assert.equal(chunks.length, 3);
  assert.deepEqual((chunks[0].choices as Record<string, unknown>[])[0], {
    index: 0,
    delta: { role: 'assistant', content: CHECK_REPLY },
    finish_reason: null,
  });
  assert.deepEqual(chunks[1].choices, [{ index: 0, delta: {}, finish_reason: 'stop' }]);
  assert.equal(chunks[1].usage, undefined);
  assert.deepEqual(chunks[2].choices, []);
  assert.deepEqual(chunks[2].usage, USAGE);
  for (const c of chunks) assert.equal(c.id, 's2');
});

test('a failure text follows the language of its run (German, Japanese)', () => {
  const run = {
    code: 2,
    output: 'boom',
    bodies: [],
    events: [],
    prompts: [],
    instructionsMarker: 'x',
    instructionsVia: '--rules',
    contextMarker: 'y',
  };
  assert.deepEqual(judgeCheck(run, translator('de')), {
    ok: false,
    detail: 'wurde mit Code 2 beendet: boom',
  });
  assert.equal(
    flagsUnknown(translator('ja'), ['--a', '--b']),
    'このバージョンが認識しないフラグ：--a、--b',
  );
});
