// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-check.ts - what every terminal agent's update self-test shares (Claude
// Code: claude-code-check.ts, Codex: codex-check.ts). A new agent version is
// tested before use: it runs the way a terminal session does - inside the cage,
// with OUR launch flags and our hooks - but one-shot, against a tiny local FAKE
// model API with a dummy key: no network, no account, no subscription use. It
// passes only when:
//   - it exits 0 and prints the fake API's answer (it starts in the cage, every
//     flag is accepted);
//   - our instructions reach the request;
//   - our UserPromptSubmit hook's additionalContext reaches the request (the
//     per-turn context);
//   - the UserPromptSubmit and Stop hooks reached the core (the turn tracking),
//     the first one with the user's prompt (the change titles,
//     agent-prompts.ts). Antigravity's turn starts on another event
//     (judgeCheck's `promptEvent`).
// Not covered (interactive only): the sign-in flow and the terminal UI - the
// end-to-end tests and manual checks cover those.
//
// Electron-free: terminal-agents.ts supplies the cage (a CheckLaunch) and the
// hook registration.
//==============================================================================

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { WIN_FORWARDER_FAILURE } from './claude-code';
import { namesList, type Translate } from './i18n';

export const CHECK_REPLY = 'TWEAKABLE-CHECK-REPLY';
export const CHECK_PROMPT = 'Tweakable update check: reply with OK.';

export interface CheckResult {
  ok: boolean;
  detail: string;
  /**
   * The test could not run here yet (Windows: the one-time admin permission is
   * missing) - says nothing about the version, so it is never skipped for it.
   */
  notRun?: boolean;
}

export interface CheckLaunch {
  file: string;
  args: string[];
  env: Record<string, string>;
  /**
   * Called once the run is over (e.g. a pipe bridge started for it).
   */
  cleanup?: () => void;
  /**
   * The port the program reaches the fake API on, when it is not the fake's
   * own (Windows: the in-cage forwarder's - an AppContainer cannot reach the
   * host's loopback). The check then points the program's config at it.
   */
  apiPort?: number;
}

/**
 * Judge a finished run (pure, for the tests). `instructionsVia` names how our
 * instructions are passed (the failure message). A failure's detail is shown
 * in Settings > AI, worded by `tr`.
 */
export function judgeCheck(
  run: {
    code: number | null;
    output: string;
    bodies: string[];
    events: string[];
    prompts: string[];
    instructionsMarker: string;
    instructionsVia: string;
    contextMarker: string;
    /**
     * Which hook carries the context, for the failure message (default: the
     * prompt hook; Grok: PreToolUse).
     */
    contextVia?: string;
    /**
     * The hook event that starts a turn and carries the user's prompt (default:
     * UserPromptSubmit; Antigravity: PreInvocation).
     */
    promptEvent?: string;
  },
  tr: Translate,
): CheckResult {
  const tail = run.output.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
  const fail = (detail: string): CheckResult => ({ ok: false, detail });
  if (run.code !== 0) return fail(exitedWithCode(tr, run.code, tail));
  if (!run.output.includes(CHECK_REPLY)) {
    return fail(
      tr.t(
        `no answer from the test API: ${tail}`,
        `aucune réponse de l’API de test : ${tail}`,
        `keine Antwort von der Test-API: ${tail}`,
        `sin respuesta de la API de prueba: ${tail}`,
        `テスト用APIからの応答がありません：${tail}`,
      ),
    );
  }
  const prompt = run.bodies.find((b) => b.includes(CHECK_PROMPT));
  if (!prompt) {
    return fail(
      tr.t(
        'the prompt never reached the test API',
        'le prompt n’a jamais atteint l’API de test',
        'der Prompt hat die Test-API nie erreicht',
        'el prompt nunca llegó a la API de prueba',
        'プロンプトがテスト用APIに届きませんでした',
      ),
    );
  }
  if (!prompt.includes(run.instructionsMarker)) {
    const via = run.instructionsVia;
    return fail(
      tr.t(
        `our instructions (${via}) were not sent`,
        `nos instructions (${via}) n’ont pas été envoyées`,
        `unsere Anweisungen (${via}) wurden nicht gesendet`,
        `nuestras instrucciones (${via}) no se enviaron`,
        `私たちの指示（${via}）が送信されませんでした`,
      ),
    );
  }
  if (!prompt.includes(run.contextMarker)) {
    const via = run.contextVia;
    return fail(
      via
        ? tr.t(
            `the ${via} hook's additional context was not sent`,
            `le contexte supplémentaire du hook ${via} n’a pas été envoyé`,
            `der zusätzliche Kontext des ${via}-Hooks wurde nicht gesendet`,
            `el contexto adicional del hook ${via} no se envió`,
            `${via}フックの追加コンテキストが送信されませんでした`,
          )
        : tr.t(
            "the prompt hook's additional context was not sent",
            'le contexte supplémentaire du hook de prompt n’a pas été envoyé',
            'der zusätzliche Kontext des Prompt-Hooks wurde nicht gesendet',
            'el contexto adicional del hook del prompt no se envió',
            'プロンプトフックの追加コンテキストが送信されませんでした',
          ),
    );
  }
  for (const event of [run.promptEvent ?? 'UserPromptSubmit', 'Stop']) {
    if (!run.events.includes(event)) return fail(hookNeverFired(tr, event));
  }
  if (!run.prompts.some((p) => p.includes(CHECK_PROMPT))) {
    return fail(
      tr.t(
        "the prompt hook did not carry the user's prompt",
        'le hook de prompt n’a pas transmis le prompt de l’utilisateur',
        'der Prompt-Hook hat den Prompt des Benutzers nicht übermittelt',
        'el hook del prompt no llevaba el prompt del usuario',
        'プロンプトフックにユーザーのプロンプトが含まれていませんでした',
      ),
    );
  }
  return { ok: true, detail: 'started in the sandbox; flags, instructions and hooks all work' };
}

