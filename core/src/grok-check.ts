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
  answerChatCompletion,
  callNeverCameBack,
  commandExitedWithCode,
  hookNeverFired,
  judgeCheck,
  missingBinaryNames,
  offSwitchesUnknown,
  parseChatRequest,
  requestToolNames,
  runCheckLaunch,
  startFakeApi,
  versionNotNamed,
  type CheckLaunch,
  type CheckResult,
} from './agent-check';
import { namesList, type Translate } from './i18n';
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

/**
 * The tool names a Chat Completions request offers (agent-check.ts).
 */
export { requestToolNames };

/**
 * The fake API's answer to one request (pure): the TURN's first request
 * (offering GROK_CHECK_TOOL, no tool result yet) gets the tool call; anything
 * else (the turn after the tool, Grok's session-title and summary requests)
 * gets CHECK_REPLY.
 */
export function fakeChatAnswer(body: string): 'tool' | 'reply' {
  const req = parseChatRequest(body);
  if (!req) return 'reply';
  const offersTool = requestToolNames(body).includes(GROK_CHECK_TOOL);
  const hasResult = (req.messages ?? []).some((m) => m?.role === 'tool');
  return offersTool && !hasResult ? 'tool' : 'reply';
}

function answer(res: http.ServerResponse, body: string, n: number): void {
  const model = parseChatRequest(body)?.model;
  answerChatCompletion(res, body, {
    id: `chatcmpl-tweakable-check-${n}`,
    model: typeof model === 'string' ? model : GROK_CHECK_MODEL,
    call:
      fakeChatAnswer(body) === 'tool'
        ? {
            id: `call_tweakable_check_${n}`,
            name: GROK_CHECK_TOOL,
            args: { target_file: GROK_CHECK_FILE },
          }
        : null,
    usageChunk: true,
  });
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
 * the tools we remove was offered. Null = fine, else why not (worded by
 * `tr`).
 */
export function judgeGrokTools(bodies: string[], tr: Translate): string | null {
  const turn = turnBodies(bodies);
  const tool = GROK_CHECK_TOOL;
  if (!turn.length) {
    return tr.t(
      `${tool} was not offered to the model`,
      `${tool} n’a pas été proposé au modèle`,
      `${tool} wurde dem Modell nicht angeboten`,
      `${tool} no se ofreció al modelo`,
      `${tool}がモデルに提供されませんでした`,
    );
  }
  if (turn.length < 2) return callNeverCameBack(tr, tool);
  const offered = new Set(turn.flatMap(requestToolNames));
  const kept = GROK_DISALLOWED_TOOLS.filter((t) => offered.has(t));
  if (!kept.length) return null;
  const list = namesList(kept);
  return tr.t(
    `tools we remove were offered: ${list.comma}`,
    `des outils que nous retirons ont été proposés : ${list.comma}`,
    `Werkzeuge, die wir entfernen, wurden angeboten: ${list.comma}`,
    `se ofrecieron herramientas que quitamos: ${list.comma}`,
    `私たちが除外するツールが提供されました：${list.ja}`,
  );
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
 * not (worded by `tr`).
 */
export function judgeGrokInspect(stdout: string, hookDir: string, tr: Translate): string | null {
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
    return tr.t(
      '`grok inspect --json` did not print JSON',
      '`grok inspect --json` n’a pas affiché de JSON',
      '`grok inspect --json` hat kein JSON ausgegeben',
      '`grok inspect --json` no mostró JSON',
      '`grok inspect --json`がJSONを出力しませんでした',
    );
  }
  const cells = doc.externalCompat?.cells ?? [];
  for (const name of Object.keys(GROK_OFF_ENV)) {
    const want = grokInspectCell(name);
    if (!want) continue;
    const { vendor, surface } = want;
    const cell = cells.find((c) => c?.vendor === vendor && c?.surface === surface);
    if (!cell) {
      return tr.t(
        `Grok no longer reports its ${vendor} ${surface} compatibility`,
        `Grok n’indique plus sa compatibilité avec ${vendor} ${surface}`,
        `Grok meldet seine Kompatibilität mit ${vendor} ${surface} nicht mehr`,
        `Grok ya no indica su compatibilidad con ${vendor} ${surface}`,
        `Grokが${vendor} ${surface}の互換性を報告しなくなりました`,
      );
    }
    if (cell.enabled !== false) {
      return tr.t(
        `${name}=0 did not turn ${vendor} ${surface} off`,
        `${name}=0 n’a pas désactivé ${vendor} ${surface}`,
        `${name}=0 hat ${vendor} ${surface} nicht ausgeschaltet`,
        `${name}=0 no desactivó ${vendor} ${surface}`,
        `${name}=0で${vendor} ${surface}が無効になりませんでした`,
      );
    }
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
      return tr.t(
        `our ${event} hook is not loaded`,
        `notre hook ${event} n’est pas chargé`,
        `unser ${event}-Hook wird nicht geladen`,
        `nuestro hook ${event} no está cargado`,
        `私たちの${event}フックが読み込まれていません`,
      );
    }
  }
  return null;
}

