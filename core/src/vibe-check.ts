// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-check.ts - test a Vibe version BEFORE the core uses it (agent-updates.ts
// + vibe-updates.ts; the shared rules: agent-check.ts). For a version from the
// update channel this is also its FIRST run: it is never run outside the cage
// (vibe-install.ts). Without running it: the env names the core relies on are
// still in the terminal UI's binary (VIBE_CHECK_BINARY_NAMES - it ignores an
// unknown env var silently). Then five caged runs (six on Windows), with OUR
// exact env (vibe.ts vibeEnv: its own home, its back end, the file login,
// every off switch) and, in a throwaway home, the files a start writes (our
// hooks, the app's agent file with our instructions) plus the check's own
// config.toml:
//   1. `--version` names the version that was asked for;
//   2. `config schema` still lists each VIBE_OFF_ENV key as a top-level
//      boolean (a renamed key would be ignored: the feature back on);
//   3. one headless turn (`-p`) with our terminal flags (vibeLaunchArgs: our
//      agent, our approval policy, a thinking level, a new session id)
//      against a fake OpenAI-style API on loopback. No account: Vibe's own
//      custom providers (`[[providers]]` with an `api_base`, a `[[models]]`
//      alias as `active_model`, the built-in models and the model catalog
//      off) - that config file is all the check adds. Checked: our
//      instructions in the system prompt, the pre_agent context in the turn,
//      SessionStart then UserPromptSubmit (with the prompt) then Stop at the
//      core, `wait` NOT offered (our off switches hold), and one scripted
//      `bash` call: `pwd` must print the work folder (a command on Vibe's
//      safe list - anything else needs an approval a headless run cannot
//      give - whose output the call's own arguments do not hold);
//   4. the same turn with ONLY VIBE_ENABLE_SUBAGENTS switched back on, so
//      `wait` is offered: the fake calls it and our hook's own reason must
//      come back. Measured 3.2.7: a call to a tool Vibe does not offer never
//      reaches a hook ("unsupported top-level tool"), and under our off
//      switches it offers none of the tools we deny (vibe.ts
//      VIBE_DENIED_TOOLS) - so only with subagents back on can a turn see our
//      denial work;
//   5. `--help` lists every flag a start can pass (also History's
//      --continue, which no turn here uses);
//   6. Windows only: `logout` removes a made-up login file planted in the
//      throwaway home, and nothing the runs made there is closed to the cage
//      itself. Vibe renews its login every 15 minutes and saves it under a
//      lock file its Python parts make "private" - a permission list that
//      leaves out the AppContainer they run in, which the cage shim completes
//      (vibe.ts VIBE_WIN_CAGE_ENV, CAGE_SHIM_PRIVATE_ACL). When that stops
//      holding, a renewed login is never saved and the user is signed out
//      within the hour; no turn shows it, `logout` takes the same lock.
// Not covered (interactive only): the sign-in and the terminal UI - the
// end-to-end tests and manual checks cover those.
//
// Electron-free: terminal-agents.ts supplies the cage (`launch`) and the hook
// registration.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  CHECK_PROMPT,
  answerChatCompletion,
  answerSnippet,
  callNeverCameBack,
  commandExitedWithCode,
  flagsUnknown,
  helpListedNoFlag,
  hookNeverFired,
  judgeCheck,
  missingBinaryNames,
  notDeniedByHook,
  offSwitchesUnknown,
  parseChatRequest,
  requestToolNames,
  runCheckLaunch,
  startFakeApi,
  stringsIn,
  versionNotNamed,
  type ChatRequest,
  type CheckLaunch,
  type CheckResult,
} from './agent-check';
import { tomlString } from './agent-cli';
import { namesList, type Translate } from './i18n';
import {
  VIBE_READY_HOOK,
  parseVibeVersion,
  vibeAgentName,
  vibeLaunchArgs,
  vibeOffConfigKeys,
  vibeTokenFilePath,
  vibeToolDecision,
  writeVibeAgentFile,
  writeVibeHookFile,
} from './vibe';

/**
 * The env names the core sets that only the terminal UI reads (measured
 * 3.2.7: all three are in `vibe-rs`): where its back end is, the login kept
 * as a file (never the system keyring), and its home.
 */
