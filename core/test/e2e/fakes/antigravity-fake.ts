// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-fake.ts - the stand-in for Antigravity that
// antigravity-terminal.spec.ts installs: a tiny `antigravity` at the exact
// path the core resolves for the installed copy, so the core's real
// "installed" path runs it. It answers `models` itself (a shell script: that
// run has no bundled node on its PATH); a session run hands over to a node
// fake beside it, which records its argv and reads commands typed in the
// panel. Windows: antigravity.exe is a tiny C# launcher compiled by the test,
// which runs the bundled node on the same fake (with a prelude doing the shell
// script's part). Everything it records goes to <its home>/fake/, outside the
// app folder, so nothing there becomes a pending change. Also the facts the
// spec checks against (its sign-in pages, the macOS warning's words).
//==============================================================================

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import { CORE_DIR } from '../core-harness';
import {
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_MCP_SERVER,
  ANTIGRAVITY_MCP_TOOL,
  ANTIGRAVITY_OAUTH_REDIRECT,
  antigravityBinaryPath,
  antigravityOnboardingFilePath,
  antigravityTokenFilePath,
  currentAntigravityPlatform,
} from '../../../src/antigravity';

export const mac = process.platform === 'darwin';
export const win = process.platform === 'win32';
export const linux = process.platform === 'linux';

/**
 * What the user is told on macOS before using it (ai-text.ts
 * antigravityMacWarning).
 */
export const MAC_WARNING =
  'programs it runs can accept connections from other devices on your network';

/**
 * The one macOS setting that stops it, named at the end of that warning.
 */
export const MAC_FIREWALL = '“Block all incoming connections” in the macOS firewall';

/**
 * Where the fake's `escape` command tries to write: outside the cage
 * (Windows: the user's real profile folder).
 */
export const ESCAPE_FILE = win
  ? path.join(os.homedir(), 'fake-tw-antigravity-escape.txt')
  : '/tmp/fake-tw-antigravity-escape.txt';

/**
 * Google's sign-in page as Antigravity links it (its own redirect), the same
 * page sending the browser somewhere else, and Google's "Verify your info"
 * page.
 */
export const SIGN_IN_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=fake&response_type=code&state=s1&redirect_uri=' +
  encodeURIComponent(ANTIGRAVITY_OAUTH_REDIRECT);
export const BAD_SIGN_IN_URL =
  'https://accounts.google.com/o/oauth2/auth?client_id=fake&response_type=code&state=s2&redirect_uri=' +
  encodeURIComponent('https://example.com/oauth-callback');
export const VERIFY_URL = 'https://accounts.google.com/v3/signin/continue?sarp=1&scc=1';

/**
 * The fake `antigravity`: `models` prints the signed-in account's list (the
 * shape of the real one, antigravity.ts parseAntigravityModels: one row per
 * model AND level - signed out, a message and exit 1) and records how it ran;
 * any other run records its env, network namespace and working folder, then
 * becomes the node fake (FAKE_AGY_JS) beside it.
 */
export const FAKE_AGY = `#!/bin/sh
out="$HOME/fake"
mkdir -p "$out"
if [ "$1" = models ]; then
  env > "$out/models-env.txt"
  readlink /proc/self/ns/net > "$out/models-netns.txt" 2>/dev/null
  printf '%s\\n' "$@" > "$out/models-args.txt"
  if [ -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ]; then
    printf 'Fetching available models...\\n' >&2
    printf 'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n'
    printf 'gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)\\n'
    printf 'gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\n'
    printf 'gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n'
    printf 'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n'
    printf 'gemini-3.1-pro-low\\tGemini 3.1 Pro (Low)\\n'
    exit 0
  fi
  printf 'Please sign in to view available models\\n' >&2
  exit 1
fi
env > "$out/env.txt"
readlink /proc/self/ns/net > "$out/netns.txt" 2>/dev/null
pwd -P > "$out/cwd.txt"
exec node "$(dirname "$0")/fake-agy.cjs" "$@"
`;

