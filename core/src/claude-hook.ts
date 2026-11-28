// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-hook.ts - the hook COMMAND Claude Code runs (via the --settings file
// the core passes - see claude-code.ts claudeHookSettings), on the core's
// bundled node: dist/claude-hook.js. It reads the hook's JSON from stdin and
// forwards the event name to the core's hook server (agent-hooks.ts) over the
// socket + token in its env, then exits. For a UserPromptSubmit it also
// forwards the start of the user's `prompt` (agent-prompts.ts: the applied
// change is titled from it).
//
// It must never get in the agent's way: it ALWAYS exits 0 (exit 2 would block
// the user's prompt) and prints nothing (a UserPromptSubmit hook's stdout is
// added to the conversation), whatever happens - no core, a wrong token, a
// timeout - EXCEPT the context the core may send back for a UserPromptSubmit
// (the apply mode when it changed): printed as Claude Code's hook JSON
// {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
// "additionalContext": ...}}, which it adds to that turn ("UserPromptSubmit
// hook additional context: ..."). Standalone on purpose (node built-ins only):
// it is a separate program, not part of the core's process.
//
// Second mode, `claude-hook.js --open-url URL`: the agent's $BROWSER
// (agent-hooks.ts openUrlLauncherScript). It asks the core to open URL in the
// user's browser and exits 0 only when the core did (sign-in pages only), else
// 1 - the agent then prints the URL for the user instead.
//==============================================================================

import net from 'node:net';

const SOCKET_ENV = 'TWEAKABLE_HOOK_SOCKET';
const TOKEN_ENV = 'TWEAKABLE_HOOK_TOKEN';
/**
 * The Stop event carries the last assistant message; anything this big is not
 * worth parsing.
 */
const MAX_INPUT = 16 * 1024 * 1024;
const TIMEOUT_MS = 3000;
/**
 * Same bound as agent-prompts.ts MAX_FORWARDED_PROMPT (this program is
 * standalone: no imports).
 */
const MAX_PROMPT = 1000;

function done(): never {
  process.exit(0);
}

/**
 * --open-url: one request, the exit code is the core's answer (its first line:
 * "ok" / "denied").
 */
function openUrl(url: string): void {
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  const fail = (): never => process.exit(1);
  if (!socketPath || !token || !url) fail();
  setTimeout(fail, TIMEOUT_MS);
  const sock = net.connect(socketPath as string);
  sock.setEncoding('utf8');
  let answer = '';
  const decide = () => process.exit(answer.startsWith('ok') ? 0 : 1);
  sock.on('connect', () => sock.write(JSON.stringify({ token, event: 'OpenUrl', url }) + '\n'));
  sock.on('data', (chunk: string) => {
    answer += chunk;
    if (answer.includes('\n')) decide();
  });
  sock.on('end', decide);
  sock.on('error', fail);
}

/**
 * The core's answer: "ok" / "denied", then for an event it has context for, a
 * JSON line {"additionalContext": "..."}. Returns that context (only for
 * UserPromptSubmit), else null.
 */
function contextFromAnswer(event: string, answer: string): string | null {
  if (event !== 'UserPromptSubmit') return null;
  const [status, line] = answer.split('\n');
  if (status !== 'ok' || !line) return null;
  try {
    const ctx = (JSON.parse(line) as { additionalContext?: unknown }).additionalContext;
    return typeof ctx === 'string' && ctx ? ctx : null;
  } catch {
    return null;
  }
}

/**
 * Whether `answer` is the core's whole answer: "denied\n", or "ok\n" + its JSON
 * line. Decided on the lines, not on the connection's end - through the Windows
 * pipe bridge no end comes until we close.
 */
function answerComplete(answer: string): boolean {
  const lines = answer.split('\n');
  return lines.length >= 3 || (lines.length === 2 && lines[0] !== 'ok');
}

function forward(socketPath: string, token: string, event: string, prompt: string | null): void {
  const sock = net.connect(socketPath);
  sock.setEncoding('utf8');
  let answer = '';
  const message = prompt === null ? { token, event } : { token, event, prompt };
  sock.on('connect', () => sock.write(JSON.stringify(message) + '\n'));
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    sock.destroy();
    const context = contextFromAnswer(event, answer);
    if (!context) done();
    const out = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
    process.stdout.write(JSON.stringify(out) + '\n', () => done());
  };
  // The core answers once the event is handled.
  sock.on('data', (chunk: string) => {
    answer += chunk;
    if (answer.length > 64 * 1024) done();
    if (answerComplete(answer)) finish();
  });
  sock.on('end', finish);
  sock.on('error', () => done());
}

function main(): void {
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  if (!socketPath || !token) done();
  setTimeout(done, TIMEOUT_MS);
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    input += chunk;
    if (input.length > MAX_INPUT) done();
  });
  process.stdin.on('error', () => done());
  process.stdin.on('end', () => {
    let parsed: { hook_event_name?: unknown; prompt?: unknown } = {};
    try {
      parsed = JSON.parse(input) as typeof parsed;
    } catch {
      done();
    }
    const event = parsed?.hook_event_name;
    if (typeof event !== 'string') done();
    const prompt =
      event === 'UserPromptSubmit' && typeof parsed.prompt === 'string'
        ? parsed.prompt.slice(0, MAX_PROMPT)
        : null;
    forward(socketPath, token, event, prompt);
  });
}

if (process.argv[2] === '--open-url') openUrl(process.argv[3] ?? '');
else main();
