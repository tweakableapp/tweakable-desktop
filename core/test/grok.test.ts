// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// xAI's Grok Build CLI for the terminal panel (grok.ts). Locks in what
// measuring Grok 1.0.97 showed: one static binary per platform under xAI's
// file names, an env that isolates Grok from the user's own setup (HOME
// included - its compat switches alone do not keep ~/.claude out) with every
// off switch set, launch flags that hand security to our cage and remove the
// tools we turn off, the effort names it accepts, the sign-in pages it opens
// through $BROWSER, and the `grok models` output. The real download (~62 MB)
// is not run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GROK_CONTEXT_HOOK,
  GROK_HOOK_EVENTS,
  GROK_READY_HOOK,
  GROK_TRUST_FILE,
  grokTrustFilePath,
  grokTrustedFoldersWithTrust,
  tomlBasicString,
  GROK_HOOK_FLAG,
  GROK_HOOK_TIMEOUT_S,
  grokHookFilePath,
  grokHookFileText,
  grokHookHandler,
  writeGrokHookFile,
  GROK_DISALLOWED_TOOLS,
  GROK_DOWNLOAD_BASES,
  GROK_EFFORT_LEVELS,
  GROK_EGRESS_HOSTS,
  GROK_HOOK_SIGNALS,
  GROK_MODELS_ARGS,
  GROK_OFF_ENV,
  GROK_PLATFORMS,
  GROK_VERSION,
  GROK_AUTH_FILE,
  GROK_LOGIN_ARGS,
  GROK_LOGIN_DIR_PREFIX,
  GROK_MAC_SHELL,
  GROK_MAC_SSH_HINT,
  GROK_PROMPT_HISTORY,
  GROK_SESSIONS_DIR,
  grokLastPromptedSession,
  isGrokSessionId,
  GROK_MAC_ZSHRC,
  currentGrokPlatform,
  grokMacCageScope,
  grokWinCageScope,
  grokDeviceCodeWatcher,
  grokDeviceUrl,
  GROK_DEVICE_PROMPT,
  grokMacZshrc,
  grokSignInPrompt,
  grokSignedInFromModels,
  grokSignedInRenewed,
  moveGrokLogin,
  removeStaleGrokLogins,
  writeGrokMacZshrc,
  findGrokBinary,
  grokBinaryPath,
  grokCageEnv,
  grokCageScope,
  grokCallbackPort,
  grokDownloadUrl,
  grokEffortArg,
  grokEgressHosts,
  grokEnv,
  grokLaunchArgs,
  grokPaths,
  grokPlatform,
  grokUserHome,
  isGrokModelArg,
  isGrokOverrideEnv,
  isGrokSignInUrl,
  isGrokVersion,
  parseGrokModels,
  parseGrokVersion,
} from '../src/grok.ts';
import { agentWinTempDir } from '../src/agent-cli.ts';
import { CAGED_REALPATH_FLAGS } from '../src/node-runtime.ts';

test('the pin is a plain X.Y.Z version', () => {
  assert.ok(isGrokVersion(GROK_VERSION));
  assert.ok(isGrokVersion('1.0.97'));
  for (const v of ['1.0.98-alpha', '1.0', 'v1.0.97', '', ' 1.0.97', 1, null]) {
    assert.equal(isGrokVersion(v), false, String(v));
  }
});

test('grokPlatform uses xAI file names: six builds, .exe on Windows only', () => {
  assert.deepEqual(grokPlatform('linux', 'x64'), { os: 'linux', cpu: 'x86_64', bin: 'grok' });
  assert.deepEqual(grokPlatform('linux', 'arm64'), { os: 'linux', cpu: 'aarch64', bin: 'grok' });
  assert.deepEqual(grokPlatform('darwin', 'arm64'), { os: 'macos', cpu: 'aarch64', bin: 'grok' });
  assert.deepEqual(grokPlatform('darwin', 'x64'), { os: 'macos', cpu: 'x86_64', bin: 'grok' });
  assert.deepEqual(grokPlatform('win32', 'x64'), {
    os: 'windows',
    cpu: 'x86_64',
    bin: 'grok.exe',
  });
  assert.deepEqual(grokPlatform('win32', 'arm64'), {
    os: 'windows',
    cpu: 'aarch64',
    bin: 'grok.exe',
  });
  assert.equal(grokPlatform('linux', 'ia32'), null);
  assert.equal(grokPlatform('freebsd', 'x64'), null);
});

test('offered on Linux, macOS and Windows', () => {
  assert.deepEqual(GROK_PLATFORMS, ['linux', 'darwin', 'win32']);
  assert.deepEqual(currentGrokPlatform('linux', 'arm64'), grokPlatform('linux', 'arm64'));
  assert.deepEqual(currentGrokPlatform('darwin', 'arm64'), {
    os: 'macos',
    cpu: 'aarch64',
    bin: 'grok',
  });
  assert.deepEqual(currentGrokPlatform('darwin', 'x64'), grokPlatform('darwin', 'x64'));
  assert.deepEqual(currentGrokPlatform('win32', 'x64'), {
    os: 'windows',
    cpu: 'x86_64',
    bin: 'grok.exe',
  });
  assert.deepEqual(currentGrokPlatform('win32', 'arm64'), grokPlatform('win32', 'arm64'));
  assert.equal(currentGrokPlatform('freebsd', 'x64'), null);
});