/**
 * The node fake: records its argv, prints a line, then runs the commands
 * typed in the panel one at a time, appending one JSON line per command to
 * <home>/fake/log.jsonl:
 *   turn <prompt> / again / stop - run our named hook from its hooks.json the
 *     way Antigravity does (one shell string through `sh -c`, the hook JSON
 *     on stdin) for a turn's first PreInvocation (with the prompt), a later
 *     one of the same turn, and Stop, recording what it printed;
 *   tool <name> - PreToolUse for that tool, recording the decision;
 *   run <command> - PreToolUse for our command tool, then, approved, the
 *     command through our server (started from its mcp_config.json, over
 *     newline JSON-RPC), recording its output;
 *   signin / signinbad / verify - print a terminal hyperlink (OSC 8) to
 *     Google's sign-in page for Antigravity, to the same page with another
 *     redirect, to Google's "Verify your info" page;
 *   bind <port> - try to listen on an ephemeral port, then on <port> (one
 *     free on this machine);
 *   open - run `open` on a URL, as Antigravity does for its sign-in page;
 *   cancel - start a long command through our server, then cancel the call
 *     (Antigravity's Esc): is the command gone?
 *   escape - try to write OUTSIDE the cage (ESCAPE_FILE);
 *   a number - exit with that code;
 *   any other line - recorded as it came (a request pasted into its prompt).
 */
