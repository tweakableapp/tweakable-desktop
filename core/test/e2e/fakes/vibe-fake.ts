// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-fake.ts - the stand-in for Mistral Vibe that vibe-terminal.spec.ts
// installs: a tiny `vibe-rs` and an empty back end at the exact paths the
// core resolves for the installed copy (vibe.ts findVibeInstall: both must be
// there), so the core's real "installed" path runs it. `vibe-rs` is a shell
// script that records its env, network namespace and working folder, then
// hands over to a node fake beside it, which records its argv, runs our hooks
// from its hooks.toml the way Vibe 3.2.7 does (one shell string through
// `sh -c`, the hook JSON on stdin - as the fake of vibe-check.test.ts) and
// reads commands typed in the panel. Everything it records goes to
// $VIBE_HOME/fake/, outside the app folder, so nothing there becomes a
// pending change. Also the facts the spec checks against (its device page).
// Windows: vibe-rs.exe is a tiny C# launcher compiled by the test, which runs
// the bundled node on the same fake (with a prelude doing the shell script's
// records); hooks and commands run in Windows PowerShell, as the caged Vibe
// runs them there (vibe.ts VIBE_WIN_CAGE_ENV); the back end is a C# program
// that, asked by the fake's `cancel`, starts a command tree and ends it the
// way Vibe does (`taskkill /F /T`), so the spec sees the cage shim's command
// jobs work.
//==============================================================================

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  VIBE_DEVICE_URL,
  currentVibePlatform,
  vibeAppServerPath,
  vibeModelCatalogPath,
  vibeTokenFilePath,
  vibeUiPath,
  vibeUiStartupPath,
} from '../../../src/vibe';
import { CORE_DIR } from '../core-harness';
import { compileCs, fakeNodeLauncherCs } from './fake-common';

export type { Bridge } from './fake-common';

export const win = process.platform === 'win32';

/**
 * Where the fake's `escape` command tries to write: outside the cage
 * (Windows: the user's real profile folder).
 */
export const ESCAPE_FILE = win
  ? path.join(os.homedir(), 'fake-tw-vibe-escape.txt')
  : '/tmp/fake-tw-vibe-escape.txt';

/**
 * Windows: the files the fake's `hidden` looks for in its home - a
 * `bash.exe` (the cage must hide it: vibe.ts VIBE_WIN_CAGE_ENV) and a
 * neighbour that stays.
 */
export const HIDDEN_PROBES = ['bash.exe', 'keep.exe'];

/**
 * The device codes its `signin` prints, and Mistral's page for each.
 */
export const DEVICE_CODE = 'ABCD-1234';
export const DEVICE_CODE_2 = 'WXYZ-9876';
export const deviceUrl = (code: string): string => `${VIBE_DEVICE_URL}?user_code=${code}`;

/**
 * Links the core must NOT open: another host, and Mistral's page with a
 * query it does not expect.
 */
export const BAD_DEVICE_URLS = [
  `https://auth.example.com/oauth2/device/verify?user_code=${DEVICE_CODE}`,
  `${VIBE_DEVICE_URL}?user_code=${DEVICE_CODE}&next=https://example.com`,
];

/**
 * The fake `vibe-rs`: records its env, network namespace and working folder,
 * then becomes the node fake (FAKE_VIBE_JS) beside it.
 */
export const FAKE_VIBE = `#!/bin/sh
out="$VIBE_HOME/fake"
mkdir -p "$out"
env > "$out/env.txt"
readlink /proc/self/ns/net > "$out/netns.txt" 2>/dev/null
pwd -P > "$out/cwd.txt"
exec node "$(dirname "$0")/fake-vibe.cjs" "$@"
`;

/**
 * The node fake: records its argv and its start, then - signed in (its token
 * file in VIBE_HOME) - its session_start hook (Vibe's prompt is up), else a
 * sign-in screen, and runs the commands typed in the panel one at a time,
 * appending one JSON line per command to $VIBE_HOME/fake/log.jsonl:
 *   turn <prompt> - pre_agent for a user message (the turn's start),
 *     recording what our hook printed (the core's context);
 *   stop / fail - post_agent / a `turn_failed` notification (the turn's end);
 *   subturn / substop - pre_agent / post_agent of a SUBAGENT session
 *     (`parent_session_id` set): never forwarded;
 *   tool <name> - pre_tool for that tool (Vibe names it with its group, as
 *     `file_system.bash`), recording what our hook printed;
 *   bash <command> - the command run the way its shell tool does (pipes, in
 *     its working folder), recording its output and exit code;
 *   signin <code> - its device screen: the page's direct link with the code,
 *     drawn as its terminal UI does (cursor moves, erased lines);
 *   signinbad - links the core must not open (BAD_DEVICE_URLS);
 *   login - what a finished sign-in leaves: its token file, then its prompt
 *     (session_start);
 *   bind <port> - try to listen on an ephemeral port, then on <port>;
 *   escape - try to write OUTSIDE the cage (ESCAPE_FILE);
 *   hidden - (Windows) whether each of HIDDEN_PROBES in its home is SEEN or
 *     HIDDEN;
 *   cancel - (Windows) its back end starts a command tree and ends it with
 *     `taskkill /F /T` (FAKE_APP_SERVER_CS): GONE when the tree ended;
 *   a number - exit with that code;
 *   any other line - recorded as it came (a request pasted into its prompt).
 * Ended by a signal (the panel's Stop, a restart), it records that too, a
 * second later (see below).
 */
