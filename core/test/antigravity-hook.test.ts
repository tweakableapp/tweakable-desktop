// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The hook program's Antigravity mode (claude-hook.ts --antigravity), run for
// real against a real hook server (agent-hooks.ts). Antigravity reads a hook's
// stdout as its answer, so EVERY run must print one JSON object and exit 0:
// a decision for each tool call - the same one antigravity.ts
// antigravityToolDecision gives, with or without a core -, the turn's start
// (the first PreInvocation, with the prompt) and end (Stop) forwarded, the
// core's context injected as a system message. The inputs are the events
// Antigravity 1.5.25 sends.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHookServer, HOOK_SOCKET_ENV, HOOK_TOKEN_ENV } from '../src/agent-hooks.ts';
import {
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_DENIED_TOOLS,
  ANTIGRAVITY_HOOK_FLAG,
  antigravityHookCommand,
  antigravityToolDecision,
  ANTIGRAVITY_HOOK_SIGNALS,
} from '../src/antigravity.ts';
import { plainProgram } from './helpers.ts';

const HOOK_PROGRAM = plainProgram('claude-hook');
const NODE_FLAGS = ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'];
const unix = process.platform !== 'win32';

/**
 * Run the hook program in its Antigravity mode with `stdin`; its exit code and
 * what it printed.
 */
function runHook(
  env: Record<string, string>,
  stdin: string,
): Promise<{ code: number | null; stdout: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...NODE_FLAGS, HOOK_PROGRAM, ANTIGRAVITY_HOOK_FLAG], {
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    child.on('close', (code) => resolve({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

/**
 * An event as Antigravity sends it (its common fields + the event's own).
 */
const event = (name: string, more: Record<string, unknown> = {}) =>
  JSON.stringify({
    conversationId: '4037eedb-584d-4a96-b218-34fd67aa7c4a',
    workspacePaths: ['/apps/notes'],
    cwd: '/apps/notes',
    modelName: 'gemini-4-hydrogen',
    lastUserInput: 'Make the Add button green',
    hookEventName: name,
    ...more,
  });

const toolCall = (name: unknown) =>
  event('PreToolUse', { stepIdx: 3, toolCall: { id: 't1', name } });

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agy-hook-'));
}

test('PreToolUse: the decision of antigravity.ts for every tool, with no core at all', async () => {
  const tools = [
    'run_command',
    ANTIGRAVITY_COMMAND_TOOL,
    ...ANTIGRAVITY_DENIED_TOOLS,
    'read_file',
    'write_file',
    'edit_file',
    'search_web',
    'ask_question',
    'manage_task',
    'mcp_other_server_tool',
  ];
  for (const tool of tools) {
    const r = await runHook({}, toolCall(tool));
    assert.equal(r.code, 0, tool);
    assert.deepEqual(JSON.parse(r.stdout), antigravityToolDecision(tool), tool);
  }
  // The two answers the command tool rests on, spelled out once.
  assert.equal(JSON.parse((await runHook({}, toolCall('run_command'))).stdout).decision, 'deny');
  assert.deepEqual(JSON.parse((await runHook({}, toolCall('mcp_shell_run'))).stdout), {
    decision: 'auto_approve',
  });
  // A tool call with no usable name still gets a decision (answering none
  // would deny it).
  for (const odd of [undefined, null, 42]) {
    assert.deepEqual(JSON.parse((await runHook({}, toolCall(odd))).stdout), { decision: 'allow' });
  }
  assert.deepEqual(JSON.parse((await runHook({}, event('PreToolUse'))).stdout), {
    decision: 'allow',
  });
});

test(
  'a turn: its first PreInvocation (with the prompt) and its Stop reach the core, nothing else',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const got: [string, string | undefined][] = [];
      const reg = server.register((e, p) => {
        got.push([e, p]);
      });
      // One turn, as Antigravity 1.5.25 sends it.
      const turn = [
        event('SessionStart'),
        event('PreInvocation', { invocationNum: 0, initialNumSteps: 4 }),
        toolCall('read_file'),
        event('PostToolUse', { toolCall: { id: 't1', name: 'read_file' } }),
        event('PostInvocation', { invocationNum: 0 }),
        event('PreInvocation', { invocationNum: 1 }),
        event('PostInvocation', { invocationNum: 1 }),
        event('Stop', { executionNum: 0, terminationReason: 'NO_TOOL_CALL', fullyIdle: true }),
      ];
      const printed: unknown[] = [];
      for (const input of turn) {
        const r = await runHook(reg.env, input);
        assert.equal(r.code, 0);
        printed.push(JSON.parse(r.stdout));
      }
      assert.deepEqual(got, [
        ['PreInvocation', 'Make the Add button green'],
        ['Stop', undefined],
      ]);
      assert.deepEqual(
        got.map(([e]) => ANTIGRAVITY_HOOK_SIGNALS[e]),
        ['turn-start', 'turn-end'],
        'what reaches the core is exactly what antigravity.ts reads as the turn',
      );
      assert.deepEqual(printed, [{}, {}, { decision: 'allow' }, {}, {}, {}, {}, {}]);

      // A long prompt is cut to what the hook channel takes.
      got.length = 0;
      await runHook(reg.env, event('PreInvocation', { lastUserInput: 'x'.repeat(5000) }));
      assert.deepEqual(
        got.map(([e, p]) => [e, p?.length]),
        [['PreInvocation', 1000]],
      );
      // No `invocationNum` at all = the first call; no prompt = none forwarded.
      got.length = 0;
      await runHook(reg.env, event('PreInvocation', { lastUserInput: undefined }));
      assert.deepEqual(got, [['PreInvocation', undefined]]);
    } finally {
      server.close();
    }
  },
);

test(
  "the core's context comes back as an injected system message, on the turn's start only",
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const reg = server.register(() => 'The apply mode is now: review first.');
      const start = await runHook(reg.env, event('PreInvocation', { invocationNum: 0 }));
      assert.deepEqual(JSON.parse(start.stdout), {
        injectSteps: [{ systemMessage: { systemMessage: 'The apply mode is now: review first.' } }],
      });
      // A context returned for a Stop is not printed: Stop has no such answer.
      const stop = await runHook(reg.env, event('Stop', { fullyIdle: true }));
      assert.deepEqual(JSON.parse(stop.stdout), {});
    } finally {
      server.close();
    }
  },
);

