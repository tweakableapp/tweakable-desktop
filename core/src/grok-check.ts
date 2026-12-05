// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok-check.ts - test a Grok Build version BEFORE the core uses it
// (agent-updates.ts + grok-updates.ts; the shared rules: agent-check.ts). For a
// version from the update channel this is also its FIRST run: it is never run
// outside the cage (grok-install.ts). Three caged runs, with OUR exact env
// (grok.ts grokEnv: every off switch) and our hook file in a throwaway
// GROK_HOME:
//   1. `--version` names the version that was asked for;
//   2. one headless turn (`-p`, Grok's one-shot mode - it fires the same
//      hooks as the TUI) with our terminal flags (grokLaunchArgs) against a
//      fake OpenAI Chat Completions API declared as a custom model in that
//      GROK_HOME's config.toml (the GROK_CONFIG overlay cannot redirect
//      network; a dummy key in its env var). The fake API answers the turn
//      with ONE tool call (read_file), then the reply: so our --rules text, the
//      PreToolUse hook's context (Grok drops a UserPromptSubmit hook's context
//      - grok.ts GROK_CONTEXT_HOOK), the turn hooks with the prompt, and the
//      tools we remove (GROK_DISALLOWED_TOOLS: absent from the request) are all
//      checked. A version that drops or renames a flag fails here (Grok exits
//      on an unknown flag);
//   3. `inspect --json`: Grok's own view - every Claude Code / Cursor / Codex
//      compatibility cell reads `enabled false` from our env, and our hook
//      is loaded on every event we register (StopCancelled / StopFailure
//      included, which a headless turn does not fire).
// Plus, without running it: every GROK_OFF_ENV name still appears in the
// binary - Grok ignores an unknown env var silently, and inspect reads back
// only the compat ones, so a renamed telemetry / memory / marketplace switch
// would otherwise go unnoticed.
//
// Electron-free: terminal-agents.ts supplies the cage (`launch`) and the hook
// registration.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import {
  CHECK_PROMPT,
  CHECK_REPLY,
  judgeCheck,
  runCheckProcess,
  startFakeApi,
  type CheckLaunch,
  type CheckResult,
} from './agent-check';
import {
  GROK_CONTEXT_HOOK,
  GROK_DISALLOWED_TOOLS,
  GROK_HOOK_EVENTS,
  GROK_OFF_ENV,
  grokHookFileText,
  grokLaunchArgs,
  parseGrokVersion,
  writeGrokHookFile,
} from './grok';
import { tomlString } from './agent-cli';
import { WIN_FORWARDER_FAILURE } from './claude-code';

/**
 * The fake provider's model id, and the env var holding its dummy key.
 */
export const GROK_CHECK_MODEL = 'tweakable-check';
export const GROK_CHECK_KEY_ENV = 'TWEAKABLE_CHECK_KEY';

/**
 * The tool the fake API calls once (a read-only built-in), and the file it
 * reads (created in the work folder).
 */
export const GROK_CHECK_TOOL = 'read_file';
export const GROK_CHECK_FILE = 'tweakable-check.txt';

/**
 * The throwaway GROK_HOME's config.toml: the fake API as a custom model.
 */
export function grokCheckConfigToml(apiPort: number): string {
  return [
    `[model.${GROK_CHECK_MODEL}]`,
    `model = ${tomlString(GROK_CHECK_MODEL)}`,
    `base_url = ${tomlString(`http://127.0.0.1:${apiPort}/v1`)}`,
    `env_key = ${tomlString(GROK_CHECK_KEY_ENV)}`,
    'api_backend = "chat_completions"',
    '',
  ].join('\n');
}

interface ChatRequest {
  model?: unknown;
  stream?: unknown;
  messages?: { role?: unknown }[];
  tools?: { function?: { name?: unknown } }[];
}

/**
 * The tool names a Chat Completions request offers.
 */
export function requestToolNames(body: string): string[] {
  try {
    const req = JSON.parse(body) as ChatRequest;
    return (req.tools ?? [])
      .map((t) => t?.function?.name)
      .filter((n): n is string => typeof n === 'string');
  } catch {
    return [];
  }
}

