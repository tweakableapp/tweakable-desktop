// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Claude Code's pinned private copy for the terminal preview (claude-code.ts).
// Locks in the rules: the per-platform binary Anthropic's own wrapper would
// pick, an install that targets exactly that platform (never -g, no scripts),
// and a launch env that isolates Claude Code from the user's own setup (own
// CLAUDE_CONFIG_DIR, updates off, no inherited API key / base URL /
// nested-session vars). The real npm download (~240 MB) is not run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CLAUDE_CODE_VERSION,
  claudeBinaryPath,
  claudeCodeEnv,
  bunPreloadOption,
  claudeCodePaths,
  claudeLaunchArgs,
  claudeCodeSystemPrompt,
  claudeCageEnv,
  claudeCageScope,
  claudeEgressHosts,
  CLAUDE_EGRESS_HOSTS,
  claudeInstallArgs,
  claudePlatform,
  findClaudeBinary,
  isClaudeModelArg,
  isClaudeOverrideEnv,
  isClaudeSignInUrl,
  claudeCallbackPort,
  claudeWinCageEnv,
  claudeWinCageScope,
  claudeMacCageScope,
  claudeMacDeveloperBin,
  CLAUDE_MAC_SYSTEM_READ,
  parseClaudeAuthStatus,
  claudeCredentialsPresent,
  claudeNeedsSignInCage,
  claudeOnboardingDone,
  claudeConfigWithTrust,
  claudeSessionFolders,
  claudeTrustKey,
  createForwarderFailureGate,
  createOnboardingRestartWatch,
  proxyEnvAtPort,
  WIN_FORWARDER_FAILURE,
} from '../src/claude-code.ts';

test('claudePlatform mirrors the wrapper: glibc / musl on Linux, claude.exe on Windows', () => {
  assert.deepEqual(claudePlatform('linux', 'x64', false), {
    os: 'linux',
    cpu: 'x64',
    libc: 'glibc',
    pkg: '@anthropic-ai/claude-code-linux-x64',
    bin: 'claude',
  });
  assert.equal(
    claudePlatform('linux', 'arm64', true)?.pkg,
    '@anthropic-ai/claude-code-linux-arm64-musl',
  );
  assert.equal(claudePlatform('linux', 'arm64', true)?.libc, 'musl');
  assert.equal(
    claudePlatform('darwin', 'arm64', false)?.pkg,
    '@anthropic-ai/claude-code-darwin-arm64',
  );
  assert.equal(claudePlatform('darwin', 'arm64', false)?.libc, null);
  assert.equal(claudePlatform('win32', 'x64', false)?.bin, 'claude.exe');
  assert.equal(claudePlatform('linux', 'ia32', false), null);
  assert.equal(claudePlatform('freebsd', 'x64', false), null);
});

test('claudeCodePaths: versioned install under tools/, config beside it', () => {
  const p = claudeCodePaths('/data/tweakable');
  assert.equal(p.toolsDir, path.join('/data/tweakable', 'tools', 'claude-code'));
  assert.equal(p.installDir, path.join(p.toolsDir, CLAUDE_CODE_VERSION));
  assert.equal(p.configDir, path.join('/data/tweakable', 'claude-code-config'));
});

