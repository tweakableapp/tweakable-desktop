// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-code-check.ts - test a Claude Code version BEFORE the core uses it
// (agent-updates.ts; the shared rules: agent-check.ts). It runs the new binary
// with OUR launch flags (claude-code.ts claudeLaunchArgs) and our hook
// settings, in one-shot `-p` mode against a fake Messages API; our instructions
// are the --append-system-prompt-file.
// Then it checks our off switches still bite (claude-code.ts claudeCodeEnv):
// no tool we turned off is offered in that run's request (judgeOffTools), and
// `--bg` is refused (one more short run).
// A release that renames or drops a switch fails here - the Kit stays on the
// version it has.
//
// Electron-free: terminal-agents.ts supplies the cage (`launch`) and the hook
// registration.
//==============================================================================

import type http from 'node:http';
import {
  CLAUDE_AGENT_VIEW_PROBE,
  CLAUDE_AGENT_VIEW_SWITCH,
  CLAUDE_OFF_TOOLS,
  claudeLaunchArgs,
  WIN_FORWARDER_FAILURE,
} from './claude-code';
import {
  CHECK_PROMPT,
  CHECK_REPLY,
  judgeCheck,
  runCheckProcess,
  startFakeApi,
  type CheckLaunch,
  type CheckResult,
} from './agent-check';

/**
 * One /v1/messages answer, streamed (SSE) or plain JSON, saying CHECK_REPLY.
 */
function answer(res: http.ServerResponse, stream: boolean): void {
  const message = {
    id: 'msg_tweakable_check',
    type: 'message',
    role: 'assistant',
    model: 'tweakable-check',
    content: [] as unknown[],
    stop_reason: null as string | null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...message,
        content: [{ type: 'text', text: CHECK_REPLY }],
        stop_reason: 'end_turn',
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const ev = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message });
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: CHECK_REPLY } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  ev('message_stop', {});
  res.end();
}

/**
 * The fake Messages API: records every /v1/messages request body; anything else
 * gets "{}".
 */
export function startFakeMessagesApi(): Promise<{
  port: number;
  bodies: string[];
  close: () => void;
}> {
  return startFakeApi((req, res, bodies) => {
    if (
      req.method !== 'POST' ||
      !req.url.startsWith('/v1/messages') ||
      req.url.includes('count_tokens')
    ) {
      return false;
    }
    bodies.push(req.body);
    let stream = false;
    try {
      stream = (JSON.parse(req.body) as { stream?: unknown }).stream === true;
    } catch {
      /* not JSON: plain answer */
    }
    answer(res, stream);
    return true;
  });
}

/**
 * Every string in a JSON value (the request bodies).
 */
function jsonStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) jsonStrings(v, out);
  }
  return out;
}

/**
 * The tools a recorded /v1/messages request offers: its `tools[].name`, plus
 * every line that is exactly a tool name of CLAUDE_OFF_TOOLS anywhere in its
 * text - Claude Code names its DEFERRED tools one per line in a message
 * ("...before calling them:\nCronCreate\nCronDelete..."). Whole lines only: a
 * name inside a sentence is no offer.
 */
export function offeredOffTools(bodies: string[]): string[] {
  const found = new Set<string>();
  for (const body of bodies) {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      continue;
    }
    const tools = (json as { tools?: unknown }).tools;
    if (Array.isArray(tools)) {
      for (const t of tools) {
        const name = (t as { name?: unknown } | null)?.name;
        if (typeof name === 'string' && name in CLAUDE_OFF_TOOLS) found.add(name);
      }
    }
    for (const text of jsonStrings(json)) {
      for (const line of text.split('\n')) {
        const name = line.trim();
        if (name in CLAUDE_OFF_TOOLS) found.add(name);
      }
    }
  }
  return [...found].sort();
}

/**
 * Pure, for the tests: a tool we turned off is offered again -> its switch no
 * longer bites.
 */
export function judgeOffTools(bodies: string[]): CheckResult {
  const offered = offeredOffTools(bodies);
  if (offered.length === 0) return { ok: true, detail: 'no tool we turned off is offered' };
  const switches = [...new Set(offered.map((t) => CLAUDE_OFF_TOOLS[t]))].join(', ');
  return {
    ok: false,
    detail: `offers a tool we turned off: ${offered.join(', ')} (${switches} no longer works)`,
  };
}