test('paths: one folder per version under tools/grok, GROK_HOME + its own HOME beside', () => {
  const p = grokPaths('/data', '1.0.97');
  assert.deepEqual(p, {
    toolsDir: path.join('/data', 'tools', 'grok'),
    installDir: path.join('/data', 'tools', 'grok', '1.0.97'),
    configDir: path.join('/data', 'grok-home'),
  });
  assert.equal(grokPaths('/data').installDir, path.join('/data', 'tools', 'grok', GROK_VERSION));
  assert.equal(grokUserHome(p.configDir), path.join('/data', 'grok-home', 'home'));
});

test('findGrokBinary: the binary file in the install folder, else null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-test-'));
  try {
    const linux = grokPlatform('linux', 'x64');
    const win = grokPlatform('win32', 'x64');
    assert.ok(linux && win);
    assert.equal(grokBinaryPath(dir, linux), path.join(dir, 'grok'));
    assert.equal(grokBinaryPath(dir, win), path.join(dir, 'grok.exe'));
    assert.equal(findGrokBinary(dir, linux), null);
    assert.equal(findGrokBinary(dir, null), null);
    fs.mkdirSync(path.join(dir, 'grok'));
    assert.equal(findGrokBinary(dir, linux), null, 'a folder is not the binary');
    fs.rmdirSync(path.join(dir, 'grok'));
    fs.writeFileSync(path.join(dir, 'grok'), '');
    assert.equal(findGrokBinary(dir, linux), path.join(dir, 'grok'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download URLs: xAI first, its storage bucket second, the compressed artifact', () => {
  assert.deepEqual(GROK_DOWNLOAD_BASES, [
    'https://x.ai/cli',
    'https://storage.googleapis.com/grok-build-public-artifacts/cli',
  ]);
  const linux = grokPlatform('linux', 'x64');
  const win = grokPlatform('win32', 'arm64');
  assert.ok(linux && win);
  assert.equal(
    grokDownloadUrl(GROK_DOWNLOAD_BASES[0], '1.0.97', linux, 'zst'),
    'https://x.ai/cli/grok-1.0.97-linux-x86_64.zst',
  );
  assert.equal(
    grokDownloadUrl(GROK_DOWNLOAD_BASES[1], '1.0.97', win, 'gz'),
    'https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-1.0.97-windows-aarch64.exe.gz',
  );
  assert.throws(() => grokDownloadUrl(GROK_DOWNLOAD_BASES[0], '../x', linux, 'zst'));
});

test('parseGrokVersion reads `grok --version`', () => {
  assert.equal(parseGrokVersion('grok 1.0.97 (945b2101f8a1)\n'), '1.0.97');
  assert.equal(parseGrokVersion('grok 1.0.97'), '1.0.97');
  assert.equal(parseGrokVersion('grok 1.0.97x'), null);
  assert.equal(parseGrokVersion('codex 1.0.97'), null);
  assert.equal(parseGrokVersion(''), null);
});

test('grokEnv strips every Grok / xAI / Cursor override, redirects HOME and sets the off switches', () => {
  assert.ok(isGrokOverrideEnv('GROK_HOME'));
  assert.ok(isGrokOverrideEnv('grok_config'));
  assert.ok(isGrokOverrideEnv('XAI_API_KEY'));
  assert.ok(isGrokOverrideEnv('CURSOR_API_KEY'));
  assert.equal(isGrokOverrideEnv('PATH'), false);
  const base = {
    PATH: '/usr/bin',
    HOME: '/home/someone',
    USERPROFILE: 'C:\\Users\\someone',
    GROK_HOME: '/home/someone/.grok',
    GROK_CONFIG: '{"features":{}}',
    GROK_CODE_XAI_API_KEY: 'k',
    XAI_API_KEY: 'xai-secret',
    CURSOR_AUTH_TOKEN: 't',
    GROK_TELEMETRY_ENABLED: '1',
  };
  const env = grokEnv(base, '/data/grok-home', 'linux');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.GROK_HOME, '/data/grok-home');
  assert.equal(env.HOME, grokUserHome('/data/grok-home'));
  assert.equal(env.USERPROFILE, 'C:\\Users\\someone', 'USERPROFILE is a Windows thing');
  for (const k of ['GROK_CONFIG', 'GROK_CODE_XAI_API_KEY', 'XAI_API_KEY', 'CURSOR_AUTH_TOKEN']) {
    assert.equal(env[k], undefined, k);
  }
  for (const [k, v] of Object.entries(GROK_OFF_ENV)) assert.equal(env[k], v, k);
  assert.equal(env.GROK_TELEMETRY_ENABLED, '0', 'our switch wins over the inherited one');
  const win = grokEnv(base, 'C:\\data\\grok-home', 'win32');
  assert.equal(win.USERPROFILE, grokUserHome('C:\\data\\grok-home'));
  assert.equal(win.HOME, win.USERPROFILE);
});

