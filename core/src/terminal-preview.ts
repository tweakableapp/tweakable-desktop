// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// terminal-preview.ts - the embedded agent terminal: a pseudo-terminal
// (node-pty) hosted by the core, streamed to an xterm.js panel in the assistant
// over shell IPC (how the user's own Claude or ChatGPT plan drives the
// assistant). It runs ONE coding-agent CLI in the app's work tree - Anthropic's
// Claude Code (claude-code.ts) or OpenAI's Codex (codex.ts) - and never a plain
// shell: the panel is the agent, not a general-purpose terminal.
//
// It runs in the PTY HOST process (pty-host.ts), never in the core's main
// process: node-pty is native code, and a crash there must only stop the
// terminal (pty-host-client.ts).
//
// Where it is offered (terminalOffered): a dev launch wherever node-pty loads;
// a packaged core only where the agent CLI runs inside our cage
// (TERMINAL_CAGED_PLATFORMS). node-pty is a devDependency (never packed into
// the asar); a packaged Kit ships its own copy beside the asar
// (nodePtyModuleId).
//
// node-pty is loaded lazily (require at start time, not at import): it is a
// native addon that may be absent (a packaged core built without it, a checkout
// without devDependencies), and the core must still boot.
//==============================================================================

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { IPty } from 'node-pty';
import { scrubSecretEnv } from './env-scrub';

/**
 * Sane bounds for a renderer-supplied terminal size (the renderer is the
 * assistant panel, but the size crosses IPC, so clamp it: node-pty throws on 0
 * / NaN, and a huge value wastes memory).
 */
export const MIN_COLS = 10;
export const MAX_COLS = 1000;
export const MIN_ROWS = 2;
export const MAX_ROWS = 500;

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Sent to the panel's terminal before the core starts ANOTHER program in the
 * same panel session (the macOS session after its sign-in run, a Windows
 * restart): the modes the previous one may have left on
 * - mouse tracking (1000 / 1002 / 1003, encodings 1005 / 1006 / 1015), focus
 *   reports (1004), bracketed
 * paste (2004), the alternate screen (1049) - plus a visible cursor and plain
 * colors. Else xterm.js keeps reporting the mouse, and the next program reads
 * `ESC[<35;x;yM` as typed text (e.g. on macOS after `claude auth login`). The
 * next program turns on what it uses itself.
 */
export const TERMINAL_MODE_RESET =
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l' +
  '\x1b[?1004l\x1b[?2004l\x1b[?1049l\x1b[?25h\x1b[0m';

/**
 * Sent with TERMINAL_MODE_RESET when the program before was a sign-in run
 * (macOS: Codex's / Grok's sign-in outside the cage): the screen and its
 * scrollback cleared, the cursor home - else that run's lines stay under the
 * agent's full-screen UI, and what it prints when it quits lands over them.
 */
export const TERMINAL_CLEAR = '\x1b[H\x1b[2J\x1b[3J';

export function clampSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  return {
    cols: clampInt(cols, MIN_COLS, MAX_COLS, 80),
    rows: clampInt(rows, MIN_ROWS, MAX_ROWS, 24),
  };
}

/**
 * The child env: the core's env minus ambient secrets (same discipline as the
 * app build/runtime, env-scrub.ts) and minus ELECTRON_RUN_AS_NODE (it would
 * turn any `electron` run by the agent's own commands into plain node), plus a
 * capable TERM so TUIs (Claude Code) draw colors + boxes.
 */
export function terminalEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(scrubSecretEnv(env))) {
    if (typeof v === 'string' && k !== 'ELECTRON_RUN_AS_NODE') out[k] = v;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  return out;
}

/**
 * `dirs` first on an env's PATH (the agent's node / npm / npx launchers win
 * over any system ones), the rest of its PATH kept. Windows spells it `Path`
 * (environment names are case-insensitive there): the entry is found whatever
 * its case and replaced by ONE `PATH` - two case variants in a child's env
 * block are ambiguous (the first in sort order wins, so a bare `PATH` holding
 * only `dirs` would hide System32 and the user's own PATH from the caged Claude
 * Code).
 */