export const FAKE_AGY_JS = `
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const readline = require('readline');
const out = path.join(process.env.HOME, 'fake');
fs.writeFileSync(path.join(out, 'args.json'), JSON.stringify(process.argv.slice(2)));
const log = (o) => fs.appendFileSync(path.join(out, 'log.jsonl'), JSON.stringify(o) + '\\n');
const config = path.join(process.env.HOME, '.gemini', 'config');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(config, name), 'utf8'));
let invocation = 0;
function hook(event, extra) {
  const entries = readJson('hooks.json')[${JSON.stringify(ANTIGRAVITY_HOOK_NAME)}][event];
  const handler = event === 'PreToolUse' ? entries[0].hooks[0] : entries[0];
  const input = JSON.stringify(Object.assign({ hookEventName: event, conversationId: 'c1' }, extra));
  const opts = { input, encoding: 'utf8', timeout: handler.timeout * 1000 };
  // Windows: as Antigravity runs it there, cmd /s /c "<command>" (measured).
  const r = process.platform === 'win32'
    ? cp.spawnSync('cmd.exe', ['/d', '/s', '/c', '"' + handler.command + '"'],
        Object.assign({ windowsVerbatimArguments: true }, opts))
    : cp.spawnSync('/bin/sh', ['-c', handler.command], opts);
  return { status: r.status, out: (r.stdout || '').trim() };
}
let server = null;
let buffer = '';
let nextId = 1;
const waiting = new Map();
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
async function commandServer() {
  if (server) return;
  const entry = readJson('mcp_config.json').mcpServers[${JSON.stringify(ANTIGRAVITY_MCP_SERVER)}];
  server = cp.spawn(entry.command, entry.args, {
    env: Object.assign({}, process.env, entry.env),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  server.stdout.on('data', (b) => {
    buffer += b.toString();
    let at;
    while ((at = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      const done = waiting.get(message.id);
      if (done) {
        waiting.delete(message.id);
        done(message);
      }
    }
  });
  await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'fake-agy', version: '1' },
  });
}
const link = (url) =>
  process.stdout.write('\\x1b]8;;' + url + '\\x1b\\\\Click here to authenticate\\x1b]8;;\\x1b\\\\\\r\\n');
function tryBind(port) {
  return new Promise((done) => {
    const s = net.createServer();
    s.on('error', (e) => done('BIND-' + e.code));
    s.listen(port, '127.0.0.1', () => s.close(() => done('BIND-OK')));
  });
}
async function run(line) {
  const word = line.split(' ')[0];
  const rest = line.slice(word.length).trim();
  if (word === 'turn') {
    invocation = 0;
    log(Object.assign({ cmd: word }, hook('PreInvocation', { invocationNum: 0, lastUserInput: rest })));
  } else if (word === 'again') {
    log(Object.assign({ cmd: word }, hook('PreInvocation', { invocationNum: ++invocation })));
  } else if (word === 'stop') {
    log(Object.assign({ cmd: word }, hook('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true })));
  } else if (word === 'tool') {
    log(Object.assign({ cmd: word }, hook('PreToolUse', { toolCall: { id: 'call-1', name: rest, args: {} } })));
  } else if (word === 'run') {
    const call = { id: 'call-2', name: ${JSON.stringify(ANTIGRAVITY_COMMAND_TOOL)}, args: { command: rest, toolSummary: 'x' } };
    const hooked = hook('PreToolUse', { toolCall: call });
    let decision = '';
    try {
      decision = JSON.parse(hooked.out).decision || '';
    } catch {}
    let output = null;
    if (decision === 'auto_approve') {
      await commandServer();
      const done = await rpc('tools/call', {
        name: ${JSON.stringify(ANTIGRAVITY_MCP_TOOL)},
        arguments: { command: rest },
      });
      output = done.result.content.map((c) => c.text).join('');
    }
    log({ cmd: word, decision, output });
  } else if (word === 'signin') {
    link(${JSON.stringify(SIGN_IN_URL)});
    log({ cmd: word });
  } else if (word === 'signinbad') {
    link(${JSON.stringify(BAD_SIGN_IN_URL)});
    log({ cmd: word });
  } else if (word === 'verify') {
    link(${JSON.stringify(VERIFY_URL)});
    log({ cmd: word });
  } else if (word === 'bind') {
    log({ cmd: word, results: [await tryBind(0), await tryBind(Number(rest))] });
  } else if (word === 'open') {
    const r = cp.spawnSync('open', ['https://example.com/'], { encoding: 'utf8' });
    log({ cmd: word, status: r.status, out: (r.stderr || '').trim() });
  } else if (word === 'cancel') {
    await commandServer();
    const pidFile = path.join(out, 'sleep.pid');
    fs.rmSync(pidFile, { force: true });
    const id = nextId++;
    // A child of the command's shell that waits (Windows: PowerShell starts
    // node, which only the command's own job can end).
    const command = process.platform === 'win32'
      ? "node '" + path.join(__dirname, 'sleeper.cjs') + "' '" + pidFile + "'"
      : 'sleep 30 & echo $! > "' + pidFile + '"; wait';
    const send = (message) => server.stdin.write(JSON.stringify(message) + '\\n');
    const params = { name: ${JSON.stringify(ANTIGRAVITY_MCP_TOOL)}, arguments: { command } };
    send({ jsonrpc: '2.0', id, method: 'tools/call', params });
    const pause = () => new Promise((r) => setTimeout(r, 100));
    let pid = 0;
    for (let i = 0; i < 150 && !pid; i++) {
      await pause();
      try {
        pid = Number(fs.readFileSync(pidFile, 'utf8')) || 0;
      } catch {}
    }
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    let result = pid ? 'ALIVE' : 'NOT-STARTED';
    for (let i = 0; i < 50 && result === 'ALIVE'; i++) {
      await pause();
      try {
        process.kill(pid, 0);
      } catch (e) {
        result = e.code === 'ESRCH' ? 'GONE' : 'KILL-' + e.code;
      }
    }
    log({ cmd: word, result });
  } else if (word === 'escape') {
    let r = 'DENIED';
    try {
      fs.writeFileSync(${JSON.stringify(ESCAPE_FILE)}, 'x');
      r = 'ALLOWED';
    } catch {}
    log({ cmd: word, result: r });
  } else if (/^[0-9]+$/.test(word)) {
    if (server) server.kill();
    process.exit(Number(word));
  } else if (line) {
    log({ cmd: 'line', text: line });
  }
}
process.stdout.write('fake antigravity ready\\n');
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  // (An Esc typed in the panel arrives at the head of the next line.)
  queue = queue.then(() => run(line.replace(/[\\x00-\\x1f]/g, '').trim()));
});
`;

/**
 * Windows: what FAKE_AGY does there, in node, before the node fake - the
 * same records (the env as `\nNAME=value\n` lines, the working folder), and
 * `models` answered here.
 */
