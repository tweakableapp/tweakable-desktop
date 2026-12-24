// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-hooks.ts - how a terminal coding agent's HOOKS reach the core. The
// agent CLI (Claude Code, Codex) runs hook COMMANDS at points of its turn; ours
// is a tiny node program (claude-hook.ts, run by the core's bundled node) that
// forwards the event name to this server over a local socket, with a
// per-session token.
//
// Why a socket file and not loopback HTTP (Claude Code also has `http` hooks):
// the agent runs in the cage's EMPTY network namespace (Linux), where loopback
// TCP reaches nothing outside, but a unix socket file still connects (the same
// reason the egress broker also listens on a unix socket). Windows has no such
// file for an AppContainer to reach: there the server listens on loopback TCP
// (`tcp`) and the core puts the helper's ACL'd pipe bridge in front of it
// (sandbox.ts startPipeBridge - only the user + the app's container can open
// it); the hook program dials that pipe path the same way. There the hook
// command is the EXEC form (hookExecCommand: no shell at all) and the agent's
// npm / npx are .cmd launchers (cmdLauncherScript).
//
// The token only stops OTHER local processes from poking the core. The agent
// itself can read it (it is in its env) and fake or disable any hook - so a
// hook is a HINT (busy / turn ended), never security: the cage + the approval
// gate are (agent-turn.ts).
//
// Protocol: one connection per hook run; the client writes ONE line of JSON
// {"token": "...", "event": "<the agent's hook event name>"} - a
// UserPromptSubmit also carries the start of the user's "prompt"
// (agent-prompts.ts titles) - and the server answers "ok\n" + one JSON line (or
// "denied\n") once the event is handled, so the agent's turn only proceeds
// after the core knows (UserPromptSubmit is synchronous in Claude Code: busy is
// raised before the first edit). The JSON line is {} or, when the session's
// onEvent returned a CONTEXT string for the agent's turn, {"additionalContext":
// "..."}, which the hook program hands to Claude Code (a UserPromptSubmit
// hook's additionalContext - the current apply mode when it changed). The
// answer is complete without the connection's end on purpose: through the
// Windows pipe bridge the client sees no EOF until it closes its own side (the
// bridge tears a connection down only when both ends are done).
//
// The same channel carries the agent's "open this URL in the browser" request
// (its $BROWSER is our launcher, openUrlLauncherScript - the cage cannot start
// the user's browser): {"token", "event": "OpenUrl", "url"}; the session's
// onOpenUrl decides (isClaudeSignInUrl / isCodexSignInUrl - sign-in pages only)
// and the answer is "ok\n" when the core opened it, "denied\n" otherwise.
//
// And the `tweakable-repro` command's requests (repro-cli.ts - the assistant's
// throwaway app copy): {"token", "event": "Repro", "request": {...}}; the
// session's onRepro runs it (it can take minutes: a start installs + boots the
// copy) and the answer is "ok\n" + one JSON line {"ok": <the action succeeded>,
// "text": "..."}, "denied\n" without an onRepro.
//
// And the `tweakable-data` command's (data-cli.ts - what an agent may ask about
// the app's data, data-request.ts): {"token", "event": "Data", "request":
// {...}}, answered the same way by the session's onData. A change request
// carries its SQL, so a Data line may be much longer than any other
// (MAX_DATA_LINE), and its answer waits for the user (data-request.ts
// TERMINAL_WAIT_MS).
//==============================================================================

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { MAX_FORWARDED_PROMPT } from './agent-prompts';
import { CAGED_REALPATH_FLAGS, type NodeInvocation } from './node-runtime';
import { errorText } from './error-text';

export const HOOK_SOCKET_ENV = 'TWEAKABLE_HOOK_SOCKET';
export const HOOK_TOKEN_ENV = 'TWEAKABLE_HOOK_TOKEN';
/**
 * A hook message is ~100 bytes, an OpenUrl one ~1 KB (an OAuth URL), a prompt
 * one up to ~6 KB (1000 characters, control characters JSON-escaped); anything
 * longer is not ours.
 */
const MAX_LINE = 8192;
/**
 * A Data message carries a change request's SQL (data-change.ts
 * MAX_CHANGE_SQL_BYTES, 1 MB) as JSON, where a quote or a line break takes two
 * characters.
 */
