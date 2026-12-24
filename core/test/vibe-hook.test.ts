// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The hook program's Vibe mode (claude-hook.ts --vibe), run for real against a
// real hook server (agent-hooks.ts), with the events Vibe 3.2.7 sends: our
// tool decision with or without a core (the same as vibe.ts
// vibeToolDecision), the forwarded names (the same as vibe.ts
// vibeForwardedEvent: ready, a turn's start with its prompt, its end), the
// core's context printed as Vibe's additional_context, and exit 0 with
// nothing printed whatever goes wrong.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHookServer, HOOK_SOCKET_ENV, HOOK_TOKEN_ENV } from '../src/agent-hooks.ts';
import {
  VIBE_DENIED_TOOLS,
  VIBE_HOOK_FLAG,
  VIBE_HOOK_SIGNALS,
  VIBE_READY_HOOK,
  vibeForwardedEvent,
  vibeToolDecision,
} from '../src/vibe.ts';
import { plainProgram, runHookProgram } from './helpers.ts';

const HOOK_PROGRAM = plainProgram('claude-hook');
const unix = process.platform !== 'win32';

/**
 * Run the hook program in its Vibe mode with `stdin`.
 */
const runHook = (env: Record<string, string>, stdin: string) =>
  runHookProgram(HOOK_PROGRAM, [VIBE_HOOK_FLAG], env, stdin);

/**
 * An event as Vibe sends it (its common fields + the event's own).
 */
const fields = (name: string, more: Record<string, unknown> = {}) => ({
  session_id: 'c296044a-1e92-d8e7-25fe-cbda5ba48519',
  parent_session_id: null,
  transcript_path: '/home/vibe/logs/session/unified/c296044a',
  cwd: '/apps/notes',
  hook_event_name: name,
  agent_name: 'tweakable-0123456789abcdef',
  ...more,
});
const event = (name: string, more: Record<string, unknown> = {}) =>
  JSON.stringify(fields(name, more));

const tool = (name: unknown) =>
  event('pre_tool', { tool_name: name, tool_call_id: 'c1', tool_input: { command: 'ls' } });

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vibe-hook-'));
}

test("pre_tool: vibe.ts's decision for every tool, with no core at all", async () => {
  const tools = [
    ...VIBE_DENIED_TOOLS,
    ...VIBE_DENIED_TOOLS.map((t) => `subagent.${t}`),
    'file_system.bash',
    'file_system.read_file',
    'edit',
    'web_fetch',
    'todo',
    'skill',
    'run_typescript',
    'search_tool_functions',
    undefined,
    42,
  ];
  for (const t of tools) {
    const r = await runHook({}, tool(t));
    assert.equal(r.code, 0, String(t));
    const d = vibeToolDecision(t);
    if (d.decision === 'allow') assert.equal(r.stdout, '', String(t));
    else assert.deepEqual(JSON.parse(r.stdout), d, String(t));
  }
});

test(
  'a session: ready, a turn with its prompt, its end - forwarded as vibe.ts names them',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const got: [string, string | undefined][] = [];
      const reg = server.register((e, p) => {
        got.push([e, p]);
      });
      const inputs = [
        fields('session_start', { source: 'startup', model: 'mistral-large' }),
        fields('pre_agent', {
          turn_id: 'turn-1',
          input_kind: 'user',
          prompt: 'Make the Add button green',
        }),
        fields('pre_tool', { tool_name: 'file_system.read_file', tool_input: {} }),
        fields('post_tool', { tool_name: 'file_system.read_file', tool_status: 'success' }),
        fields('post_agent', { turn_id: 'turn-1', response_text: 'Done.' }),
        fields('notification', { notification_type: 'turn_completed', message: 'Vibe finished' }),
        fields('pre_agent', { input_kind: 'hook', prompt: 'a retry' }),
        fields('post_agent', { parent_session_id: 'parent', response_text: 'a subagent' }),
        fields('notification', { notification_type: 'turn_failed', message: 'failed' }),
        fields('session_end', { reason: 'exit' }),
      ];
      const printed: string[] = [];
      for (const input of inputs) {
        const r = await runHook(reg.env, JSON.stringify(input));
        assert.equal(r.code, 0);
        printed.push(r.stdout);
      }
      assert.deepEqual(got, [
        [VIBE_READY_HOOK, undefined],
        ['UserPromptSubmit', 'Make the Add button green'],
        ['Stop', undefined],
        ['StopFailure', undefined],
      ]);
      // Exactly what vibe.ts reads them as.
      assert.deepEqual(
        got.map(([e]) => e),
        inputs.map((i) => vibeForwardedEvent(i)).filter(Boolean),
      );
      assert.deepEqual(
        got.slice(1).map(([e]) => VIBE_HOOK_SIGNALS[e]),
        ['turn-start', 'turn-end', 'turn-end'],
      );
      assert.deepEqual(
        printed,
        inputs.map(() => ''),
      );
      // A long prompt is cut to what the hook channel takes.
      got.length = 0;
      await runHook(reg.env, event('pre_agent', { input_kind: 'user', prompt: 'x'.repeat(5000) }));
      assert.deepEqual(
        got.map(([e, p]) => [e, p?.length]),
        [['UserPromptSubmit', 1000]],
      );
    } finally {
      server.close();
    }
  },
);

test(
  "the core's context comes back as Vibe's additional_context, for a turn's start only",
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const reg = server.register(() => 'The apply mode is now: review first.');
      const start = await runHook(
        reg.env,
        event('pre_agent', { input_kind: 'user', prompt: 'hi' }),
      );
      assert.deepEqual(JSON.parse(start.stdout), {
        hook_specific_output: { additional_context: 'The apply mode is now: review first.' },
      });
      for (const name of ['session_start', 'post_agent']) {
        const r = await runHook(reg.env, event(name));
        assert.equal(r.stdout, '', name);
      }
    } finally {
      server.close();
    }
  },
);

test('exit 0 and nothing printed: no core, a wrong socket, an unreadable input', async () => {
  for (const [what, env, stdin] of [
    ['no core', {}, event('pre_agent', { input_kind: 'user', prompt: 'hi' })],
    [
      'a socket that is not there',
      { [HOOK_SOCKET_ENV]: path.join(os.tmpdir(), 'tw-no-such.sock'), [HOOK_TOKEN_ENV]: 't' },
      event('post_agent'),
    ],
    ['not JSON', {}, 'this is not json'],
    ['empty', {}, ''],
    ['an event we do not know', {}, event('something_new')],
  ] as [string, Record<string, string>, string][]) {
    const r = await runHook(env, stdin);
    assert.equal(r.code, 0, what);
    assert.equal(r.stdout, '', what);
  }
});