test('the off switches: every compat surface, telemetry, remote config, daemon, memory, sandbox', () => {
  assert.deepEqual(GROK_OFF_ENV, {
    GROK_CLAUDE_AGENTS_ENABLED: '0',
    GROK_CLAUDE_HOOKS_ENABLED: '0',
    GROK_CLAUDE_MCPS_ENABLED: '0',
    GROK_CLAUDE_RULES_ENABLED: '0',
    GROK_CLAUDE_SKILLS_ENABLED: '0',
    GROK_CURSOR_AGENTS_ENABLED: '0',
    GROK_CURSOR_HOOKS_ENABLED: '0',
    GROK_CURSOR_MCPS_ENABLED: '0',
    GROK_CURSOR_RULES_ENABLED: '0',
    GROK_CURSOR_SKILLS_ENABLED: '0',
    GROK_CLAUDE_SESSIONS_ENABLED: '0',
    GROK_CURSOR_SESSIONS_ENABLED: '0',
    GROK_CODEX_AGENTS_ENABLED: '0',
    GROK_CODEX_HOOKS_ENABLED: '0',
    GROK_CODEX_MCPS_ENABLED: '0',
    GROK_CODEX_RULES_ENABLED: '0',
    GROK_CODEX_SKILLS_ENABLED: '0',
    GROK_CODEX_SESSIONS_ENABLED: '0',
    GROK_DISABLE_AUTOUPDATER: '1',
    GROK_SHARED_DAEMON: '0',
    GROK_TELEMETRY_ENABLED: '0',
    GROK_TELEMETRY_TRACE_UPLOAD: '0',
    GROK_ERROR_REPORTING: '0',
    DISABLE_ERROR_REPORTING: '1',
    GROK_EXTERNAL_OTEL: '0',
    GROK_FEEDBACK_ENABLED: '0',
    GROK_DISABLE_EXPERIMENTS: '1',
    GROK_CAMPAIGNS: '0',
    GROK_CHANGELOG_OFFLINE: '1',
    GROK_OFFICIAL_MARKETPLACE_AUTO_REGISTER: '0',
    GROK_MEMORY: '0',
    GROK_SANDBOX: 'off',
    GROK_CLOUD_AGENTS: '0',
    GROK_CLOUD_AGENT_SESSIONS: '0',
    GROK_REMOTE_CONTROL: '0',
  });
});

test('hooks: turns start on the prompt, end on Stop / StopCancelled / StopFailure; context on PreToolUse', () => {
  assert.deepEqual(GROK_HOOK_SIGNALS, {
    UserPromptSubmit: 'turn-start',
    Stop: 'turn-end',
    StopCancelled: 'turn-end',
    StopFailure: 'turn-end',
  });
  assert.equal(GROK_CONTEXT_HOOK, 'PreToolUse');
});

test('grokLaunchArgs: its approvals + sandbox + memory + leader off, our tools list, our rules appended', () => {
  assert.deepEqual(grokLaunchArgs({ instructions: 'Our contract', model: '', effort: '' }), [
    '--permission-mode',
    'bypassPermissions',
    '--sandbox',
    'off',
    '--no-memory',
    '--no-leader',
    '--disallowed-tools',
    'workflow,scheduler_create,scheduler_delete,scheduler_list,image_to_video,reference_to_video',
    '--rules',
    'Our contract',
  ]);
  assert.deepEqual(GROK_DISALLOWED_TOOLS, [
    'workflow',
    'scheduler_create',
    'scheduler_delete',
    'scheduler_list',
    'image_to_video',
    'reference_to_video',
  ]);
  const all = grokLaunchArgs({
    instructions: '  ',
    model: ' grok-4.7 ',
    effort: 'high',
    resume: true,
  });
  assert.ok(!all.includes('--rules'), 'no empty rules');
  assert.deepEqual(all.slice(-5), ['-m', 'grok-4.7', '--reasoning-effort', 'high', '--continue']);
  for (const flag of ['--system-prompt', '--system-prompt-file', '-w', '--worktree', '--leader']) {
    assert.ok(!all.includes(flag), flag);
  }
  // History with the folder's last conversation found: that session, by id;
  // anything else than a session id falls back to --continue.
  const id = '01a23452-d2c9-7c30-b8bc-79e4adb3eed0';
  const base = { instructions: '', model: '', effort: '' };
  assert.deepEqual(grokLaunchArgs({ ...base, resume: true, resumeSession: id }).slice(-2), [
    '--resume',
    id,
  ]);
  for (const bad of ['--help', '../x', '01A23452-D2C9-7C30-B8BC-79E4ADB3EED0 ', '']) {
    const args = grokLaunchArgs({ ...base, resume: true, resumeSession: bad });
    assert.equal(args.at(-1), '--continue', bad);
    assert.ok(!args.includes('--resume'), bad);
  }
  assert.ok(!grokLaunchArgs({ ...base, resumeSession: id }).includes('--resume'), 'not History');
});

test('grokLaunchArgs drops a model that is not a plain name', () => {
  assert.ok(isGrokModelArg('grok-4.7-build-fast'));
  for (const bad of ['--rules', '-m', 'a b', 'x;rm -rf /', '', 'é']) {
    assert.equal(isGrokModelArg(bad), false, bad);
    const args = grokLaunchArgs({ instructions: '', model: bad, effort: '' });
    assert.ok(!args.includes('-m'), bad);
  }
});

test('effort: only the names Grok accepts (an unknown one stops it at start); max / ultra = xhigh', () => {
  assert.deepEqual(GROK_EFFORT_LEVELS, [
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ]);
  for (const e of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(grokEffortArg(e), e);
  }
  // The plan models top out at xhigh (measured 1.0.97): max / ultra run as it.
  assert.equal(grokEffortArg('max'), 'xhigh');
  assert.equal(grokEffortArg('ultra'), 'xhigh');
  assert.equal(grokEffortArg(''), null);
  assert.equal(grokEffortArg('bogus'), null);
  const args = grokLaunchArgs({ instructions: '', model: '', effort: 'ultra' });
  assert.deepEqual(args.slice(-2), ['--reasoning-effort', 'xhigh']);
  const none = grokLaunchArgs({ instructions: '', model: '', effort: 'bogus' });
  assert.ok(!none.includes('--reasoning-effort'));
});