export const FAKE_VIBE_JS = `
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const readline = require('readline');
const home = process.env.VIBE_HOME;
const out = path.join(home, 'fake');
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(out, 'args.json'), JSON.stringify(argv));
const log = (o) => fs.appendFileSync(path.join(out, 'log.jsonl'), JSON.stringify(o) + '\\n');
log({ cmd: 'start', at: Date.now(), args: argv });
// Ended by a signal, it takes a moment to go (its back end ends first, as
// the real one's does), still holding its session meanwhile.
let ending = false;
for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (ending) return;
    ending = true;
    setTimeout(() => {
      log({ cmd: 'exit', at: Date.now(), signal: sig });
      process.exit(0);
    }, 1000);
  });
}
const sid = (() => {
  const i = argv.indexOf('--session-id');
  return i >= 0 ? argv[i + 1] : 'c296044a-1e92-d8e7-25fe-cbda5ba48519';
})();
const val = (text, key) => {
  const m = new RegExp('^' + key + ' = (".*")$', 'm').exec(text);
  return m ? JSON.parse(m[1]) : null;
};
// Its hooks, read at its start as Vibe does (a file rewritten later is not
// read again).
const hookFile = path.join(home, 'hooks.toml');
const hooks = (fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '')
  .split('[[hooks]]')
  .slice(1)
  .map((t) => ({ name: val(t, 'name'), type: val(t, 'type'), command: val(t, 'command') }));
// Every hook of that type, in order: what each printed.
function runHooks(type, extra) {
  const outs = [];
  for (const h of hooks.filter((h) => h.type === type)) {
    const input = JSON.stringify(Object.assign({ hook_event_name: type, session_id: sid, cwd: process.cwd() }, extra));
    const r = shell(h.command, { input, encoding: 'utf8', timeout: 10000 });
    outs.push({ name: h.name, status: r.status, out: (r.stdout || '').trim() });
  }
  return outs;
}
// A command line run as Vibe runs hooks and commands: sh -c; Windows: in
// Windows PowerShell (the caged Vibe's shell there).
function shell(line, opts) {
  return process.platform === 'win32'
    ? cp.spawnSync(
        path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', line],
        Object.assign({ windowsHide: true }, opts),
      )
    : cp.spawnSync('/bin/sh', ['-c', line], opts);
}
const ours = (outs) => outs.filter((o) => o.name && o.name.startsWith('tweakable-'));
const hook = (type, extra) => {
  const o = ours(runHooks(type, extra));
  return { hooks: o.length, status: o.length ? o[0].status : null, out: o.length ? o[0].out : '' };
};
const tokenFile = path.join(home, 'oidc_tokens.json');
function prompt() {
  process.stdout.write('\\x1b[2J\\x1b[H> Ask Mistral Vibe anything\\r\\n');
  log(Object.assign({ cmd: 'session_start' }, hook('session_start', { source: 'startup' })));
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
  if (word === 'turn') {
    log(Object.assign({ cmd: word }, hook('pre_agent', { input_kind: 'user', prompt: rest, parent_session_id: null })));
  } else if (word === 'stop') {
    log(Object.assign({ cmd: word }, hook('post_agent', { parent_session_id: null })));
  } else if (word === 'fail') {
    log(Object.assign({ cmd: word }, hook('notification', { notification_type: 'turn_failed', parent_session_id: null })));
  } else if (word === 'subturn') {
    log(Object.assign({ cmd: word }, hook('pre_agent', { input_kind: 'user', prompt: 'sub', parent_session_id: sid })));
  } else if (word === 'substop') {
    log(Object.assign({ cmd: word }, hook('post_agent', { parent_session_id: sid })));
  } else if (word === 'tool') {
    log(Object.assign({ cmd: word }, hook('pre_tool', { tool_name: rest, tool_input: {} })));
  } else if (word === 'bash') {
    const r = shell(rest, { encoding: 'utf8' });
    log({ cmd: word, status: r.status, out: ((r.stdout || '') + (r.stderr || '')).replace(/\\r\\n/g, '\\n') });
  } else if (word === 'hidden') {
    log({ cmd: word, results: ${JSON.stringify(HIDDEN_PROBES)}.map((n) => fs.existsSync(path.join(home, n)) ? 'SEEN' : 'HIDDEN') });
  } else if (word === 'cancel') {
    // Its back end (VIBE_APP_SERVER_BIN, the C# program of the Windows fake)
    // starts a command whose node leaves a DETACHED grandchild, then ends it
    // with taskkill /F /T as Vibe does: GONE = the command jobs work.
    const pidFile = path.join(out, 'sleep.pid');
    fs.rmSync(pidFile, { force: true });
    const r = cp.spawnSync(process.env.VIBE_APP_SERVER_BIN, [process.execPath, path.join(__dirname, 'sleeper.cjs'), pidFile], { encoding: 'utf8', timeout: 30000 });
    log({ cmd: word, result: (r.stdout || '').trim() || 'NO-ANSWER ' + r.status + ' ' + (r.stderr || '') });
  } else if (word === 'signin') {
    // Its device screen, as its terminal UI draws it: the link on a line of
    // its own, the cursor moved and the rest of the line erased after it.
    process.stdout.write(
      '\\x1b[3;1HSign in with your Mistral account\\x1b[K\\x1b[5;3HOr open directly:\\x1b[K' +
        '\\x1b[6;3H${VIBE_DEVICE_URL}?user_code=' + rest + '\\x1b[K\\x1b[8;3HWaiting for you...\\x1b[K',
    );
    log({ cmd: word });
  } else if (word === 'signinbad') {
    process.stdout.write(${JSON.stringify(BAD_DEVICE_URLS)}.map((u) => 'Or open directly: ' + u + ' ').join('\\r\\n') + '\\r\\n');
    log({ cmd: word });
  } else if (word === 'login') {
    fs.writeFileSync(tokenFile, '{"access_token":"t"}', { mode: 0o600 });
    log({ cmd: word });
    prompt();
  } else if (word === 'bind') {
    log({ cmd: word, results: [await tryBind(0), await tryBind(Number(rest))] });
  } else if (word === 'escape') {
    let r = 'DENIED';
    try {
      fs.writeFileSync(${JSON.stringify(ESCAPE_FILE)}, 'x');
      r = 'ALLOWED';
    } catch {}
    log({ cmd: word, result: r });
  } else if (/^[0-9]+$/.test(word)) {
    log({ cmd: 'exit', at: Date.now(), code: Number(word) });
    process.exit(Number(word));
  } else if (line) {
    log({ cmd: 'line', text: line });
  }
}
if (fs.existsSync(tokenFile)) prompt();
else process.stdout.write('Welcome to Mistral Vibe\\r\\nHow would you like to sign in?\\r\\n');
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  // (An Esc typed in the panel arrives at the head of the next line.)
  queue = queue.then(() => run(line.replace(/[\\x00-\\x1f]/g, '').trim()));
});
`;