// ---- The failure texts the checks share -------------------------------------
// Shown in Settings > AI ("Last tested: <version> - failed: <text>") and the
// toast of "Check for updates now", in the language of the run that made them
// (a stored text stays in it).

/**
 * "exited with code <code>: <what it said>" (the agent's own run).
 */
function exitedWithCode(tr: Translate, code: number | null, said: string): string {
  return tr.t(
    `exited with code ${code}: ${said}`,
    `s’est terminé avec le code ${code} : ${said}`,
    `wurde mit Code ${code} beendet: ${said}`,
    `terminó con el código ${code}: ${said}`,
    `終了コード${code}で終了しました：${said}`,
  );
}

/**
 * "`<command>` exited with code <code>" (one of a check's short runs:
 * `--help`, `features list`...), what it said after a colon when given.
 */
export function commandExitedWithCode(
  tr: Translate,
  command: string,
  code: number | null,
  said?: string,
): string {
  return said === undefined
    ? tr.t(
        `\`${command}\` exited with code ${code}`,
        `\`${command}\` s’est terminé avec le code ${code}`,
        `\`${command}\` wurde mit Code ${code} beendet`,
        `\`${command}\` terminó con el código ${code}`,
        `\`${command}\`が終了コード${code}で終了しました`,
      )
    : tr.t(
        `\`${command}\` exited with code ${code}: ${said}`,
        `\`${command}\` s’est terminé avec le code ${code} : ${said}`,
        `\`${command}\` wurde mit Code ${code} beendet: ${said}`,
        `\`${command}\` terminó con el código ${code}: ${said}`,
        `\`${command}\`が終了コード${code}で終了しました：${said}`,
      );
}

/**
 * "`--version` did not name <version>: <what it said>".
 */
export function versionNotNamed(tr: Translate, version: string, said: string): string {
  return tr.t(
    `\`--version\` did not name ${version}: ${said}`,
    `\`--version\` n’a pas indiqué ${version} : ${said}`,
    `\`--version\` hat nicht ${version} genannt: ${said}`,
    `\`--version\` no indicó ${version}: ${said}`,
    `\`--version\`の出力に${version}が含まれていませんでした：${said}`,
  );
}

/**
 * "the <event> hook never fired".
 */
export function hookNeverFired(tr: Translate, event: string): string {
  return tr.t(
    `the ${event} hook never fired`,
    `le hook ${event} ne s’est jamais déclenché`,
    `der ${event}-Hook wurde nie ausgelöst`,
    `el hook ${event} nunca se activó`,
    `${event}フックが一度も実行されませんでした`,
  );
}

