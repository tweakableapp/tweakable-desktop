// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-mcp.ts - the command tool the core gives Antigravity: a small MCP
// server over stdio (dist/antigravity-mcp.js, on the core's bundled node),
// registered in Antigravity's mcp_config.json (antigravity.ts
// antigravityMcpServerEntry). Antigravity's own command tool cannot run in our
// cage (it wants a pseudo-terminal on Linux, a new desktop on Windows), so our
// hook denies it and the model runs its shell commands through this one tool
// instead, `run`: a command on plain pipes, in the app folder.
//
// Antigravity starts this program itself, as its own child: it runs INSIDE the
// agent's cage, and so does every command - nothing here is a security
// boundary. What it owns:
//   - the protocol: newline-delimited JSON-RPC 2.0 (initialize, tools/list,
//     tools/call, ping); any other request gets "method not found" - which is
//     also what makes Antigravity 1.5.25's discovery probe fall back to
//     initialize;
//   - one command per call, with a time limit and an output cap (the start and
//     the end of a long output are kept);
//   - stopping: Antigravity sends notifications/cancelled when the user
//     presses Esc - the command and everything it started are killed at once;
//     the same when Antigravity exits (stdin closes) or this program is
//     signalled.
//
// The shell, and how a whole command is stopped, per OS:
//   - Linux, macOS: bash (else sh), in its own process group; a kill of the
//     group stops it all.
//   - Windows: Windows PowerShell 5.1 (the shell Antigravity's own tool and
//     Grok use). Windows has no process groups, and the usual tree kill
//     (`taskkill /T`) is refused in the AppContainer (it goes through RPC /
//     WMI). So the command's PowerShell first joins a NEW
//     kill-on-close job object of its own (a small C# type, WIN_JOB_SOURCE,
//     loaded through Add-Type), then runs the command: everything the command
//     starts is born in that job, and killing that one PowerShell closes the
//     job - the kernel ends the rest, orphans included (in the cage: about
//     25 ms).
//     The type is compiled once per source into the temp folder and loaded
//     from its bytes by each command (loading it by path is refused in the
//     cage); until it is there, a command compiles it itself. Where PowerShell
//     may not load it (a locked-down PC: Constrained Language Mode), the
//     command still runs - only its children then outlive a stop, until the
//     cage itself ends.
//
// Standalone on purpose (node built-ins only): it is a separate program, not
// part of the core's process.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/**
 * Where commands run and the HOME they get - the same names as antigravity.ts
 * ANTIGRAVITY_MCP_CWD_ENV / ANTIGRAVITY_MCP_HOME_ENV (this program is
 * standalone: no imports - its unit tests pass them by those names).
 */
const CWD_ENV = 'TWEAKABLE_COMMAND_CWD';
const HOME_ENV = 'TWEAKABLE_COMMAND_HOME';

/**
 * The tool's name on this server (antigravity.ts ANTIGRAVITY_MCP_TOOL).
 */
const TOOL = 'run';

/**
 * A command's time limit, in seconds: the default, and the most a call may
 * ask for.
 */
const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;

/**
 * How much of a command's output goes back to the model: its first bytes and
 * its last ones (a build's errors are at the end), the middle dropped.
 */
const HEAD_BYTES = 8 * 1024;
const TAIL_BYTES = 24 * 1024;

/**
 * How long after the shell's end its output pipes may stay open before the
 * answer goes without them (see runCommand).
 */
const PIPE_GRACE_MS = 2000;

/**
 * The longest line this server reads (a command line is far shorter).
 */
const MAX_LINE = 1024 * 1024;

type Id = string | number;