/**
 * Windows: what FAKE_VIBE does there, in node, before the node fake - the
 * same records (the env as `\nNAME=value\n` lines, the working folder).
 */
export const FAKE_VIBE_WIN_PRELUDE = `
{
  const fs = require('fs');
  const path = require('path');
  const out = path.join(process.env.VIBE_HOME, 'fake');
  fs.mkdirSync(out, { recursive: true });
  const env = '\\n' + Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n';
  fs.writeFileSync(path.join(out, 'env.txt'), env);
  fs.writeFileSync(path.join(out, 'cwd.txt'), process.cwd() + '\\n');
}
`;

/**
 * Windows: the command the fake's back end starts for `cancel` - a node
 * that leaves a DETACHED grandchild (outside node's own job: only the
 * command's job can end it), writes its pid to the file it is given, then
 * waits.
 */
export const SLEEPER_JS =
  "const g = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });\n" +
  "require('fs').writeFileSync(process.argv[2], String(g.pid));\n" +
  'setTimeout(() => {}, 60000);\n';

/**
 * Windows: vibe-app-server.exe = this C# program, named as Vibe's back end so
 * the cage shim gives it the command jobs (VIBE_WIN_CAGE_ENV). Given a node,
 * the sleeper and a pid file: it starts the sleeper through Windows
 * PowerShell, waits for the grandchild's pid, ends the command with
 * `taskkill /F /T /PID <its PowerShell>` (Vibe's way), then prints GONE
 * when the grandchild ended, else ALIVE, with taskkill's exit code.
 */