export function withPathFirst(
  env: Record<string, string>,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (!dirs.length) return env;
  const win = platform === 'win32';
  const out = { ...env };
  const keys = Object.keys(out).filter((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const rest = keys.map((k) => out[k]).find((v) => !!v) ?? '';
  for (const k of keys) delete out[k];
  out.PATH = [...dirs, ...(rest ? [rest] : [])].join(win ? ';' : ':');
  return out;
}

/**
 * One exit code for the panel: a process killed by a signal reports 128 + the
 * signal (the shell convention), never 0 - the panel treats 0 as a clean,
 * user-requested exit and closes itself.
 */
export function exitCodeOf(exitCode: number, signal: number | undefined): number {
  if (signal) return 128 + signal;
  return exitCode;
}

export interface TerminalSession {
  readonly pid: number;
  write(data: string): void;
  resize(cols: unknown, rows: unknown): void;
  kill(): void;
}

export interface StartTerminalOptions {
  cwd: string;
  cols: unknown;
  rows: unknown;
  onData: (data: string) => void;
  onExit: (exitCode: number) => void;
  /**
   * The agent CLI to run (e.g. Claude Code - claude-code.ts), by absolute path,
   * with its fully resolved env (the caller builds it from terminalEnv;
   * defaults to terminalEnv(process.env)).
   */
  command: {
    file: string;
    args: string[];
    env?: Record<string, string>;
  };
  /**
   * Tests inject the module (they run as ES modules, where the lazy require
   * below has no __filename); the core leaves it unset.
   */
  pty?: typeof import('node-pty');
}

/**
 * Resolved lazily, inside the call: createRequire(__filename) is only valid in
 * the bundled CJS core.
 */
const requireHere = () => createRequire(__filename);

/**
 * Where node-pty loads from. A packaged core: its own copy beside the asar,
 * <resources>/node-pty (electron-builder.yml extraResources,
 * tools/kit-packaging/templates/electron-builder.win.yml.tmpl) - real files, so
 * the native addon loads with no asar unpacking. Otherwise (a dev launch, where
 * resources is Electron's own; tests) the checkout's node_modules.
 */
export function nodePtyModuleId(
  resourcesPath: string | undefined = process.resourcesPath,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  if (resourcesPath) {
    const shipped = path.join(resourcesPath, 'node-pty');
    if (exists(path.join(shipped, 'package.json'))) return shipped;
  }
  return 'node-pty';
}

/**
 * Is node-pty loadable here? (false for a packaged core built without it, or a
 * checkout without devDependencies)
 */
export function terminalSupported(): boolean {
  try {
    requireHere().resolve(nodePtyModuleId());
    return true;
  } catch {
    return false;
  }
}

/**
 * The OSes where the agent CLI runs inside our cage (terminal-agents.ts
 * claudeLaunchCommand / claudeWinLaunchCommand / claudeMacLaunchCommand): the
 * only ones where a packaged core offers the terminal.
 */
export const TERMINAL_CAGED_PLATFORMS: readonly NodeJS.Platform[] = ['linux', 'win32', 'darwin'];

/**
 * Is the terminal offered? A dev launch: wherever node-pty loads (the
 * developer's own machine, where an uncaged agent is their call). A packaged
 * core: also only where the agent runs caged.
 */
export function terminalOffered(o: {
  packaged: boolean;
  platform: NodeJS.Platform;
  supported: () => boolean;
}): boolean {
  if (o.packaged && !TERMINAL_CAGED_PLATFORMS.includes(o.platform)) return false;
  return o.supported();
}

export function startTerminal(opts: StartTerminalOptions): TerminalSession {
  const pty = opts.pty ?? (requireHere()(nodePtyModuleId()) as typeof import('node-pty'));
  const { cols, rows } = clampSize(opts.cols, opts.rows);
  const env = opts.command.env ?? terminalEnv(process.env);
  const p: IPty = pty.spawn(opts.command.file, opts.command.args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: opts.cwd,
    env,
  });
  let exited = false;
  const dataSub = p.onData(opts.onData);
  const exitSub = p.onExit(({ exitCode, signal }) => {
    exited = true;
    dataSub.dispose();
    exitSub.dispose();
    opts.onExit(exitCodeOf(exitCode, signal));
  });
  return {
    pid: p.pid,
    write(data: string) {
      if (!exited && typeof data === 'string') p.write(data);
    },
    resize(c: unknown, r: unknown) {
      if (exited) return;
      const s = clampSize(c, r);
      p.resize(s.cols, s.rows);
    },
    kill() {
      if (!exited) p.kill();
    },
  };
}
