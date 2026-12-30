// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The command tool the core gives Antigravity (antigravity-mcp.ts), run for
// real over its stdio: the protocol as Antigravity 1.5.25 speaks it (its
// discovery probe refused, then initialize, tools/list, tools/call), a command
// run on pipes in the folder and with the home the core names, its exit code
// and output handed back, a long output cut in its middle, the time limit, and
// the stops - a cancelled call, Antigravity's exit - killing the command and
// everything it started. POSIX: bash / sh and the command's process group.
// Windows: Windows PowerShell 5.1 and the command's own kill-on-close job -
// the tree there includes a grandchild started DETACHED (outside node's own
// job), which only that job can end. The wrapper on a locked-down PC
// (Constrained Language Mode) is not tested here: that mode cannot be
// switched on for one process.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_MCP_CWD_ENV,
  ANTIGRAVITY_MCP_HOME_ENV,
  ANTIGRAVITY_MCP_SERVER,
  ANTIGRAVITY_MCP_TOOL,
} from '../src/antigravity.ts';
import { plainProgram, removeDir } from './helpers.ts';

const PROGRAM = plainProgram('antigravity-mcp');
const windows = process.platform === 'win32';
const posix = !windows;

interface Reply {
  id?: number | null;
  result?: {
    content?: { type: string; text: string }[];
    isError?: boolean;
    tools?: { name: string; description: string; inputSchema: { required: string[] } }[];
    protocolVersion?: string;
    capabilities?: object;
    serverInfo?: { name: string };
  };
  error?: { code: number; message: string };
}

/**
 * The server, started as Antigravity starts it, with a line-by-line reader.
 * POSIX: a bare env (PATH only); Windows: the test's own env (PowerShell
 * needs SystemRoot and its friends), `env` on top.
 */
function startServer(env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = windows ? { ...process.env } : { PATH: process.env.PATH ?? '' };
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', PROGRAM],
    { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const replies: Reply[] = [];
  const waiting: (() => void)[] = [];
  let buffer = '';
  child.stdout.on('data', (b: Buffer) => {
    buffer += b.toString();
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, at)) as Reply);
      buffer = buffer.slice(at + 1);
    }
    for (const w of waiting.splice(0)) w();
  });
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  let nextId = 1;
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  /**
   * The reply to request `id`, waited for up to `ms`; null when none came.
   */
  const reply = async (id: number, ms = 20_000): Promise<Reply | null> => {
    const until = Date.now() + ms;
    for (;;) {
      const found = replies.find((r) => r.id === id);
      if (found) return found;
      const left = until - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 100));
        waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  const request = (method: string, params?: object) => {
    const id = nextId++;
    send({ jsonrpc: '2.0', id, method, params });
    return id;
  };
  const call = (args: object) =>
    request('tools/call', { name: ANTIGRAVITY_MCP_TOOL, arguments: args });
  /**
   * A call's answer; `text` with Windows' CRLF line ends made LF (PowerShell
   * writes CRLF), `raw` as it came.
   */
  const run = async (args: object) => {
    const r = await reply(call(args));
    assert.ok(r?.result?.content, `an answer: ${JSON.stringify(r)}`);
    const raw = r.result.content[0].text;
    return { text: raw.replace(/\r\n/g, '\n'), raw, isError: r.result.isError === true };
  };
  return { child, send, request, reply, call, run, replies, exited };
}

/**
 * Whether a process is still running (a zombie is not).
 */
function alive(pid: number): boolean {
  if (windows) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  const state = spawnSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' });
  const s = state.stdout.trim();
  return s !== '' && !s.startsWith('Z');
}

async function goneWithin(pids: number[], ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pids.every((p) => !alive(p))) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pids.every((p) => !alive(p));
}

/**
 * Kill what a failed test may have left running.
 */
function cleanup(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
}

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agy-mcp-')));
}

/**
 * Windows: a node program that records its pid in `file`, then (as the
 * first one) starts a second copy DETACHED - outside node's own job, as a
 * program that is not node would - which records its own, then both wait.
 */
const WIN_TREE = `const fs = require('fs'), cp = require('child_process');
const [file, role] = process.argv.slice(2);
fs.appendFileSync(file, process.pid + '\\n');
if (role !== 'second') {
  cp.spawn(process.execPath, [__filename, file, 'second'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
setTimeout(() => {}, 300000);
`;