interface Request {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function send(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: Id, value: object): void {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id: Id, code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const WINDOWS = process.platform === 'win32';

/**
 * Windows PowerShell 5.1, by its full path (part of every Windows 10 / 11).
 */
const POWERSHELL = path.win32.join(
  process.env.SystemRoot || process.env.windir || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

/**
 * The shell commands run in: Windows PowerShell 5.1 on Windows; elsewhere
 * bash where there is one (what a model writes for), else sh.
 */
const SHELL = WINDOWS ? POWERSHELL : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

/**
 * The shell's name, as the tool's description gives it to the model.
 */
const SHELL_NAME = WINDOWS ? 'Windows PowerShell 5.1' : SHELL === '/bin/bash' ? 'bash' : 'sh';

/**
 * Windows: the variables a command's PowerShell reads before it runs the
 * command (and removes, so the command never sees them): the command line
 * itself, the compiled job type's file, and its source for a compile in
 * place when that file is not there yet.
 */
const WIN_COMMAND_ENV = 'TWEAKABLE_RUN_COMMAND';
const WIN_JOB_DLL_ENV = 'TWEAKABLE_RUN_JOB_DLL';
const WIN_JOB_SOURCE_ENV = 'TWEAKABLE_RUN_JOB_SOURCE';

/**
 * Windows: the C# type that puts the calling process into a new job object
 * which kills every process in it when its last handle closes - that is,
 * when this process ends, however it ends. No breakaway is allowed, so
 * nothing the command starts can leave the job. The handle is kept in a
 * static field for the process's whole life.
 */
const WIN_JOB_SOURCE = `using System;
using System.Runtime.InteropServices;

public static class TweakableCommandJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  const uint KillOnJobClose = 0x2000;
  const int ExtendedLimitInformation = 9;

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint length);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();

  static IntPtr held;

  public static string JoinSelf() {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) return "CreateJobObject failed: " + Marshal.GetLastWin32Error();
    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.LimitFlags = KillOnJobClose;
    if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
      return "SetInformationJobObject failed: " + Marshal.GetLastWin32Error();
    if (!AssignProcessToJobObject(job, GetCurrentProcess()))
      return "AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error();
    held = job;
    return "ok";
  }
}
`;

/**
 * Windows: where the compiled job type is kept - the temp folder (in the
 * cage, the run scratch), named by its source's hash so a changed source
 * compiles its own.
 */
const WIN_JOB_DLL = path.join(
  os.tmpdir(),
  `tweakable-command-job-${createHash('sha256').update(WIN_JOB_SOURCE).digest('hex').slice(0, 16)}.dll`,
);

/**
 * Windows: the PowerShell script a command runs in, in order: UTF-8 output
 * (as Antigravity's own tool), joining the job (each step may fail on a
 * locked-down PC: the command runs all the same), then the command from its
 * variable through Invoke-Expression (a scriptblock would be refused in
 * Constrained Language Mode), its text built in a subexpression that drops
 * the variable holding it (the command sees none of ours). The line appended
 * to the command records whether its LAST statement succeeded; the exit code
 * is then the last program's own one, 1 for a failed PowerShell statement (or
 * a command that does not parse: the record is never made), else 0. `exit`
 * in the command ends it at once, with its own code. `Out-Default` formats
 * the output before that final `exit` (without it, a table such as
 * Get-Location's is still buffered and lost); a program's own
 * stdout and stderr pass as they are.
 */
const WIN_SCRIPT = [
  'try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = $OutputEncoding } catch {}',
  `$twc = $env:${WIN_COMMAND_ENV}; $twd = $env:${WIN_JOB_DLL_ENV}; $tws = $env:${WIN_JOB_SOURCE_ENV}`,
  `Remove-Item Env:${WIN_COMMAND_ENV}, Env:${WIN_JOB_DLL_ENV}, Env:${WIN_JOB_SOURCE_ENV} -ErrorAction SilentlyContinue`,
  'try { if ($twd -and (Test-Path -LiteralPath $twd)) { [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($twd)) } else { Add-Type -TypeDefinition $tws }; [void][TweakableCommandJob]::JoinSelf() } catch {}',
  'Remove-Variable twd, tws',
  '$global:LASTEXITCODE = 0; $global:TweakableOk = $null',
  'Invoke-Expression $(($twc + "`n" + \'$global:TweakableOk = $?\'); Remove-Variable twc) | Out-Default',
  'if ($global:TweakableOk -ne $true) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; exit 0',
].join('\n');

/**
 * Windows: compile the job type into WIN_JOB_DLL once (a few hundred ms, in
 * the background at start); a command started before it is there compiles
 * the type itself. Written under another name, then renamed: a command never
 * reads half a file. Any failure leaves things as they were.
 */
function compileWinJob(): void {
  if (fs.existsSync(WIN_JOB_DLL)) return;
  const partial = `${WIN_JOB_DLL}.${process.pid}.dll`;
  const compile = spawn(
    POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Add-Type -TypeDefinition $env:${WIN_JOB_SOURCE_ENV} -OutputAssembly $env:${WIN_JOB_DLL_ENV} -OutputType Library`,
    ],
    {
      env: { ...process.env, [WIN_JOB_SOURCE_ENV]: WIN_JOB_SOURCE, [WIN_JOB_DLL_ENV]: partial },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  compile.on('error', () => {});
  compile.on('close', (code) => {
    try {
      if (code === 0 && fs.existsSync(partial) && !fs.existsSync(WIN_JOB_DLL)) {
        fs.renameSync(partial, WIN_JOB_DLL);
      }
    } catch {
      // Another server renamed its copy first, or the file is being read.
    }
    fs.rmSync(partial, { force: true });
  });
}

const TOOL_DEFINITION = {
  name: TOOL,
  description:
    `Run a shell command (${SHELL_NAME}) in the app folder and ` +
    'return its output (stdout and stderr together) and its exit code. Use this for every ' +
    'shell command. Each call is a new shell: a `cd` or a variable does not carry over to ' +
    'the next call. The command gets no input and cannot run in the background; it is ' +
    `stopped after timeout_seconds (default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}).`,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to run.' },
      timeout_seconds: {
        type: 'number',
        description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}).`,
      },
    },
    required: ['command'],
  },
};

