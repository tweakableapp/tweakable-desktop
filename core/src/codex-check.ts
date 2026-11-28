// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// codex-check.ts - test a Codex version BEFORE the core uses it
// (agent-updates.ts + codex-updates.ts; the shared rules: agent-check.ts). It
// runs the new binary with OUR exact terminal flags (codex.ts codexLaunchArgs:
// --no-daemon, the hook + sandbox bypasses, every -c override, our instructions
// as developer_instructions, our hooks), then `exec <prompt>` - Codex's
// one-shot mode, which fires the same UserPromptSubmit + Stop hooks - against a
// fake Responses API declared as an extra model provider on the command line (a
// dummy key in its env var; HTTP + SSE, not the WebSocket a ChatGPT plan uses).
// A version that drops or renames a flag we pass fails here, before any user
// runs it. Then one more short run, `features list` on the same flags (Codex's
// own inventory of its feature flags, with the EFFECTIVE value under our -c
// overrides): every feature we turn off (codex.ts CODEX_OFF_FEATURES) must
// still be listed, not `removed`, and read false - Codex ignores an unknown -c
// key without a word, so a renamed or dropped switch would otherwise go
// unnoticed.
//
// Electron-free: terminal-agents.ts supplies the cage (`launch`) and the hook
// registration.
//==============================================================================

import type http from 'node:http';
import { CODEX_OFF_FEATURES, codexLaunchArgs } from './codex';
import { tomlString } from './agent-cli';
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
 * The fake provider's id + model name, and the env var holding its dummy key.
 */
export const CODEX_CHECK_PROVIDER = 'tweakable-check';
export const CODEX_CHECK_KEY_ENV = 'TWEAKABLE_CHECK_KEY';

/**
 * One streamed Responses API answer (SSE) saying CHECK_REPLY.
 */
function answer(res: http.ServerResponse, n: number): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const ev = (o: { type: string } & Record<string, unknown>) =>
    res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
  const id = `resp_tweakable_check_${n}`;
  ev({ type: 'response.created', response: { id } });
  ev({
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message',
      id: `msg_tweakable_check_${n}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: CHECK_REPLY, annotations: [] }],
    },
  });
  ev({
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  });
  res.end();
}

/**
 * The fake Responses API: records every POST /v1/responses body; anything else
 * gets a 404 (Codex then falls back to its defaults, e.g. for the model list).
 */
export function startFakeResponsesApi(): Promise<{
  port: number;
  bodies: string[];
  close: () => void;
}> {
  return startFakeApi((req, res, bodies) => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/responses')) return false;
    bodies.push(req.body);
    answer(res, bodies.length);
    return true;
  }, 404);
}

interface CheckArgsOptions {
  hookCommand: string;
  instructions: string;
  apiPort: number;
}

/**
 * The argv of a check run: our terminal flags (model = the fake provider's),
 * the fake provider, then `exec` with the check prompt.
 */
export function codexCheckArgs(opts: CheckArgsOptions): string[] {
  return [...checkBaseArgs(opts), 'exec', CHECK_PROMPT];
}

/**
 * The features probe: the same flags, then `features list`.
 */
export const CODEX_FEATURES_PROBE = ['features', 'list'];

export function codexFeaturesProbeArgs(opts: CheckArgsOptions): string[] {
  return [...checkBaseArgs(opts), ...CODEX_FEATURES_PROBE];
}

function checkBaseArgs(opts: CheckArgsOptions): string[] {
  const provider =
    `{name=${tomlString('Tweakable update check')},` +
    `base_url=${tomlString(`http://127.0.0.1:${opts.apiPort}/v1`)},` +
    `env_key=${tomlString(CODEX_CHECK_KEY_ENV)},wire_api="responses"}`;
  return [
    ...codexLaunchArgs({
      hookCommand: opts.hookCommand,
      instructions: opts.instructions,
      model: CODEX_CHECK_PROVIDER,
      effort: 'low',
    }),
    '-c',
    `model_provider=${tomlString(CODEX_CHECK_PROVIDER)}`,
    '-c',
    `model_providers.${CODEX_CHECK_PROVIDER}=${provider}`,
  ];
}

export interface CodexFeature {
  /**
   * stable, experimental, under development, deprecated, removed
   */
  stage: string;
  enabled: boolean;
}

/**
 * `codex features list` prints one feature per line: its name, its stage (one
 * or two words), then true / false (measured 0.162.1 - 0.167.0). Any other line
 * (a warning) is skipped.
 */
export function parseCodexFeatures(output: string): Map<string, CodexFeature> {
  const out = new Map<string, CodexFeature>();
  for (const line of output.split('\n')) {
    const words = line.trim().split(/\s+/);
    if (words.length < 3) continue;
    const name = words[0];
    const value = words[words.length - 1];
    if (!/^[a-z0-9_.]+$/.test(name) || (value !== 'true' && value !== 'false')) continue;
    out.set(name, { stage: words.slice(1, -1).join(' '), enabled: value === 'true' });
  }
  return out;
}

/**
 * Pure, for the tests: every feature we turn off is still listed, not removed,
 * and off.
 */
export function judgeOffFeatures(
  run: { code: number | null; output: string },
  off: readonly string[] = CODEX_OFF_FEATURES,
): CheckResult {
  const tail = run.output.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
  if (run.code !== 0) {
    return { ok: false, detail: `\`features list\` exited with code ${run.code}: ${tail}` };
  }
  const features = parseCodexFeatures(run.output);
  if (features.size === 0) {
    return { ok: false, detail: `\`features list\` printed no feature: ${tail}` };
  }
  const problems: string[] = [];
  for (const name of off) {
    const f = features.get(name);
    if (!f) problems.push(`${name} is no longer listed`);
    else if (f.stage === 'removed') problems.push(`${name} is removed`);
    else if (f.enabled) problems.push(`${name} stays on`);
  }
  if (problems.length === 0) return { ok: true, detail: 'every feature we turn off is off' };
  return {
    ok: false,
    detail: `a feature switch we pass no longer works: ${problems.join(', ')} (features.<name>=false)`,
  };
}