const MAX_DATA_LINE = 4 * 1024 * 1024;
const MAX_URL = 4096;
/**
 * agent-prompts.ts MAX_FORWARDED_PROMPT (the hook program's bound).
 */
const MAX_PROMPT = MAX_FORWARDED_PROMPT;
export const OPEN_URL_EVENT = 'OpenUrl';
export const REPRO_EVENT = 'Repro';
export const DATA_EVENT = 'Data';
const CONNECTION_TIMEOUT_MS = 5000;
/**
 * A Repro request waits for the action (app-repro.ts REPRO_START_TIMEOUT_MS +
 * the dependencies).
 */
const REPRO_CONNECTION_TIMEOUT_MS = 210_000;
/**
 * A Data request waits for the user's decision on a change request
 * (data-request.ts TERMINAL_WAIT_MS, 90 s) or for the core's read of the
 * database.
 */
const DATA_CONNECTION_TIMEOUT_MS = 150_000;

/**
 * A command's request (`tweakable-repro`, `tweakable-data`): the answer's `ok`
 * is the command's exit status, `text` what it prints.
 */
export type RequestHandler = (request: unknown) => Promise<{ ok: boolean; text: string }>;

export interface HookRegistration {
  /**
   * The env the agent process needs so its hook commands can reach this
   * registration.
   */
  env: Record<string, string>;
  unregister(): void;
}

export interface HookServer {
  /**
   * The core-owned folder of the channel (the --settings file, launchers,
   * sockets live in it).
   */
  readonly dir: string;
  /**
   * The unix socket the hook program dials (Linux / macOS); null in the
   * loopback TCP mode (Windows), where the caller fronts `port` with a pipe
   * bridge and gives the agent that pipe's path.
   */
  readonly socketPath: string | null;
  readonly port: number | null;
  /**
   * One registration per agent session: events carrying its token go to
   * `onEvent` (which may return a context string for the agent's turn; `prompt`
   * = the user's prompt on a UserPromptSubmit); its OpenUrl requests to
   * `onOpenUrl` (true = opened), its Repro requests to `onRepro`, its Data
   * requests to `onData`. Without one, every OpenUrl / Repro / Data is denied.
   */
  register(
    onEvent: (event: string, prompt?: string) => string | void,
    onOpenUrl?: (url: string) => boolean,
    onRepro?: RequestHandler,
    onData?: RequestHandler,
  ): HookRegistration;
  /**
   * Stop listening and remove the channel's folder.
   */
  close(): void;
}

/**
 * Parse one client line; null when it is not a well-formed hook message.
 */
export function parseHookMessage(
  line: string,
): { token: string; event: string; url?: string; prompt?: string; request?: object } | null {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const { token, event, url, prompt, request } = msg as {
    token?: unknown;
    event?: unknown;
    url?: unknown;
    prompt?: unknown;
    request?: unknown;
  };
  if (typeof token !== 'string' || typeof event !== 'string') return null;
  if (!/^[A-Za-z]{1,64}$/.test(event)) return null;
  if (event === OPEN_URL_EVENT) {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL) return null;
    return { token, event, url };
  }
  if (event === REPRO_EVENT || event === DATA_EVENT) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    return { token, event, request };
  }
  if (prompt !== undefined) {
    if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT) return null;
    return { token, event, prompt };
  }
  return { token, event };
}

/**
 * Listen on <dir>/hooks.sock. `dir` must be a fresh, private (0700) folder the
 * core owns - e.g. from fs.mkdtempSync - so no other user can reach the socket;
 * close() removes it. With `tcp` (Windows): on an ephemeral 127.0.0.1 port
 * instead - any local process can connect there, so the per-session token is
 * what keeps them out (as it is for the agent itself).
 */