/**
 * Set `name` in `env`, dropping any other spelling of it first (Windows
 * names are case-insensitive: `Path` and `PATH` are one variable).
 */
function setVar(env: NodeJS.ProcessEnv, name: string, value: string): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === name.toUpperCase()) delete env[key];
  }
  env[name] = value;
}

/**
 * The env of a command: this program's own, minus what is only for it, with
 * the home pointed at the folder the core names - the agent's own home holds
 * its login. POSIX: HOME (the XDG folders, which follow it, removed);
 * Windows: HOME, USERPROFILE and APPDATA (as the core's cage gives Claude
 * Code's commands, claude-code.ts claudeWinCageEnv).
 */
function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const home = env[HOME_ENV];
  delete env[CWD_ENV];
  delete env[HOME_ENV];
  if (home && WINDOWS) {
    setVar(env, 'HOME', home);
    setVar(env, 'USERPROFILE', home);
    setVar(env, 'APPDATA', path.win32.join(home, 'AppData', 'Roaming'));
  } else if (home) {
    env.HOME = home;
    for (const name of Object.keys(env)) if (/^XDG_[A-Z]+_HOME$/.test(name)) delete env[name];
  }
  return env;
}

/**
 * How a command is started: the shell, its arguments and the env additions.
 * Windows: PowerShell runs WIN_SCRIPT, which reads the command from a
 * variable (no quoting to get wrong on a command line); `-ExecutionPolicy
 * Bypass` (this process only) lets a .ps1 the model wrote run on a PC left
 * at Windows' "Restricted" default - not a security setting, the cage is.
 */
function shellLaunch(command: string): { args: string[]; env: Record<string, string> } {
  if (!WINDOWS) return { args: ['-c', command], env: {} };
  return {
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_SCRIPT],
    env: {
      [WIN_COMMAND_ENV]: command,
      [WIN_JOB_DLL_ENV]: WIN_JOB_DLL,
      [WIN_JOB_SOURCE_ENV]: WIN_JOB_SOURCE,
    },
  };
}

/**
 * Keeps the first HEAD_BYTES and the last TAIL_BYTES of what it is given.
 */
class Output {
  private head: Buffer[] = [];
  private headSize = 0;
  private tail: Buffer[] = [];
  private tailSize = 0;
  private dropped = 0;

  add(chunk: Buffer): void {
    let rest = chunk;
    if (this.headSize < HEAD_BYTES) {
      const take = rest.subarray(0, HEAD_BYTES - this.headSize);
      this.head.push(take);
      this.headSize += take.length;
      rest = rest.subarray(take.length);
    }
    if (!rest.length) return;
    this.tail.push(rest);
    this.tailSize += rest.length;
    while (this.tailSize - this.tail[0].length >= TAIL_BYTES) {
      const gone = this.tail.shift() as Buffer;
      this.tailSize -= gone.length;
      this.dropped += gone.length;
    }
  }

  text(): string {
    let tail = Buffer.concat(this.tail);
    if (tail.length > TAIL_BYTES) {
      this.dropped += tail.length - TAIL_BYTES;
      tail = tail.subarray(tail.length - TAIL_BYTES);
    }
    const head = Buffer.concat(this.head);
    // Whole: decoded in one piece, so a character across the head's end
    // stays whole.
    if (!this.dropped) return Buffer.concat([head, tail]).toString('utf8');
    // Cut: a character split by a cut is left out, not shown as two
    // replacement characters (the decoder keeps a partial end to itself; a
    // tail starting inside a character skips its continuation bytes).
    let start = 0;
    while (start < Math.min(3, tail.length) && (tail[start] & 0xc0) === 0x80) start++;
    const headText = new StringDecoder('utf8').write(head);
    const tailText = tail.subarray(start).toString('utf8');
    return `${headText}\n[... ${this.dropped} bytes of output left out ...]\n${tailText}`;
  }
}

/**
 * The commands running now, by the request that started them.
 */
const running = new Map<Id, ChildProcess>();