export const VIBE_CHECK_BINARY_NAMES: readonly string[] = [
  'VIBE_APP_SERVER_BIN',
  'VIBE_TOKEN_STORE',
  'VIBE_HOME',
];

/**
 * The env var the check's provider reads its API key from (a dummy). Not a
 * VIBE_ / MISTRAL_ name: vibeEnv would strip it.
 */
export const VIBE_CHECK_KEY_ENV = 'TWEAKABLE_CHECK_API_KEY';
export const VIBE_CHECK_KEY = 'tweakable-check';

/**
 * The check's provider and model alias (its config.toml).
 */
const VIBE_CHECK_PROVIDER = 'tweakable-check';
export const VIBE_CHECK_MODEL = 'tweakable-check';

/**
 * The thinking level the check turn asks for, so `--thinking` is used for
 * real (3.2.7 sends any word as written; the fake ignores it).
 */
const VIBE_CHECK_THINKING = 'low';

/**
 * The command the fake API asks `bash` for: on Vibe's safe list (it runs with
 * no approval under our policy, measured 3.2.7; on Windows the check's config
 * allows the tool - vibeCheckConfig), and it prints the work folder - which
 * the call's arguments do not hold (PowerShell's `pwd` too, as a table: the
 * folder on a line of its own).
 */
export const VIBE_CHECK_COMMAND = 'pwd';

/**
 * The tool the denial turn calls: one of VIBE_DENIED_TOOLS that Vibe offers
 * once subagents are on (3.2.7: `wait`, its one argument `timeout_ms`).
 */
export const VIBE_CHECK_DENIED_TOOL = 'wait';

/**
 * What the denial turn changes in our env: subagents back on - and nothing
 * else.
 */
export const VIBE_CHECK_DENIAL_ENV: Readonly<Record<string, string>> = {
  VIBE_ENABLE_SUBAGENTS: 'true',
};

/**
 * The check's config.toml (its throwaway home only): the fake API as the one
 * provider, its model as the active one, nothing of Mistral's offered. On
 * Windows also its command tool allowed with no question: there Vibe runs
 * commands in PowerShell (vibe.ts VIBE_WIN_CAGE_ENV), where it counts NO
 * command as read-only, so even `pwd` asks - and a headless run cannot ask
 * (measured 3.2.7: "needs approval, which a headless run cannot give").
 */
export function vibeCheckConfig(apiPort: number, platform: string = process.platform): string {
  const winTools = platform === 'win32' ? ['[tools.bash]', 'permission = "always"', ''] : [];
  return [
    `active_model = ${tomlString(VIBE_CHECK_MODEL)}`,
    'enable_builtin_models = false',
    'enable_model_catalog = false',
    '',
    '[[providers]]',
    `name = ${tomlString(VIBE_CHECK_PROVIDER)}`,
    `api_base = ${tomlString(`http://127.0.0.1:${apiPort}/v1`)}`,
    `api_key_env_var = ${tomlString(VIBE_CHECK_KEY_ENV)}`,
    'api_style = "openai"',
    '',
    '[[models]]',
    `name = ${tomlString(VIBE_CHECK_MODEL)}`,
    `provider = ${tomlString(VIBE_CHECK_PROVIDER)}`,
    `alias = ${tomlString(VIBE_CHECK_MODEL)}`,
    '',
    ...winTools,
  ].join('\n');
}

function writeVibeCheckConfig(homeDir: string, apiPort: number): void {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'config.toml'), vibeCheckConfig(apiPort));
}

export interface VibeCheckStep {
  /**
   * The tool the fake API calls, with the exact arguments its schema requires
   * (3.2.7 refuses any other before a hook runs).
   */
  tool: string;
  args: Record<string, unknown>;
}

/**
 * The check turn's script: one `bash` call.
 */
export const VIBE_CHECK_TURN: readonly VibeCheckStep[] = [
  { tool: 'bash', args: { command: VIBE_CHECK_COMMAND, description: 'Tweakable update check' } },
];

/**
 * The denial turn's script: one call of the denied tool.
 */
export const VIBE_CHECK_DENIAL_TURN: readonly VibeCheckStep[] = [
  { tool: VIBE_CHECK_DENIED_TOOL, args: { timeout_ms: 1 } },
];

/**
 * The tool names a chat request offers (agent-check.ts requestToolNames).
 */