/**
 * "could not prepare the sandbox: <why>" (a launch that could not be built).
 */
export function sandboxNotPrepared(tr: Translate, why: string): string {
  return tr.t(
    `could not prepare the sandbox: ${why}`,
    `impossible de préparer le bac à sable : ${why}`,
    `die Sandbox konnte nicht vorbereitet werden: ${why}`,
    `no se pudo preparar el sandbox: ${why}`,
    `サンドボックスを準備できませんでした：${why}`,
  );
}

/**
 * "off switches unknown to this version: <names>".
 */
export function offSwitchesUnknown(tr: Translate, names: readonly string[]): string {
  const list = namesList(names);
  return tr.t(
    `off switches unknown to this version: ${list.comma}`,
    `interrupteurs de désactivation inconnus de cette version : ${list.comma}`,
    `dieser Version unbekannte Ausschalter: ${list.comma}`,
    `interruptores de desactivación desconocidos para esta versión: ${list.comma}`,
    `このバージョンが認識しない無効化スイッチ：${list.ja}`,
  );
}

/**
 * "flags unknown to this version: <flags>".
 */
export function flagsUnknown(tr: Translate, flags: readonly string[]): string {
  const list = namesList(flags);
  return tr.t(
    `flags unknown to this version: ${list.comma}`,
    `options inconnues de cette version : ${list.comma}`,
    `dieser Version unbekannte Flags: ${list.comma}`,
    `opciones desconocidas para esta versión: ${list.comma}`,
    `このバージョンが認識しないフラグ：${list.ja}`,
  );
}

/**
 * "`--help` listed no flag".
 */
export function helpListedNoFlag(tr: Translate): string {
  return tr.t(
    '`--help` listed no flag',
    '`--help` n’a listé aucune option',
    '`--help` hat kein Flag aufgelistet',
    '`--help` no mostró ninguna opción',
    '`--help`にフラグが1つも表示されませんでした',
  );
}

/**
 * "the <tool> call never came back to the model".
 */
export function callNeverCameBack(tr: Translate, tool: string): string {
  return tr.t(
    `the ${tool} call never came back to the model`,
    `l’appel à ${tool} n’est jamais revenu au modèle`,
    `der Aufruf von ${tool} kam nie zum Modell zurück`,
    `la llamada a ${tool} nunca volvió al modelo`,
    `${tool}の呼び出し結果がモデルに戻りませんでした`,
  );
}

/**
 * "<tool> was not denied by our hook: <its answer>".
 */
export function notDeniedByHook(tr: Translate, tool: string, got: string): string {
  return tr.t(
    `${tool} was not denied by our hook: ${got}`,
    `${tool} n’a pas été refusé par notre hook : ${got}`,
    `${tool} wurde von unserem Hook nicht abgelehnt: ${got}`,
    `nuestro hook no rechazó ${tool}: ${got}`,
    `${tool}が私たちのフックで拒否されませんでした：${got}`,
  );
}

/**
 * The start of a tool's answer for a failure text: on one line, at most 200
 * characters, "(nothing)" when empty.
 */
export function answerSnippet(tr: Translate, text: string): string {
  return (
    text.trim().replace(/\s+/g, ' ').slice(0, 200) ||
    tr.t('(nothing)', '(rien)', '(nichts)', '(nada)', '（なし）')
  );
}

/**
 * Run one launch to its end (stdin closed: a one-shot agent mode may wait on an
 * open one), collecting its output; killed after `timeoutMs` (the output then
 * says so, worded by `tr`).
 */