/**
 * `features list` answers at once (~50 ms); a version that hangs there is cut
 * off here.
 */
const PROBE_TIMEOUT_MS = 30_000;

export interface CodexCheckOptions {
  binary: string;
  cwd: string;
  /**
   * our hook command (agent-hooks.ts hookCommand)
   */
  hookCommand: string;
  /**
   * must contain instructionsMarker
   */
  instructions: string;
  instructionsMarker: string;
  /**
   * what the hook registration answers for UserPromptSubmit
   */
  contextMarker: string;
  /**
   * the Codex env (codexEnv + hook env + HOME...)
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
   */
  launch: (
    file: string,
    args: string[],
    env: Record<string, string>,
    apiPort: number,
  ) => CheckLaunch | Promise<CheckLaunch>;
  timeoutMs?: number;
}

export async function checkCodex(opts: CodexCheckOptions): Promise<CheckResult> {
  const api = await startFakeResponsesApi();
  try {
    const args = codexCheckArgs({
      hookCommand: opts.hookCommand,
      instructions: opts.instructions,
      apiPort: api.port,
    });
    const env = { ...opts.env, [CODEX_CHECK_KEY_ENV]: 'tweakable-check' };
    let cmd: CheckLaunch;
    try {
      cmd = await opts.launch(opts.binary, args, env, api.port);
    } catch (err) {
      return { ok: false, detail: `could not prepare the sandbox: ${String(err)}` };
    }
    let run: { code: number | null; output: string };
    try {
      run = await runCheckProcess(cmd, opts.cwd, opts.timeoutMs ?? 90_000);
    } finally {
      cmd.cleanup?.();
    }
    const check = judgeCheck({
      ...run,
      bodies: api.bodies,
      events: opts.events(),
      prompts: opts.prompts(),
      instructionsMarker: opts.instructionsMarker,
      instructionsVia: 'developer_instructions',
      contextMarker: opts.contextMarker,
    });
    if (!check.ok) return check;
    const probeArgs = codexFeaturesProbeArgs({
      hookCommand: opts.hookCommand,
      instructions: opts.instructions,
      apiPort: api.port,
    });
    let probeCmd: CheckLaunch;
    try {
      probeCmd = await opts.launch(opts.binary, probeArgs, env, api.port);
    } catch (err) {
      return { ok: false, detail: `could not prepare the sandbox: ${String(err)}` };
    }
    let probe: { code: number | null; output: string };
    try {
      probe = await runCheckProcess(
        probeCmd,
        opts.cwd,
        Math.min(opts.timeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
      );
    } finally {
      probeCmd.cleanup?.();
    }
    const features = judgeOffFeatures(probe);
    if (!features.ok) return features;
    return {
      ok: true,
      detail: 'started in the sandbox; flags, instructions, hooks and off switches all work',
    };
  } finally {
    api.close();
  }
}