export { requestToolNames as openAiToolNames };

function messagesOf(body: string): NonNullable<ChatRequest['messages']> {
  const m = parseChatRequest(body)?.messages;
  return Array.isArray(m) ? m.filter((x) => !!x && typeof x === 'object') : [];
}

/**
 * The tool results a request carries, in order: each called tool's name (from
 * the assistant message that called it) and the text it answered.
 */
export function openAiToolResults(body: string): { name: string; content: string }[] {
  const names = new Map<string, string>();
  const out: { name: string; content: string }[] = [];
  for (const m of messagesOf(body)) {
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      if (typeof call?.id === 'string' && typeof call.function?.name === 'string') {
        names.set(call.id, call.function.name);
      }
    }
    if (m.role === 'tool' && typeof m.tool_call_id === 'string') {
      const name = names.get(m.tool_call_id);
      if (name) out.push({ name, content: contentText(m.content) });
    }
  }
  return out;
}

/**
 * A message's content as text (a string, or OpenAI's list of text parts).
 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (p && typeof p === 'object' ? (p as { text?: unknown }).text : null))
    .filter((t): t is string => typeof t === 'string')
    .join('\n');
}

/**
 * The fake API's answer to one request (pure): the next step of `script` - as
 * many steps are done as the request carries tool calls - while its tool is
 * offered; then, or for a request that offers no tool (a session title),
 * CHECK_REPLY.
 */