test('findClaudeBinary finds only the platform package binary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-claude-code-'));
  try {
    const plat = claudePlatform('linux', 'x64', false);
    assert.ok(plat);
    assert.equal(findClaudeBinary(dir, plat), null);
    const bin = claudeBinaryPath(dir, plat);
    assert.equal(
      bin,
      path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code-linux-x64', 'claude'),
    );
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    assert.equal(findClaudeBinary(dir, plat), bin);
    assert.equal(findClaudeBinary(dir, null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claudeInstallArgs: pinned, --prefix (never -g), no scripts, exact platform', () => {
  const plat = claudePlatform('linux', 'x64', false);
  assert.ok(plat);
  const args = claudeInstallArgs('/p', '/c', plat);
  assert.equal(args[0], 'install');
  assert.ok(args.includes(`@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`));
  assert.deepEqual(args.slice(args.indexOf('--prefix'), args.indexOf('--prefix') + 2), [
    '--prefix',
    '/p',
  ]);
  assert.ok(args.includes('--ignore-scripts'));
  assert.ok(!args.includes('-g') && !args.includes('--global'));
  assert.ok(args.includes('--os=linux') && args.includes('--cpu=x64'));
  assert.ok(args.includes('--libc=glibc'));
  const mac = claudePlatform('darwin', 'arm64', false);
  assert.ok(mac);
  assert.ok(!claudeInstallArgs('/p', '/c', mac).some((a) => a.startsWith('--libc')));
});

test('claudeInstallArgs: any x.y.z version for an update; anything else refused', () => {
  const plat = claudePlatform('linux', 'x64', false)!;
  assert.ok(
    claudeInstallArgs('/p', '/c', plat, '2.1.289').includes('@anthropic-ai/claude-code@2.1.289'),
  );
  for (const bad of ['latest', '2.1', '2.1.289; rm -rf /', '../x', '']) {
    assert.throws(() => claudeInstallArgs('/p', '/c', plat, bad), bad);
  }
});

test('claudeCodeEnv isolates Claude Code from the user setup and freezes it', () => {
  const env = claudeCodeEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/u',
      TERM: 'xterm-256color',
      ANTHROPIC_BASE_URL: 'https://example.com',
      ANTHROPIC_MODEL: 'x',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CONFIG_DIR: '/home/u/.claude',
      CLAUDE_CODE_HARBOR_KITE: '1',
      CLAUDE_CODE_DISABLE_AGENT_VIEW: '0',
      CLAUDE_CODE_DISABLE_ARTIFACT: '0',
      CLAUDE_CODE_DISABLE_WORKFLOWS: '0',
      CLAUDE_CODE_DISABLE_CRON: '0',
    },
    '/data/claude-code-config',
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/u');
  assert.equal(env.TERM, 'xterm-256color');
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, '/data/claude-code-config');
  assert.equal(env.DISABLE_UPDATES, '1');
  assert.equal(env.DISABLE_AUTOUPDATER, '1');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  // Cross-session messaging (an inbox that injects user messages) off, whatever
  // the user set.
  assert.equal(env.CLAUDE_CODE_HARBOR_KITE, '0');
  assert.equal(claudeCodeEnv({}, 'C:\\cfg', 'win32').CLAUDE_CODE_HARBOR_KITE, '0');
  // Agent view / background sessions off (their daemon's socket cannot bind in
  // the cage).
  assert.equal(env.CLAUDE_CODE_DISABLE_AGENT_VIEW, '1');
  assert.equal(claudeCodeEnv({}, 'C:\\cfg', 'win32').CLAUDE_CODE_DISABLE_AGENT_VIEW, '1');
  // Off before they break: Artifact, Workflows, scheduled tasks - on every
  // platform, whatever the user set.
  for (const name of [
    'CLAUDE_CODE_DISABLE_AGENT_VIEW',
    'CLAUDE_CODE_DISABLE_ARTIFACT',
    'CLAUDE_CODE_DISABLE_WORKFLOWS',
    'CLAUDE_CODE_DISABLE_CRON',
  ]) {
    assert.equal(env[name], '1', name);
    for (const [cfg, platform] of [
      ['/cfg', 'linux'],
      ['/cfg', 'darwin'],
      ['C:\\cfg', 'win32'],
    ] as const) {
      assert.equal(claudeCodeEnv({}, cfg, platform)[name], '1', `${platform} ${name}`);
    }
  }
});

test('isClaudeOverrideEnv targets Claude / Anthropic vars only', () => {
  for (const n of [
    'ANTHROPIC_API_KEY',
    'anthropic_auth_token',
    'CLAUDECODE',
    'CLAUDE_CODE_USE_BEDROCK',
  ]) {
    assert.equal(isClaudeOverrideEnv(n), true, n);
  }
  for (const n of ['PATH', 'HOME', 'DISPLAY', 'MY_CLAUDE', 'TERM']) {
    assert.equal(isClaudeOverrideEnv(n), false, n);
  }
});

test('claudeLaunchArgs: the permission mode setting maps to --permission-mode (ask = no flag)', () => {
  const mode = (permissionMode?: string) => {
    const args = claudeLaunchArgs({ settingsFile: null, model: '', effort: '', permissionMode });
    const i = args.indexOf('--permission-mode');
    return i < 0 ? null : args[i + 1];
  };
  assert.equal(mode(), 'acceptEdits');
  assert.equal(mode('acceptEdits'), 'acceptEdits');
  assert.equal(mode('auto'), 'auto');
  assert.equal(mode('bypass'), 'bypassPermissions');
  // Ask every time = Claude Code's own default: no flag at all (independent of
  // that mode's name).
  assert.equal(mode('ask'), null);
  // An unknown / raw Claude Code value never passes through: back to the
  // default.
  assert.equal(mode('bypassPermissions'), 'acceptEdits');
  assert.equal(mode('--dangerously-skip-permissions'), 'acceptEdits');
});

test('claudeLaunchArgs: hook settings, user-only sources, app instructions, acceptEdits, model + effort', () => {
  // (+ no Bash tool on Windows - claudeLaunchArgs follows the running platform
  // by default.)
  const SRC = [
    '--setting-sources',
    'user',
    process.platform === 'win32'
      ? '--disallowedTools=Bash,EnterWorktree,ExitWorktree'
      : '--disallowedTools=EnterWorktree,ExitWorktree',
  ];
  // File edits without Claude Code's own prompt: Tweakable's review + Apply is
  // the approval.
  const PERM = ['--permission-mode', 'acceptEdits'];
  assert.deepEqual(
    claudeLaunchArgs({
      settingsFile: '/h/s.json',
      appendPromptFile: '/cfg/tweakable-app-instructions.md',
      model: 'claude-opus-5-5',
      effort: 'high',
    }),
    [
      '--settings',
      '/h/s.json',
      ...SRC,
      '--append-system-prompt-file',
      '/cfg/tweakable-app-instructions.md',
      ...PERM,
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
    ],
  );
  // Never the project / local settings files - even with nothing else to pass.
  assert.deepEqual(claudeLaunchArgs({ settingsFile: null, model: ' opus ', effort: 'max' }), [
    ...SRC,
    ...PERM,
    '--model',
    'opus',
    '--effort',
    'max',
  ]);
  // History: Claude Code's own session picker.
  assert.deepEqual(claudeLaunchArgs({ settingsFile: null, model: '', effort: '', resume: true }), [
    ...SRC,
    ...PERM,
    '--resume',
  ]);
  // An empty / odd model and an unknown effort are left to Claude Code's own
  // defaults.
  assert.deepEqual(claudeLaunchArgs({ settingsFile: null, model: '', effort: 'huge' }), [
    ...SRC,
    ...PERM,
  ]);
  assert.deepEqual(
    claudeLaunchArgs({ settingsFile: null, model: '--dangerously-skip-permissions', effort: '' }),
    [...SRC, ...PERM],
  );
});

