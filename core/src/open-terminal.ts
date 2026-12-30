// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// open-terminal.ts - "Open in terminal" for a copy's LINKED FOLDER: the user's
// OWN terminal, opened in that folder, so they can run their Git tool there
// (git init, a pull, a rebase...) without hunting for the folder. Unconfined
// like their file manager: only the shell UI can ask for it, never the agent,
// and the folder is outside every cage (linked-folder-actions.ts
// checkLinkedFolder).
//
// No OS offers one "open the default terminal here" call, so each OS has its
// own way:
//   - Windows: Windows Terminal (`wt -d .`, the user's default profile) when
//     installed, else a new console (`start cmd`), which Windows 11 hands to
//     the chosen default terminal application.
//   - macOS: there is no default-terminal setting; iTerm2 when installed, else
//     Terminal.app (`open -a`).
//   - Linux: the desktop's own setting (KDE's TerminalApplication), then
//     `xdg-terminal-exec` (the freedesktop default-terminal standard), then the
//     desktop's usual terminal, Debian's `x-terminal-emulator`, then the
//     well-known terminals - each with its own working-directory flag.
// Settings > Version control can override all of it with a command of the
// user's own (`{folder}` = the folder).
//
// The terminal never inherits the Core's own environment tweaks (ELECTRON_*,
// Chromium's desktop vars, GTK_USE_PORTAL=0): the user's shell starts the way
// it would from their desktop.
//
// Electron-free (child_process + fs only) so it unit-tests under node --test.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { errorText } from './error-text';
import type { Translate } from './i18n';

export interface TerminalLaunch {
  /**
   * the program spawned (an absolute path)
   */
  command: string;
  args: string[];
  /**
   * always the folder: every terminal without a flag for it starts there
   */
  cwd: string;
  /**
   * shown to the user ("Konsole", "Windows Terminal", ...)
   */
  name: string;
  /**
   * Windows: the args are passed as written (cmd's own quoting)
   */
  verbatim?: boolean;
}

/**
 * What the detection reads from the machine - injected by the tests.
 */
export interface TerminalProbe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homedir: string;
  isExecutable: (p: string) => boolean;
  isDir: (p: string) => boolean;
  readFile: (p: string) => string | null;
}

