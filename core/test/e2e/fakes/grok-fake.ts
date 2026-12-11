// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok-fake.ts - the stand-in for Grok Build that grok-terminal.spec.ts
// installs: a tiny `grok` at the exact path the core resolves for the
// installed copy (grok.ts), so the core's real "installed" path runs it. It
// answers `grok models` itself (a shell script: that run has no bundled node
// on its PATH); a session run hands over to a node fake beside it, which
// records its argv and reads commands typed in the panel. On Windows the fake
// is a grok.exe compiled by the test with the system's C# compiler (.NET
// Framework, part of Windows): it runs the bundled node on a Windows prelude
// (the shell script's part) + the same node fake. Everything it records goes
// to $GROK_HOME/fake/, outside the app folder - nothing there becomes a
// pending change (a Stop in hot mode would apply it).
//==============================================================================

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import { CORE_DIR } from '../core-harness';
import { grokBinaryPath, currentGrokPlatform } from '../../../src/grok';

export const win = process.platform === 'win32';

/**
 * Where the fake's `escape` command tries to write: outside the cage (Windows:
 * the user's real profile folder - the cage's HOME is the run scratch).
 */
export const ESCAPE_FILE = win
  ? path.join(os.homedir(), 'fake-tw-grok-escape.txt')
  : '/tmp/fake-tw-grok-escape.txt';

/**
 * The fake `grok`: `grok models` prints the account's list (the shape of the
 * real one, grok.ts parseGrokModels - "not authenticated" without a token in
 * its auth.json) and records how it ran; `grok login --device-auth` (macOS:
 * the core's sign-in run outside the cage) records how it ran beside
 * GROK_HOME, prints a line, then waits for a typed answer: `ok` writes a token
 * into its auth.json and exits 0, anything else leaves an empty one (as an
 * interrupted real sign-in does) and exits 1; any other run records its env,
 * network namespace and working folder, then becomes the node fake
 * (FAKE_GROK_JS) beside it.
 */
export const FAKE_GROK = `#!/bin/sh
out="$GROK_HOME/fake"
mkdir -p "$out"
if [ "$1" = models ]; then
  env > "$out/models-env.txt"
  readlink /proc/self/ns/net > "$out/models-netns.txt" 2>/dev/null
  printf '%s\\n' "$@" > "$out/models-args.txt"
  if grep -q token "$GROK_HOME/auth.json" 2>/dev/null; then
    printf 'You are logged in with grok.com.\\n\\n'
  else
    printf 'You are not authenticated.\\n\\n'
  fi
  printf 'Default model: grok-4.7\\n\\nAvailable models:\\n'
  printf '  * grok-4.7 (default)\\n  - grok-4.6\\n  - grok-code-2\\n'
  exit 0
fi
if [ "$1 $2" = 'login --device-auth' ]; then
  n=$(ls "$GROK_HOME/../" | grep -c '^fake-login-env')
  env > "$GROK_HOME/../fake-login-env-$n.txt"
  pwd -P > "$GROK_HOME/../fake-login-cwd-$n.txt"
  printf '%s\\n' "$@" > "$GROK_HOME/../fake-login-args-$n.txt"
  printf 'fake grok login\\n'
  read answer
  if [ "$answer" = ok ]; then
    printf '{"token":"t"}' > "$GROK_HOME/auth.json"
    exit 0
  fi
  printf '{}' > "$GROK_HOME/auth.json"
  exit 1
fi
env > "$out/env.txt"
readlink /proc/self/ns/net > "$out/netns.txt" 2>/dev/null
pwd -P > "$out/cwd.txt"
exec node "$(dirname "$0")/fake-grok.cjs" "$@"
`;