test('claudeLaunchArgs: one --add-dir per extra folder; its start passes the uploads + the run scratch', () => {
  // Read without Claude Code's "allow?" prompt: the pasted / dropped files and
  // the run scratch (the repro screenshots + the app log - asked before each
  // read until core 1.0.401, the Mac re-check).
  const args = claudeLaunchArgs({
    settingsFile: null,
    model: '',
    effort: '',
    addDirs: ['/data/uploads', '/apps/x/run-scratch'],
    platform: 'linux',
  });
  const at = args.indexOf('--add-dir');
  assert.deepEqual(args.slice(at, at + 4), [
    '--add-dir',
    '/data/uploads',
    '--add-dir',
    '/apps/x/run-scratch',
  ]);
  assert.equal(args.filter((a) => a === '--add-dir').length, 2);

  // Its start (terminal-agents.ts prepareClaudeStart): the two folders go
  // through claudeSessionFolders, whose result feeds BOTH the --add-dir list
  // and the trust (2.1.326: an untrusted --add-dir folder opens a screen at
  // the start).
  const start = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'terminal-agents.ts'),
    'utf8',
  );
  assert.match(start, /readDirs: \[uploadsDir, session\.runScratchDir\]/);
  assert.match(start, /addDirs: folders\.addDirs/);
  assert.match(start, /writeClaudeTrust\(configDir, folders\.trusted\)/);
});

test('Windows: PowerShell instead of Bash (env + flag), never elsewhere', () => {
  assert.equal(claudeCodeEnv({}, 'C:\\cfg', 'win32').CLAUDE_CODE_USE_POWERSHELL_TOOL, '1');
  assert.equal(claudeCodeEnv({}, '/cfg', 'linux').CLAUDE_CODE_USE_POWERSHELL_TOOL, undefined);
  // A user's own CLAUDE_CODE_* value never wins over ours (it is stripped
  // first).
  assert.equal(
    claudeCodeEnv({ CLAUDE_CODE_USE_POWERSHELL_TOOL: '0' }, 'C:\\cfg', 'win32')
      .CLAUDE_CODE_USE_POWERSHELL_TOOL,
    '1',
  );
  // No cmd.exe launcher around its PowerShell commands (cmd crashes on
  // redirects in the cage).
  assert.equal(
    claudeCodeEnv({}, 'C:\\cfg', 'win32').CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER,
    '1',
  );
  assert.equal(
    claudeCodeEnv({}, '/cfg', 'linux').CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER,
    undefined,
  );
  // The realpath fallback preload: Windows only, and only when the core gives
  // one.
  const opt = '--preload C:/T/realpath-fallback.js';
  assert.equal(claudeCodeEnv({}, 'C:\\cfg', 'win32', opt).BUN_OPTIONS, opt);
  assert.equal(claudeCodeEnv({}, 'C:\\cfg', 'win32').BUN_OPTIONS, undefined);
  assert.equal(claudeCodeEnv({}, '/cfg', 'linux', opt).BUN_OPTIONS, undefined);
  // No IDE process probe (it hangs in the cage), and no IDE auto-connect.
  const win = claudeCodeEnv({}, 'C:\\cfg', 'win32');
  assert.equal(win.FORCE_CODE_TERMINAL, '1');
  assert.equal(win.CLAUDE_CODE_AUTO_CONNECT_IDE, 'false');
  const linux = claudeCodeEnv({}, '/cfg', 'linux');
  assert.equal(linux.FORCE_CODE_TERMINAL, undefined);
  assert.equal(linux.CLAUDE_CODE_AUTO_CONNECT_IDE, undefined);
  const args = (platform: NodeJS.Platform) =>
    claudeLaunchArgs({ settingsFile: null, model: '', effort: '', platform });
  assert.deepEqual(args('win32'), [
    '--setting-sources',
    'user',
    '--disallowedTools=Bash,EnterWorktree,ExitWorktree',
    '--permission-mode',
    'acceptEdits',
  ]);
  // Elsewhere only the worktree tools - one argv element (a separate value list
  // would swallow a prompt argument right after it).
  for (const platform of ['linux', 'darwin'] as const) {
    assert.ok(args(platform).includes('--disallowedTools=EnterWorktree,ExitWorktree'), platform);
    assert.ok(!args(platform).includes('--disallowedTools'), platform);
  }
});

