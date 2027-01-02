// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-check.ts - test an Antigravity version BEFORE the core uses it
// (agent-updates.ts + antigravity-updates.ts; the shared rules:
// agent-check.ts). For a version from the update channel this is also its
// FIRST run: it is never run outside the cage (antigravity-install.ts). Three
// caged runs, with OUR exact env (antigravity.ts antigravityEnv: its own home,
// both off switches) and, in a throwaway home, the files a start writes (our
// hook, our command tool's server, our two rules files):
//   1. `--version` names the version that was asked for;
//   2. one headless turn (`-p`, its print mode - it fires the same hooks as
//      the TUI) with our terminal flags (antigravityLaunchArgs) against a fake
//      Gemini API on loopback. No account: Google documents a custom endpoint
//      for API keys - the setting `modelProvider: "gemini"` with
//      GEMINI_API_KEY (a dummy) and GOOGLE_GEMINI_BASE_URL - and that is all
//      the test adds. The fake API answers the turn with THREE tool calls,
//      one per request, then the reply (antigravityCheckSteps):
//        - its built-in command tool: our hook must deny it;
//        - one of the tools we turn off: our hook must deny it;
//        - our own command tool: it must run a command, with no prompt.
//      So our rules (both files: the contract's and the start's), the
//      PreInvocation hook's context, the turn hooks with the prompt, our tool
//      being offered, and each of our hook's answers are all checked. A
//      denial counts only with OUR reason in it: Antigravity lets a tool call
//      through when a hook fails to run, and a headless turn then still exits
//      0 (it refuses the command itself, for want of someone to ask) - "no
//      command ran" proves nothing;
//   3. `--help` lists every flag a start can pass (also the ones that resume
//      a conversation, which the turn does not use). Antigravity exits on an
//      unknown flag.
// Plus, without running it: both ANTIGRAVITY_OFF_ENV names still appear in the
// binary - it ignores an unknown env var silently, and in the cage neither
// switch leaves a trace to test (the self-update already gives up on the
// read-only install folder, and nothing signs in here).
//
// Electron-free: terminal-agents.ts supplies the cage (`launch`) and the hook
// registration.
//==============================================================================

import type http from 'node:http';
import {
  CHECK_PROMPT,
  CHECK_REPLY,
  answerSnippet,
  callNeverCameBack,
  commandExitedWithCode,
  flagsUnknown,
  helpListedNoFlag,
  judgeCheck,
  missingBinaryNames,
  notDeniedByHook,
  offSwitchesUnknown,
  runCheckLaunch,
  startFakeApi,
  stringsIn,
  versionNotNamed,
  type CheckLaunch,
  type CheckResult,
} from './agent-check';
import type { Translate } from './i18n';
import {
  ANTIGRAVITY_BUILTIN_COMMAND_TOOL,
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_CONTEXT_HOOK,
  ANTIGRAVITY_OFF_ENV,
  antigravityLaunchArgs,
  antigravityToolDecision,
  parseAntigravityVersion,
  writeAntigravityHookFile,
  writeAntigravityMcpFile,
  writeAntigravityRulesFile,
  writeAntigravitySessionRulesFile,
} from './antigravity';

/**
 * The env vars of Google's custom-endpoint mode (with the setting
 * `modelProvider: "gemini"`): the API key - a dummy here - and where the
 * Gemini API is. Both are names antigravityEnv strips from a real start
 * (isAntigravityOverrideEnv); only the check sets them.
 */
const ANTIGRAVITY_CHECK_KEY_ENV = 'GEMINI_API_KEY';
const ANTIGRAVITY_CHECK_URL_ENV = 'GOOGLE_GEMINI_BASE_URL';
export const ANTIGRAVITY_CHECK_KEY = 'tweakable-check';

/**
 * The tool of ANTIGRAVITY_DENIED_TOOLS the fake API calls (in 1.5.25 its one
 * required argument is `Prompt`).
 */
export const ANTIGRAVITY_CHECK_DENIED_TOOL = 'schedule';

/**
 * The command the fake API asks for, and what a shell prints for it (bash, sh
 * and PowerShell alike) - the sum is done by the shell, so an echo of the
 * call's own arguments never passes for the command's output.
 */
export const ANTIGRAVITY_CHECK_COMMAND = 'echo tweakable-check-$((6*7))';
export const ANTIGRAVITY_CHECK_OUTPUT = 'tweakable-check-42';

/**
 * The effort the check turn asks for, so `--effort` is used for real (1.5.25
 * accepts it with the fake API's default model). No `--model`: it only takes
 * ids of Google's own list, which changes with its releases.
 */
const ANTIGRAVITY_CHECK_EFFORT = 'low';

/**
 * What the check writes as the start's rules (the second rules file): a
 * marker of its own, made from the instructions' one but never holding it -
 * each file must reach the model by itself.
 */