/**
 * The node fake: records its argv (JSON: --rules is multi-line), prints a
 * line, then runs the commands typed in the panel one at a time, appending
 * one JSON line per command to $GROK_HOME/fake/log.jsonl:
 *   start / turn <prompt> / tool / stop / stopend / cancel / fail - run our
 *     hook from $GROK_HOME/hooks/tweakable.json the way Grok does (exec form,
 *     the handler's env added, hook JSON on stdin) for SessionStart (its
 *     prompt is up: past the sign-in + trust screens) / UserPromptSubmit (a
 *     new promptId) / PreToolUse / Stop / Stop without a promptId (the
 *     session-end one) / StopCancelled / StopFailure, recording what it
 *     printed;
 *   browsebad / device - hand its $BROWSER another vendor's page / xAI's
 *     device-code page, recording the exit code;
 *   callback - listen on a random port, hand $BROWSER xAI's browser sign-in
 *     page with that port as its redirect, and answer whatever reaches it;
 *   bind <port> - try to listen on an ephemeral port, then on <port> (one
 *     free on this machine);
 *   escape - try to write OUTSIDE the cage (ESCAPE_FILE);
 *   kill - start a command in a process group of its own (as agents do),
 *     then stop it;
 *   a number - exit with that code.
 */
export const FAKE_GROK_JS = `
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const http = require('http');
const readline = require('readline');
const out = path.join(process.env.GROK_HOME, 'fake');
fs.writeFileSync(path.join(out, 'args.json'), JSON.stringify(process.argv.slice(2)));
const log = (o) => fs.appendFileSync(path.join(out, 'log.jsonl'), JSON.stringify(o) + '\\n');
const hookFile = path.join(process.env.GROK_HOME, 'hooks', 'tweakable.json');
let promptId = null;
let seq = 0;
function hook(cmd, event, extra) {
  const entry = JSON.parse(fs.readFileSync(hookFile, 'utf8')).hooks[event][0].hooks[0];
  const input = JSON.stringify(Object.assign({ hook_event_name: event, sessionId: 's1' }, extra));
  const r = cp.spawnSync(entry.command, entry.args, {
    input,
    encoding: 'utf8',
    env: Object.assign({}, process.env, entry.env || {}),
    timeout: entry.timeout * 1000,
  });
  log({ cmd, event, status: r.status, out: (r.stdout || '').trim() });
}
function browse(url) {
  return cp.spawnSync(process.env.BROWSER, [url], { timeout: 10000 }).status;
}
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
  if (word === 'start') {
    hook(word, 'SessionStart', {});
  } else if (word === 'turn') {
    promptId = 'p' + ++seq;
    hook(word, 'UserPromptSubmit', { prompt: rest, promptId });
  } else if (word === 'tool') {
    hook(word, 'PreToolUse', { promptId, toolName: 'read_file' });
  } else if (word === 'stop') {
    hook(word, 'Stop', { promptId });
  } else if (word === 'stopend') {
    hook(word, 'Stop', {});
  } else if (word === 'cancel') {
    hook(word, 'StopCancelled', { promptId });
  } else if (word === 'fail') {
    hook(word, 'StopFailure', { promptId });
  } else if (word === 'browsebad') {
    log({ cmd: word, status: browse('https://claude.com/cai/oauth/authorize?code=true') });
  } else if (word === 'signinscreen') {
    process.stdout.write(
      '\\x1b[5;10HApprove in your browser to finish signing in.\\x1b[7;30H\\x1b[1mWXYZ-2345\\x1b[0m\\r\\n',
    );
    log({ cmd: word });
  } else if (word === 'device') {
    log({ cmd: word, status: browse('https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH') });
  } else if (word === 'callback') {
    const server = http.createServer((req, res) => {
      log({ cmd: 'callback-hit', url: req.url });
      res.end('fake grok callback ' + req.url);
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    const redirect = encodeURIComponent('http://127.0.0.1:' + port + '/callback');
    const url =
      'https://auth.x.ai/oauth2/authorize?response_type=code&client_id=fake&redirect_uri=' +
      redirect + '&state=fake&referrer=grok-build';
    log({ cmd: word, port, status: browse(url) });
  } else if (word === 'bind') {
    log({ cmd: word, results: [await tryBind(0), await tryBind(Number(rest))] });
  } else if (word === 'escape') {
    let r = 'DENIED';
    try {
      fs.writeFileSync(${JSON.stringify(ESCAPE_FILE)}, 'x');
      r = 'ALLOWED';
    } catch {}
    log({ cmd: word, result: r });
  } else if (word === 'kill') {
    const windows = process.platform === 'win32';
    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      detached: !windows,
      stdio: 'ignore',
    });
    const ended = new Promise((done) => child.on('exit', () => done('KILLED')));
    await new Promise((done) => child.on('spawn', done));
    let r;
    try {
      process.kill(windows ? child.pid : -child.pid, 'SIGKILL');
      r = await Promise.race([ended, new Promise((done) => setTimeout(done, 5000, 'ALIVE'))]);
    } catch (e) {
      r = 'REFUSED-' + e.code;
    }
    log({ cmd: word, result: r });
  } else if (/^[0-9]+$/.test(word)) {
    process.exit(Number(word));
  }
}
process.stdout.write('fake grok ready\\n');
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  queue = queue.then(() => run(line.trim()));
});
`;