/**
 * A command that starts a child of its own, the child recording both pids
 * in `file`, then waits: what a `npm run dev` left running looks like.
 * Windows: the shell -> node -> node (detached).
 */
function longCommand(file: string): string {
  if (posix) return `sleep 300 & echo $! > '${file}'; echo $$ >> '${file}'; wait`;
  const tree = path.join(path.dirname(file), 'tree.cjs');
  fs.writeFileSync(tree, WIN_TREE);
  return `node '${tree}' '${file}'`;
}

async function pidsIn(file: string): Promise<number[]> {
  for (let i = 0; i < 200; i++) {
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
    if (lines.length === 2) return lines.map(Number);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the command did not start');
}

test('the names: one server, one tool, as antigravity.ts registers and approves them', () => {
  assert.equal(ANTIGRAVITY_MCP_SERVER, 'shell');
  assert.equal(ANTIGRAVITY_MCP_TOOL, 'run');
  assert.equal(ANTIGRAVITY_COMMAND_TOOL, 'mcp_shell_run');
});

test('the protocol, as Antigravity speaks it: its probe refused, then the usual three', async () => {
  const s = startServer();
  try {
    // Antigravity 1.5.25 first tries a newer discovery call; "method not
    // found" makes it fall back to initialize.
    const probe = await s.reply(
      s.request('server/discover', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      }),
    );
    assert.equal(probe?.error?.code, -32601);

    const init = await s.reply(
      s.request('initialize', {
        clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
        protocolVersion: '2025-11-25',
        capabilities: {},
      }),
    );
    assert.equal(init?.result?.protocolVersion, '2025-11-25');
    assert.deepEqual(init?.result?.capabilities, { tools: {} });
    assert.ok(init?.result?.serverInfo?.name);

    // Notifications get no answer.
    s.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    s.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed', params: {} });

    const list = await s.reply(s.request('tools/list', {}));
    assert.equal(list?.result?.tools?.length, 1);
    const tool = list!.result!.tools![0];
    assert.equal(tool.name, ANTIGRAVITY_MCP_TOOL);
    assert.deepEqual(tool.inputSchema.required, ['command']);
    assert.match(tool.description, /shell command/);
    assert.match(tool.description, windows ? /\(Windows PowerShell 5\.1\)/ : /\((bash|sh)\)/);

    assert.deepEqual((await s.reply(s.request('ping')))?.result, {});
    const unknown = await s.reply(s.request('tools/call', { name: 'other', arguments: {} }));
    assert.equal(unknown?.error?.code, -32602);
    assert.equal((await s.reply(s.request('resources/list')))?.error?.code, -32601);

    // A line that is not JSON does not stop the server (`echo` is a
    // PowerShell name too).
    s.child.stdin.write('not json\n');
    assert.equal((await s.run({ command: 'echo still-here' })).text, 'still-here\n[exit code 0]');
    assert.equal(s.replies.filter((r) => r.id === null && r.error?.code === -32700).length, 1);
    assert.equal(s.replies.filter((r) => r.id === undefined).length, 0, 'nothing unasked');
  } finally {
    s.child.stdin.end();
    assert.equal(await s.exited, 0);
  }
});

