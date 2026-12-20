// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-fake.ts - the Windows stand-in for Claude Code that
// terminal-preview.spec.ts installs (its POSIX one is the shell script in the
// spec): a claude.exe compiled by the test with the system's C# compiler (.NET
// Framework, part of Windows) at the exact path the core resolves for the
// installed copy (claude-code.ts), so the core's real "installed" path runs it
// in the cage. It runs the bundled node on FAKE_CLAUDE_WIN_JS beside it, which
// does what the shell script does, the Windows way: its commands through
// cmd.exe (the agent's PATH holds .cmd launchers there), our hook in its exec
// form (no shell).
//==============================================================================

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import { CORE_DIR } from '../core-harness';
import { claudeBinaryPath, type ClaudePlatform } from '../../../src/claude-code';

/**
 * Where the fake's `escape` command tries to write: outside the cage (the
 * user's real profile folder - the cage's HOME is the run scratch).
 */
export const CLAUDE_ESCAPE_FILE = path.join(os.homedir(), 'fake-tw-cage-escape.txt');

/**
 * The node fake: the shell script's commands (terminal-preview.spec.ts
 * FAKE_CLAUDE) in node. It records its env + argv in the app folder (its cwd),
 * then reads lines typed in the panel. A line keeps what follows its last
 * Ctrl+U (the kill-line the POSIX terminal does itself; a Windows console
 * passes it on as a character), without control characters. With a
 * fake-raw-mode file it turns on bracketed paste and records every raw byte
 * instead, as the shell script does.
 */