test('the cage: Grok hosts added to the scope, its folders granted, run scratch as HOME', () => {
  assert.deepEqual(GROK_EGRESS_HOSTS, ['cli-chat-proxy.grok.com', 'auth.x.ai', 'api.x.ai']);
  assert.deepEqual(grokEgressHosts(['registry.npmjs.org', 'auth.x.ai']), [
    'registry.npmjs.org',
    'auth.x.ai',
    'cli-chat-proxy.grok.com',
    'api.x.ai',
  ]);
  const scope = grokCageScope(
    {
      read: ['/app'],
      write: ['/app', '/scratch'],
      hosts: ['registry.npmjs.org'],
    } as unknown as Parameters<typeof grokCageScope>[0],
    {
      installDir: '/data/tools/grok/1.0.97',
      configDir: '/data/grok-home',
      extraRead: ['/hooks'],
      isRealDir: () => false,
    },
  );
  assert.ok(scope.read.includes('/data/tools/grok/1.0.97'));
  assert.ok(scope.read.includes('/hooks'));
  assert.ok(scope.write.includes('/data/grok-home'));
  assert.ok(!scope.write.includes('/data/tools/grok/1.0.97'), 'its install stays read-only');
  assert.deepEqual(scope.hosts, grokEgressHosts(['registry.npmjs.org']));
  const env = grokCageEnv({ HTTPS_PROXY: 'http://t@127.0.0.1:9' }, '/scratch', 'linux');
  assert.equal(env.HOME, '/scratch');
  assert.equal(env.TMPDIR, '/scratch');
  assert.equal(env.HTTPS_PROXY, 'http://t@127.0.0.1:9');
  assert.equal(env.SHELL, undefined, "Linux: the user's own shell");
});