/**
 * Pure, for the tests: the agent view probe (`--bg`) must be refused by our
 * switch.
 */
export function judgeAgentViewProbe(run: { code: number | null; output: string }): CheckResult {
  const tail = run.output.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
  if (run.code !== 0 && run.code !== null && run.output.includes(CLAUDE_AGENT_VIEW_SWITCH)) {
    return { ok: true, detail: 'background sessions refused' };
  }
  return {
    ok: false,
    detail: `background sessions are not refused by ${CLAUDE_AGENT_VIEW_SWITCH} (exit ${run.code}): ${tail}`,
  };
}

export interface CheckOptions {
  binary: string;
  cwd: string;
  settingsFile: string;
  /**
   * must contain appendMarker
   */
  appendFile: string;
  appendMarker: string;
  /**
   * what the hook registration answers for UserPromptSubmit
   */
  contextMarker: string;
  /**
   * the Claude Code env (claudeCodeEnv + hook env + HOME...)
   */
  env: Record<string, string>;
  /**
   * the hook events this registration received
   */
  events: () => string[];
  /**
   * the prompts its UserPromptSubmit events carried
   */
  prompts: () => string[];
  /**
   * Wrap the command in the cage, allowing TCP to the fake API's port only.
   * Windows: the cage reaches it through the helper's in-cage forwarder, so the
   * launch may rewrite ANTHROPIC_BASE_URL.
   */
  launch: (
    file: string,
    args: string[],
    env: Record<string, string>,
    apiPort: number,
  ) => CheckLaunch | Promise<CheckLaunch>;
  timeoutMs?: number;
}

/**
 * Windows: a start whose in-cage forwarder lost its loopback port (the helper
 * exits 8 before Claude Code runs - claude-code.ts WIN_FORWARDER_FAILURE) says
 * nothing about the version: launched again (with another port), at most this
 * many times.
 */
const FORWARDER_ATTEMPTS = 3;

/**
 * The agent view probe ends at once when refused (~0.15 s); a version that
 * instead starts the background session is cut off here.
 */
const PROBE_TIMEOUT_MS = 30_000;

export async function checkClaudeCode(opts: CheckOptions): Promise<CheckResult> {
  const api = await startFakeMessagesApi();
  try {
    const launchArgs = claudeLaunchArgs({
      settingsFile: opts.settingsFile,
      appendPromptFile: opts.appendFile,
      model: '',
      effort: 'low',
    });
    const env = {
      ...opts.env,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
      ANTHROPIC_API_KEY: 'sk-ant-tweakable-check',
    };
    // One caged run (Windows: started again when its forwarder lost its port).
    const run = async (args: string[], timeoutMs: number) => {
      let result = { code: null as number | null, output: '' };
      for (let attempt = 1; attempt <= FORWARDER_ATTEMPTS; attempt++) {
        let cmd: CheckLaunch;
        try {
          cmd = await opts.launch(opts.binary, args, env, api.port);
        } catch (err) {
          return { error: `could not prepare the sandbox: ${String(err)}` };
        }
        try {
          result = await runCheckProcess(cmd, opts.cwd, timeoutMs);
        } finally {
          cmd.cleanup?.();
        }
        if (!(result.code === 8 && result.output.includes(WIN_FORWARDER_FAILURE))) break;
      }
      return result;
    };
    const main = await run([...launchArgs, '-p', CHECK_PROMPT], opts.timeoutMs ?? 90_000);
    if ('error' in main) return { ok: false, detail: main.error };
    const verdict = judgeCheck({
      ...main,
      bodies: api.bodies,
      events: opts.events(),
      prompts: opts.prompts(),
      instructionsMarker: opts.appendMarker,
      instructionsVia: '--append-system-prompt-file',
      contextMarker: opts.contextMarker,
    });
    if (!verdict.ok) return verdict;
    const off = judgeOffTools(api.bodies);
    if (!off.ok) return off;
    const probe = await run(
      [...launchArgs, ...CLAUDE_AGENT_VIEW_PROBE],
      Math.min(opts.timeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
    );
    if ('error' in probe) return { ok: false, detail: probe.error };
    const bg = judgeAgentViewProbe(probe);
    if (!bg.ok) return bg;
    return {
      ok: true,
      detail: 'started in the sandbox; flags, instructions, hooks and off switches all work',
    };
  } finally {
    api.close();
  }
}