export function defaultProbe(): TerminalProbe {
  return {
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    isExecutable: (p) => {
      try {
        // Windows: an app execution alias (wt.exe in WindowsApps) is a reparse
        // point stat can't follow.
        if (process.platform === 'win32') return !fs.lstatSync(p).isDirectory();
        fs.accessSync(p, fs.constants.X_OK);
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    },
    isDir: (p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    readFile: (p) => {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    },
  };
}

/**
 * A program by name on PATH (absolute entries only - a relative one would
 * resolve against the Core's working directory), or an absolute path as is.
 * Windows tries the name with .exe / .com too.
 */
export function findProgram(name: string, probe: TerminalProbe): string | null {
  const win = probe.platform === 'win32';
  const names = win && !path.win32.extname(name) ? [name, `${name}.exe`, `${name}.com`] : [name];
  const p = win ? path.win32 : path.posix;
  if (p.isAbsolute(name)) return names.find((n) => probe.isExecutable(n)) ?? null;
  if (name.includes('/') || (win && name.includes('\\'))) return null;
  const pathVar = (win ? (probe.env.Path ?? probe.env.PATH) : probe.env.PATH) ?? '';
  const dirs = pathVar.split(win ? ';' : ':').filter((d) => d && p.isAbsolute(d));
  // A GUI-launched Core's PATH can be minimal: the usual folders too.
  if (!win) dirs.push('/usr/local/bin', '/usr/bin', '/bin', p.join(probe.homedir, '.local', 'bin'));
  for (const dir of dirs) {
    for (const n of names) {
      const c = p.join(dir, n);
      if (probe.isExecutable(c)) return c;
    }
  }
  return null;
}

/**
 * A command line typed by the user, split like a POSIX shell would (quotes +
 * backslash escapes, no expansion). null = an unclosed quote.
 */
export function parseCommand(text: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) cur += text[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < text.length && /[\s"'\\]/.test(text[i + 1])) {
      cur += text[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else cur += ch;
  }
  if (quote) return null;
  if (has || cur) out.push(cur);
  return out;
}

/**
 * The user's own command (Settings > Version control). `{folder}` anywhere in
 * it = the folder; without it the program still starts IN the folder.
 */
export function customLaunch(
  text: string,
  folder: string,
  probe: TerminalProbe,
): TerminalLaunch | { error: 'invalid' } | { error: 'not-found'; program: string } {
  const tokens = parseCommand(text.trim());
  if (!tokens || tokens.length === 0 || !tokens[0]) return { error: 'invalid' };
  const [program, ...rest] = tokens.map((t) => t.split('{folder}').join(folder));
  const command = findProgram(program, probe);
  if (!command) return { error: 'not-found', program };
  const p = probe.platform === 'win32' ? path.win32 : path.posix;
  return { command, args: rest, cwd: folder, name: p.basename(program) };
}

/**
 * The well-known Linux terminals: how each is told the folder to open in (none
 * = the working directory).
 * The `--flag=value` form wherever the terminal takes it (ghostty only takes
 * that one).
 */
interface KnownTerminal {
  bin: string;
  name: string;
  args: (dir: string) => string[];
}
const LINUX_TERMINALS: KnownTerminal[] = [
  { bin: 'konsole', name: 'Konsole', args: (d) => [`--workdir=${d}`] },
  { bin: 'ptyxis', name: 'Ptyxis', args: (d) => ['--new-window', `--working-directory=${d}`] },
  { bin: 'kgx', name: 'Console', args: (d) => [`--working-directory=${d}`] },
  { bin: 'gnome-terminal', name: 'GNOME Terminal', args: (d) => [`--working-directory=${d}`] },
  { bin: 'xfce4-terminal', name: 'Xfce Terminal', args: (d) => [`--working-directory=${d}`] },
  { bin: 'mate-terminal', name: 'MATE Terminal', args: (d) => [`--working-directory=${d}`] },
  { bin: 'qterminal', name: 'QTerminal', args: (d) => [`--workdir=${d}`] },
  { bin: 'lxterminal', name: 'LXTerminal', args: (d) => [`--working-directory=${d}`] },
  { bin: 'tilix', name: 'Tilix', args: (d) => [`--working-directory=${d}`] },
  { bin: 'terminator', name: 'Terminator', args: (d) => [`--working-directory=${d}`] },
  { bin: 'ghostty', name: 'Ghostty', args: (d) => [`--working-directory=${d}`] },
  { bin: 'wezterm', name: 'WezTerm', args: (d) => ['start', `--cwd=${d}`] },
  { bin: 'kitty', name: 'kitty', args: (d) => [`--directory=${d}`] },
  { bin: 'alacritty', name: 'Alacritty', args: (d) => [`--working-directory=${d}`] },
  { bin: 'foot', name: 'foot', args: (d) => [`--working-directory=${d}`] },
  { bin: 'xterm', name: 'XTerm', args: () => [] },
];

/**
 * The desktop's own terminal first (XDG_CURRENT_DESKTOP is a ':'-list, e.g.
 * "ubuntu:GNOME").
 */
const DESKTOP_TERMINALS: [RegExp, string[]][] = [
  [/^KDE$/i, ['konsole']],
  [/^(GNOME|Unity|Budgie)/i, ['ptyxis', 'kgx', 'gnome-terminal']],
  [/^XFCE$/i, ['xfce4-terminal']],
  [/^MATE$/i, ['mate-terminal']],
  [/^LXQt$/i, ['qterminal']],
  [/^LXDE$/i, ['lxterminal']],
];

/**
 * The desktop names, as the session set them (Electron leaves
 * XDG_CURRENT_DESKTOP untouched).
 */
function desktops(env: NodeJS.ProcessEnv): string[] {
  return (env.XDG_CURRENT_DESKTOP ?? '').split(':').filter(Boolean);
}

function knownLaunch(t: KnownTerminal, command: string, folder: string): TerminalLaunch {
  return { command, args: t.args(folder), cwd: folder, name: t.name };
}

/**
 * KDE's "default terminal" (System Settings > Default Applications): kdeglobals
 * [General] TerminalApplication, a command line; absent = Konsole.
 */
function kdeTerminal(probe: TerminalProbe): string | null {
  const base = probe.env.XDG_CONFIG_HOME || path.posix.join(probe.homedir, '.config');
  const text = probe.readFile(path.posix.join(base, 'kdeglobals'));
  if (!text) return null;
  let general = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) general = line === '[General]';
    else if (general) {
      const m = /^TerminalApplication\s*=\s*(.*)$/.exec(line);
      if (m && m[1].trim()) return m[1].trim();
    }
  }
  return null;
}

function linuxLaunch(folder: string, probe: TerminalProbe): TerminalLaunch | null {
  const desk = desktops(probe.env);
  if (desk.some((d) => /^KDE$/i.test(d))) {
    const tokens = parseCommand(kdeTerminal(probe) ?? '');
    const command = tokens?.[0] ? findProgram(tokens[0], probe) : null;
    if (tokens && command) {
      const known = LINUX_TERMINALS.find((t) => t.bin === path.posix.basename(tokens[0]));
      if (known) return knownLaunch(known, command, folder);
      return { command, args: tokens.slice(1), cwd: folder, name: path.posix.basename(tokens[0]) };
    }
  }
  const xte = findProgram('xdg-terminal-exec', probe);
  if (xte) return { command: xte, args: [], cwd: folder, name: 'xdg-terminal-exec' };
  const preferred = DESKTOP_TERMINALS.filter(([re]) => desk.some((d) => re.test(d))).flatMap(
    ([, bins]) => bins,
  );
  for (const bin of preferred) {
    const t = LINUX_TERMINALS.find((k) => k.bin === bin);
    const command = t && findProgram(t.bin, probe);
    if (t && command) return knownLaunch(t, command, folder);
  }
  const xde = findProgram('x-terminal-emulator', probe);
  if (xde) return { command: xde, args: [], cwd: folder, name: 'x-terminal-emulator' };
  for (const t of LINUX_TERMINALS) {
    const command = findProgram(t.bin, probe);
    if (command) return knownLaunch(t, command, folder);
  }
  return null;
}

function macLaunch(context: Translate, folder: string, probe: TerminalProbe): TerminalLaunch {
  const apps = ['/Applications', path.posix.join(probe.homedir, 'Applications')];
  const iterm = apps.some((a) => probe.isDir(path.posix.join(a, 'iTerm.app')));
  return {
    command: '/usr/bin/open',
    args: ['-a', iterm ? 'iTerm' : 'Terminal', folder],
    cwd: folder,
    // Terminal.app as macOS names it in each language.
    name: iterm
      ? 'iTerm2'
      : context.t('Terminal', 'Terminal', 'Terminal', 'Terminal', 'ターミナル'),
  };
}

function windowsLaunch(context: Translate, folder: string, probe: TerminalProbe): TerminalLaunch {
  const local = probe.env.LOCALAPPDATA;
  const wt =
    findProgram('wt.exe', probe) ??
    (local && probe.isExecutable(path.win32.join(local, 'Microsoft', 'WindowsApps', 'wt.exe'))
      ? path.win32.join(local, 'Microsoft', 'WindowsApps', 'wt.exe')
      : null);
  // `-d .` = its working directory: the folder never goes through wt's own
  // parser (`;` splits commands).
  if (wt) return { command: wt, args: ['-d', '.'], cwd: folder, name: 'Windows Terminal' };
  const root = probe.env.SystemRoot ?? probe.env.windir ?? 'C:\\Windows';
  const cmd = probe.env.ComSpec ?? path.win32.join(root, 'System32', 'cmd.exe');
  // `start` opens a NEW console (handed to the default terminal application) in
  // the current directory = the folder, so the folder never goes through cmd's
  // parser either.
  return {
    command: cmd,
    args: ['/d', '/c', 'start', '""', `"${cmd}"`],
    cwd: folder,
    // cmd.exe as Windows names it in each language.
    name: context.t(
      'Command Prompt',
      'Invite de commandes',
      'Eingabeaufforderung',
      'Símbolo del sistema',
      'コマンド プロンプト',
    ),
    verbatim: true,
  };
}

/**
 * How to open a terminal in `folder` on this machine, or null when no terminal
 * was found (Linux only). `context` = the language of its name (the OS's own
 * name for its terminal, shown in Settings > Version control).
 */
export function detectTerminal(
  context: Translate,
  folder: string,
  probe: TerminalProbe,
): TerminalLaunch | null {
  if (probe.platform === 'win32') return windowsLaunch(context, folder, probe);
  if (probe.platform === 'darwin') return macLaunch(context, folder, probe);
  return linuxLaunch(folder, probe);
}

/**
 * The terminal's environment: the Core's, minus what the Core and Electron
 * changed in it (and the Core's own working directory: PWD / OLDPWD would name
 * another folder than the one the terminal opens in).
 */
export function userTerminalEnv(
  env: NodeJS.ProcessEnv,
  coreAdded: readonly string[] = [],
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.startsWith('ELECTRON_') || k.startsWith('CHROME_')) continue;
    if (coreAdded.includes(k) || k === 'PWD' || k === 'OLDPWD') continue;
    out[k] = v;
  }
  return out;
}