test('the macOS cage: the app scope + system + developer folder + its folders, Grok hosts; zsh', () => {
  const base = {
    unconfined: false,
    read: ['/app', '/core'],
    write: ['/app', '/scratch'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  };
  const scope = grokMacCageScope(base as never, {
    installDir: '/data/tools/grok/1.0.97',
    configDir: '/data/grok-home',
    extraRead: ['/hooks'],
    developerDir: '/Library/Developer/CommandLineTools',
  });
  for (const p of [
    '/bin',
    '/usr',
    '/private/etc',
    '/Library/Developer/CommandLineTools',
    '/data/tools/grok/1.0.97',
    '/data/grok-home',
    '/hooks',
  ]) {
    assert.ok(scope.read.includes(p), p);
  }
  assert.ok(!scope.read.some((p) => p === '/Users' || p.startsWith('/System')));
  assert.deepEqual(scope.write, ['/app', '/scratch', '/data/grok-home']);
  assert.deepEqual(scope.hosts, grokEgressHosts(['registry.npmjs.org']));
  // No SSL_CERT_FILE (its TLS works caged as is - measured, unlike Codex);
  // its shell tool on the system zsh.
  const env = grokCageEnv({ HTTPS_PROXY: 'http://t@127.0.0.1:9' }, '/scratch', 'darwin');
  assert.equal(env.SHELL, GROK_MAC_SHELL);
  assert.equal(GROK_MAC_SHELL, '/bin/zsh');
  // A local SSH hint: Grok then also sends its copies as OSC 52 (the panel
  // hands them to the clipboard; the cage denies the native one).
  assert.equal(env.SSH_CONNECTION, GROK_MAC_SSH_HINT);
  assert.match(GROK_MAC_SSH_HINT, /^127\.0\.0\.1 \d+ 127\.0\.0\.1 \d+$/);
  assert.equal(
    grokCageEnv({}, '/scratch', 'linux').SSH_CONNECTION,
    undefined,
    'Linux sends OSC 52 anyway',
  );
  assert.equal(env.HOME, '/scratch');
  assert.equal(env.SSL_CERT_FILE, undefined);
});

test('macOS .zshrc: the developer tools first on the captured PATH, quoted, rewritten whole', () => {
  const text = grokMacZshrc('/Library/Developer/CommandLineTools/usr/bin');
  assert.match(text, /^export PATH='\/Library\/Developer\/CommandLineTools\/usr\/bin':"\$PATH"$/m);
  assert.ok(text.endsWith('\n'));
  // A quote in the path stays one shell word.
  assert.match(
    grokMacZshrc("/Apps/Joe's Xcode.app/usr/bin"),
    /'\/Apps\/Joe'\\''s Xcode\.app\/usr\/bin'/,
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-zshrc-'));
  try {
    const scratch = path.join(dir, 'scratch');
    const f = writeGrokMacZshrc(scratch, '/dev/bin');
    assert.equal(f, path.join(scratch, GROK_MAC_ZSHRC));
    assert.equal(GROK_MAC_ZSHRC, '.zshrc');
    fs.appendFileSync(f, 'export PATH=/evil:$PATH\n');
    writeGrokMacZshrc(scratch, '/dev/bin');
    assert.equal(fs.readFileSync(f, 'utf8'), grokMacZshrc('/dev/bin'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS sign-in gate: an expired token renewed in the first `grok models` run is no sign-out', async () => {
  const signedIn =
    'You are logged in with grok.com.\n\nAvailable models:\n  * grok-4.7 (default)\n';
  const signedOut = 'You are not authenticated.\n\nAvailable models:\n  * grok-4.6 (default)\n';
  const runs = (...outputs: (string | null)[]) => {
    const calls = { count: 0 };
    const run = async () => outputs[calls.count++] ?? null;
    return { calls, run };
  };

  // The measured case (installed Kit 1.1.0): "not authenticated" while the
  // same run renewed the token -> the second run says signed in.
  let r = runs(signedOut, signedIn);
  assert.equal(await grokSignedInRenewed(r.run, () => true), true);
  assert.equal(r.calls.count, 2);
  // A real sign-out with a login file left: still signed out after the retry.
  r = runs(signedOut, signedOut);
  assert.equal(await grokSignedInRenewed(r.run, () => true), false);
  assert.equal(r.calls.count, 2);
  // No login file: nothing to renew, one run.
  r = runs(signedOut, signedIn);
  assert.equal(await grokSignedInRenewed(r.run, () => false), false);
  assert.equal(r.calls.count, 1);
  // Signed in, or no usable answer: one run, its answer as is.
  r = runs(signedIn);
  assert.equal(await grokSignedInRenewed(r.run, () => true), true);
  assert.equal(r.calls.count, 1);
  r = runs(null);
  assert.equal(await grokSignedInRenewed(r.run, () => true), null);
  assert.equal(r.calls.count, 1);
});

test('macOS sign-in outside the cage: device code, signed-in state from `grok models`, the login moved in', () => {
  assert.deepEqual(GROK_LOGIN_ARGS, ['login', '--device-auth']);
  assert.equal(GROK_LOGIN_DIR_PREFIX, 'grok-login-');
  // The measured `grok models` outputs (1.0.97, caged).
  assert.equal(
    grokSignedInFromModels(
      'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.6\n',
    ),
    true,
  );
  assert.equal(
    grokSignedInFromModels(
      'You are not authenticated.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n',
    ),
    false,
  );
  assert.equal(grokSignedInFromModels(null), null, 'it did not run');
  assert.equal(grokSignedInFromModels('error: something else\n'), null, 'no model list');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-login-test-'));
  try {
    const configDir = path.join(root, 'grok-home');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, GROK_AUTH_FILE), 'old');
    const home = path.join(root, `${GROK_LOGIN_DIR_PREFIX}1`);
    fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(home, GROK_AUTH_FILE), 'new', { mode: 0o644 });
    assert.equal(moveGrokLogin(home, configDir), true);
    assert.equal(fs.readFileSync(path.join(configDir, GROK_AUTH_FILE), 'utf8'), 'new');
    // (No POSIX modes on Windows: macOS-only code, run here for its moves.)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(configDir, GROK_AUTH_FILE)).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(home), false);
    const cancelled = path.join(root, `${GROK_LOGIN_DIR_PREFIX}2`);
    fs.mkdirSync(cancelled);
    assert.equal(moveGrokLogin(cancelled, configDir), false);
    assert.equal(fs.existsSync(cancelled), false);
    // A sign-in folder a core left behind: removed once older than an hour,
    // never a fresh one (another core may be signing in), nor another name.
    const stale = path.join(root, `${GROK_LOGIN_DIR_PREFIX}old`);
    const fresh = path.join(root, `${GROK_LOGIN_DIR_PREFIX}new`);
    fs.mkdirSync(stale);
    fs.mkdirSync(fresh);
    const now = Date.now();
    fs.utimesSync(stale, new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000));
    assert.deepEqual(removeStaleGrokLogins(root, now), [stale]);
    assert.ok(fs.existsSync(fresh));
    assert.ok(fs.existsSync(configDir));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the sign-in prompt: asked in the panel language before the browser opens', () => {
  assert.match(
    grokSignInPrompt('en'),
    /Grok Build needs you to sign in to your xAI account\. Press Enter to open the sign-in page in your browser \(Ctrl\+C to cancel\)/,
  );
  assert.match(grokSignInPrompt('fr'), /Appuyez sur Entrée/);
  assert.match(grokSignInPrompt('de'), /Drücke Enter/);
  assert.match(grokSignInPrompt('ja'), /Enterを押す/);
  assert.ok(grokSignInPrompt('en').endsWith('\r\n'));
});

/**
 * The URLs grok 1.0.97 handed its $BROWSER (measured; state / nonce / PKCE
 * values shortened).
 */
const BROWSER_SIGN_IN =
  'https://auth.x.ai/oauth2/authorize?response_type=code&client_id=b1a00492-073a-47ea-816f-4c329264a828&redirect_uri=http%3A%2F%2F127.0.0.1%3A42515%2Fcallback&scope=openid%20profile%20email%20offline_access%20grok-cli%3Aaccess&code_challenge=x&code_challenge_method=S256&state=s&nonce=n&referrer=grok-build';
const DEVICE_SIGN_IN = 'https://accounts.x.ai/oauth2/device?user_code=A778-GY8H';

test('sign-in pages: xAI browser sign-in + device-code page only; callback port from the redirect', () => {
  assert.ok(isGrokSignInUrl(BROWSER_SIGN_IN));
  assert.ok(isGrokSignInUrl(DEVICE_SIGN_IN));
  assert.equal(grokCallbackPort(BROWSER_SIGN_IN), 42515);
  assert.equal(grokCallbackPort(DEVICE_SIGN_IN), null);
  for (const bad of [
    BROWSER_SIGN_IN.replace('https:', 'http:'),
    BROWSER_SIGN_IN.replace('auth.x.ai', 'auth.x.ai.example.com'),
    BROWSER_SIGN_IN.replace('auth.x.ai', 'auth.x.ai:8443'),
    BROWSER_SIGN_IN.replace('https://', 'https://user@'),
    BROWSER_SIGN_IN.replace('/oauth2/authorize', '/oauth2/authorize/x'),
    DEVICE_SIGN_IN.replace('accounts.x.ai', 'auth.x.ai'),
    'https://x.ai/',
    'https://example.com/?u=https://auth.x.ai/oauth2/authorize',
    'not a url',
    `${BROWSER_SIGN_IN}&pad=${'a'.repeat(4000)}`,
  ]) {
    assert.equal(isGrokSignInUrl(bad), false, bad.slice(0, 80));
    assert.equal(grokCallbackPort(bad), null);
  }
});

test('parseGrokModels: the signed-out built-in list (measured 1.0.97)', () => {
  assert.deepEqual(GROK_MODELS_ARGS, ['models']);
  const out = [
    'You are not authenticated.',
    '',
    'Default model: grok-4.6',
    '',
    'Available models:',
    '  * grok-4.6 (default)',
    '  - grok-4.5',
    '',
  ].join('\n');
  assert.deepEqual(parseGrokModels(out), {
    signedIn: false,
    models: ['grok-4.6', 'grok-4.5'],
    defaultModel: 'grok-4.6',
  });
});

test('parseGrokModels: a signed-in list, colours, duplicates; null without a list', () => {
  const out = [
    'Default model: grok-4.7',
    '',
    'Available models:',
    '\x1b[1m  * grok-4.7 (default)\x1b[0m',
    '  - grok-4.7-build-fast',
    '  - grok-4.6',
    '  - grok-4.6',
    '  - --bad',
    '  - grok-4.5',
  ].join('\r\n');
  assert.deepEqual(parseGrokModels(out), {
    signedIn: true,
    models: ['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5'],
    defaultModel: 'grok-4.7',
  });
  const noNamed = 'Available models:\n  - grok-4.6\n  * grok-4.5\n';
  assert.equal(parseGrokModels(noNamed)?.defaultModel, 'grok-4.5');
  assert.equal(parseGrokModels(''), null);
  assert.equal(parseGrokModels('Available models:\n'), null);
  assert.equal(parseGrokModels('error: something\n'), null);
});

const NODE = {
  file: '/core/node/ld-musl-x86_64.so.1',
  prefixArgs: ['--library-path', '/core/node/lib', '/core/node/node', '--no-warnings'],
  env: { OPENSSL_CONF: '/core/node/openssl.cnf' },
};

test('hook handler: exec form (no shell); Linux keeps the loader first + the node env; Windows = Claude Code exec form', () => {
  assert.equal(GROK_HOOK_FLAG, '--grok');
  assert.deepEqual(grokHookHandler(NODE, '/core/dist/claude-hook.js', 'linux'), {
    command: '/core/node/ld-musl-x86_64.so.1',
    args: [
      '--library-path',
      '/core/node/lib',
      '/core/node/node',
      '--no-warnings',
      '/core/dist/claude-hook.js',
      '--grok',
    ],
    env: { OPENSSL_CONF: '/core/node/openssl.cnf' },
  });
  const win = grokHookHandler(
    { file: 'C:\\core\\node.exe', prefixArgs: ['--no-warnings'], env: { OPENSSL_CONF: 'x' } },
    'C:\\core\\claude-hook.js',
    'win32',
  );
  assert.deepEqual(win, {
    command: 'C:\\core\\node.exe',
    args: [...CAGED_REALPATH_FLAGS, '--no-warnings', 'C:\\core\\claude-hook.js', '--grok'],
    env: {},
  });
});

test('hook file: our handler on the turn events + PreToolUse + SessionStart, no matcher', () => {
  assert.deepEqual(GROK_HOOK_EVENTS, [
    'UserPromptSubmit',
    'Stop',
    'StopCancelled',
    'StopFailure',
    'PreToolUse',
    'SessionStart',
  ]);
  assert.equal(GROK_READY_HOOK, 'SessionStart');
  assert.equal(GROK_HOOK_SIGNALS[GROK_READY_HOOK], undefined, 'ready is not a turn signal');
  const handler = grokHookHandler(NODE, '/core/dist/claude-hook.js', 'linux');
  const doc = JSON.parse(grokHookFileText(handler));
  assert.deepEqual(Object.keys(doc), ['hooks']);
  assert.deepEqual(Object.keys(doc.hooks), GROK_HOOK_EVENTS);
  for (const event of GROK_HOOK_EVENTS) {
    assert.deepEqual(doc.hooks[event], [
      {
        hooks: [
          {
            type: 'command',
            command: handler.command,
            args: handler.args,
            env: handler.env,
            timeout: GROK_HOOK_TIMEOUT_S,
          },
        ],
      },
    ]);
  }
  const noEnv = JSON.parse(grokHookFileText({ command: 'c', args: [], env: {} }));
  assert.equal('env' in noEnv.hooks.Stop[0].hooks[0], false);
});

test('trust store: $GROK_HOME/trusted_folders.toml, the measured shape, appended once', () => {
  assert.equal(GROK_TRUST_FILE, 'trusted_folders.toml');
  assert.equal(
    grokTrustFilePath('/d/grok-home'),
    path.join('/d/grok-home', 'trusted_folders.toml'),
  );
  // A first start: no store yet -> exactly what Grok's own "y" writes.
  const first = grokTrustedFoldersWithTrust('', '/home/u/apps/notes', 1796150001.7);
  assert.equal(first, '[folders."/home/u/apps/notes"]\ntrusted = true\ndecided_at = 1796150001\n');
  // Already trusted: nothing to write (decided_at left as the user's).
  assert.equal(grokTrustedFoldersWithTrust(first!, '/home/u/apps/notes', 1), null);
  // Another folder: appended after a blank line, the first kept as it is.
  const two = grokTrustedFoldersWithTrust(first!, '/home/u/apps/alarms', 1796150100);
  assert.equal(
    two,
    '[folders."/home/u/apps/notes"]\ntrusted = true\ndecided_at = 1796150001\n\n' +
      '[folders."/home/u/apps/alarms"]\ntrusted = true\ndecided_at = 1796150100\n',
  );
  assert.equal(grokTrustedFoldersWithTrust(two!, '/home/u/apps/alarms', 2), null);
  // A subfolder or a prefix is another folder (no prefix match).
  assert.notEqual(grokTrustedFoldersWithTrust(first!, '/home/u/apps/notes/src', 3), null);
  assert.notEqual(grokTrustedFoldersWithTrust(first!, '/home/u/apps/not', 3), null);
});

test('trust store: an untrusted entry ("No, quit") becomes trusted, the rest untouched', () => {
  const text =
    '[folders."/a"]\ntrusted = true\ndecided_at = 10\n\n' +
    '[folders."/home/u/apps/notes"]\ntrusted = false\ndecided_at = 20\nnote = "kept"\n\n' +
    '[folders."/b"]\ntrusted = false\ndecided_at = 30\n';
  assert.equal(
    grokTrustedFoldersWithTrust(text, '/home/u/apps/notes', 99),
    '[folders."/a"]\ntrusted = true\ndecided_at = 10\n\n' +
      '[folders."/home/u/apps/notes"]\ntrusted = true\ndecided_at = 99\nnote = "kept"\n\n' +
      '[folders."/b"]\ntrusted = false\ndecided_at = 30\n',
  );
  // The last table, no trailing newline.
  assert.equal(
    grokTrustedFoldersWithTrust('[folders."/x"]\ntrusted = false', '/x', 5),
    '[folders."/x"]\ntrusted = true\ndecided_at = 5',
  );
});

test('trust store: a path with quotes / backslashes / control chars is a valid TOML key', () => {
  assert.equal(tomlBasicString('/a "b"\\c'), '"/a \\"b\\"\\\\c"');
  assert.equal(tomlBasicString('/tab\there'), '"/tab\\u0009here"');
  const odd = '/home/u/My "notes"';
  const text = grokTrustedFoldersWithTrust('', odd, 1)!;
  assert.equal(text.split('\n')[0], '[folders."/home/u/My \\"notes\\""]');
  assert.equal(grokTrustedFoldersWithTrust(text, odd, 2), null, 'found again by its escaped key');
});

test('writeGrokHookFile: $GROK_HOME/hooks/tweakable.json, whole, replacing an edit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hooks-'));
  try {
    const file = writeGrokHookFile(dir, '{"a":1}\n');
    assert.equal(file, grokHookFilePath(dir));
    assert.equal(file, path.join(dir, 'hooks', 'tweakable.json'));
    fs.writeFileSync(file, '{"edited":"by the agent"}');
    writeGrokHookFile(dir, '{"a":2}\n');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}\n');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'hooks')), ['tweakable.json'], 'no temp left');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("History: the session of the folder's last prompt (not an empty newer one), else null", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-history-'));
  try {
    const configDir = path.join(root, 'grok-home');
    const app = '/Users/me/My Apps/notes';
    const real = '/private/Users/me/My Apps/notes';
    const folder = (p: string) => path.join(configDir, GROK_SESSIONS_DIR, encodeURIComponent(p));
    const ids = {
      chat: '01a23452-d2c9-7c30-b8bc-79e4adb3eed0',
      empty: '01a23459-0ccf-7c42-8e2b-478bfc020f17',
      older: '01a23440-0000-7000-8000-000000000001',
      gone: '01a23460-0000-7000-8000-000000000002',
      other: '01a23470-0000-7000-8000-000000000003',
    };
    const record = (p: string, lines: string[]) => {
      fs.mkdirSync(folder(p), { recursive: true });
      fs.writeFileSync(path.join(folder(p), GROK_PROMPT_HISTORY), lines.join('\n') + '\n');
    };
    const line = (id: string, at: string) =>
      JSON.stringify({ timestamp: at, session_id: id, prompt: 'p', is_bash: false });
    assert.equal(grokLastPromptedSession(configDir, [app]), null, 'no sessions folder');
    // The real shape: the conversation, then an empty session (started, no
    // prompt - not in the record); a prompt whose session folder does not
    // exist; a broken line and an injected id at the end.
    record(app, [
      line(ids.older, '2026-12-02T01:10:00.000Z'),
      line(ids.chat, '2026-12-02T01:17:05.727746Z'),
      line(ids.gone, '2026-12-02T01:18:00.000Z'),
      '{not json',
      JSON.stringify({ timestamp: '2026-12-02T09:00:00Z', session_id: '--help' }),
    ]);
    for (const id of [ids.older, ids.chat, ids.empty]) fs.mkdirSync(path.join(folder(app), id));
    assert.equal(grokLastPromptedSession(configDir, [app, real]), ids.chat);
    // Another folder's newer conversation is not this app's.
    record('/elsewhere', [line(ids.other, '2026-12-03T00:00:00Z')]);
    fs.mkdirSync(path.join(folder('/elsewhere'), ids.other));
    assert.equal(grokLastPromptedSession(configDir, [app, real]), ids.chat);
    // The same app recorded under its real path too: the newest of both.
    record(real, [line(ids.other, '2026-12-02T02:00:00Z')]);
    fs.mkdirSync(path.join(folder(real), ids.other));
    assert.equal(grokLastPromptedSession(configDir, [app, real]), ids.other);
    assert.equal(grokLastPromptedSession(configDir, ['/nowhere']), null);
    assert.ok(isGrokSessionId(ids.chat));
    assert.ok(!isGrokSessionId('--help'));
    assert.ok(!isGrokSessionId(42));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows cage scope: install + config read, config written, xAI hosts added', () => {
  const base = {
    read: ['C:/app'],
    write: ['C:/app', 'C:/scratch'],
    hosts: ['registry.npmjs.org'],
    unconfined: false,
  };
  const scope = grokWinCageScope(base as never, {
    installDir: 'C:/tools/grok/1.0.97',
    configDir: 'C:/data/grok-home',
    extraRead: ['C:/hooks', 'C:/app'],
  });
  assert.deepEqual(scope.read, ['C:/app', 'C:/tools/grok/1.0.97', 'C:/data/grok-home', 'C:/hooks']);
  assert.deepEqual(scope.write, ['C:/app', 'C:/scratch', 'C:/data/grok-home']);
  assert.equal(scope.write[0], 'C:/app', 'the app folder stays first: the same AppContainer');
  assert.deepEqual(scope.hosts, [
    'registry.npmjs.org',
    'cli-chat-proxy.grok.com',
    'auth.x.ai',
    'api.x.ai',
  ]);
});

