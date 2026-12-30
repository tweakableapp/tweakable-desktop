// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: "Open in terminal" for the linked folder (src/open-terminal.ts).
// The invariants:
//   - the user's own command wins, `{folder}` becomes the folder, and it always
//     starts IN the folder;
//   - each OS picks the user's terminal the way that OS records it (Windows
//     Terminal / a new console, iTerm2 / Terminal.app, KDE's setting /
//     xdg-terminal-exec / the desktop's own terminal...);
//   - the folder never goes through a command parser of its own on Windows (wt
//     / cmd get it as the cwd);
//   - the terminal never inherits the Core's own environment tweaks.
// The detection is fed a fake machine (TerminalProbe); one case spawns a real
// program.
//==============================================================================

import assert from 'node:assert/strict';
import {
  parseCommand,
  findProgram,
  customLaunch,
  detectTerminal,
  userTerminalEnv,
  openTerminal,
  type TerminalProbe,
} from '../src/open-terminal.ts';
import { translator } from '../src/i18n.ts';
import { test, fs, path, os } from './helpers.ts';

const en = translator('en');

function fakeProbe(
  platform: NodeJS.Platform,
  opts: {
    env?: NodeJS.ProcessEnv;
    programs?: string[];
    dirs?: string[];
    files?: Record<string, string>;
  } = {},
): TerminalProbe {
  const programs = new Set(opts.programs ?? []);
  return {
    platform,
    env: opts.env ?? { PATH: '/usr/bin' },
    homedir: platform === 'win32' ? 'C:\\Users\\me' : '/home/me',
    isExecutable: (p) => programs.has(p),
    isDir: (p) => (opts.dirs ?? []).includes(p),
    readFile: (p) => opts.files?.[p] ?? null,
  };
}

test('parseCommand splits like a shell: quotes, escapes, empty quoted args', () => {
  assert.deepEqual(parseCommand('alacritty --working-directory {folder}'), [
    'alacritty',
    '--working-directory',
    '{folder}',
  ]);
  assert.deepEqual(parseCommand(`wt.exe -p "Windows PowerShell" -d '{folder}'`), [
    'wt.exe',
    '-p',
    'Windows PowerShell',
    '-d',
    '{folder}',
  ]);
  assert.deepEqual(parseCommand('a\\ b "" "x\\"y"'), ['a b', '', 'x"y']);
  assert.equal(parseCommand('kitty "unclosed'), null);
  assert.deepEqual(parseCommand('   '), []);
});

test('findProgram: PATH (absolute entries only), the usual folders, Windows extensions', () => {
  const linux = fakeProbe('linux', {
    env: { PATH: 'relative/bin:/opt/bin' },
    programs: ['/opt/bin/konsole', 'relative/bin/foot', '/home/me/.local/bin/kitty'],
  });
  assert.equal(findProgram('konsole', linux), '/opt/bin/konsole');
  assert.equal(findProgram('foot', linux), null);
  assert.equal(findProgram('kitty', linux), '/home/me/.local/bin/kitty');
  assert.equal(findProgram('/opt/bin/konsole', linux), '/opt/bin/konsole');
  assert.equal(findProgram('bin/konsole', linux), null);
  const win = fakeProbe('win32', {
    env: { Path: 'C:\\Tools;C:\\Windows' },
    programs: ['C:\\Tools\\pwsh.exe'],
  });
  assert.equal(findProgram('pwsh', win), 'C:\\Tools\\pwsh.exe');
  assert.equal(findProgram('pwsh.exe', win), 'C:\\Tools\\pwsh.exe');
});

test('customLaunch: {folder} replaced, cwd = the folder, missing program and bad quoting reported', () => {
  const probe = fakeProbe('linux', { programs: ['/usr/bin/alacritty', '/usr/bin/wezterm'] });
  assert.deepEqual(customLaunch('alacritty --working-directory={folder}', '/w/my app', probe), {
    command: '/usr/bin/alacritty',
    args: ['--working-directory=/w/my app'],
    cwd: '/w/my app',
    name: 'alacritty',
  });
  // No {folder}: it still starts in the folder.
  assert.deepEqual(customLaunch('wezterm', '/w/app', probe), {
    command: '/usr/bin/wezterm',
    args: [],
    cwd: '/w/app',
    name: 'wezterm',
  });
  assert.deepEqual(customLaunch('nope -x', '/w/app', probe), {
    error: 'not-found',
    program: 'nope',
  });
  assert.deepEqual(customLaunch('"alacritty', '/w/app', probe), { error: 'invalid' });
});