test(
  'a command: run by a shell on pipes, in the folder and with the HOME the core names',
  { skip: !posix },
  async () => {
    const dir = tmp();
    const home = tmp();
    const s = startServer({
      [ANTIGRAVITY_MCP_CWD_ENV]: dir,
      [ANTIGRAVITY_MCP_HOME_ENV]: home,
      HOME: '/the/agent/home',
      XDG_CONFIG_HOME: '/the/agent/home/.config',
      XDG_CACHE_HOME: '/the/agent/home/.cache',
      KEPT: 'yes',
    });
    try {
      assert.deepEqual(await s.run({ command: 'pwd' }), {
        text: `${dir}\n[exit code 0]`,
        raw: `${dir}\n[exit code 0]`,
        isError: false,
      });
      assert.equal((await s.run({ command: 'echo "$HOME"' })).text, `${home}\n[exit code 0]`);
      assert.equal(
        (await s.run({ command: 'echo "[$XDG_CONFIG_HOME][$XDG_CACHE_HOME][$KEPT]"' })).text,
        '[][][yes]\n[exit code 0]',
        "the XDG folders follow HOME; the rest of the agent's env is kept",
      );
      assert.equal(
        (
          await s.run({
            command: `echo "[$${ANTIGRAVITY_MCP_CWD_ENV}][$${ANTIGRAVITY_MCP_HOME_ENV}]"`,
          })
        ).text,
        '[][]\n[exit code 0]',
        "the server's own variables do not leak into commands",
      );

      // stdout and stderr together, the exit code, a failure marked as one.
      const failed = await s.run({ command: 'echo out; echo err >&2; exit 3' });
      assert.equal(failed.isError, true);
      assert.match(failed.text, /out\n/);
      assert.match(failed.text, /err\n/);
      assert.match(failed.text, /\[exit code 3\]$/);

      // Pipes, not a terminal; no input to wait for.
      assert.equal(
        (await s.run({ command: 'test -t 1 && echo tty || echo pipe' })).text,
        'pipe\n[exit code 0]',
      );
      assert.equal((await s.run({ command: 'cat; echo after' })).text, 'after\n[exit code 0]');
      // A new shell each time; pipes and quotes pass as written.
      await s.run({ command: 'cd /; X=1' });
      assert.equal(
        (await s.run({ command: 'pwd; echo "[$X]"' })).text,
        `${dir}\n[]\n[exit code 0]`,
      );
      assert.equal(
        (await s.run({ command: `printf '%s\\n' "it's" 'a "b"' | wc -l | tr -d ' '` })).text,
        '2\n[exit code 0]',
      );
      assert.equal(
        (await s.run({ command: 'printf no-newline' })).text,
        'no-newline\n[exit code 0]',
      );
      assert.equal((await s.run({ command: 'true' })).text, '[exit code 0]');

      for (const bad of [{}, { command: '' }, { command: '   ' }, { command: 42 }]) {
        assert.deepEqual(await s.run(bad), {
          text: 'No command was given.',
          raw: 'No command was given.',
          isError: true,
        });
      }
      assert.match(
        (await s.run({ command: 'kill -TERM $$' })).text,
        /\[ended by signal SIGTERM\]$/,
      );
    } finally {
      s.child.stdin.end();
      await s.exited;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  'a command on Windows: PowerShell 5.1 on pipes, in the folder, with the home the core names',
  { skip: !windows },
  async () => {
    const dir = tmp();
    const home = tmp();
    const s = startServer({
      [ANTIGRAVITY_MCP_CWD_ENV]: dir,
      [ANTIGRAVITY_MCP_HOME_ENV]: home,
      USERPROFILE: 'C:\\the\\agent\\home',
      APPDATA: 'C:\\the\\agent\\home\\AppData\\Roaming',
      KEPT: 'yes',
    });
    try {
      assert.deepEqual(await s.run({ command: '(Get-Location).Path' }), {
        text: `${dir}\n[exit code 0]`,
        raw: `${dir}\r\n[exit code 0]`,
        isError: false,
      });
      assert.equal(
        (await s.run({ command: '$PSVersionTable.PSVersion.Major' })).text,
        '5\n[exit code 0]',
      );
      assert.equal(
        (await s.run({ command: '"[$env:USERPROFILE][$env:HOME][$env:APPDATA][$env:KEPT]"' })).text,
        `[${home}][${home}][${path.join(home, 'AppData', 'Roaming')}][yes]\n[exit code 0]`,
        "the home follows the core's folder; the rest of the agent's env is kept",
      );
      assert.equal(
        (
          await s.run({
            command:
              `"[$env:${ANTIGRAVITY_MCP_CWD_ENV}][$env:${ANTIGRAVITY_MCP_HOME_ENV}]` +
              '[$env:TWEAKABLE_RUN_COMMAND][$env:TWEAKABLE_RUN_JOB_DLL][$env:TWEAKABLE_RUN_JOB_SOURCE]' +
              '[$twc][$twd][$tws]"',
          })
        ).text,
        '[][][][][][][][]\n[exit code 0]',
        "neither the server's variables nor the wrapper's reach the command",
      );

      // stdout and stderr together, the exit code, a failure marked as one.
      const failed = await s.run({
        command: "Write-Output out; [Console]::Error.WriteLine('err'); exit 3",
      });
      assert.equal(failed.isError, true);
      assert.match(failed.text, /out\n/);
      assert.match(failed.text, /err\n/);
      assert.match(failed.text, /\[exit code 3\]$/);

      // The exit code: the last program's own, 1 for a failed PowerShell
      // statement or a command that does not parse; only the LAST statement
      // counts, as in a script.
      assert.equal((await s.run({ command: 'node -e "process.exit(7)"' })).text, '[exit code 7]');
      assert.equal((await s.run({ command: 'cmd /c exit 3' })).text, '[exit code 3]');
      assert.equal(
        (await s.run({ command: 'cmd /c exit 3; Write-Output after' })).text,
        'after\n[exit code 0]',
      );
      const missing = await s.run({ command: 'Get-Item C:\\no-such-thing-tw' });
      assert.equal(missing.isError, true);
      // PowerShell's error id, the same in every display language (its text
      // follows the language: "Cannot find path", "Der Pfad ... kann nicht").
      assert.match(missing.text, /PathNotFound[\s\S]*\[exit code 1\]$/);
      assert.match((await s.run({ command: '"unclosed' })).text, /\[exit code 1\]$/);
      assert.match((await s.run({ command: 'throw "boom"' })).text, /boom[\s\S]*\[exit code 1\]$/);

      // UTF-8 both ways; a program's stderr as it wrote it.
      assert.equal(
        (await s.run({ command: "Write-Output 'h\u00e9llo \u2713'" })).text,
        'h\u00e9llo \u2713\n[exit code 0]',
      );
      assert.equal(
        (await s.run({ command: `node -e "console.error('to-err')"` })).text,
        'to-err\n[exit code 0]',
      );
      // A table is formatted before the end (WIN_SCRIPT's Out-Default).
      const table = (await s.run({ command: 'Get-Location' })).text;
      assert.match(table, /Path *\n-+ *\n/);
      assert.ok(table.includes(dir), table);

      // Pipes, not a console; no input to wait for.
      assert.equal(
        (await s.run({ command: '[Console]::IsOutputRedirected; [Console]::IsInputRedirected' }))
          .text,
        'True\nTrue\n[exit code 0]',
      );
      assert.equal(
        (await s.run({ command: '[Console]::In.ReadToEnd(); Write-Output after' })).text,
        '\nafter\n[exit code 0]',
      );
      // A new shell each time; quotes pass as written.
      await s.run({ command: 'Set-Location C:\\; $X = 1' });
      assert.equal(
        (await s.run({ command: '(Get-Location).Path; "[$X]"' })).text,
        `${dir}\n[]\n[exit code 0]`,
      );
      assert.equal((await s.run({ command: `@("it's", 'a "b"').Count` })).text, '2\n[exit code 0]');
      assert.equal((await s.run({ command: '$null' })).text, '[exit code 0]');
      assert.equal((await s.run({ command: 'exit 4' })).text, '[exit code 4]');

      for (const bad of [{}, { command: '' }, { command: '   ' }, { command: 42 }]) {
        assert.deepEqual(await s.run(bad), {
          text: 'No command was given.',
          raw: 'No command was given.',
          isError: true,
        });
      }
    } finally {
      s.child.stdin.end();
      await s.exited;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a missing folder: the model is told, the server lives on', async () => {
  const s = startServer({
    [ANTIGRAVITY_MCP_CWD_ENV]: windows
      ? 'C:\\no\\such\\folder\\anywhere'
      : '/no/such/folder/anywhere',
  });
  try {
    const r = await s.run({ command: 'echo hi' });
    assert.equal(r.isError, true);
    assert.match(r.text, /could not be started/);
    assert.deepEqual((await s.reply(s.request('ping')))?.result, {});
  } finally {
    s.child.stdin.end();
    await s.exited;
  }
});

test('a long output keeps its start and its end', async () => {
  const s = startServer();
  const eol = windows ? '\r\n' : '\n';
  try {
    // 20000 numbered lines (~129 KB): the middle is left out.
    const r = await s.run({
      command: windows
        ? '1..20000 | ForEach-Object { "line $_" }'
        : 'i=1; while [ $i -le 20000 ]; do echo "line $i"; i=$((i+1)); done',
    });
    assert.equal(r.isError, false);
    assert.ok(r.raw.startsWith(`line 1${eol}line 2${eol}`), 'the start is kept');
    assert.ok(r.raw.endsWith(`line 19999${eol}line 20000${eol}[exit code 0]`), 'the end is kept');
    assert.match(r.raw, /\n\[\.\.\. \d+ bytes of output left out \.\.\.\]\n/);
    assert.ok(r.raw.length < 40_000, `bounded (${r.raw.length})`);
    const dropped = Number(/\[\.\.\. (\d+) bytes/.exec(r.raw)![1]);
    const total = Array.from({ length: 20000 }, (_, i) => `line ${i + 1}${eol}`).join('').length;
    assert.equal(dropped, total - 8 * 1024 - 24 * 1024, 'exactly the middle');
    // A short one is whole.
    assert.equal(
      (await s.run({ command: windows ? "(1..5) -join ' '" : 'seq 1 5 | tr "\\n" " "' })).text,
      windows ? '1 2 3 4 5\n[exit code 0]' : '1 2 3 4 5 \n[exit code 0]',
    );
  } finally {
    s.child.stdin.end();
    await s.exited;
  }
});

test('the time limit: the command and what it started are killed, the model is told', async () => {
  const dir = tmp();
  const s = startServer({ [ANTIGRAVITY_MCP_CWD_ENV]: dir });
  let pids: number[] = [];
  try {
    const file = path.join(dir, 'pids');
    const started = Date.now();
    const id = s.call({ command: `echo before; ${longCommand(file)}`, timeout_seconds: 3 });
    pids = await pidsIn(file);
    assert.ok(pids.every(alive), 'running');
    const r = await s.reply(id);
    assert.ok(Date.now() - started < 12000);
    assert.equal(r?.result?.isError, true);
    assert.equal(
      r?.result?.content?.[0].text.replace(/\r\n/g, '\n'),
      'before\n[stopped: no end after 3 s]',
    );
    assert.ok(await goneWithin(pids, 3000), 'the shell and its child are gone');
    // The limits a call may ask for.
    assert.equal(
      (await s.run({ command: 'echo ok', timeout_seconds: 100000 })).text,
      'ok\n[exit code 0]',
    );
    assert.equal(
      (await s.run({ command: 'echo ok', timeout_seconds: 'soon' })).text,
      'ok\n[exit code 0]',
    );
  } finally {
    cleanup(pids);
    s.child.stdin.end();
    await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Esc in Antigravity = notifications/cancelled: the whole tree killed, no answer', async () => {
  const dir = tmp();
  const s = startServer({ [ANTIGRAVITY_MCP_CWD_ENV]: dir });
  let pids: number[] = [];
  try {
    const file = path.join(dir, 'pids');
    const id = s.call({ command: longCommand(file) });
    const other = s.call({
      command: windows ? 'Start-Sleep 2; Write-Output untouched' : 'sleep 1; echo untouched',
    });
    pids = await pidsIn(file);
    assert.ok(pids.every(alive), 'running');
    // As Antigravity 1.5.25 sends it.
    s.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { reason: 'context canceled', requestId: id },
    });
    assert.ok(await goneWithin(pids, 3000), 'the shell and its child are gone');
    assert.equal(
      (await s.reply(other))?.result?.content?.[0].text.replace(/\r\n/g, '\n'),
      'untouched\n[exit code 0]',
    );
    assert.equal(await s.reply(id, 300), null, 'a cancelled call is not answered');
    // A cancel for nothing (already over, never there, no id) is ignored.
    for (const requestId of [id, other, 9999, undefined]) {
      s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
    }
    assert.equal((await s.run({ command: 'echo alive' })).text, 'alive\n[exit code 0]');
  } finally {
    cleanup(pids);
    s.child.stdin.end();
    await s.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity gone (stdin closed) or the server killed: no command is left running', async () => {
  const dir = tmp();
  const pids: number[] = [];
  try {
    for (const stop of ['stdin', 'kill'] as const) {
      const s = startServer({ [ANTIGRAVITY_MCP_CWD_ENV]: dir });
      const file = path.join(dir, `pids-${stop}`);
      s.call({ command: longCommand(file) });
      const these = await pidsIn(file);
      pids.push(...these);
      assert.ok(these.every(alive), `${stop}: running`);
      if (stop === 'stdin') s.child.stdin.end();
      // POSIX: SIGTERM, which the server handles. Windows: the server is
      // terminated outright - its shells go with node's own job, and each
      // shell's job ends the rest.
      else s.child.kill('SIGTERM');
      const code = await s.exited;
      if (stop === 'stdin' || posix) assert.equal(code, 0, stop);
      assert.ok(await goneWithin(these, 3000), `${stop}: the shell and its child are gone`);
    }
  } finally {
    cleanup(pids);
    await removeDir(dir);
  }
});

/**
 * The first line of `file` as a pid, once it is there.
 */
async function pidIn(file: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (/^\d+$/.test(text)) return Number(text);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no pid written');
}

test(
  'POSIX: a command cannot run in the background - its shell ends, so does it',
  { skip: !posix },
  async () => {
    const dir = tmp();
    const s = startServer({ [ANTIGRAVITY_MCP_CWD_ENV]: dir });
    let pid = 0;
    try {
      const file = path.join(dir, 'pid');
      const r = await s.run({
        command: `sleep 300 >/dev/null 2>&1 & echo $! > ${file}; echo started`,
      });
      assert.equal(r.text, 'started\n[exit code 0]');
      pid = await pidIn(file);
      assert.ok(await goneWithin([pid], 3000), 'the background job is gone');
    } finally {
      cleanup([pid]);
      s.child.stdin.end();
      await s.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

const hasSetsid = posix && spawnSync('sh', ['-c', 'command -v setsid']).status === 0;

test(
  'POSIX: a program out of its group still holding the output gets an answer anyway',
  { skip: !hasSetsid && 'no setsid on this system' },
  async () => {
    const dir = tmp();
    const s = startServer({ [ANTIGRAVITY_MCP_CWD_ENV]: dir });
    const file = path.join(dir, 'pid');
    try {
      const started = Date.now();
      // A session of its own: the group kill misses it, and it keeps the
      // output pipe open.
      const r = await s.run({ command: `setsid sleep 300 & echo $! > ${file}; echo started` });
      assert.equal(r.text, 'started\n[exit code 0]');
      assert.ok(Date.now() - started < 10_000, 'answered shortly after the shell ended');
    } finally {
      cleanup(fs.existsSync(file) ? [await pidIn(file)] : []);
      s.child.stdin.end();
      await s.exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'POSIX: UTF-8 output stays whole across the kept start and end',
  { skip: !posix },
  async () => {
    const s = startServer();
    try {
      // 'a' + 5000 two-byte characters: one sits across the 8 KB start, and
      // nothing is left out - the text comes back exactly.
      const whole = await s.run({
        command: "printf a; i=0; while [ $i -lt 5000 ]; do printf 'é'; i=$((i+1)); done",
      });
      assert.equal(whole.text, `a${'é'.repeat(5000)}\n[exit code 0]`);
      // 'a' + 20000 three-byte characters + 'z': the middle is left out, and
      // both cuts fall inside a character, which is left out, not mangled.
      const cut = await s.run({
        command: "printf a; i=0; while [ $i -lt 20000 ]; do printf '€'; i=$((i+1)); done; printf z",
      });
      assert.ok(!cut.text.includes('�'), 'no replacement character');
      const [head, tail] = cut.text.split(/\n\[\.\.\. \d+ bytes of output left out \.\.\.\]\n/);
      assert.equal(head, `a${'€'.repeat(2730)}`);
      assert.match(tail, /^€+z\n\[exit code 0\]$/);
    } finally {
      s.child.stdin.end();
      await s.exited;
    }
  },
);

test('a line too long for a message is dropped; the server and its commands go on', async () => {
  const s = startServer();
  try {
    // Over the limit with no line end yet (read before the end comes).
    s.child.stdin.write('x'.repeat(1024 * 1024 + 10));
    await new Promise((r) => setTimeout(r, 500));
    s.child.stdin.write('y'.repeat(1000));
    s.child.stdin.write('\n');
    assert.deepEqual((await s.reply(s.request('ping')))?.result, {});
    assert.equal(s.replies.filter((r) => r.error?.code === -32700).length, 1, 'one parse error');
    assert.equal((await s.run({ command: 'echo ok' })).text, 'ok\n[exit code 0]');
  } finally {
    s.child.stdin.end();
    await s.exited;
  }
});