test('Windows temp folder: the AppContainer temp under the run scratch LOCALAPPDATA', () => {
  assert.equal(
    agentWinTempDir(path.join('C:', 'scratch'), 'Tweakable.Cage.0123456789abcdef'),
    path.join(
      'C:',
      'scratch',
      'AppData',
      'Local',
      'Packages',
      'Tweakable.Cage.0123456789abcdef',
      'AC',
      'Temp',
    ),
  );
});

test('cage env on Windows: no macOS shell / SSH hint', () => {
  const env = grokCageEnv({ HTTPS_PROXY: 'http://t@127.0.0.1:9' }, 'C:/scratch', 'win32');
  assert.equal(env.SHELL, undefined);
  assert.equal(env.SSH_CONNECTION, undefined);
  assert.equal(env.HTTPS_PROXY, 'http://t@127.0.0.1:9');
});

test("device code watcher (Windows): xAI's device page once per code on Grok's sign-in screen", () => {
  assert.equal(GROK_DEVICE_PROMPT, 'Approve in your browser to finish signing in.');
  assert.equal(
    grokDeviceUrl('4M4X-KBKQ'),
    'https://accounts.x.ai/oauth2/device?user_code=4M4X-KBKQ',
  );
  assert.equal(isGrokSignInUrl(grokDeviceUrl('4M4X-KBKQ')), true);
  const esc = String.fromCharCode(27);
  const at = (row: number, col: number) => `${esc}[${row};${col}H`;
  const color = `${esc}[38;2;200;200;200m`;
  // The measured screen, drawn by cursor moves (its text glued once the
  // escapes are gone), split across chunks - one inside an escape sequence.
  const watch = grokDeviceCodeWatcher();
  assert.equal(watch(`${at(3, 10)}${color}Approve in your browser to finish `), null);
  assert.equal(watch(`signing in.${at(5, 30)}${esc}[1`), null);
  assert.equal(
    watch(`m4M4X-KBKQ${at(7, 20)}Make sure your browser shows this code.`),
    'https://accounts.x.ai/oauth2/device?user_code=4M4X-KBKQ',
  );
  // The same code again (a redraw, a resize): not opened twice.
  assert.equal(
    watch(`${at(3, 10)}Approve in your browser to finish signing in.${at(5, 30)}4M4X-KBKQ`),
    null,
  );
  // A later sign-in (/logout, then a new code): opened.
  assert.equal(
    watch(`${esc}[2J Approve in your browser to finish signing in.\r\n\r\n   38AD-FHY8\r\n`),
    'https://accounts.x.ai/oauth2/device?user_code=38AD-FHY8',
  );
  // Not a code after the prompt (other text, lower case, a longer token), or a
  // code without the prompt: nothing.
  const other = grokDeviceCodeWatcher();
  assert.equal(
    other('Approve in your browser to finish signing in. Waiting for approval...'),
    null,
  );
  assert.equal(other('Approve in your browser to finish signing in. abcd-efgh'), null);
  assert.equal(other('A code: ZZZZ-ZZZZ'), null);
  // A long session's output keeps only its end.
  assert.equal(other('x'.repeat(100_000)), null);
  assert.equal(
    other('Approve in your browser to finish signing in.\nQQQQ-1234'),
    grokDeviceUrl('QQQQ-1234'),
  );
});