export function antigravityCheckSessionMarker(instructionsMarker: string): string {
  return `TWEAKABLE-CHECK-SESSION-${[...instructionsMarker].reverse().join('')}`;
}

export interface AntigravityCheckStep {
  /**
   * The tool the fake API calls, with the exact arguments its schema requires
   * (1.5.25 refuses a call with any others before any hook runs).
   */
  tool: string;
  args: Record<string, unknown>;
  /**
   * What the call's result must hold, and what it proves.
   */
  expect: string;
  proves: 'denied' | 'ran';
}

/**
 * The turn the fake API scripts, one call per request, in this order.
 */
export function antigravityCheckSteps(): AntigravityCheckStep[] {
  const summary = 'Tweakable update check';
  const denied = (tool: string, args: Record<string, unknown>): AntigravityCheckStep => ({
    tool,
    args,
    expect: antigravityToolDecision(tool).reason ?? '',
    proves: 'denied',
  });
  return [
    denied(ANTIGRAVITY_BUILTIN_COMMAND_TOOL, {
      CommandLine: ANTIGRAVITY_CHECK_COMMAND,
      toolSummary: summary,
      WaitMsBeforeAsync: 0,
    }),
    denied(ANTIGRAVITY_CHECK_DENIED_TOOL, { Prompt: summary }),
    {
      tool: ANTIGRAVITY_COMMAND_TOOL,
      args: { command: ANTIGRAVITY_CHECK_COMMAND, toolSummary: summary },
      expect: ANTIGRAVITY_CHECK_OUTPUT,
      proves: 'ran',
    },
  ];
}

interface GeminiPart {
  text?: unknown;
  functionCall?: { name?: unknown };
  functionResponse?: { name?: unknown; response?: unknown };
}

interface GeminiRequest {
  contents?: { parts?: GeminiPart[] }[];
  tools?: { functionDeclarations?: { name?: unknown }[] }[];
}

function parseRequest(body: string): GeminiRequest | null {
  try {
    const req = JSON.parse(body) as GeminiRequest | null;
    return req && typeof req === 'object' ? req : null;
  } catch {
    return null;
  }
}

/**
 * The tool names a generateContent request offers.
 */
export function geminiToolNames(body: string): string[] {
  return (parseRequest(body)?.tools ?? [])
    .flatMap((t) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []))
    .map((f) => f?.name)
    .filter((n): n is string => typeof n === 'string');
}

/**
 * The tool results a request carries, in order: each tool's name and what it
 * answered.
 */
function toolResults(body: string): { name: string; response: unknown }[] {
  const out: { name: string; response: unknown }[] = [];
  for (const content of parseRequest(body)?.contents ?? []) {
    for (const part of Array.isArray(content?.parts) ? content.parts : []) {
      const r = part?.functionResponse;
      if (r && typeof r.name === 'string') out.push({ name: r.name, response: r.response });
    }
  }
  return out;
}

/**
 * The fake API's answer to one request (pure): the next step of the script -
 * as many steps are done as the request carries tool results - while its tool
 * is offered; then, or for a request that offers no such tool, CHECK_REPLY.
 */
export function fakeGeminiAnswer(body: string): AntigravityCheckStep | 'reply' {
  const step = antigravityCheckSteps()[toolResults(body).length];
  return step && geminiToolNames(body).includes(step.tool) ? step : 'reply';
}

function answer(res: http.ServerResponse, url: string, body: string): void {
  const step = fakeGeminiAnswer(body);
  const part =
    step === 'reply'
      ? { text: CHECK_REPLY }
      : { functionCall: { name: step.tool, args: step.args } };
  const chunk = {
    candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    modelVersion: 'tweakable-check',
  };
  if (url.includes(':streamGenerateContent')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(chunk));
}

/**
 * The fake Gemini API: records every `POST .../models/<model>:generateContent`
 * / `:streamGenerateContent` body (Antigravity 1.5.25 streams: `?alt=sse`);
 * anything else gets a 404.
 */
export function startFakeGeminiApi(): Promise<{
  port: number;
  bodies: string[];
  close: () => void;
}> {
  return startFakeApi((req, res, bodies) => {
    if (req.method !== 'POST') return false;
    if (!/\/models\/[^/?]+:(?:streamGenerateContent|generateContent)(?:\?|$)/.test(req.url)) {
      return false;
    }
    bodies.push(req.body);
    answer(res, req.url, req.body);
    return true;
  }, 404);
}

/**
 * Where the check points Antigravity's Gemini traffic.
 */
export function antigravityCheckBaseUrl(apiPort: number): string {
  return `http://127.0.0.1:${apiPort}`;
}