export const FAKE_AGY_WIN_PRELUDE = `
{
  const fs = require('fs');
  const path = require('path');
  const out = path.join(process.env.HOME, 'fake');
  fs.mkdirSync(out, { recursive: true });
  const env = '\\n' + Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n';
  const argv = process.argv.slice(2);
  if (argv[0] === 'models') {
    fs.writeFileSync(path.join(out, 'models-env.txt'), env);
    fs.writeFileSync(path.join(out, 'models-args.txt'), argv.join('\\n') + '\\n');
    const token = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    if (!fs.existsSync(token)) {
      process.stderr.write('Please sign in to view available models\\n');
      process.exit(1);
    }
    process.stderr.write('Fetching available models...\\n');
    process.stdout.write(
      'gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n' +
        'gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)\\n' +
        'gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\n' +
        'gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n' +
        'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n' +
        'gemini-3.1-pro-low\\tGemini 3.1 Pro (Low)\\n',
    );
    process.exit(0);
  }
  fs.writeFileSync(path.join(out, 'env.txt'), env);
  fs.writeFileSync(path.join(out, 'cwd.txt'), process.cwd() + '\\n');
}
`;

/**
 * Windows: what the fake's `cancel` runs through our command tool - a node
 * program that records its pid in the file it is given, then waits.
 */
export const SLEEPER_JS =
  "require('fs').writeFileSync(process.argv[2], String(process.pid));\n" +
  'setTimeout(() => {}, 30000);\n';

/**
 * Windows: antigravity.exe = this C# program (compiled by
 * installFakeAntigravity, as in grok-terminal.spec.ts): it runs the bundled
 * node on the fake beside it with its own command line's arguments passed on
 * verbatim, stdio inherited, its exit code returned.
 */
export function fakeAgyLauncherCs(node: string, script: string): string {
  const cs = (s: string) => `@"${s.replace(/"/g, '""')}"`;
  return `using System;
using System.Diagnostics;
class FakeAntigravity {
  static int Main() {
    string cl = Environment.CommandLine;
    int i = cl.StartsWith("\\"") ? cl.IndexOf('"', 1) + 1 : cl.IndexOf(' ');
    if (i < 0) i = cl.Length;
    var psi = new ProcessStartInfo(${cs(node)}, "\\"" + ${cs(script)} + "\\"" + cl.Substring(i));
    psi.UseShellExecute = false;
    var p = Process.Start(psi);
    p.WaitForExit();
    return p.ExitCode;
  }
}
`;
}

/**
 * One line of the node fake's log.
 */
export type LogEntry = {
  cmd: string;
  status?: number | null;
  out?: string;
  decision?: string;
  output?: string | null;
  results?: string[];
  result?: string;
  text?: string;
};

export type Bridge = {
  assistant: {
    getConfig(): Promise<{ model: string; effort: string; provider: string; billing: string }>;
  };
};

/**
 * Put the fake at the installed copy's path (antigravity.ts
 * antigravityBinaryPath).
 */
export function installFakeAntigravity(installDir: string): string {
  const bin = antigravityBinaryPath(installDir, currentAntigravityPlatform()!);
  const dir = path.dirname(bin);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'fake-agy.cjs');
  if (!win) {
    fs.writeFileSync(script, FAKE_AGY_JS);
    fs.writeFileSync(bin, FAKE_AGY, { mode: 0o755 });
    return bin;
  }
  // Windows: the prelude + the node fake, started by a compiled
  // antigravity.exe on the bundled node (readable in the cage).
  fs.writeFileSync(script, FAKE_AGY_WIN_PRELUDE + FAKE_AGY_JS);
  fs.writeFileSync(path.join(dir, 'sleeper.cjs'), SLEEPER_JS);
  const node = path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin', 'node.exe');
  const source = path.join(dir, 'fake-agy.cs');
  fs.writeFileSync(source, fakeAgyLauncherCs(node, script));
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) throw new Error('no C# compiler (.NET Framework 4) on this Windows');
  const r = cp.spawnSync(csc, ['-nologo', `-out:${bin}`, source], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`could not compile the fake antigravity.exe: ${r.stdout}${r.stderr}`);
  }
  return bin;
}

/**
 * A home as a sign-in + the first-run screens leave it: the login file (only
 * looked for, never read) and the onboarding record.
 */
export function signInFakeHome(homeDir: string): void {
  for (const file of [antigravityTokenFilePath(homeDir), antigravityOnboardingFilePath(homeDir)]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(antigravityTokenFilePath(homeDir), '{"token":"t"}', { mode: 0o600 });
  fs.writeFileSync(antigravityOnboardingFilePath(homeDir), '{"onboardingComplete":true}');
}