test('claudeWinCageScope: the active scope + install (read) + config (read/write) + core folders', () => {
  const base = {
    level: 'confined',
    unconfined: false,
    read: ['C:\\core', 'C:\\app'],
    write: ['C:\\app'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  } as unknown as Parameters<typeof claudeWinCageScope>[0];
  const s = claudeWinCageScope(base, {
    installDir: 'C:\\data\\tools\\claude-code\\2.1.285',
    configDir: 'C:\\data\\claude-code-config',
    extraRead: ['C:\\tmp\\hooks', 'C:\\app'],
  });
  assert.deepEqual(s.read, [
    'C:\\core',
    'C:\\app',
    'C:\\data\\tools\\claude-code\\2.1.285',
    'C:\\data\\claude-code-config',
    'C:\\tmp\\hooks',
  ]);
  assert.deepEqual(s.write, ['C:\\app', 'C:\\data\\claude-code-config']);
  assert.deepEqual(s.hosts, claudeEgressHosts(['registry.npmjs.org']));
  assert.equal(s.unconfined, false);
});

test('claudeWinCageEnv: the profile folders in the run scratch, node off the drive root', () => {
  const scratch = path.join(os.tmpdir(), 'scratch');
  const env = claudeWinCageEnv(scratch);
  assert.equal(env.USERPROFILE, scratch);
  assert.equal(env.APPDATA, path.join(scratch, 'AppData', 'Roaming'));
  assert.equal(env.LOCALAPPDATA, path.join(scratch, 'AppData', 'Local'));
  assert.equal(env.TEMP, scratch);
  assert.equal(env.TMP, scratch);
  assert.equal(env.npm_config_cache, path.join(scratch, 'npm-cache'));
  assert.equal(env.NODE_OPTIONS, '--preserve-symlinks --preserve-symlinks-main');
});

test('proxyEnvAtPort: only the proxy URLs move to the forwarder port, token kept', () => {
  // The broker's own URL shape (egress-broker.ts):
  // http://proxy:<token>@host:port.
  const url = 'http://proxy:t0k3n@127.0.0.1:41000';
  const moved = proxyEnvAtPort(
    { HTTPS_PROXY: url, http_proxy: url, ALL_PROXY: url, NO_PROXY: '', OTHER: url },
    52000,
  );
  assert.equal(moved.HTTPS_PROXY, 'http://proxy:t0k3n@127.0.0.1:52000');
  assert.equal(moved.http_proxy, 'http://proxy:t0k3n@127.0.0.1:52000');
  assert.equal(moved.ALL_PROXY, 'http://proxy:t0k3n@127.0.0.1:52000');
  assert.equal(moved.NO_PROXY, '');
  assert.equal(moved.OTHER, url);
});

test('createForwarderFailureGate: holds only the helper failure, releases anything else at once', () => {
  // ConPTY's opening sequences, then the helper's failure line: all held,
  // failed() = retry.
  const g = createForwarderFailureGate();
  assert.equal(g.push('\x1b[?9001h\x1b[?1004h'), '');
  assert.equal(g.push('\x1b[?25l' + WIN_FORWARDER_FAILURE.slice(0, 10)), '');
  assert.equal(
    g.push(WIN_FORWARDER_FAILURE.slice(10) + ' error listen 127.0.0.1:5 failed\r\n'),
    '',
  );
  assert.equal(g.failed(), true);
  // Claude Code's first output: released with what was held, then passed
  // straight through.
  const ok = createForwarderFailureGate();
  assert.equal(ok.push('\x1b[?9001h'), '');
  assert.equal(ok.push('\x1b[2J Welcome'), '\x1b[?9001h\x1b[2J Welcome');
  assert.equal(ok.push('more'), 'more');
  assert.equal(ok.failed(), false);
  // An exit before any text: whatever was held is handed back.
  const quiet = createForwarderFailureGate();
  quiet.push('\x1b[?25h');
  assert.equal(quiet.failed(), false);
  assert.equal(quiet.release(), '\x1b[?25h');
});

test('createOnboardingRestartWatch: raw mode off then on before the first prompt = restart, once', () => {
  // Real Claude Code 2.1.286 output (Windows PTY log): its start, a focus-in
  // re-enable, then leaving the sign-in screen (off) and entering the REPL
  // (on).
  const w = createOnboardingRestartWatch();
  assert.equal(w.output('\x1b[?2004h\x1b[?2031h\x1b[?1004h'), false);
  assert.equal(w.output('\x1b[?2004h\x1b[<u\x1b[>5u\x1b[>4;2m'), false);
  assert.equal(w.output('\x1b[>4m\x1b[<u\x1b[?2031l\x1b[?2004l'), false);
  assert.equal(w.output('\x1b[?2004h\x1b[?2031h'), true);
  // Once only: the restarted session's own switches never trigger again.
  assert.equal(w.output('\x1b[?2004l'), false);
  assert.equal(w.output('\x1b[?2004h'), false);
  // The off / on pair in one chunk, and split across chunks mid-sequence.
  const one = createOnboardingRestartWatch();
  assert.equal(one.output('\x1b[?2004h ... \x1b[?2004l\x1b[?2004h'), true);
  const split = createOnboardingRestartWatch();
  assert.equal(split.output('\x1b[?2004h'), false);
  assert.equal(split.output('text\x1b[?20'), false);
  assert.equal(split.output('04l more \x1b'), false);
  assert.equal(split.output('[?2004h'), true);
  // A normal start then exit (off with no on again): nothing.
  const exit = createOnboardingRestartWatch();
  exit.output('\x1b[?2004h');
  assert.equal(exit.output('\x1b[?1006l\x1b[?2031l\x1b[?2004l\x1b[<u'), false);
  // After the first prompt, a switch (an editor, a sub-screen) is never
  // restarted: it would end a session.
  const later = createOnboardingRestartWatch();
  later.output('\x1b[?2004h');
  later.promptSubmitted();
  assert.equal(later.output('\x1b[?2004l\x1b[?2004h'), false);
});

test('claudeCodeSystemPrompt: built-in, apply mode, audience, shared folders, then AGENTS.md', () => {
  const t = claudeCodeSystemPrompt({
    builtIn: 'BUILT-IN',
    applyMode: 'MODE',
    audience: '# Who you are talking to\n\nLEVEL',
    shared: '',
    appInstructions: '# App instructions\nA notes app.',
  });
  assert.equal(
    t,
    "BUILT-IN\n\nMODE\n\n# Who you are talking to\n\nLEVEL\n\n---\n\n# This app's instructions (AGENTS.md)\n\n# App instructions\nA notes app.\n",
  );
  // Empty parts are left out (no AGENTS.md, no shared folders).
  assert.equal(
    claudeCodeSystemPrompt({
      builtIn: 'B',
      applyMode: 'M',
      audience: 'A',
      shared: 'S',
      appInstructions: ' ',
    }),
    'B\n\nM\n\nA\n\nS\n',
  );
});

test("the terminal agents' built-in instructions ship and state the contract", () => {
  // One file for Claude Code and Codex (agentCliInstructions in agent-cli.ts
  // fills the placeholders).
  const md = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'assets', 'agent-cli-instructions.md'),
    'utf8',
  );
  assert.ok(md.includes('{{terminal}}') && md.includes('{{vendor}}'), 'the agent placeholders');
  assert.ok(!/Claude|Anthropic|Codex|OpenAI/.test(md), 'no vendor named outside the placeholders');
  for (const must of [
    'malleable app',
    'Do NOT use git',
    'apply mode',
    'sandbox',
    'install a package BEFORE you import it',
    'The assistant must stay reachable',
    'tweakable.json',
  ])
    assert.ok(md.includes(must), must);
  assert.ok(!/[\u2013\u2014]/.test(md), 'no en / em dash (repo rule)');
});