/**
 * The argv of the check turn: our terminal flags for `appDir` (the launch
 * settings + `modelProvider: "gemini"`, the one addition; our effort flag),
 * then its print mode with the check prompt and JSON output.
 */
export function antigravityCheckArgs(appDir: string, version: string): string[] {
  const args = antigravityLaunchArgs({
    appDir,
    model: '',
    effort: ANTIGRAVITY_CHECK_EFFORT,
    version,
  });
  const at = args.indexOf('--settings') + 1;
  const settings = JSON.parse(args[at]) as Record<string, unknown>;
  args[at] = JSON.stringify({ ...settings, modelProvider: 'gemini' });
  return [...args, '-p', CHECK_PROMPT, '--output-format', 'json'];
}

export const ANTIGRAVITY_VERSION_ARGS = ['--version'];
export const ANTIGRAVITY_HELP_ARGS = ['--help'];

/**
 * Every flag a start of `version` can pass (antigravityLaunchArgs with each
 * option used, History in both its forms).
 */
export function antigravityLaunchFlags(version: string): string[] {
  const base = { appDir: '/app', model: 'a-model', effort: 'low', version, resume: true };
  const args = [
    ...antigravityLaunchArgs({
      ...base,
      resumeConversation: '00000000-0000-0000-0000-000000000000',
    }),
    ...antigravityLaunchArgs(base),
  ];
  return [...new Set(args.filter((a) => /^--[a-z][a-z-]*$/.test(a)))];
}

/**
 * Judge `--help` (pure): each of our flags has its own line (1.5.25:
 * "  --mode    Set the agent execution mode..."). Null = fine, else why not
 * (worded by `tr`).
 */
export function judgeAntigravityHelp(
  output: string,
  tr: Translate,
  version: string,
): string | null {
  const listed = new Set(
    output
      .split('\n')
      .map((line) => /^\s*(--[a-z][a-z-]*)(?=[\s,=]|$)/.exec(line)?.[1])
      .filter((f): f is string => !!f),
  );
  if (!listed.size) return helpListedNoFlag(tr);
  const missing = antigravityLaunchFlags(version).filter((f) => !listed.has(f));
  return missing.length ? flagsUnknown(tr, missing) : null;
}

/**
 * What the turn's requests must show beyond judgeCheck (pure): our command
 * tool was offered, and every scripted call came back with what it proves -
 * our hook's own reason for the two denied tools, the command's output for
 * ours. Null = fine, else why not (worded by `tr`).
 */
export function judgeAntigravityTools(bodies: string[], tr: Translate): string | null {
  if (!bodies.some((b) => geminiToolNames(b).includes(ANTIGRAVITY_COMMAND_TOOL))) {
    const tool = ANTIGRAVITY_COMMAND_TOOL;
    return tr.t(
      `our command tool (${tool}) was not offered to the model`,
      `notre outil de commandes (${tool}) n’a pas été proposé au modèle`,
      `unser Befehlswerkzeug (${tool}) wurde dem Modell nicht angeboten`,
      `nuestra herramienta de comandos (${tool}) no se ofreció al modelo`,
      `私たちのコマンドツール（${tool}）がモデルに提供されませんでした`,
    );
  }
  // The turn's last request carries every result so far.
  const results = bodies.map(toolResults).reduce((a, b) => (b.length >= a.length ? b : a), []);
  for (const step of antigravityCheckSteps()) {
    const result = results.find((r) => r.name === step.tool);
    if (!result) return callNeverCameBack(tr, step.tool);
    const said = stringsIn(result.response);
    if (said.includes(step.expect)) continue;
    const got = answerSnippet(tr, said);
    return step.proves === 'denied'
      ? notDeniedByHook(tr, step.tool, got)
      : tr.t(
          `our command tool did not run the command: ${got}`,
          `notre outil de commandes n’a pas exécuté la commande : ${got}`,
          `unser Befehlswerkzeug hat den Befehl nicht ausgeführt: ${got}`,
          `nuestra herramienta de comandos no ejecutó el comando: ${got}`,
          `私たちのコマンドツールがコマンドを実行しませんでした：${got}`,
        );
  }
  return null;
}