export const FAKE_CLAUDE_WIN_JS = `
const fs = require('fs');
const cp = require('child_process');
const readline = require('readline');
const argv = process.argv.slice(2);
if (argv[0] === 'auth') process.exit(0);
const env = Object.entries(process.env).map(([k, v]) => k + '=' + v);
fs.writeFileSync('fake-agent-env.txt', env.join('\\n') + '\\n');
fs.writeFileSync('fake-agent-args.txt', argv.join('\\n') + '\\n');
const settings = argv[0] === '--settings' ? argv[1] : '';
function hook(event, prompt) {
  const all = JSON.parse(fs.readFileSync(settings, 'utf8')).hooks;
  const entry = all[event][0].hooks[0];
  const r = cp.spawnSync(entry.command, entry.args || [], {
    input: JSON.stringify({ hook_event_name: event, prompt: prompt || '' }),
    encoding: 'utf8',
    timeout: entry.timeout * 1000,
  });
  fs.writeFileSync('fake-hook-out-' + event + '.txt', r.stdout || '');
}
// A command line through cmd.exe, its output and exit code written to
// <name>.txt at once (through a .tmp: the test reads it whole).
function shell(name, line) {
  const r = cp.spawnSync(line + ' 2>&1', { shell: true, encoding: 'utf8' });
  fs.writeFileSync(name + '.tmp', (r.stdout || '') + 'exit ' + r.status + '\\n');
  fs.renameSync(name + '.tmp', name + '.txt');
}
async function run(raw) {
  const k = raw.lastIndexOf('\\x15');
  const line = (k >= 0 ? raw.slice(k + 1) : raw).replace(/[\\x00-\\x1f\\x7f]/g, '').trim();
  const word = line.split(' ')[0];
  const rest = line.slice(word.length).trim();
  if (word === 'trust') {
    hook('SessionStart');
  } else if (word.startsWith('turn')) {
    hook('UserPromptSubmit', line.slice(4).trim());
  } else if (word === 'edit') {
    fs.writeFileSync('fake-outside-src.txt', 'edited outside src\\n');
  } else if (word === 'edit2') {
    fs.writeFileSync('fake-outside-src-2.txt', 'edited after outside text\\n');
  } else if (word === 'npm') {
    const r = cp.spawnSync('npm --version 2>&1', { shell: true, encoding: 'utf8' });
    fs.writeFileSync('fake-agent-npm.txt', r.stdout || '');
  } else if (word === 'repro') {
    shell('fake-agent-repro', 'tweakable-repro status');
  } else if (word === 'data') {
    shell('fake-agent-data', 'tweakable-data schema');
  } else if (word === 'datachange') {
    fs.writeFileSync('fake-request.sql', 'DELETE FROM notes WHERE id < 0;\\n');
    shell(
      'fake-agent-change',
      'tweakable-data change --title "Remove nothing at all"' +
        ' --explanation "A request from the terminal." --file fake-request.sql',
    );
  } else if (word === 'dataread') {
    shell(
      'fake-agent-read',
      'tweakable-data read --title "How many notes"' +
        ' --explanation "A read from the terminal." --sql "SELECT count(*) AS n FROM notes"',
    );
  } else if (word === 'datatext') {
    shell(
      'fake-agent-text',
      'tweakable-data read --title "A line of text"' +
        ' --explanation "A read of text from the terminal."' +
        ' --sql "SELECT \\'call me back\\' AS message"',
    );
  } else if (word === 'browse' || word === 'browsebad') {
    const url =
      word === 'browse'
        ? 'https://claude.com/cai/oauth/authorize?code=true&state=fake'
        : 'https://example.com/cai/oauth/authorize?code=true';
    const r = cp.spawnSync(process.env.BROWSER, [url], { timeout: 10000 });
    fs.writeFileSync(word === 'browse' ? 'fake-browse-ok.txt' : 'fake-browse-bad.txt', r.status + '\\n');
  } else if (word === 'escape') {
    let r = 'DENIED';
    try {
      fs.writeFileSync(${JSON.stringify(CLAUDE_ESCAPE_FILE)}, 'x');
      r = 'ALLOWED';
    } catch {}
    fs.writeFileSync('fake-agent-escape.txt', r + '\\n');
  } else if (word === 'kill') {
    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
    });
    const ended = new Promise((done) => child.on('exit', () => done('KILLED')));
    await new Promise((done) => child.on('spawn', done));
    let r;
    try {
      process.kill(child.pid, 'SIGKILL');
      r = await Promise.race([ended, new Promise((done) => setTimeout(done, 5000, 'ALIVE'))]);
    } catch (e) {
      r = 'REFUSED-' + e.code;
    }
    fs.writeFileSync('fake-agent-kill.txt', r + '\\n');
  } else if (word === 'readable') {
    let r = 'UNREADABLE';
    let w = 'READONLY';
    try {
      const fd = fs.openSync(rest, 'r');
      fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
      fs.closeSync(fd);
      r = 'READABLE';
    } catch {}
    try {
      fs.appendFileSync(rest, 'x');
      w = 'WRITABLE';
    } catch {}
    fs.writeFileSync('fake-agent-readable.txt', r + ' ' + w + ' ' + rest + '\\n');
  } else if (word === 'stop') {
    hook('Stop');
  } else if (/^[0-9]+$/.test(line)) {
    process.exit(Number(line));
  } else {
    fs.writeFileSync('fake-agent-line.txt', line + '\\n');
  }
}
if (fs.existsSync('fake-raw-mode')) {
  hook('SessionStart');
  process.stdout.write('\\x1b[?2004hfake claude raw\\n');
  fs.writeFileSync('fake-agent-raw.txt', '');
  process.stdin.setRawMode(true);
  process.stdin.on('data', (d) => fs.appendFileSync('fake-agent-raw.txt', d));
} else {
  if (fs.existsSync('fake-first-run')) process.stdout.write('fake first-run screen\\n');
  else hook('SessionStart');
  process.stdout.write('fake claude ready\\n');
  let queue = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    queue = queue.then(() => run(line));
  });
}
`;

/**
 * claude.exe = this C# program (compiled by installFakeClaudeWin): it runs the
 * bundled node on the fake beside it with its own command line's arguments
 * passed on verbatim (node then splits them as Claude Code's own runtime
 * would), stdio inherited, its exit code returned.
 */
function fakeClaudeLauncherCs(node: string, script: string): string {
  const cs = (s: string) => `@"${s.replace(/"/g, '""')}"`;
  return `using System;
using System.Diagnostics;
class FakeClaude {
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
 * Windows: put the fake at the installed copy's path (claude-code.ts
 * claudeBinaryPath) - the node fake, started by a compiled claude.exe on the
 * bundled node (readable in the cage: the hooks run it there too).
 */
export function installFakeClaudeWin(installDir: string, plat: ClaudePlatform): string {
  const bin = claudeBinaryPath(installDir, plat);
  const dir = path.dirname(bin);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'fake-claude.cjs');
  fs.writeFileSync(script, FAKE_CLAUDE_WIN_JS);
  const node = path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin', 'node.exe');
  const source = path.join(dir, 'fake-claude.cs');
  fs.writeFileSync(source, fakeClaudeLauncherCs(node, script));
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) throw new Error('no C# compiler (.NET Framework 4) on this Windows');
  const r = cp.spawnSync(csc, ['-nologo', `-out:${bin}`, source], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`could not compile the fake claude.exe: ${r.stdout}${r.stderr}`);
  }
  return bin;
}