export const FAKE_APP_SERVER_CS = `using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class FakeVibeAppServer {
  static int Main(string[] a) {
    if (a.Length < 3) return 0;
    string ps = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\\v1.0\\powershell.exe");
    var psi = new ProcessStartInfo(ps, "-NoLogo -NoProfile -NonInteractive -Command \\"& '" + a[0] + "' '" + a[1] + "' '" + a[2] + "'\\"");
    psi.UseShellExecute = false;
    var shell = Process.Start(psi);
    int pid = 0;
    for (int i = 0; i < 150 && pid == 0; i++) {
      Thread.Sleep(100);
      try { pid = int.Parse(File.ReadAllText(a[2]).Trim()); } catch { }
    }
    if (pid == 0) { Console.WriteLine("NOT-STARTED"); return 0; }
    var kill = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/F /T /PID " + shell.Id);
    kill.UseShellExecute = false;
    var tk = Process.Start(kill);
    tk.WaitForExit();
    string r = "ALIVE";
    for (int i = 0; i < 50; i++) {
      try { if (Process.GetProcessById(pid).HasExited) { r = "GONE"; break; } }
      catch (ArgumentException) { r = "GONE"; break; }
      Thread.Sleep(100);
    }
    Console.WriteLine(r + " taskkill=" + tk.ExitCode);
    return 0;
  }
}
`;

/**
 * One line of the node fake's log.
 */
export type LogEntry = {
  cmd: string;
  at?: number;
  args?: string[];
  signal?: string;
  code?: number;
  hooks?: number;
  status?: number | null;
  out?: string;
  results?: string[];
  result?: string;
  text?: string;
};

/**
 * Put the fake at the installed copy's paths (vibe.ts vibeUiPath +
 * vibeAppServerPath); returns the terminal UI's path.
 */
export function installFakeVibe(installDir: string): string {
  const plat = currentVibePlatform()!;
  const bin = vibeUiPath(installDir, plat);
  const appServer = vibeAppServerPath(installDir, plat);
  fs.mkdirSync(path.dirname(appServer), { recursive: true });
  const script = path.join(path.dirname(bin), 'fake-vibe.cjs');
  if (!win) {
    fs.writeFileSync(script, FAKE_VIBE_JS);
    fs.writeFileSync(bin, FAKE_VIBE, { mode: 0o755 });
    fs.writeFileSync(appServer, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return bin;
  }
  // Windows: the prelude + the node fake, started by a compiled vibe-rs.exe
  // on the bundled node (readable in the cage); the back end compiled too.
  fs.writeFileSync(script, FAKE_VIBE_WIN_PRELUDE + FAKE_VIBE_JS);
  fs.writeFileSync(path.join(path.dirname(bin), 'sleeper.cjs'), SLEEPER_JS);
  const node = path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin', 'node.exe');
  const launcher = path.join(path.dirname(bin), 'fake-vibe.cs');
  fs.writeFileSync(launcher, fakeNodeLauncherCs('FakeVibe', node, script));
  compileCs(launcher, bin);
  const server = path.join(path.dirname(bin), 'fake-app-server.cs');
  fs.writeFileSync(server, FAKE_APP_SERVER_CS);
  compileCs(server, appServer);
  return bin;
}

/**
 * A home as a finished sign-in leaves it: the login file (only looked for,
 * never read).
 */
export function signInFakeHome(homeDir: string): void {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(vibeTokenFilePath(homeDir), '{"access_token":"t"}', { mode: 0o600 });
}

/**
 * Its model catalog + what its terminal UI last ran on, as a Free account's
 * home holds them (measured 3.2.7, trimmed): Nano (the plan's model, low /
 * high / max) and Large 4 (a paid plan's, low / medium / high).
 */
export function writeFakeCatalog(homeDir: string): void {
  const model = (id: string, label: string, aliases: string[], reasoning: string[]) => ({
    id,
    label,
    aliases,
    parameters: { temperature: 1, reasoning },
  });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(
    vibeModelCatalogPath(homeDir),
    JSON.stringify({
      'oidc:v1:fake': {
        stored_at_timestamp: 1797900598,
        payload: {
          models: [
            model(
              'mistral-large-4-0',
              'Mistral Large 4',
              ['mistral-large-4'],
              ['low', 'medium', 'high'],
            ),
            model(
              'mistral-5-0-nano',
              'Mistral 5 Nano (Preview)',
              ['mistral-5-nano'],
              ['low', 'high', 'max'],
            ),
          ],
        },
      },
    }),
  );
  fs.writeFileSync(
    vibeUiStartupPath(homeDir),
    JSON.stringify({
      activeModel: 'Mistral 5 Nano (Preview)[high]',
      activeModelDisplayName: 'Mistral 5 Nano (Preview)',
    }),
  );
}