test('Windows: Windows Terminal in the folder, else a new console via start - never the folder in a command line', () => {
  const folder = 'C:\\work\\a;b & c';
  const withWt = fakeProbe('win32', {
    env: { Path: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    programs: ['C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe'],
  });
  const wt = detectTerminal(en, folder, withWt);
  assert.equal(wt?.name, 'Windows Terminal');
  assert.deepEqual(wt?.args, ['-d', '.']);
  assert.equal(wt?.cwd, folder);
  const plain = fakeProbe('win32', {
    env: { Path: '', ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
  });
  const cmd = detectTerminal(en, folder, plain);
  assert.equal(cmd?.command, 'C:\\Windows\\system32\\cmd.exe');
  assert.deepEqual(cmd?.args, ['/d', '/c', 'start', '""', '"C:\\Windows\\system32\\cmd.exe"']);
  assert.equal(cmd?.verbatim, true);
  assert.equal(cmd?.cwd, folder);
  assert.ok(!cmd?.args.join(' ').includes('work'));
  // Its name as Windows says it in the user's language.
  assert.equal(cmd?.name, 'Command Prompt');
  assert.equal(detectTerminal(translator('de'), folder, plain)?.name, 'Eingabeaufforderung');
});

test('macOS: iTerm2 when installed, else Terminal.app', () => {
  assert.deepEqual(detectTerminal(en, '/w/app', fakeProbe('darwin'))?.args, [
    '-a',
    'Terminal',
    '/w/app',
  ]);
  const iterm = detectTerminal(
    en,
    '/w/app',
    fakeProbe('darwin', { dirs: ['/Users/x/Applications/iTerm.app', '/Applications/iTerm.app'] }),
  );
  assert.equal(iterm?.name, 'iTerm2');
  assert.deepEqual(iterm?.args, ['-a', 'iTerm', '/w/app']);
});

test("Linux KDE: the desktop's TerminalApplication setting, with that terminal's own flag", () => {
  const probe = fakeProbe('linux', {
    env: { PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'KDE' },
    programs: ['/usr/bin/konsole', '/usr/bin/kitty', '/usr/bin/xdg-terminal-exec'],
    files: {
      '/home/me/.config/kdeglobals':
        '[KDE]\nTerminalApplication=xterm\n[General]\nTerminalApplication=kitty\n',
    },
  });
  assert.deepEqual(detectTerminal(en, '/w/app', probe), {
    command: '/usr/bin/kitty',
    args: ['--directory=/w/app'],
    cwd: '/w/app',
    name: 'kitty',
  });
  // Unset (or not installed) = on to xdg-terminal-exec.
  probe.readFile = () => null;
  assert.equal(detectTerminal(en, '/w/app', probe)?.name, 'xdg-terminal-exec');
});

test('Linux: xdg-terminal-exec, then the desktop terminal, x-terminal-emulator, then any known one', () => {
  const env = { PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' };
  const all = ['/usr/bin/xterm', '/usr/bin/x-terminal-emulator', '/usr/bin/gnome-terminal'];
  assert.equal(
    detectTerminal(
      en,
      '/w',
      fakeProbe('linux', { env, programs: [...all, '/usr/bin/xdg-terminal-exec'] }),
    )?.name,
    'xdg-terminal-exec',
  );
  assert.deepEqual(detectTerminal(en, '/w', fakeProbe('linux', { env, programs: all }))?.args, [
    '--working-directory=/w',
  ]);
  assert.equal(
    detectTerminal(en, '/w', fakeProbe('linux', { env, programs: all.slice(0, 2) }))?.name,
    'x-terminal-emulator',
  );
  assert.equal(
    detectTerminal(en, '/w', fakeProbe('linux', { env, programs: ['/usr/bin/xterm'] }))?.name,
    'XTerm',
  );
  assert.equal(detectTerminal(en, '/w', fakeProbe('linux', { env })), null);
});

test("userTerminalEnv drops the Core's tweaks and keeps the desktop", () => {
  const out = userTerminalEnv(
    {
      HOME: '/home/me',
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_DESKTOP: 'core.desktop',
      GTK_USE_PORTAL: '0',
      XDG_CURRENT_DESKTOP: 'KDE',
      SSH_AUTH_SOCK: '/run/agent',
      PWD: '/opt/tweakable',
    },
    ['GTK_USE_PORTAL'],
  );
  assert.deepEqual(out, {
    HOME: '/home/me',
    XDG_CURRENT_DESKTOP: 'KDE',
    SSH_AUTH_SOCK: '/run/agent',
  });
});

test('openTerminal spawns the command in the folder with the clean env; reports what it cannot open', async (t) => {
  if (process.platform === 'win32') return; // a POSIX shell script stands in for the terminal
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-term-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const folder = path.join(base, 'my folder');
  fs.mkdirSync(folder);
  const out = path.join(base, 'out.txt');
  const script = path.join(base, 'fake-term');
  fs.writeFileSync(script, `#!/bin/sh\necho "$PWD|$1|$ELECTRON_RUN_AS_NODE" > "${out}"\n`, {
    mode: 0o755,
  });
  const r = await openTerminal(en, folder, {
    custom: `"${script}" {folder}`,
    probe: {
      ...fakeProbe('linux'),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      isExecutable: (p) => p === script,
    },
  });
  assert.deepEqual(r, { ok: true, name: 'fake-term' });
  // Wait for the line, not the file: the shell's `>` creates out.txt before
  // echo writes into it.
  const written = () => fs.existsSync(out) && fs.readFileSync(out, 'utf8').endsWith('\n');
  for (let i = 0; i < 100 && !written(); i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(fs.readFileSync(out, 'utf8').trim(), `${fs.realpathSync(folder)}|${folder}|`);
  assert.deepEqual(await openTerminal(en, folder, { custom: 'nope', probe: fakeProbe('linux') }), {
    ok: false,
    reason: 'not-found',
    program: 'nope',
  });
  assert.deepEqual(await openTerminal(en, folder, { probe: fakeProbe('linux') }), {
    ok: false,
    reason: 'no-terminal',
  });
});