test('both built-in instructions open with the never-escape-the-sandbox rule', () => {
  const assets = path.join(import.meta.dirname, '..', 'assets');
  for (const file of ['built-in-agents.md', 'agent-cli-instructions.md']) {
    const md = fs.readFileSync(path.join(assets, file), 'utf8');
    const at = md.indexOf('**HARD RULE - never try to escape your sandbox.**');
    // Among the very first instructions: right after the opening paragraph.
    assert.ok(at > 0 && at === md.indexOf('\n\n') + 2, file);
    assert.match(md, /\*\*Unconfined\*\* level in\s+Settings > Containment/, file);
    assert.match(md, /never push\s+them toward it/, file);
  }
});

test('the Windows part of the instructions ships and says PowerShell, not Bash', () => {
  // Appended on Windows only (assistant.ts readClaudeCodeInstructions).
  const md = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'assets', 'claude-code-instructions-windows.md'),
    'utf8',
  );
  for (const must of [
    'Windows PowerShell 5.1',
    'no Bash',
    '&&',
    'Set-Location',
    'npm',
    '$env:TEMP',
    'path.join',
  ])
    assert.ok(md.includes(must), must);
  // The cage-pipe-shim (native/sandbox-helper/BUILD.md) keeps a caged spawn
  // from hanging, so the instructions do not warn the agent off its build
  // tools.
  assert.ok(
    !/child process|hang forever/i.test(md),
    'no "do not run Node tools that spawn" instruction',
  );
  assert.ok(md.startsWith('## On Windows'), 'a section of its own after the common contract');
  assert.ok(!/[\u2013\u2014]/.test(md), 'no en / em dash (repo rule)');
});

test('isClaudeModelArg: aliases and full names, never a flag or spaces', () => {
  for (const m of [
    'opus',
    'sonnet',
    'fable',
    'claude-opus-5-5',
    'claude-opus-5-5[1m]',
    'claude-haiku-4-5-20251001',
  ])
    assert.equal(isClaudeModelArg(m), true, m);
  for (const m of ['', '-x', '--model', 'opus sonnet', 'a;b', 'x'.repeat(101), 'opus[1m][2m]'])
    assert.equal(isClaudeModelArg(m), false, m);
});

