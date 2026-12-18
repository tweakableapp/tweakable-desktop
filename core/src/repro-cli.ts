// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// repro-cli.ts - the `tweakable-repro` command of the terminal agents (Claude
// Code, Codex): their way to the assistant's throwaway app copy (app-repro.ts).
// Run by the core's bundled node from the launcher the core puts on their PATH
// (terminal-agents.ts getAgentHooks), inside their cage. It turns
// `tweakable-repro <action> [--name value]...` into ONE request over the hook
// channel (agent-hooks.ts: the socket + token in its env, event "Repro"),
// prints the core's answer and
// exits 0 when the action succeeded, 1 otherwise. Standalone on purpose (node
// built-ins only), like claude-hook.ts.
//==============================================================================

import net from 'node:net';

const SOCKET_ENV = 'TWEAKABLE_HOOK_SOCKET';
const TOKEN_ENV = 'TWEAKABLE_HOOK_TOKEN';
/**
 * Starting a copy can install dependencies and wait for its dev server
 * (app-repro.ts REPRO_START_TIMEOUT_MS), so wait longer than that.
 */
const TIMEOUT_MS = 200_000;
const MAX_ANSWER = 4 * 1024 * 1024;

const USAGE = `Usage: tweakable-repro <action> [--name value]...
Runs and drives a throwaway copy of this app (its current files, no data), offscreen.
  start [--data empty|copy]          start a copy (again after a code change); empty = a first launch
                                     (default), copy = a copy of the user's data (the user is asked)
  screenshot [--selector S | --text T]  save a PNG of the window (or of one element) and print its path
  click --text T | --selector S | --x X --y Y [--button right] [--count 2] [--nth N]
  type --value V [--selector S | --text T]   type into the focused element (or click that one first)
  press --key K                      e.g. Enter, Escape, Tab, Ctrl+A, Shift+Tab, F5
  hover / scroll [--dy 400] / wait --text T [--gone true] [--timeoutMs 5000]
  text [--selector S]                the page's visible text + its form fields
  eval --expression E                an expression's value in the page
  navigate --path /x | --reload true, resize --width W --height H, dialogs --answer N
  status, logs, stop                 (--window N acts on another window; "status" lists them)`;

/**
 * argv -> the request object (every value a string; the core validates +
 * coerces). Exported for the test.
 */
export function parseArgs(argv: string[]): Record<string, string> | { error: string } {
  const [action, ...rest] = argv;
  if (!action || action === '--help' || action === '-h' || action === 'help')
    return { error: USAGE };
  const req: Record<string, string> = { action };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--') || a.length < 3) return { error: `unexpected "${a}"\n\n${USAGE}` };
    const eq = a.indexOf('=');
    if (eq > 0) {
      req[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined) return { error: `${a} needs a value\n\n${USAGE}` };
    req[a.slice(2)] = value;
    i++;
  }
  return req;
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(2);
  }
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  if (!socketPath || !token) {
    process.stderr.write('tweakable-repro: not started by Tweakable (no channel to the core).\n');
    process.exit(1);
  }
  const fail = (msg: string): never => {
    process.stderr.write(`tweakable-repro: ${msg}\n`);
    process.exit(1);
  };
  setTimeout(() => fail('no answer from Tweakable'), TIMEOUT_MS).unref();
  const sock = net.connect(socketPath as string);
  sock.setEncoding('utf8');
  let answer = '';
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    const nl = answer.indexOf('\n');
    const status = nl >= 0 ? answer.slice(0, nl) : answer;
    if (status !== 'ok') fail('Tweakable refused the request (is this the terminal it started?)');
    let reply: { ok?: unknown; text?: unknown } = {};
    try {
      reply = JSON.parse(answer.slice(nl + 1)) as typeof reply;
    } catch {
      fail('unreadable answer from Tweakable');
    }
    process.stdout.write(`${typeof reply.text === 'string' ? reply.text : ''}\n`, () =>
      process.exit(reply.ok === true ? 0 : 1),
    );
  };
  sock.on('connect', () =>
    sock.write(JSON.stringify({ token, event: 'Repro', request: parsed }) + '\n'),
  );
  sock.on('data', (chunk: string) => {
    answer += chunk;
    if (answer.length > MAX_ANSWER) fail('answer too long');
    // "ok\n" + one JSON line, or "denied\n".
    const lines = answer.split('\n');
    if (lines.length >= 3 || (lines.length === 2 && lines[0] !== 'ok')) {
      sock.destroy();
      finish();
    }
  });
  sock.on('end', finish);
  sock.on('error', (err) => fail(`cannot reach Tweakable (${err.message})`));
}

// Run only as the program itself (the launcher runs dist/repro-cli.js), not
// when a test imports it.
if (/repro-cli\.(c?js|ts)$/.test(process.argv[1] ?? '')) main();