export type OpenTerminalResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no-terminal' | 'invalid' }
  | { ok: false; reason: 'not-found'; program: string }
  | { ok: false; reason: 'failed'; name: string; error: string };

/**
 * Open the terminal (the user's command when set, else the detected one),
 * detached: it outlives the Core.
 */
export function openTerminal(
  context: Translate,
  folder: string,
  opts: { custom?: string; coreAddedEnv?: readonly string[]; probe?: TerminalProbe } = {},
): Promise<OpenTerminalResult> {
  const probe = opts.probe ?? defaultProbe();
  let launch: TerminalLaunch | null;
  if (opts.custom?.trim()) {
    const c = customLaunch(opts.custom, folder, probe);
    if ('error' in c) {
      return Promise.resolve(
        c.error === 'invalid'
          ? { ok: false, reason: 'invalid' }
          : { ok: false, reason: 'not-found', program: c.program },
      );
    }
    launch = c;
  } else launch = detectTerminal(context, folder, probe);
  if (!launch) return Promise.resolve({ ok: false, reason: 'no-terminal' });
  const l = launch;
  return new Promise((resolve) => {
    try {
      const child = spawn(l.command, l.args, {
        cwd: l.cwd,
        env: userTerminalEnv(probe.env, opts.coreAddedEnv),
        detached: probe.platform !== 'win32',
        stdio: 'ignore',
        windowsHide: l.verbatim === true, // only the hidden `cmd /c start` hop
        windowsVerbatimArguments: l.verbatim === true,
      });
      child.once('error', (e) =>
        resolve({ ok: false, reason: 'failed', name: l.name, error: e.message }),
      );
      child.once('spawn', () => {
        child.unref();
        resolve({ ok: true, name: l.name });
      });
    } catch (e) {
      resolve({
        ok: false,
        reason: 'failed',
        name: l.name,
        error: errorText(e),
      });
    }
  });
}