test('claudeCageScope: the app scope + system software read-only + its own config folder', () => {
  const base = {
    level: 'confined' as const,
    unconfined: false,
    read: ['/core', '/apps/a', '/scratch'],
    write: ['/apps/a', '/scratch'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  };
  const realDirs = new Set(['/lib', '/bin']); // a non-merged-/usr distro (partly)
  const s = claudeCageScope(base, {
    installDir: '/data/tools/claude-code/2.1.285',
    configDir: '/data/claude-code-config',
    extraRead: ['/tmp/tweakable-hooks-x'],
    isRealDir: (p) => realDirs.has(p),
  });
  assert.deepEqual(s.read, [
    '/core',
    '/apps/a',
    '/scratch',
    '/usr',
    '/etc',
    '/proc',
    '/dev/urandom',
    '/bin',
    '/lib',
    '/data/tools/claude-code/2.1.285',
    '/data/claude-code-config',
    '/tmp/tweakable-hooks-x',
  ]);
  // Writable: ONLY the app, the scratch, its config folder and /dev/null -
  // never a system path.
  assert.deepEqual(s.write, ['/apps/a', '/scratch', '/data/claude-code-config', '/dev/null']);
  assert.equal(s.unconfined, false);
  assert.deepEqual(s.hosts, ['registry.npmjs.org', ...CLAUDE_EGRESS_HOSTS]);
  // The user's home is never granted.
  for (const p of [...s.read, ...s.write]) assert.ok(!p.startsWith('/home'), p);
});

test('claudeEgressHosts adds Anthropic to the scope hosts once', () => {
  assert.deepEqual(claudeEgressHosts(['*']), ['*', ...CLAUDE_EGRESS_HOSTS]);
  assert.deepEqual(claudeEgressHosts(['api.anthropic.com']), CLAUDE_EGRESS_HOSTS);
});

test('claudeCageEnv: proxy to the broker, scratch as HOME / TMP, npm scripts off', () => {
  const base = {
    HTTPS_PROXY: 'http://proxy:t@127.0.0.1:9',
    HOME: '/scratch',
    TMPDIR: '/scratch',
    CLAUDE_CODE_TMPDIR: '/scratch',
    npm_config_ignore_scripts: 'true',
  };
  const proxy = { HTTPS_PROXY: 'http://proxy:t@127.0.0.1:9' };
  assert.deepEqual(claudeCageEnv(proxy, '/scratch', 'linux'), base);
  assert.deepEqual(claudeCageEnv(proxy, '/scratch', 'darwin'), base);

  // Windows only: the shim's job per command, so Claude Code's taskkill stops
  // a command's whole tree.
  assert.deepEqual(claudeCageEnv(proxy, '/scratch', 'win32'), {
    ...base,
    CAGE_SHIM_COMMAND_JOBS: '1',
  });
});

test("isClaudeSignInUrl: only Anthropic's OAuth sign-in page, over plain https", () => {
  const ok = [
    // Claude Code 2.1.285's own sign-in URL (claude.ai login), and its Console
    // login.
    'https://claude.com/cai/oauth/authorize?code=true&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A46499%2Fcallback',
    'https://claude.ai/oauth/authorize?code=true',
    'https://platform.claude.com/oauth/authorize?x=1',
  ];
  for (const u of ok) assert.equal(isClaudeSignInUrl(u), true, u);
  const bad = [
    'http://claude.com/cai/oauth/authorize', // not https
    'https://claude.com.evil.example/cai/oauth/authorize', // look-alike host
    'https://evil.example/cai/oauth/authorize?r=https://claude.com',
    'https://api.anthropic.com/cai/oauth/authorize', // an Anthropic host, but not a sign-in host
    'https://claude.com/', // any other page
    'https://claude.com/cai/oauth/authorize/extra',
    'https://user:pw@claude.com/cai/oauth/authorize',
    'https://claude.com:8443/cai/oauth/authorize',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
    'https://claude.com/cai/oauth/authorize?' + 'a'.repeat(4000),
  ];
  for (const u of bad) assert.equal(isClaudeSignInUrl(u), false, u);
});

test('claudeCallbackPort: the loopback port a sign-in URL redirects to, else null', () => {
  const signIn = (redirect: string) =>
    `https://claude.com/cai/oauth/authorize?code=true&redirect_uri=${encodeURIComponent(redirect)}&state=s`;
  assert.equal(claudeCallbackPort(signIn('http://localhost:46499/callback')), 46499);
  assert.equal(claudeCallbackPort(signIn('http://127.0.0.1:5000/callback')), 5000);
  // Anthropic's own code page (the paste-the-code flow): nothing to relay.
  assert.equal(claudeCallbackPort(signIn('https://platform.claude.com/oauth/code/callback')), null);
  assert.equal(claudeCallbackPort(signIn('http://evil.example:80/callback')), null);
  assert.equal(claudeCallbackPort(signIn('http://localhost/callback')), null);
  assert.equal(claudeCallbackPort('https://claude.com/cai/oauth/authorize?code=true'), null);
  // Not a sign-in URL at all: never a port.
  assert.equal(
    claudeCallbackPort(
      'https://evil.example/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5000',
    ),
    null,
  );
});

test('bunPreloadOption: forward slashes, never a path Bun would split or drop', () => {
  assert.equal(
    bunPreloadOption('C:\\Users\\me\\AppData\\Local\\Temp\\h\\realpath-fallback.js'),
    '--preload C:/Users/me/AppData/Local/Temp/h/realpath-fallback.js',
  );
  assert.equal(bunPreloadOption('C:\\Users\\Jean Dupont\\h\\r.js'), null);
  assert.equal(bunPreloadOption("C:\\it's\\r.js"), null);
  assert.equal(bunPreloadOption('relative\\r.js'), null);
  assert.equal(bunPreloadOption(''), null);
});

// The preload itself (assets/claude-code-win-realpath.js), in a child node
// posing as win32 whose native realpath is refused like Bun's in the
// AppContainer: every form falls back to the JS walk, other errors pass
// through, and it marks itself + cleans its variables.
test('the Windows realpath fallback preload resolves refused paths and nothing else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-rpf-'));
  try {
    const real = fs.realpathSync(dir);
    fs.mkdirSync(path.join(real, 'sub'));
    fs.symlinkSync(path.join(real, 'sub'), path.join(real, 'link'), 'junction');
    const mark = path.join(real, 'mark');
    const asset = path.join(import.meta.dirname, '..', 'assets', 'claude-code-win-realpath.js');
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const fs = require('node:fs');
      const src = fs.readFileSync(${JSON.stringify(asset)}, 'utf8');
      const eperm = () => Object.assign(new Error('refused'), { code: 'EPERM' });
      const no = () => { throw eperm(); };
      fs.realpathSync = Object.assign(no, { native: no });
      const cbNo = (p, o, cb) => (cb || o)(eperm());
      fs.realpath = Object.assign(cbNo, { native: cbNo });
      fs.promises.realpath = async () => { throw eperm(); };
      (0, eval)(src); // not require(): module loading itself goes through realpath
      const out = {};
      const want = ${JSON.stringify(path.join(real, 'sub'))};
      out.sync = fs.realpathSync(${JSON.stringify(path.join(real, 'link'))}) === want;
      out.native = fs.realpathSync.native(${JSON.stringify(path.join(real, 'sub'))}) === want;
      out.buffer = Buffer.isBuffer(fs.realpathSync(want, 'buffer'));
      out.root = fs.realpathSync(require('node:path').parse(want).root).length > 0;
      try { fs.realpathSync(want + '-missing'); } catch (e) { out.missing = e.code; }
      out.env = [process.env.BUN_OPTIONS, process.env.TWEAKABLE_PRELOAD_MARK];
      fs.realpath(want, (e, r) => {
        out.cb = !e && r === want;
        fs.promises.realpath(${JSON.stringify(path.join(real, 'link'))}).then((r) => {
          out.promise = r === want;
          console.log(JSON.stringify(out));
        });
      });`;
    const r = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, BUN_OPTIONS: '--preload x', TWEAKABLE_PRELOAD_MARK: mark },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      sync: true,
      native: true,
      buffer: true,
      root: true,
      missing: 'ENOENT',
      env: [null, null],
      cb: true,
      promise: true,
    });
    assert.equal(fs.readFileSync(mark, 'utf8'), 'realpath-fallback\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claudeMacCageScope: the active scope + system folders + developer folder + install + config', () => {
  const base = {
    level: 'confined',
    unconfined: false,
    read: ['/core', '/app'],
    write: ['/app', '/scratch'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  } as unknown as Parameters<typeof claudeMacCageScope>[0];
  const s = claudeMacCageScope(base, {
    installDir: '/data/tools/claude-code/2.1.287',
    configDir: '/data/claude-code-config',
    extraRead: ['/tmp/hooks', '/app'],
    developerDir: '/Library/Developer/CommandLineTools',
  });
  assert.deepEqual(s.read, [
    '/core',
    '/app',
    ...CLAUDE_MAC_SYSTEM_READ,
    '/Library/Developer/CommandLineTools',
    '/data/tools/claude-code/2.1.287',
    '/data/claude-code-config',
    '/tmp/hooks',
  ]);
  assert.deepEqual(s.write, ['/app', '/scratch', '/data/claude-code-config']);
  assert.deepEqual(s.hosts, claudeEgressHosts(['registry.npmjs.org']));
  // Never the user's own data: no home folder, no Keychains, no wholesale
  // /Library or /System.
  for (const p of s.read) assert.ok(!/^\/(Users|System|Library)$/.test(p), p);
  assert.ok(
    !claudeMacCageScope(base, { installDir: '/i', configDir: '/c' }).read.some((p) =>
      p.startsWith('/Library'),
    ),
  );
});

test('claudeMacDeveloperBin: the developer folder usr/bin, or nothing', () => {
  assert.equal(
    claudeMacDeveloperBin('/Library/Developer/CommandLineTools'),
    path.join('/Library/Developer/CommandLineTools', 'usr', 'bin'),
  );
  assert.equal(claudeMacDeveloperBin(null), null);
});

test('parseClaudeAuthStatus: loggedIn from `claude auth status --json`, null when unusable', () => {
  assert.equal(
    parseClaudeAuthStatus('{\n  "loggedIn": false,\n  "authMethod": "none"\n}\n'),
    false,
  );
  assert.equal(parseClaudeAuthStatus('noise\n{"loggedIn":true,"authMethod":"claude.ai"}'), true);
  assert.equal(parseClaudeAuthStatus(''), null);
  assert.equal(parseClaudeAuthStatus('{"loggedIn":"yes"}'), null);
  assert.equal(parseClaudeAuthStatus('{not json}'), null);
});

test('claudeNeedsSignInCage: signed out, or onboarding (with its login step) ahead; unknown = strict', () => {
  assert.equal(claudeNeedsSignInCage(false, true), true);
  assert.equal(claudeNeedsSignInCage(false, false), true);
  assert.equal(claudeNeedsSignInCage(true, false), true);
  assert.equal(claudeNeedsSignInCage(true, true), false);
  // The status check failed: never listen while it may be signed in.
  assert.equal(claudeNeedsSignInCage(null, false), false);
  assert.equal(claudeNeedsSignInCage(null, true), false);
});

test('claudeOnboardingDone / claudeCredentialsPresent: read from the config folder, false when unreadable', () => {
  const files: Record<string, string> = {};
  const read = (p: string) => {
    const name = path.basename(p);
    if (!(name in files)) throw new Error('ENOENT');
    return files[name];
  };
  assert.equal(claudeOnboardingDone('/cfg', read), false);
  assert.equal(claudeCredentialsPresent('/cfg', read), false);
  files['.claude.json'] = '{"hasCompletedOnboarding":false}';
  files['.credentials.json'] = '{}';
  assert.equal(claudeOnboardingDone('/cfg', read), false);
  assert.equal(claudeCredentialsPresent('/cfg', read), false);
  files['.claude.json'] = '{"hasCompletedOnboarding":true,"theme":"dark"}';
  files['.credentials.json'] = '{"claudeAiOauth":{"accessToken":"x"}}';
  assert.equal(claudeOnboardingDone('/cfg', read), true);
  assert.equal(claudeCredentialsPresent('/cfg', read), true);
  files['.claude.json'] = '{not json';
  assert.equal(claudeOnboardingDone('/cfg', read), false);
});

// A new app folder would open Claude Code on its "Trust this folder?" screen,
// and a request pasted meanwhile would be swallowed by its menu. So the core
// pre-trusts the folder in .claude.json.
test('claudeConfigWithTrust: trusts the folders, keeps every other field, never rewrites an unreadable file', () => {
  // No file yet (Claude Code's first start): a file with just the trust.
  const fresh = JSON.parse(claudeConfigWithTrust('', ['/apps/a', '/repo'])!) as {
    projects: Record<string, { hasTrustDialogAccepted: boolean }>;
  };
  assert.deepEqual(fresh, {
    projects: {
      '/apps/a': { hasTrustDialogAccepted: true },
      '/repo': { hasTrustDialogAccepted: true },
    },
  });
  // Claude Code's own file: its fields (sign-in onboarding, other projects)
  // kept; an entry it made itself (`false` by default) is set, its other fields
  // kept.
  const own = JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'dark',
    projects: {
      '/other': { hasTrustDialogAccepted: false, allowedTools: ['x'] },
      '/apps/a': { hasTrustDialogAccepted: false, allowedTools: [], lastCost: 1 },
    },
  });
  const merged = JSON.parse(claudeConfigWithTrust(own, ['/apps/a'])!) as Record<string, unknown>;
  assert.deepEqual(merged, {
    hasCompletedOnboarding: true,
    theme: 'dark',
    projects: {
      '/other': { hasTrustDialogAccepted: false, allowedTools: ['x'] },
      '/apps/a': { hasTrustDialogAccepted: true, allowedTools: [], lastCost: 1 },
    },
  });
  // Already trusted: nothing to write.
  assert.equal(claudeConfigWithTrust(JSON.stringify(merged), ['/apps/a']), null);
  // A file that does not parse (or is not an object) is Claude Code's to fix:
  // never overwritten.
  assert.equal(claudeConfigWithTrust('{not json', ['/apps/a']), null);
  assert.equal(claudeConfigWithTrust('[1]', ['/apps/a']), null);
});

test('claudeSessionFolders: every --add-dir folder is trusted too, as given and by its real path', () => {
  const links: Record<string, string> = { '/store/link/run-scratch': '/data/run-scratch' };
  const realpath = (p: string): string => {
    if (p === '/gone') throw new Error('ENOENT');
    return links[p] ?? p;
  };
  const folders = claudeSessionFolders({
    appDir: '/apps/a',
    trustRoot: '/apps',
    readDirs: ['/store/uploads', '/store/link/run-scratch', '/gone'],
    realpath,
  });
  // The --add-dir list is the read folders, unchanged and in order.
  assert.deepEqual(folders.addDirs, ['/store/uploads', '/store/link/run-scratch', '/gone']);
  // Trusted: the app folder, its root, then each read folder (a link's target
  // too, a folder that cannot be resolved as given) - no duplicate.
  assert.deepEqual(folders.trusted, [
    '/apps/a',
    '/apps',
    '/store/uploads',
    '/store/link/run-scratch',
    '/data/run-scratch',
    '/gone',
  ]);
  for (const dir of folders.addDirs) assert.ok(folders.trusted.includes(dir), dir);
  // No read folder: only the app's own trust.
  assert.deepEqual(
    claudeSessionFolders({ appDir: '/apps/a', trustRoot: '/apps/a', readDirs: [], realpath }),
    { addDirs: [], trusted: ['/apps/a'] },
  );
});

test('claudeTrustKey: the path as Claude Code keys it - forward slashes on Windows only', () => {
  assert.equal(claudeTrustKey('C:\\Users\\me\\app', 'win32'), 'C:/Users/me/app');
  assert.equal(claudeTrustKey('/home/me/app', 'linux'), '/home/me/app');
  assert.equal(claudeTrustKey('/Users/me/a\\b', 'darwin'), '/Users/me/a\\b');
});

test("claudeLaunchArgs: Codex's 'ultra' effort (one shared setting) runs as max", () => {
  const args = claudeLaunchArgs({ settingsFile: null, model: '', effort: 'ultra' });
  assert.deepEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), [
    '--effort',
    'max',
  ]);
});