/**
 * The GROK_OFF_ENV names missing from the binary (agent-check.ts
 * missingBinaryNames). Empty = all there.
 */
export function missingOffSwitches(binary: string): Promise<string[]> {
  return missingBinaryNames(binary, Object.keys(GROK_OFF_ENV));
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
  /**
   * Words a failure's detail (Settings > AI shows it).
   */
  tr: Translate;
}

/**
 * A short run (`--version`, `inspect`) gets at most this long.
 */
const PROBE_TIMEOUT_MS = 20_000;

export async function checkGrok(opts: GrokCheckOptions): Promise<CheckResult> {
  const { tr } = opts;
  const missing = await missingOffSwitches(opts.binary).catch((err: unknown) => [String(err)]);
  if (missing.length) return { ok: false, detail: offSwitchesUnknown(tr, missing) };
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
    const run = (args: string[], timeoutMs: number) =>
      runCheckLaunch({
        launch: () => opts.launch(opts.binary, args, env, api.port),
        cwd: opts.cwd,
        timeoutMs,
        tr,
        prepare: (cmd) => {
          fs.writeFileSync(configFile, grokCheckConfigToml(cmd.apiPort ?? api.port));
          return cmd;
        },
      });
    const version = await run(GROK_VERSION_ARGS, PROBE_TIMEOUT_MS);
    const reported = version.code === 0 ? parseGrokVersion(version.output) : null;
    if (reported !== opts.version) {
      const said = version.output.trim().slice(0, 200);
      return { ok: false, detail: versionNotNamed(tr, opts.version, said) };
    }
    const turn = await run(grokCheckArgs(opts.instructions), opts.timeoutMs ?? 90_000);
    const check = judgeCheck(
      {
        ...turn,
        bodies: turnBodies(api.bodies).slice(-1),
        events: opts.events(),
        prompts: opts.prompts(),
        instructionsMarker: opts.instructionsMarker,
        instructionsVia: '--rules',
        contextMarker: opts.contextMarker,
        contextVia: GROK_CONTEXT_HOOK,
      },
      tr,
    );
    if (!check.ok) return check;
    const tools = judgeGrokTools(api.bodies, tr);
    if (tools) return { ok: false, detail: tools };
    if (!opts.events().includes(GROK_CONTEXT_HOOK)) {
      return { ok: false, detail: hookNeverFired(tr, GROK_CONTEXT_HOOK) };
    }
    const inspect = await run(GROK_INSPECT_ARGS, PROBE_TIMEOUT_MS);
    if (inspect.code !== 0) {
      return { ok: false, detail: commandExitedWithCode(tr, 'grok inspect', inspect.code) };
    }
    const seen = judgeGrokInspect(inspect.output, path.dirname(hookFile), tr);
    if (seen) return { ok: false, detail: seen };
    return {
      ok: true,
      detail: 'started in the sandbox; flags, instructions, hooks, tools and off switches all work',
    };
  } finally {
    api.close();
  }
}