/**
 * Windows: the shell script's part in node, run first (the same records; env
 * as `env` prints it, the working folder as the process sees it - the cage
 * cannot resolve the folders above it), then the node fake.
 */
export const FAKE_GROK_WIN_PRELUDE = `
{
  const fs = require('fs');
  const path = require('path');
  const out = path.join(process.env.GROK_HOME, 'fake');
  fs.mkdirSync(out, { recursive: true });
  const env = '\\n' + Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n';
  const argv = process.argv.slice(2);
  if (argv[0] === 'models') {
    fs.writeFileSync(path.join(out, 'models-env.txt'), env);
    fs.writeFileSync(path.join(out, 'models-args.txt'), argv.join('\\n') + '\\n');
    let signedIn = false;
    try {
      signedIn = fs.readFileSync(path.join(process.env.GROK_HOME, 'auth.json'), 'utf8').includes('token');
    } catch {}
    process.stdout.write(
      (signedIn ? 'You are logged in with grok.com.\\n\\n' : 'You are not authenticated.\\n\\n') +
        'Default model: grok-4.7\\n\\nAvailable models:\\n' +
        '  * grok-4.7 (default)\\n  - grok-4.6\\n  - grok-code-2\\n',
    );
    process.exit(0);
  }
  fs.writeFileSync(path.join(out, 'env.txt'), env);
  fs.writeFileSync(path.join(out, 'cwd.txt'), process.cwd() + '\\n');
}
`;

/**
 * Windows: grok.exe = this C# program (compiled by installFakeGrok): it runs
 * the bundled node on the fake beside it with its own command line's arguments
 * passed on verbatim (node then splits them as Grok's own runtime would),
 * stdio inherited, its exit code returned.
 */
export function fakeGrokLauncherCs(node: string, script: string): string {
  const cs = (s: string) => `@"${s.replace(/"/g, '""')}"`;
  return `using System;
using System.Diagnostics;
class FakeGrok {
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
  event?: string;
  status?: number | null;
  out?: string;
  port?: number;
  url?: string;
  results?: string[];
  result?: string;
};

export type Bridge = {
  assistant: { getConfig(): Promise<{ model: string; effort: string; provider: string }> };
};

/**
 * Put the fake at the installed copy's path (grok.ts grokBinaryPath).
 */
export function installFakeGrok(installDir: string): string {
  const bin = grokBinaryPath(installDir, currentGrokPlatform()!);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const script = path.join(path.dirname(bin), 'fake-grok.cjs');
  if (!win) {
    fs.writeFileSync(script, FAKE_GROK_JS);
    fs.writeFileSync(bin, FAKE_GROK, { mode: 0o755 });
    return bin;
  }
  // Windows: the prelude + the node fake, started by a compiled grok.exe on
  // the bundled node (readable in the cage: the hooks run it there too).
  fs.writeFileSync(script, FAKE_GROK_WIN_PRELUDE + FAKE_GROK_JS);
  const node = path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin', 'node.exe');
  const source = path.join(path.dirname(bin), 'fake-grok.cs');
  fs.writeFileSync(source, fakeGrokLauncherCs(node, script));
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) throw new Error('no C# compiler (.NET Framework 4) on this Windows');
  const r = cp.spawnSync(csc, ['-nologo', `-out:${bin}`, source], { encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`could not compile the fake grok.exe: ${r.stdout}${r.stderr}`);
  return bin;
}