export function startHookServer(dir: string, opts: { tcp?: boolean } = {}): Promise<HookServer> {
  const socketPath = opts.tcp ? null : path.join(dir, 'hooks.sock');
  type Session = {
    onEvent: (event: string, prompt?: string) => string | void;
    onOpenUrl?: (url: string) => boolean;
    onRepro?: RequestHandler;
    onData?: RequestHandler;
  };
  const sessions = new Map<string, Session>();

  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.setTimeout(CONNECTION_TIMEOUT_MS, () => sock.destroy());
    sock.on('error', () => sock.destroy());
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        if (buf.length > MAX_DATA_LINE) sock.destroy();
        return;
      }
      sock.removeAllListeners('data');
      const parsed = parseHookMessage(buf.slice(0, nl));
      // Only a Data message may be long.
      const msg = parsed && (parsed.event === DATA_EVENT || nl <= MAX_LINE) ? parsed : null;
      const session = msg ? sessions.get(msg.token) : undefined;
      if (msg?.event === REPRO_EVENT || msg?.event === DATA_EVENT) {
        const repro = msg.event === REPRO_EVENT;
        const onRequest = repro ? session?.onRepro : session?.onData;
        if (!onRequest) {
          sock.end('denied\n');
          return;
        }
        sock.setTimeout(repro ? REPRO_CONNECTION_TIMEOUT_MS : DATA_CONNECTION_TIMEOUT_MS, () =>
          sock.destroy(),
        );
        void onRequest(msg.request)
          .catch((err: unknown) => ({
            ok: false,
            text: errorText(err),
          }))
          .then((r) => {
            if (!sock.destroyed) sock.end(`ok\n${JSON.stringify({ ok: r.ok, text: r.text })}\n`);
          });
        return;
      }
      let ok = false;
      let context = '';
      if (session && msg) {
        try {
          if (msg.event === OPEN_URL_EVENT) {
            ok = !!session.onOpenUrl && msg.url !== undefined && session.onOpenUrl(msg.url);
          } else {
            const returned: unknown = session.onEvent(msg.event, msg.prompt);
            if (typeof returned === 'string') context = returned;
            ok = true;
          }
        } catch {
          /* a handler error must not leave the agent's hook waiting */
        }
      }
      if (!ok) sock.end('denied\n');
      else if (msg?.event === OPEN_URL_EVENT) sock.end('ok\n');
      else sock.end(`ok\n${JSON.stringify(context ? { additionalContext: context } : {})}\n`);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const listening = () => {
      server.off('error', reject);
      // A failure after startup (rare) must not crash the core; new connections
      // just stop.
      server.on('error', () => {});
      const port = socketPath ? null : (server.address() as net.AddressInfo).port;
      resolve({
        dir,
        socketPath,
        port,
        register(onEvent, onOpenUrl, onRepro, onData) {
          const token = randomBytes(32).toString('hex');
          sessions.set(token, { onEvent, onOpenUrl, onRepro, onData });
          // In the TCP mode the caller adds HOOK_SOCKET_ENV (its pipe bridge's
          // path).
          const env: Record<string, string> = { [HOOK_TOKEN_ENV]: token };
          if (socketPath) env[HOOK_SOCKET_ENV] = socketPath;
          return {
            env,
            unregister: () => {
              sessions.delete(token);
            },
          };
        },
        close() {
          sessions.clear();
          server.close();
          fs.rmSync(dir, { recursive: true, force: true });
        },
      });
    };
    if (socketPath) server.listen(socketPath, listening);
    else server.listen(0, '127.0.0.1', listening);
  });
}

/**
 * POSIX shell single-quoting (the agent runs hook commands through sh / bash).
 */