export function runCheckProcess(
  cmd: CheckLaunch,
  cwd: string,
  timeoutMs: number,
  tr: Translate,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(cmd.file, cmd.args, {
        cwd,
        env: cmd.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: null, output: String(err) });
      return;
    }
    const add = (b: Buffer) => {
      if (output.length < 256 * 1024) output += b.toString();
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      output += tr.t(
        '\n(timed out)',
        '\n(délai dépassé)',
        '\n(Zeitüberschreitung)',
        '\n(se agotó el tiempo)',
        '\n（タイムアウト）',
      );
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, output: `${output}\n${String(err)}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/**
 * Windows: a start whose in-cage forwarder lost its loopback port (the helper
 * exits 8 before the agent runs - claude-code.ts WIN_FORWARDER_FAILURE) says
 * nothing about the version: launched again (with another port), at most this
 * many times.
 */
const FORWARDER_ATTEMPTS = 3;

/**
 * One caged run of a check: build the launch, run it to its end, clean up -
 * again when the Windows forwarder lost its port. `prepare` sees each launch
 * before it runs (where a check points the agent at CheckLaunch.apiPort). A
 * launch that cannot be built is the run's result (code null, its reason as
 * the output and as `error`), not a throw.
 */
export async function runCheckLaunch(opts: {
  launch: () => CheckLaunch | Promise<CheckLaunch>;
  cwd: string;
  timeoutMs: number;
  prepare?: (cmd: CheckLaunch) => CheckLaunch;
  /**
   * Words the texts a run adds (a launch that could not be built, a timeout).
   */
  tr: Translate;
}): Promise<{ code: number | null; output: string; error?: string }> {
  let result: { code: number | null; output: string } = { code: null, output: '' };
  for (let attempt = 1; attempt <= FORWARDER_ATTEMPTS; attempt++) {
    let cmd: CheckLaunch;
    try {
      cmd = await opts.launch();
    } catch (err) {
      const error = sandboxNotPrepared(opts.tr, String(err));
      return { code: null, output: error, error };
    }
    try {
      result = await runCheckProcess(opts.prepare?.(cmd) ?? cmd, opts.cwd, opts.timeoutMs, opts.tr);
    } finally {
      cmd.cleanup?.();
    }
    if (!(result.code === 8 && result.output.includes(WIN_FORWARDER_FAILURE))) break;
  }
  return result;
}

/**
 * The `names` missing from a binary (streamed: a 300 MB file is never read
 * whole). Empty = all there. How a check sees that a version still knows the
 * env switches we set: an agent ignores an unknown env var silently.
 */
export async function missingBinaryNames(
  binary: string,
  names: readonly string[],
): Promise<string[]> {
  if (!names.length) return [];
  const wanted = names.map((n) => Buffer.from(n));
  const found = new Set<number>();
  const overlap = Math.max(...wanted.map((n) => n.length)) - 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of fs.createReadStream(binary, { highWaterMark: 4 * 1024 * 1024 })) {
    const buf = Buffer.concat([tail, chunk as Buffer]);
    wanted.forEach((n, i) => {
      if (!found.has(i) && buf.includes(n)) found.add(i);
    });
    if (found.size === wanted.length) break;
    tail = buf.subarray(Math.max(0, buf.length - overlap));
  }
  return names.filter((_, i) => !found.has(i));
}

/**
 * A fake model API on loopback: `handle` answers the requests it recognises
 * (and records their bodies in `bodies`) by returning true; anything else gets
 * "{}" with `otherStatus`.
 */
export function startFakeApi(
  handle: (
    req: { method: string; url: string; body: string },
    res: http.ServerResponse,
    bodies: string[],
  ) => boolean,
  otherStatus = 200,
): Promise<{ port: number; bodies: string[]; close: () => void }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      if (body.length < 4 * 1024 * 1024) body += c;
    });
    req.on('end', () => {
      if (handle({ method: req.method ?? '', url: req.url ?? '', body }, res, bodies)) return;
      res.writeHead(otherStatus, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, bodies, close: () => server.close() });
    });
  });
}

/**
 * The parts of a Chat Completions request (OpenAI's API, as the fake APIs of
 * Grok Build's and Mistral Vibe's checks take it) a check reads.
 */
export interface ChatRequest {
  model?: unknown;
  stream?: unknown;
  messages?: {
    role?: unknown;
    content?: unknown;
    tool_calls?: { id?: unknown; function?: { name?: unknown } }[];
    tool_call_id?: unknown;
  }[];
  tools?: { function?: { name?: unknown } }[];
}

/**
 * A request body as a Chat Completions request, or null when it is no JSON
 * object.
 */
export function parseChatRequest(body: string): ChatRequest | null {
  try {
    const req = JSON.parse(body) as ChatRequest | null;
    return req && typeof req === 'object' ? req : null;
  } catch {
    return null;
  }
}

/**
 * The tool names a Chat Completions request offers.
 */
export function requestToolNames(body: string): string[] {
  const tools = parseChatRequest(body)?.tools;
  return (Array.isArray(tools) ? tools : [])
    .map((t) => t?.function?.name)
    .filter((n): n is string => typeof n === 'string');
}

/**
 * Every string a value holds (a tool's answer as the model got it), one per
 * line, nested objects and lists included; empty ones left out.
 */
export function stringsIn(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  return Object.values(value as Record<string, unknown>)
    .map(stringsIn)
    .filter(Boolean)
    .join('\n');
}

/**
 * A fake API's answer to one Chat Completions request: one scripted tool call
 * (`call`), or with none the text CHECK_REPLY - streamed when the request
 * asks for it, else one JSON object. `usageChunk`: the stream's token usage in
 * a chunk of its own with no choice (OpenAI's `include_usage` form - Grok
 * Build's check), else on the last choice's chunk (Mistral Vibe's).
 */
export function answerChatCompletion(
  res: http.ServerResponse,
  body: string,
  opts: {
    id: string;
    model: string;
    call: { id: string; name: string; args: unknown } | null;
    usageChunk?: boolean;
  },
): void {
  const call = opts.call && {
    id: opts.call.id,
    type: 'function',
    function: { name: opts.call.name, arguments: JSON.stringify(opts.call.args) },
  };
  const message = call
    ? { role: 'assistant', content: null, tool_calls: [call] }
    : { role: 'assistant', content: CHECK_REPLY };
  const finish = call ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const base = { id: opts.id, created: 1, model: opts.model };
  if (parseChatRequest(body)?.stream) {
    const delta = call ? { ...message, tool_calls: [{ index: 0, ...call }] } : message;
    const chunk = (fields: Record<string, unknown>) =>
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...fields })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
    const last = { choices: [{ index: 0, delta: {}, finish_reason: finish }] };
    if (opts.usageChunk) {
      res.write(chunk(last));
      res.write(chunk({ choices: [], usage }));
    } else {
      res.write(chunk({ ...last, usage }));
    }
    res.end('data: [DONE]\n\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage,
    }),
  );
}

/**
 * The names in an `icacls <folder> /save` listing (pairs of lines: a name,
 * then its permission list as SDDL) whose list admits no AppContainer: no
 * container SID ("S-1-15-2-...") and no "AC" (all app packages) in it. A
 * program in an AppContainer cannot open such a file or folder, even one it
 * has just made itself - what Python's private folders and lock files are
 * without the cage shim's switch (vibe.ts VIBE_WIN_CAGE_ENV).
 */
export function closedToContainers(listing: string): string[] {
  const lines = listing.split(/\r?\n/);
  const closed: string[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    if (lines[i] && !/;S-1-15-2-[\d-]+\)|;AC\)/.test(lines[i + 1])) closed.push(lines[i]);
  }
  return closed;
}

/**
 * Windows: the files and folders of `dir` (itself included; names relative
 * to its parent) that no AppContainer may open - closedToContainers on
 * `icacls /save`, the one listing that spells every entry as a SID whatever
 * the system's language. A self-test runs it on its throwaway folder AFTER
 * the caged runs: anything listed is something the agent made there and can
 * never open again. Throws when the listing cannot be made or is empty.
 */
export function winItemsClosedToContainers(dir: string): string[] {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-acl-'));
  try {
    const file = path.join(out, 'acl.txt');
    const icacls = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
    const r = spawnSync(icacls, [dir, '/save', file, '/T', '/C', '/Q'], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    if (r.status !== 0 || !fs.existsSync(file)) {
      throw new Error(
        `icacls: ${r.error?.message ?? `${r.stdout}${r.stderr}`.trim().slice(0, 200)}`,
      );
    }
    // (An absent folder: exit 0 and an empty listing.)
    const listing = fs.readFileSync(file, 'utf16le');
    if (!listing.trim()) throw new Error(`icacls: nothing listed for ${dir}`);
    return closedToContainers(listing);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}
