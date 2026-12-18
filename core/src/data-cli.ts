// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// data-cli.ts - the `tweakable-data` command of the terminal agents (Claude
// Code, Codex, Grok Build, Antigravity): their way to ask about the app's data,
// which their cage cannot open (data-request.ts). Run by the core's bundled
// node from the launcher the core puts on their PATH (terminal-agents.ts
// getAgentHooks), inside their cage. It turns `tweakable-data <action> [--name
// value]...` into ONE request over the hook channel (agent-hooks.ts: the socket
// + token in its env, event "Data"), prints the core's answer and exits 0 when
// the action succeeded, 1 otherwise. A change or a read request's SQL may come
// from a file (`--file`): read HERE, in the cage, so the core never opens a
// path an agent names. Standalone on purpose (node built-ins only), like
// repro-cli.ts and claude-hook.ts.
//==============================================================================

import fs from 'node:fs';
import net from 'node:net';

const SOCKET_ENV = 'TWEAKABLE_HOOK_SOCKET';
const TOKEN_ENV = 'TWEAKABLE_HOOK_TOKEN';
/**
 * Longer than the core's own wait for the action (agent-hooks.ts
 * DATA_CONNECTION_TIMEOUT_MS): a change or a read request waits for the user.
 */
const TIMEOUT_MS = 160_000;
const MAX_ANSWER = 4 * 1024 * 1024;
/**
 * A request's SQL (the core takes 1 MB): a longer file is not read at all.
 */
const MAX_SQL_FILE_BYTES = 1024 * 1024;

const USAGE = `Usage: tweakable-data <action> [--name value]...
Asks Tweakable about this app's data, which you cannot open yourself.
  schema    print the structure of the app's database (its tables, indexes, views and triggers) and
            write an EMPTY database with that structure in your scratch folder, to try a migration
            or a query on. Shows no row of the user's data; the user is not asked.
  change --title T --explanation E (--file request.sql | --sql "...")
            propose INSERT / UPDATE / DELETE statements that change rows of the user's data. The
            USER tries, runs or declines it; you are told ran (rows per table), declined or failed.
            T = one line, E = what changes and why, both in plain words for the user.
  read --title T --explanation E (--file query.sql | --sql "...")
            ask to SEE rows of the user's data: ONE SELECT. The USER sees the rows first, then
            shares them or not; on share it prints the columns and one JSON array per row (200 at
            most). T = what the rows are, E = why you need them, both in plain words for the user.
  status    what became of your last change or read request (when the user had not decided yet).`;

/**
 * argv -> the request object (every value a string; the core validates).
 * Exported for the test.
 */
export function parseArgs(argv: string[]): Record<string, string> | { error: string } {
  const [action, ...rest] = argv;
  if (!action || action === '--help' || action === '-h' || action === 'help')
    return { error: USAGE };
  if (action.startsWith('-')) return { error: `unexpected "${action}"\n\n${USAGE}` };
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

/**
 * A change or a read request's `--file`: the SQL it holds becomes the
 * request's `sql`.
 * Exported for the test.
 */
export function withSqlFile(
  req: Record<string, string>,
  read: (file: string) => string = (file) => {
    if (fs.statSync(file).size > MAX_SQL_FILE_BYTES) throw new Error('it is longer than 1 MB');
    return fs.readFileSync(file, 'utf8');
  },
): Record<string, string> | { error: string } {
  if (req.file === undefined) return req;
  if (req.sql !== undefined) return { error: 'give --file or --sql, not both' };
  const { file, ...rest } = req;
  try {
    return { ...rest, sql: read(file) };
  } catch (err) {
    return { error: `cannot read ${file} (${err instanceof Error ? err.message : String(err)})` };
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const parsed = 'error' in args ? args : withSqlFile(args as Record<string, string>);
  if ('error' in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(2);
  }
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  if (!socketPath || !token) {
    process.stderr.write('tweakable-data: not started by Tweakable (no channel to the core).\n');
    process.exit(1);
  }
  const fail = (msg: string): never => {
    process.stderr.write(`tweakable-data: ${msg}\n`);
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
    sock.write(JSON.stringify({ token, event: 'Data', request: parsed }) + '\n'),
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

// Run only as the program itself (the launcher runs dist/data-cli.js), not when
// a test imports it.
if (/data-cli\.(c?js|ts)$/.test(process.argv[1] ?? '')) main();
