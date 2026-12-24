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
 * instructions are passed (the failure message).
 */
export function judgeCheck(run: {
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
}): CheckResult {
  const tail = run.output.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
  if (run.code !== 0) return { ok: false, detail: `exited with code ${run.code}: ${tail}` };
  if (!run.output.includes(CHECK_REPLY)) {
    return { ok: false, detail: `no answer from the test API: ${tail}` };
  }
  const prompt = run.bodies.find((b) => b.includes(CHECK_PROMPT));
  if (!prompt) return { ok: false, detail: 'the prompt never reached the test API' };
  if (!prompt.includes(run.instructionsMarker)) {
    return { ok: false, detail: `our instructions (${run.instructionsVia}) were not sent` };
  }
  if (!prompt.includes(run.contextMarker)) {
    return {
      ok: false,
      detail: `the ${run.contextVia ?? 'prompt'} hook's additional context was not sent`,
    };
  }
  for (const event of [run.promptEvent ?? 'UserPromptSubmit', 'Stop']) {
    if (!run.events.includes(event)) return { ok: false, detail: `the ${event} hook never fired` };
  }
  if (!run.prompts.some((p) => p.includes(CHECK_PROMPT))) {
    return { ok: false, detail: "the prompt hook did not carry the user's prompt" };
  }
  return { ok: true, detail: 'started in the sandbox; flags, instructions and hooks all work' };
}

/**
 * Run one launch to its end (stdin closed: a one-shot agent mode may wait on an
 * open one), collecting its output; killed after `timeoutMs`.
 */
export function runCheckProcess(
  cmd: CheckLaunch,
  cwd: string,
  timeoutMs: number,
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
      output += '\n(timed out)';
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
}): Promise<{ code: number | null; output: string; error?: string }> {
  let result: { code: number | null; output: string } = { code: null, output: '' };
  for (let attempt = 1; attempt <= FORWARDER_ATTEMPTS; attempt++) {
    let cmd: CheckLaunch;
    try {
      cmd = await opts.launch();
    } catch (err) {
      const error = `could not prepare the sandbox: ${String(err)}`;
      return { code: null, output: error, error };
    }
    try {
      result = await runCheckProcess(opts.prepare?.(cmd) ?? cmd, opts.cwd, opts.timeoutMs);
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