export function posixQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * A bundled-node invocation (node-runtime.ts nodeInvocation - on Linux the musl
 * loader + --library-path + node [+ npm's cli.js]) as one POSIX command line,
 * with the env the bundled node needs set inline, plus `extraArgs`.
 */
function posixCommandLine(inv: NodeInvocation, extraArgs: string[]): string {
  const env = Object.entries(inv.env).map(([k, v]) => `${k}=${posixQuote(v)}`);
  const argv = [inv.file, ...inv.prefixArgs, ...extraArgs].map(posixQuote);
  return [...env, ...argv].join(' ');
}

/**
 * A core script that the bundled (plain) node runs - the hook program: in a
 * packaged core it sits inside app.asar, which only Electron can read, so it is
 * unpacked beside it (electron-builder.yml asarUnpack) and run from there. A
 * dev path (no app.asar segment) is returned as is.
 */
export function asarUnpackedPath(p: string, sep: string = path.sep): string {
  const packed = `${sep}app.asar${sep}`;
  return p.includes(packed) ? p.replace(packed, `${sep}app.asar.unpacked${sep}`) : p;
}

/**
 * The hook command line: the bundled node running `script`.
 */
export function hookCommand(node: NodeInvocation, script: string): string {
  return posixCommandLine(node, [script]);
}

/**
 * The hook command of an agent that runs it through a shell and tells its
 * events apart by a flag of the hook program (Antigravity, Mistral Vibe):
 *   POSIX: hookCommand + `flag` (one shell-quoted line, as `sh -c` runs it);
 *   Windows: a BARE `node` - the bundled node's folder is first on the
 *     agent's PATH (in the AppContainer cmd.exe cannot start a program named
 *     by its full path under the user's folders, measured; a POSIX line fails
 *     in PowerShell) - with the node flags that keep the module loader off the
 *     drive root the cage cannot stat (node-runtime.ts CAGED_REALPATH_FLAGS)
 *     and the script double-quoted, a line cmd.exe and PowerShell both read.
 */
export function agentHookCommand(
  node: NodeInvocation,
  script: string,
  flag: string,
  platform: string = process.platform,
): string {
  if (platform === 'win32') {
    return ['node', ...CAGED_REALPATH_FLAGS, ...node.prefixArgs, `"${script}"`, flag].join(' ');
  }
  return `${hookCommand(node, script)} ${flag}`;
}

/**
 * Windows: the same hook as Claude Code's EXEC form ({command, args}: spawned
 * with no shell - there is no POSIX shell in the cage, and no quoting to get
 * wrong). The node flags keep the module loader off the drive root the cage
 * cannot stat (node-runtime.ts CAGED_REALPATH_FLAGS). The bundled node's env
 * (OPENSSL_CONF) is not needed: the hook program uses no crypto.
 */
export function hookExecCommand(
  node: NodeInvocation,
  script: string,
): { command: string; args: string[] } {
  return { command: node.file, args: [...CAGED_REALPATH_FLAGS, ...node.prefixArgs, script] };
}

/**
 * Windows: a batch-file argument - double-quoted, `%` doubled (a batch file
 * expands %VAR% even inside quotes). Windows paths cannot contain `"`.
 */
function cmdQuote(s: string): string {
  return `"${s.replace(/%/g, '%%')}"`;
}

/**
 * Windows: an `npm` / `npx` launcher (npm.cmd / npx.cmd) for the terminal
 * agent's PATH - its PowerShell tool runs batch files through cmd.exe, which
 * works in the cage (measured); `node` itself is the bundled node.exe, its
 * folder put on the PATH directly. %* passes the agent's arguments through
 * (cmd.exe still reads & ^ | in them - fine for npm arguments).
 */
export function cmdLauncherScript(inv: NodeInvocation): string {
  const sets = Object.entries(inv.env).map(([k, v]) => `set ${cmdQuote(`${k}=${v}`)}\r\n`);
  // A direct launch (node.exe, then node flags + npm's cli.js): more node flags
  // may lead.
  const argv = [inv.file, ...CAGED_REALPATH_FLAGS, ...inv.prefixArgs].map(cmdQuote).join(' ');
  return `@echo off\r\n${sets.join('')}${argv} %*\r\n`;
}

/**
 * A `node` / `npm` / `npx` launcher script for the terminal agent's PATH: the
 * agent's own shell (Claude Code's Bash tool) then runs OUR bundled runtime -
 * present on every machine, musl and self-contained so it works in the cage -
 * instead of needing a system Node. `exec` keeps the pid (signals, exit code)
 * and "$@" passes the agent's arguments through untouched.
 */
export function launcherScript(inv: NodeInvocation): string {
  const exports = Object.entries(inv.env).map(([k, v]) => `export ${k}=${posixQuote(v)}\n`);
  const argv = [inv.file, ...inv.prefixArgs].map(posixQuote).join(' ');
  return `#!/bin/sh\n${exports.join('')}exec ${argv} "$@"\n`;
}

/**
 * The terminal agent's $BROWSER: the bundled node running the hook program in
 * its --open-url mode, which asks the core to open the URL (the agent passes it
 * as the one argument). Exits 0 only when the core opened it, so the agent
 * otherwise shows its own "open this URL yourself" fallback.
 */
export function openUrlLauncherScript(inv: NodeInvocation, script: string): string {
  const exports = Object.entries(inv.env).map(([k, v]) => `export ${k}=${posixQuote(v)}\n`);
  const argv = [inv.file, ...inv.prefixArgs, script, '--open-url'].map(posixQuote).join(' ');
  return `#!/bin/sh\n${exports.join('')}exec ${argv} "$1"\n`;
}