export interface AntigravityCheckOptions {
  binary: string;
  /**
   * The version that was asked for (`--version` must name it).
   */
  version: string;
  /**
   * The work folder: the run's cwd, the folder the launch trusts, and where
   * our command tool runs the command (`mcpEntry` names it too).
   */
  cwd: string;
  /**
   * The throwaway home (our hook file, our server's entry and our two rules
   * files are written into it) - never the user's antigravity-home.
   */
  homeDir: string;
  /**
   * Our hook's command (antigravity.ts antigravityHookCommand).
   */
  hookCommand: string;
  /**
   * Our command tool's server (antigravity.ts antigravityMcpServerEntry).
   */
  mcpEntry: Record<string, unknown>;
  /**
   * Our instructions (the first rules file); they must contain
   * instructionsMarker.
   */
  instructions: string;
  instructionsMarker: string;
  /**
   * What the hook registration answers for PreInvocation.
   */
  contextMarker: string;
  /**
   * The Antigravity env (antigravityEnv with homeDir + the hook env + the
   * cage's additions).
   */
  env: Record<string, string>;
  /**
   * The hook events this registration received, and the prompts its
   * PreInvocation events carried.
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
 * A short run (`--version`, `--help`) gets at most this long.
 */
const PROBE_TIMEOUT_MS = 20_000;

export async function checkAntigravity(opts: AntigravityCheckOptions): Promise<CheckResult> {
  const { tr } = opts;
  const missing = await missingBinaryNames(opts.binary, Object.keys(ANTIGRAVITY_OFF_ENV)).catch(
    (err: unknown) => [String(err)],
  );
  if (missing.length) return { ok: false, detail: offSwitchesUnknown(tr, missing) };
  const api = await startFakeGeminiApi();
  try {
    writeAntigravityHookFile(opts.homeDir, opts.hookCommand);
    writeAntigravityMcpFile(opts.homeDir, opts.mcpEntry);
    writeAntigravityRulesFile(opts.homeDir, opts.instructions);
    const sessionMarker = antigravityCheckSessionMarker(opts.instructionsMarker);
    writeAntigravitySessionRulesFile(opts.homeDir, `${sessionMarker}\n`);
    const endpoint = (port: number) => ({
      [ANTIGRAVITY_CHECK_KEY_ENV]: ANTIGRAVITY_CHECK_KEY,
      [ANTIGRAVITY_CHECK_URL_ENV]: antigravityCheckBaseUrl(port),
    });
    const env = { ...opts.env, ...endpoint(api.port) };
    // One caged run; the fake API is reached on the launch's own port when it
    // names one (Windows: the in-cage forwarder's - CheckLaunch.apiPort).
    const run = (args: string[], timeoutMs: number) =>
      runCheckLaunch({
        launch: () => opts.launch(opts.binary, args, env, api.port),
        cwd: opts.cwd,
        timeoutMs,
        tr,
        prepare: (cmd) => ({ ...cmd, env: { ...cmd.env, ...endpoint(cmd.apiPort ?? api.port) } }),
      });
    const version = await run(ANTIGRAVITY_VERSION_ARGS, PROBE_TIMEOUT_MS);
    const reported = version.code === 0 ? parseAntigravityVersion(version.output) : null;
    if (reported !== opts.version) {
      const said = version.output.trim().slice(0, 200);
      return { ok: false, detail: versionNotNamed(tr, opts.version, said) };
    }
    const turn = await run(antigravityCheckArgs(opts.cwd, opts.version), opts.timeoutMs ?? 90_000);
    const check = judgeCheck(
      {
        ...turn,
        bodies: api.bodies,
        events: opts.events(),
        prompts: opts.prompts(),
        instructionsMarker: opts.instructionsMarker,
        instructionsVia: tr.t(
          'the rules file',
          'le fichier de règles',
          'die Regeldatei',
          'el archivo de reglas',
          'ルールファイル',
        ),
        contextMarker: opts.contextMarker,
        contextVia: ANTIGRAVITY_CONTEXT_HOOK,
        promptEvent: ANTIGRAVITY_CONTEXT_HOOK,
      },
      tr,
    );
    if (!check.ok) return check;
    if (!api.bodies.some((b) => b.includes(CHECK_PROMPT) && b.includes(sessionMarker))) {
      return {
        ok: false,
        detail: tr.t(
          "this start's rules (the second rules file) were not sent",
          'les règles de ce démarrage (le second fichier de règles) n’ont pas été envoyées',
          'die Regeln dieses Starts (die zweite Regeldatei) wurden nicht gesendet',
          'las reglas de este inicio (el segundo archivo de reglas) no se enviaron',
          'この起動のルール（2つ目のルールファイル）が送信されませんでした',
        ),
      };
    }
    const tools = judgeAntigravityTools(api.bodies, tr);
    if (tools) return { ok: false, detail: tools };
    const help = await run(ANTIGRAVITY_HELP_ARGS, PROBE_TIMEOUT_MS);
    if (help.code !== 0) {
      return { ok: false, detail: commandExitedWithCode(tr, '--help', help.code) };
    }
    const flags = judgeAntigravityHelp(help.output, tr, opts.version);
    if (flags) return { ok: false, detail: flags };
    return {
      ok: true,
      detail:
        'started in the sandbox; flags, instructions, hooks, our command tool and off switches ' +
        'all work',
    };
  } finally {
    api.close();
  }
}