export function fakeVibeAnswer(
  body: string,
  script: readonly VibeCheckStep[],
): VibeCheckStep | 'reply' {
  const offered = requestToolNames(body);
  if (!offered.length) return 'reply';
  const rounds = messagesOf(body).filter(
    (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length,
  ).length;
  const step = script[rounds];
  return step && offered.includes(step.tool) ? step : 'reply';
}

function answer(res: http.ServerResponse, body: string, script: readonly VibeCheckStep[]): void {
  const step = fakeVibeAnswer(body, script);
  const id = `tweakable-check-${openAiToolResults(body).length}`;
  answerChatCompletion(res, body, {
    id,
    model: VIBE_CHECK_MODEL,
    call: step === 'reply' ? null : { id, name: step.tool, args: step.args },
  });
}

/**
 * The fake OpenAI-style API: records every `POST .../chat/completions` body
 * (Vibe 3.2.7 streams) and answers it with the current script (`setScript`);
 * anything else gets a 404.
 */
export async function startFakeVibeApi(): Promise<{
  port: number;
  bodies: string[];
  setScript: (script: readonly VibeCheckStep[]) => void;
  close: () => void;
}> {
  let script: readonly VibeCheckStep[] = [];
  const api = await startFakeApi((req, res, bodies) => {
    if (req.method !== 'POST' || !/\/chat\/completions(?:\?|$)/.test(req.url)) return false;
    bodies.push(req.body);
    answer(res, req.body, script);
    return true;
  }, 404);
  return { ...api, setScript: (s) => (script = s) };
}

export const VIBE_VERSION_ARGS = ['--version'];
export const VIBE_SCHEMA_ARGS = ['config', 'schema'];
export const VIBE_HELP_ARGS = ['--help'];
export const VIBE_LOGOUT_ARGS = ['logout'];

/**
 * The argv of a check turn: our terminal flags (this app's agent, a thinking
 * level, a new session's id), then its headless mode with the check prompt.
 */
export function vibeCheckArgs(agent: string, sessionId: string): string[] {
  return [
    ...vibeLaunchArgs({ agent, model: '', thinking: VIBE_CHECK_THINKING, sessionId }),
    '-p',
    CHECK_PROMPT,
  ];
}

/**
 * Every flag a start can pass (vibeLaunchArgs with each option used, History
 * included).
 */
export function vibeLaunchFlags(): string[] {
  const base = { agent: vibeAgentName('check'), model: 'a-model', thinking: 'low' };
  const id = '00000000-0000-0000-0000-000000000000';
  const args = [
    ...vibeLaunchArgs({ ...base, sessionId: id }),
    ...vibeLaunchArgs({ ...base, resume: true }),
  ];
  return [...new Set(args.filter((a) => /^--[a-z][a-z-]*$/.test(a)))];
}

/**
 * Judge `--help` (pure): each of our flags has its own line (3.2.7:
 * "      --trust" or "  -c, --continue"). Null = fine, else why not (worded by
 * `tr`).
 */
export function judgeVibeHelp(output: string, tr: Translate): string | null {
  const listed = new Set(
    output
      .split('\n')
      .map((line) => /^\s*(?:-[A-Za-z],\s+)?(--[a-z][a-z-]*)(?=[\s,=[<]|$)/.exec(line)?.[1])
      .filter((f): f is string => !!f),
  );
  if (!listed.size) return helpListedNoFlag(tr);
  const missing = vibeLaunchFlags().filter((f) => !listed.has(f));
  return missing.length ? flagsUnknown(tr, missing) : null;
}

/**
 * Judge `config schema` (pure): a JSON Schema whose top-level `properties`
 * hold each key VIBE_OFF_ENV sets, as a boolean (the value we give is
 * `false`). Anything printed around the JSON is ignored. Null = fine, else
 * why not (worded by `tr`).
 */
export function judgeVibeSchema(output: string, tr: Translate): string | null {
  const none = tr.t(
    '`config schema` printed no configuration schema',
    '`config schema` n’a affiché aucun schéma de configuration',
    '`config schema` hat kein Konfigurationsschema ausgegeben',
    '`config schema` no mostró ningún esquema de configuración',
    '`config schema`が設定スキーマを出力しませんでした',
  );
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) return none;
  let props: Record<string, { type?: unknown }> | null = null;
  try {
    const schema = JSON.parse(output.slice(start, end + 1)) as {
      properties?: Record<string, { type?: unknown }>;
    };
    if (schema?.properties && typeof schema.properties === 'object') props = schema.properties;
  } catch {
    props = null;
  }
  if (!props) return none;
  const missing = vibeOffConfigKeys().filter((k) => props[k]?.type !== 'boolean');
  return missing.length ? offSwitchesUnknown(tr, missing) : null;
}

/**
 * The results of the turn's last request (it carries every result so far).
 */
function lastResults(bodies: string[]): { name: string; content: string }[] {
  return bodies.map(openAiToolResults).reduce((a, b) => (b.length >= a.length ? b : a), []);
}

/**
 * Judge the check turn's tools beyond judgeCheck (pure): `bash` offered and
 * not `wait` (our off switches), and the scripted `pwd` printed the work
 * folder on a line of its own (`workDirs`: its path, and the same folder
 * with its links resolved). Null = fine, else why not (worded by `tr`).
 */
export function judgeVibeTurnTools(
  bodies: string[],
  workDirs: readonly string[],
  tr: Translate,
): string | null {
  const offered = new Set(bodies.flatMap(requestToolNames));
  if (!offered.has('bash')) {
    return tr.t(
      'its command tool (bash) was not offered to the model',
      'son outil de commandes (bash) n’a pas été proposé au modèle',
      'sein Befehlswerkzeug (bash) wurde dem Modell nicht angeboten',
      'su herramienta de comandos (bash) no se ofreció al modelo',
      'コマンドツール（bash）がモデルに提供されませんでした',
    );
  }
  if (offered.has(VIBE_CHECK_DENIED_TOOL)) {
    const tool = VIBE_CHECK_DENIED_TOOL;
    return tr.t(
      `${tool} was offered: our off switches did not hold`,
      `${tool} a été proposé : nos interrupteurs de désactivation n’ont pas tenu`,
      `${tool} wurde angeboten: Unsere Ausschalter haben nicht gegriffen`,
      `se ofreció ${tool}: nuestros interruptores de desactivación no funcionaron`,
      `${tool}が提供されました：私たちの無効化スイッチが効いていません`,
    );
  }
  const result = lastResults(bodies).find((r) => r.name === 'bash');
  if (!result) return callNeverCameBack(tr, 'bash');
  const lines = stringsIn(jsonOrText(result.content))
    .split('\n')
    .map((l) => l.trim());
  if (lines.some((l) => workDirs.includes(l))) return null;
  const got = answerSnippet(tr, result.content);
  return tr.t(
    `its command tool did not run the command in the app folder: ${got}`,
    `son outil de commandes n’a pas exécuté la commande dans le dossier de l’application : ${got}`,
    `sein Befehlswerkzeug hat den Befehl nicht im App-Ordner ausgeführt: ${got}`,
    `su herramienta de comandos no ejecutó el comando en la carpeta de la app: ${got}`,
    `コマンドツールがアプリのフォルダーでコマンドを実行しませんでした：${got}`,
  );
}

/**
 * Judge the denial turn (pure): the denied tool was offered (subagents on)
 * and its call came back with our hook's own reason. Null = fine, else why
 * not (worded by `tr`).
 */
export function judgeVibeDenial(bodies: string[], tr: Translate): string | null {
  const tool = VIBE_CHECK_DENIED_TOOL;
  if (!bodies.some((b) => requestToolNames(b).includes(tool))) {
    return tr.t(
      `${tool} was not offered with subagents on: the denial could not be tested`,
      `${tool} n’a pas été proposé avec les sous-agents activés : le refus n’a pas pu être testé`,
      `${tool} wurde bei eingeschalteten Subagenten nicht angeboten: Die Ablehnung konnte nicht getestet werden`,
      `${tool} no se ofreció con los subagentes activados: no se pudo probar el rechazo`,
      `サブエージェントを有効にしても${tool}が提供されませんでした：拒否をテストできませんでした`,
    );
  }
  const result = lastResults(bodies).find((r) => r.name === tool);
  if (!result) return callNeverCameBack(tr, tool);
  if (result.content.includes(vibeToolDecision(tool).reason ?? '\0')) return null;
  return notDeniedByHook(tr, tool, answerSnippet(tr, result.content));
}

/**
 * A tool's answer as a value: its JSON when it is JSON (3.2.7's bash answers
 * `{"stdout": ...}`), else the text itself.
 */
function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/**
 * A made-up login file for step 6, in the form 3.2.7 keeps its own
 * (`oidc_tokens.json`: one entry, the tokens as a JSON text): every value is
 * the check's own word and the issuer no real host, so nothing of it could
 * reach Mistral (the check's cage has no network anyway).
 */
export function vibeCheckLogin(): string {
  const word = 'tweakable-check';
  const tokens = {
    version: 1,
    issuer: 'https://tweakable-check.invalid',
    client_id: word,
    audience: word,
    subject: word,
    access_token: word,
    refresh_token: word,
    id_token: word,
    expires_at: 4102444800,
    nonce: null,
    id_token_expires_at: 4102444800,
    tenant: null,
    session_id: word,
  };
  return JSON.stringify({ version: 1, entries: { 'cli-oidc:v1:tokens': JSON.stringify(tokens) } });
}

/**
 * Null when `logout` removed the planted login file, else what is wrong
 * (`loginLeft`: the file is still there), worded by `tr`.
 */
export function judgeVibeLogout(
  run: { code: number | null; output: string },
  loginLeft: boolean,
  tr: Translate,
): string | null {
  if (run.code === 0 && !loginLeft) return null;
  const said = run.output.trim().slice(-200);
  const code = run.code;
  return loginLeft
    ? tr.t(
        `\`logout\` could not remove a login file in the sandbox (code ${code}): ${said}`,
        `\`logout\` n’a pas pu supprimer un fichier de connexion dans le bac à sable (code ${code}) : ${said}`,
        `\`logout\` konnte eine Anmeldedatei in der Sandbox nicht entfernen (Code ${code}): ${said}`,
        `\`logout\` no pudo eliminar un archivo de inicio de sesión en el sandbox (código ${code}): ${said}`,
        `\`logout\`がサンドボックス内のサインインファイルを削除できませんでした（コード${code}）：${said}`,
      )
    : commandExitedWithCode(tr, 'logout', code, said);
}

/**
 * Null when Vibe can still open everything it made during the runs, else what
 * is wrong (VibeCheckOptions.closedItems), worded by `tr`.
 */
export function judgeVibeClosedItems(
  closedItems: (() => string[]) | undefined,
  tr: Translate,
): string | null {
  if (!closedItems) return null;
  let closed: string[];
  try {
    closed = closedItems();
  } catch (err) {
    const why = String(err);
    return tr.t(
      `the permissions of what it made could not be read: ${why}`,
      `les autorisations de ce qu’il a créé n’ont pas pu être lues : ${why}`,
      `die Berechtigungen dessen, was es erstellt hat, konnten nicht gelesen werden: ${why}`,
      `no se pudieron leer los permisos de lo que creó: ${why}`,
      `作成したものの権限を読み取れませんでした：${why}`,
    );
  }
  if (!closed.length) return null;
  const n = closed.length;
  const names = namesList(closed.slice(0, 3));
  return n === 1
    ? tr.t(
        `it made 1 file or folder it cannot open again in the sandbox: ${names.comma}`,
        `il a créé 1 fichier ou dossier qu’il ne peut plus ouvrir dans le bac à sable : ${names.comma}`,
        `es hat 1 Element (Datei oder Ordner) erstellt, das es in der Sandbox nicht mehr öffnen kann: ${names.comma}`,
        `creó 1 archivo o carpeta que ya no puede abrir en el sandbox: ${names.comma}`,
        `サンドボックス内で再び開けないファイルまたはフォルダーを1個作成しました：${names.ja}`,
      )
    : tr.t(
        `it made ${n} files or folders it cannot open again in the sandbox: ${names.comma}`,
        `il a créé ${n} fichiers ou dossiers qu’il ne peut plus ouvrir dans le bac à sable : ${names.comma}`,
        `es hat ${n} Dateien oder Ordner erstellt, die es in der Sandbox nicht mehr öffnen kann: ${names.comma}`,
        `creó ${n} archivos o carpetas que ya no puede abrir en el sandbox: ${names.comma}`,
        `サンドボックス内で再び開けないファイルまたはフォルダーを${n}個作成しました：${names.ja}`,
      );
}

export interface VibeCheckOptions {
  /**
   * The terminal UI (vibe-rs) of the version to test.
   */
  binary: string;
  /**
   * The version that was asked for (`--version` must name it).
   */
  version: string;
  /**
   * The work folder: the runs' cwd, the folder trusted and the app the agent
   * file is named after; `pwd` must print it.
   */
  cwd: string;
  /**
   * The throwaway VIBE_HOME (our hooks, the agent file and the check's config
   * are written into it) - never the user's vibe-home.
   */
  homeDir: string;
  /**
   * Our hook's command (vibe.ts vibeHookCommand).
   */
  hookCommand: string;
  /**
   * Our instructions (the agent file); they must contain instructionsMarker.
   */
  instructions: string;
  instructionsMarker: string;
  /**
   * What the hook registration answers for UserPromptSubmit.
   */
  contextMarker: string;
  /**
   * The Vibe env (vibeEnv with homeDir + the hook env + the cage's
   * additions).
   */
  env: Record<string, string>;
  /**
   * The hook events this registration received, and the prompts its
   * UserPromptSubmit events carried.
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
  /**
   * The Windows cage only (given = step 6 runs): the files and folders of
   * the check's folders that no AppContainer may open, read after the runs
   * (agent-check.ts winItemsClosedToContainers) - Vibe made them and cannot
   * open them again.
   */
  closedItems?: () => string[];
  timeoutMs?: number;
  /**
   * Words a failure's detail (Settings > AI shows it).
   */
  tr: Translate;
}

/**
 * A short run (`--version`, `config schema`, `--help`) gets at most this
 * long.
 */
const PROBE_TIMEOUT_MS = 20_000;

export async function checkVibe(opts: VibeCheckOptions): Promise<CheckResult> {
  const { tr } = opts;
  const missing = await missingBinaryNames(opts.binary, VIBE_CHECK_BINARY_NAMES).catch(
    (err: unknown) => [String(err)],
  );
  if (missing.length) {
    const list = namesList(missing);
    return {
      ok: false,
      detail: tr.t(
        `settings unknown to this version: ${list.comma}`,
        `paramètres inconnus de cette version : ${list.comma}`,
        `dieser Version unbekannte Einstellungen: ${list.comma}`,
        `ajustes desconocidos para esta versión: ${list.comma}`,
        `このバージョンが認識しない設定：${list.ja}`,
      ),
    };
  }
  const api = await startFakeVibeApi();
  try {
    writeVibeHookFile(opts.homeDir, opts.hookCommand);
    const agent = writeVibeAgentFile(opts.homeDir, opts.cwd, opts.instructions);
    const env = { ...opts.env, [VIBE_CHECK_KEY_ENV]: VIBE_CHECK_KEY };
    // One caged run; the config names the fake API on the launch's own port
    // when it has one (Windows: the in-cage forwarder's - CheckLaunch.apiPort).
    const run = (args: string[], timeoutMs: number, extraEnv: Record<string, string> = {}) =>
      runCheckLaunch({
        launch: () => opts.launch(opts.binary, args, { ...env, ...extraEnv }, api.port),
        cwd: opts.cwd,
        timeoutMs,
        tr,
        prepare: (cmd) => {
          writeVibeCheckConfig(opts.homeDir, cmd.apiPort ?? api.port);
          return cmd;
        },
      });
    const fail = (detail: string): CheckResult => ({ ok: false, detail });

    const version = await run(VIBE_VERSION_ARGS, PROBE_TIMEOUT_MS);
    const reported = version.code === 0 ? parseVibeVersion(version.output) : null;
    if (reported !== opts.version) {
      return fail(versionNotNamed(tr, opts.version, version.output.trim().slice(0, 200)));
    }
    const schema = await run(VIBE_SCHEMA_ARGS, PROBE_TIMEOUT_MS);
    if (schema.code !== 0) return fail(commandExitedWithCode(tr, 'config schema', schema.code));
    const switches = judgeVibeSchema(schema.output, tr);
    if (switches) return fail(switches);

    const turnTimeout = opts.timeoutMs ?? 90_000;
    api.setScript(VIBE_CHECK_TURN);
    const turn = await run(vibeCheckArgs(agent, crypto.randomUUID()), turnTimeout);
    const check = judgeCheck(
      {
        ...turn,
        bodies: api.bodies,
        events: opts.events(),
        prompts: opts.prompts(),
        instructionsMarker: opts.instructionsMarker,
        instructionsVia: tr.t(
          'the agent file',
          'le fichier de l’agent',
          'die Agent-Datei',
          'el archivo del agente',
          'エージェントファイル',
        ),
        contextMarker: opts.contextMarker,
      },
      tr,
    );
    if (!check.ok) return check;
    if (!opts.events().includes(VIBE_READY_HOOK)) return fail(hookNeverFired(tr, VIBE_READY_HOOK));
    const workDirs = [...new Set([opts.cwd, fs.realpathSync(opts.cwd)])];
    const tools = judgeVibeTurnTools(api.bodies, workDirs, tr);
    if (tools) return fail(tools);

    const turnBodies = api.bodies.length;
    api.setScript(VIBE_CHECK_DENIAL_TURN);
    const denial = await run(
      vibeCheckArgs(agent, crypto.randomUUID()),
      turnTimeout,
      VIBE_CHECK_DENIAL_ENV,
    );
    if (denial.code !== 0) {
      const code = denial.code;
      const said = denial.output.trim().slice(-200);
      return fail(
        tr.t(
          `the denial turn exited with code ${code}: ${said}`,
          `le tour de test du refus s’est terminé avec le code ${code} : ${said}`,
          `die Ablehnungsrunde wurde mit Code ${code} beendet: ${said}`,
          `el turno del rechazo terminó con el código ${code}: ${said}`,
          `拒否のターンが終了コード${code}で終了しました：${said}`,
        ),
      );
    }
    const denied = judgeVibeDenial(api.bodies.slice(turnBodies), tr);
    if (denied) return fail(denied);

    const help = await run(VIBE_HELP_ARGS, PROBE_TIMEOUT_MS);
    if (help.code !== 0) return fail(commandExitedWithCode(tr, '--help', help.code));
    const flags = judgeVibeHelp(help.output, tr);
    if (flags) return fail(flags);
    if (opts.closedItems) {
      const login = vibeTokenFilePath(opts.homeDir);
      fs.writeFileSync(login, vibeCheckLogin());
      const logout = await run(VIBE_LOGOUT_ARGS, PROBE_TIMEOUT_MS);
      const signedOut = judgeVibeLogout(logout, fs.existsSync(login), tr);
      if (signedOut) return fail(signedOut);
      const closed = judgeVibeClosedItems(opts.closedItems, tr);
      if (closed) return fail(closed);
    }
    return {
      ok: true,
      detail:
        'started in the sandbox; flags, instructions, hooks, a denial and off switches all work',
    };
  } finally {
    api.close();
  }
}