/**
 * Kill a command and everything it started. POSIX: it leads its own process
 * group (spawned `detached`), so the group goes at once. Windows: its
 * PowerShell holds the only handle to the command's job: ending it closes
 * the job, which ends the rest.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (WINDOWS) {
    child.kill();
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function timeoutOf(value: unknown): number {
  const asked = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_TIMEOUT_S;
  return Math.min(Math.max(1, Math.round(asked)), MAX_TIMEOUT_S);
}

function runCommand(id: Id, args: unknown): void {
  const a = (args && typeof args === 'object' ? args : {}) as {
    command?: unknown;
    timeout_seconds?: unknown;
  };
  if (typeof a.command !== 'string' || !a.command.trim()) {
    result(id, { content: [{ type: 'text', text: 'No command was given.' }], isError: true });
    return;
  }
  const timeoutS = timeoutOf(a.timeout_seconds);
  const out = new Output();
  let timedOut = false;
  let settled = false;
  const finish = (text: string, ok: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // A cancelled call gets no answer (the protocol's rule): cancel() took its
    // entry out.
    if (!running.delete(id)) return;
    result(id, { content: [{ type: 'text', text }], isError: !ok });
  };
  const launch = shellLaunch(a.command);
  const child = spawn(SHELL, launch.args, {
    cwd: process.env[CWD_ENV] || process.cwd(),
    env: { ...commandEnv(), ...launch.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX: its own process group. Windows: no console window.
    detached: !WINDOWS,
    windowsHide: true,
  });
  running.set(id, child);
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, timeoutS * 1000);
  child.stdout?.on('data', (chunk: Buffer) => out.add(chunk));
  child.stderr?.on('data', (chunk: Buffer) => out.add(chunk));
  child.on('error', (err) => finish(`The command could not be started: ${err.message}`, false));
  const ended = (code: number | null, signal: NodeJS.Signals | null) => {
    const body = out.text();
    const end = body && !body.endsWith('\n') ? '\n' : '';
    const status = timedOut
      ? `[stopped: no end after ${timeoutS} s]`
      : signal
        ? `[ended by signal ${signal}]`
        : `[exit code ${code}]`;
    finish(`${body}${end}${status}`, !timedOut && code === 0);
  };
  child.on('close', ended);
  // The shell ended: nothing it started may outlive it (the tool says a
  // command cannot run in the background). POSIX: its process group goes
  // (still there while a member lives). Windows: the shell's end ends its
  // job, and so every program in it. Then the answer comes once the output
  // pipes close - or shortly after the shell's end anyway, if a program out
  // of reach still holds them (POSIX: one in a session of its own, `setsid`;
  // Windows: where the job could not be made, a locked-down PC).
  child.on('exit', (code, signal) => {
    if (!WINDOWS) killTree(child);
    setTimeout(() => {
      if (settled) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      ended(code, signal);
    }, PIPE_GRACE_MS).unref();
  });
}

/**
 * Antigravity gave up on a call (the user pressed Esc): kill its command. The
 * entry is removed first, so no answer follows.
 */
function cancel(params: unknown): void {
  const id = (params && typeof params === 'object' ? params : {}) as { requestId?: unknown };
  if (typeof id.requestId !== 'string' && typeof id.requestId !== 'number') return;
  const child = running.get(id.requestId);
  if (!child) return;
  running.delete(id.requestId);
  killTree(child);
}

function handle(message: Request): void {
  const { id, method, params } = message;
  if (typeof method !== 'string') return;
  if (method === 'notifications/cancelled') return cancel(params);
  // Any other notification (initialized, roots/list_changed): nothing to do.
  if (typeof id !== 'string' && typeof id !== 'number') return;
  if (method === 'initialize') {
    const asked = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    return result(id, {
      protocolVersion: typeof asked === 'string' ? asked : '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'tweakable-shell', version: '1.0.0' },
    });
  }
  if (method === 'ping') return result(id, {});
  if (method === 'tools/list') return result(id, { tools: [TOOL_DEFINITION] });
  if (method === 'tools/call') {
    const call = (params && typeof params === 'object' ? params : {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    if (call.name !== TOOL) return error(id, -32602, `Unknown tool: ${String(call.name)}`);
    return runCommand(id, call.arguments);
  }
  error(id, -32601, `Method not found: ${method}`);
}

/**
 * Antigravity exited (or signalled us): no command outlives it.
 */
function shutdown(): never {
  for (const child of running.values()) killTree(child);
  running.clear();
  process.exit(0);
}

function main(): void {
  if (WINDOWS) compileWinJob();
  let buffer = '';
  // Set while the rest of an over-long line is thrown away (MAX_LINE).
  let skipping = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      if (message && typeof message === 'object' && !Array.isArray(message)) {
        handle(message as Request);
      }
    }
    // A line this long is no message of ours: dropped up to its end, with a
    // parse error, and the running commands go on.
    if (buffer.length > MAX_LINE) {
      if (!skipping) {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      skipping = true;
      buffer = '';
    }
  });
  process.stdin.on('end', shutdown);
  process.stdin.on('error', shutdown);
  // Antigravity stopped reading us: the same as its exit.
  process.stdout.on('error', shutdown);
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, shutdown);
}

main();