/**
 * The fake API's answer to one request (pure): the TURN's first request
 * (offering GROK_CHECK_TOOL, no tool result yet) gets the tool call; anything
 * else (the turn after the tool, Grok's session-title and summary requests)
 * gets CHECK_REPLY.
 */
export function fakeChatAnswer(body: string): 'tool' | 'reply' {
  let req: ChatRequest;
  try {
    req = JSON.parse(body) as ChatRequest;
  } catch {
    return 'reply';
  }
  const offersTool = requestToolNames(body).includes(GROK_CHECK_TOOL);
  const hasResult = (req.messages ?? []).some((m) => m?.role === 'tool');
  return offersTool && !hasResult ? 'tool' : 'reply';
}

function answer(res: http.ServerResponse, body: string, n: number): void {
  let req: ChatRequest = {};
  try {
    req = JSON.parse(body) as ChatRequest;
  } catch {
    /* answered as text */
  }
  const kind = fakeChatAnswer(body);
  const model = typeof req.model === 'string' ? req.model : GROK_CHECK_MODEL;
  const id = `chatcmpl-tweakable-check-${n}`;
  const call = {
    id: `call_tweakable_check_${n}`,
    type: 'function',
    function: {
      name: GROK_CHECK_TOOL,
      arguments: JSON.stringify({ target_file: GROK_CHECK_FILE }),
    },
  };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const finish = kind === 'tool' ? 'tool_calls' : 'stop';
  if (req.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (o: object) =>
      res.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, ...o })}\n\n`,
      );
    const delta =
      kind === 'tool'
        ? { role: 'assistant', tool_calls: [{ index: 0, ...call }] }
        : { role: 'assistant', content: CHECK_REPLY };
    chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    chunk({ choices: [], usage });
    res.end('data: [DONE]\n\n');
    return;
  }
  const message =
    kind === 'tool'
      ? { role: 'assistant', content: null, tool_calls: [call] }
      : { role: 'assistant', content: CHECK_REPLY };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created: 1,
      model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage,
    }),
  );
}

/**
 * The fake Chat Completions API: records every POST .../chat/completions body;
 * anything else (Grok's GET / probe) gets a 404.
 */
export function startFakeChatApi(): Promise<{
  port: number;
  bodies: string[];
  close: () => void;
}> {
  return startFakeApi((req, res, bodies) => {
    if (req.method !== 'POST' || !/\/chat\/completions(?:\?|$)/.test(req.url)) return false;
    bodies.push(req.body);
    answer(res, req.body, bodies.length);
    return true;
  }, 404);
}

/**
 * The argv of the check turn: our terminal flags (model = the fake one), then
 * Grok's one-shot mode with the check prompt and JSON output.
 */
export function grokCheckArgs(instructions: string): string[] {
  return [
    ...grokLaunchArgs({ instructions, model: GROK_CHECK_MODEL, effort: '' }),
    '-p',
    CHECK_PROMPT,
    '--output-format',
    'json',
  ];
}

export const GROK_VERSION_ARGS = ['--version'];
export const GROK_INSPECT_ARGS = ['inspect', '--json'];

/**
 * The turn's requests (pure): the ones offering Grok's tools (the session
 * title / summary requests offer one tool or none), in order.
 */
function turnBodies(bodies: string[]): string[] {
  return bodies.filter((b) => requestToolNames(b).includes(GROK_CHECK_TOOL));
}

/**
 * What the turn's requests must show beyond judgeCheck (pure): the tool was
 * offered and called (a second turn request carries its result), and none of
 * the tools we remove was offered. Null = fine, else why not.
 */
export function judgeGrokTools(bodies: string[]): string | null {
  const turn = turnBodies(bodies);
  if (!turn.length) return `${GROK_CHECK_TOOL} was not offered to the model`;
  if (turn.length < 2) return `the ${GROK_CHECK_TOOL} call never came back to the model`;
  const offered = new Set(turn.flatMap(requestToolNames));
  const kept = GROK_DISALLOWED_TOOLS.filter((t) => offered.has(t));
  return kept.length ? `tools we remove were offered: ${kept.join(', ')}` : null;
}

/**
 * Grok's hook event names in `inspect --json` (snake_case) for ours.
 */
function snakeEvent(event: string): string {
  return event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * The `inspect --json` cell a GROK_OFF_ENV compat switch turns off, or null
 * when it has none to read back. Grok 1.0.97 reports 13 cells: the six
 * surfaces of Claude Code and Cursor, and Codex's sessions; Codex's agents /
 * hooks / MCP servers / rules / skills switches have no cell, so only their
 * names in the binary are checked.
 */
export function grokInspectCell(name: string): { vendor: string; surface: string } | null {
  const m = /^GROK_(CLAUDE|CURSOR|CODEX)_([A-Z]+)_ENABLED$/.exec(name);
  if (!m) return null;
  const [vendor, surface] = [m[1].toLowerCase(), m[2].toLowerCase()];
  return vendor === 'codex' && surface !== 'sessions' ? null : { vendor, surface };
}

/**
 * Judge `inspect --json` (pure): every compatibility surface we switch off
 * that has a cell (grokInspectCell) reads `enabled false` from the env, and
 * our hook file is loaded on every event we register. Null = fine, else why
 * not.
 */
export function judgeGrokInspect(stdout: string, hookDir: string): string | null {
  let doc: {
    externalCompat?: { cells?: { vendor?: unknown; surface?: unknown; enabled?: unknown }[] };
    hooks?: { event?: unknown; source?: { path?: unknown } }[];
  };
  // The run's output also holds its stderr (a warning line): the JSON object is
  // from the first `{` to the last `}`.
  const json = stdout.slice(stdout.indexOf('{'), stdout.lastIndexOf('}') + 1);
  try {
    doc = JSON.parse(json) as typeof doc;
  } catch {
    return '`grok inspect --json` did not print JSON';
  }
  const cells = doc.externalCompat?.cells ?? [];
  for (const name of Object.keys(GROK_OFF_ENV)) {
    const want = grokInspectCell(name);
    if (!want) continue;
    const { vendor, surface } = want;
    const cell = cells.find((c) => c?.vendor === vendor && c?.surface === surface);
    if (!cell) return `Grok no longer reports its ${vendor} ${surface} compatibility`;
    if (cell.enabled !== false) return `${name}=0 did not turn ${vendor} ${surface} off`;
  }
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const ours = (doc.hooks ?? []).filter(
    (h) => typeof h?.source?.path === 'string' && real(h.source.path) === real(hookDir),
  );
  for (const event of GROK_HOOK_EVENTS) {
    if (!ours.some((h) => h.event === snakeEvent(event))) {
      return `our ${event} hook is not loaded`;
    }
  }
  return null;
}

/**
 * The GROK_OFF_ENV names missing from the binary (streamed: a 200 MB file is
 * never read whole). Empty = all there.
 */
export async function missingOffSwitches(binary: string): Promise<string[]> {
  const names = Object.keys(GROK_OFF_ENV).map((n) => Buffer.from(n));
  const found = new Set<number>();
  const overlap = Math.max(...names.map((n) => n.length)) - 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(binary, { highWaterMark: 4 * 1024 * 1024 })) {
    const buf = Buffer.concat([tail, chunk as Buffer]);
    names.forEach((n, i) => {
      if (!found.has(i) && buf.includes(n)) found.add(i);
    });
    if (found.size === names.length) break;
    tail = buf.subarray(Math.max(0, buf.length - overlap));
  }
  return Object.keys(GROK_OFF_ENV).filter((_, i) => !found.has(i));
}

export interface GrokCheckOptions {
  binary: string;
  /**
   * The version that was asked for (`--version` must name it).
   */
  version: string;
  /**
   * The work folder (the run's cwd; the tool's file is created in it).
   */
  cwd: string;
  /**
   * The throwaway GROK_HOME (its config.toml + our hook file are written
   * here).
   */
  configDir: string;
  /**
   * Our hook handler (grok.ts grokHookHandler).
   */
  hookHandler: { command: string; args: string[]; env: Record<string, string> };
  /**
   * must contain instructionsMarker
   */
  instructions: string;
  instructionsMarker: string;
  /**
   * what the hook registration answers for PreToolUse
   */
  contextMarker: string;
  /**
   * the Grok env (grokEnv with configDir + hook env + HOME...)
   */
  env: Record<string, string>;
  /**
   * the hook events this registration received, and the prompts its
   * UserPromptSubmit events carried
   */
  events: () => string[];
  prompts: () => string[];
  /**
   * Wrap the command in the cage, allowing TCP to the fake API's port only.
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
 * A short run (`--version`, `inspect`) gets at most this long.
 */
const PROBE_TIMEOUT_MS = 20_000;

/**
 * Windows: a start whose in-cage forwarder lost its loopback port (the helper
 * exits 8 before Grok runs - claude-code.ts WIN_FORWARDER_FAILURE) says nothing
 * about the version: launched again (with another port), at most this many
 * times.
 */
const FORWARDER_ATTEMPTS = 3;

export async function checkGrok(opts: GrokCheckOptions): Promise<CheckResult> {
  const missing = await missingOffSwitches(opts.binary).catch((err: unknown) => [String(err)]);
  if (missing.length) {
    return { ok: false, detail: `off switches unknown to this version: ${missing.join(', ')}` };
  }
  const api = await startFakeChatApi();
  try {
    fs.mkdirSync(opts.configDir, { recursive: true });
    const configFile = path.join(opts.configDir, 'config.toml');
    fs.writeFileSync(configFile, grokCheckConfigToml(api.port));
    const hookFile = writeGrokHookFile(opts.configDir, grokHookFileText(opts.hookHandler));
    fs.writeFileSync(path.join(opts.cwd, GROK_CHECK_FILE), 'Tweakable check file.\n');
    const env = { ...opts.env, [GROK_CHECK_KEY_ENV]: 'tweakable-check' };
    // One caged run (Windows: started again when its forwarder lost its port;
    // the fake API reached through that forwarder's port -
    // CheckLaunch.apiPort).
    const run = async (args: string[], timeoutMs: number) => {
      let result: { code: number | null; output: string } = { code: null, output: '' };
      for (let attempt = 1; attempt <= FORWARDER_ATTEMPTS; attempt++) {
        let cmd: CheckLaunch;
        try {
          cmd = await opts.launch(opts.binary, args, env, api.port);
        } catch (err) {
          return { code: null, output: `could not prepare the sandbox: ${String(err)}` };
        }
        try {
          fs.writeFileSync(configFile, grokCheckConfigToml(cmd.apiPort ?? api.port));
          result = await runCheckProcess(cmd, opts.cwd, timeoutMs);
        } finally {
          cmd.cleanup?.();
        }
        if (!(result.code === 8 && result.output.includes(WIN_FORWARDER_FAILURE))) break;
      }
      return result;
    };
    const version = await run(GROK_VERSION_ARGS, PROBE_TIMEOUT_MS);
    const reported = version.code === 0 ? parseGrokVersion(version.output) : null;
    if (reported !== opts.version) {
      const said = version.output.trim().slice(0, 200);
      return { ok: false, detail: `\`--version\` did not name ${opts.version}: ${said}` };
    }
    const turn = await run(grokCheckArgs(opts.instructions), opts.timeoutMs ?? 90_000);
    const check = judgeCheck({
      ...turn,
      bodies: turnBodies(api.bodies).slice(-1),
      events: opts.events(),
      prompts: opts.prompts(),
      instructionsMarker: opts.instructionsMarker,
      instructionsVia: '--rules',
      contextMarker: opts.contextMarker,
      contextVia: GROK_CONTEXT_HOOK,
    });
    if (!check.ok) return check;
    const tools = judgeGrokTools(api.bodies);
    if (tools) return { ok: false, detail: tools };
    if (!opts.events().includes(GROK_CONTEXT_HOOK)) {
      return { ok: false, detail: `the ${GROK_CONTEXT_HOOK} hook never fired` };
    }
    const inspect = await run(GROK_INSPECT_ARGS, PROBE_TIMEOUT_MS);
    if (inspect.code !== 0) {
      return { ok: false, detail: `\`grok inspect\` exited with code ${inspect.code}` };
    }
    const seen = judgeGrokInspect(inspect.output, path.dirname(hookFile));
    if (seen) return { ok: false, detail: seen };
    return {
      ok: true,
      detail: 'started in the sandbox; flags, instructions, hooks, tools and off switches all work',
    };
  } finally {
    api.close();
  }
}