test('always one JSON object and exit 0: no core, a wrong token, an unreadable input', async () => {
  for (const [what, env, stdin] of [
    ['no core', {}, event('PreInvocation', { invocationNum: 0 })],
    ['no core, Stop', {}, event('Stop')],
    [
      'a socket that is not there',
      { [HOOK_SOCKET_ENV]: path.join(os.tmpdir(), 'tw-no-such.sock'), [HOOK_TOKEN_ENV]: 't' },
      event('PreInvocation', { invocationNum: 0 }),
    ],
    ['not JSON', {}, 'this is not json'],
    ['a JSON string', {}, '"PreToolUse"'],
    ['empty', {}, ''],
    ['an event we do not know', {}, event('SomethingNew')],
  ] as [string, Record<string, string>, string][]) {
    const r = await runHook(env, stdin);
    assert.equal(r.code, 0, what);
    assert.deepEqual(JSON.parse(r.stdout), {}, what);
    assert.ok(r.ms < 2500, `${what}: answered at once (${r.ms} ms)`);
  }
});

test(
  'a wrong token: the event is refused by the core, the hook still answers',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const got: string[] = [];
      const reg = server.register((e) => {
        got.push(e);
        return 'context';
      });
      const env = { ...reg.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) };
      const r = await runHook(env, event('PreInvocation', { invocationNum: 0 }));
      assert.deepEqual([r.code, JSON.parse(r.stdout)], [0, {}]);
      assert.deepEqual(got, []);
    } finally {
      server.close();
    }
  },
);

test(
  'the command line of hooks.json runs through `sh -c`, as Antigravity runs it',
  { skip: !unix },
  async () => {
    // A node "invocation" with an env var and a script path holding a space
    // and a quote: what the quoting is for.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tw agy 'hook' "));
    try {
      const script = path.join(dir, 'claude hook.mjs');
      fs.copyFileSync(HOOK_PROGRAM, script);
      const command = antigravityHookCommand(
        { file: process.execPath, prefixArgs: NODE_FLAGS, env: { TW_TEST_MARK: "it's set" } },
        script,
      );
      const run = (stdin: string) =>
        new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn('/bin/sh', ['-c', command], {
            env: { PATH: process.env.PATH ?? '' },
            cwd: dir,
            stdio: ['pipe', 'pipe', 'inherit'],
          });
          let stdout = '';
          child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
          child.on('close', (code) => resolve({ code, stdout }));
          child.stdin.end(stdin);
        });
      const denied = await run(toolCall('run_command'));
      assert.equal(denied.code, 0);
      assert.deepEqual(JSON.parse(denied.stdout), antigravityToolDecision('run_command'));
      assert.deepEqual(JSON.parse((await run(toolCall('mcp_shell_run'))).stdout), {
        decision: 'auto_approve',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
