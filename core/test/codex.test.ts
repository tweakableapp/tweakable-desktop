// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// OpenAI's Codex CLI for the terminal panel (codex.ts) and what every agent CLI
// shares (agent-cli.ts). Locks in what measuring Codex showed: the platform
// binary OpenAI's own launcher would run, an install that targets exactly that
// platform (never -g, no scripts), an env that isolates Codex from the user's
// own setup, and launch flags that keep the daemon, its own sandbox, plugins
// and update checks off - plus what macOS needs (the root certificates file, no
// login shell, no TUI tool server, the macOS cage scope, the sign-in run
// OUTSIDE the cage). The real npm download (~450 MB) is not run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_AUTH_FILE,
  CODEX_EGRESS_HOSTS,
  CODEX_HOOK_SIGNALS,
  CODEX_LOGIN_ARGS,
  CODEX_LOGIN_STATUS_ARGS,
  CODEX_MAC_CA_FILE,
  CODEX_MODELS_ARGS,
  CODEX_OFF_FEATURES,
  CODEX_SIGN_IN_PORT,
  CODEX_VERSION,
  codexBinaryPath,
  codexCageEnv,
  codexCageScope,
  codexCallbackPort,
  codexConfigWithDefaults,
  codexEgressHosts,
  codexEnv,
  codexHookArgs,
  codexInstallArgs,
  codexLaunchArgs,
  codexMacCageScope,
  codexPaths,
  codexPlatform,
  codexSignInKey,
  codexSignInPrompt,
  codexSignedIn,
  CODEX_READY_AFTER_ENTER_MS,
  watchCodexSignInEnd,
  codexTrustRoot,
  findCodexBinary,
  isCodexModelArg,
  isCodexOverrideEnv,
  isCodexSignInUrl,
  moveCodexLogin,
  parseCodexModels,
  removeStaleCodexLogins,
} from '../src/codex.ts';
import { agentCliInstructions, loopbackRedirectPort, tomlString } from '../src/agent-cli.ts';
import { CAN_SYMLINK } from './helpers.ts';

test('codexPlatform mirrors the launcher: static musl builds on Linux, per-arch builds on macOS; not Windows yet', () => {
  assert.deepEqual(codexPlatform('linux', 'x64'), {
    os: 'linux',
    cpu: 'x64',
    pkg: '@openai/codex-linux-x64',
    triple: 'x86_64-unknown-linux-musl',
    bin: 'codex',
  });
  assert.equal(codexPlatform('linux', 'arm64')?.triple, 'aarch64-unknown-linux-musl');
  assert.equal(codexPlatform('linux', 'arm64')?.pkg, '@openai/codex-linux-arm64');
  assert.deepEqual(codexPlatform('darwin', 'arm64'), {
    os: 'darwin',
    cpu: 'arm64',
    pkg: '@openai/codex-darwin-arm64',
    triple: 'aarch64-apple-darwin',
    bin: 'codex',
  });
  assert.equal(codexPlatform('darwin', 'x64')?.triple, 'x86_64-apple-darwin');
  assert.equal(codexPlatform('darwin', 'x64')?.pkg, '@openai/codex-darwin-x64');
  // It cannot start in the Windows cage yet (openai/codex#45871): not offered
  // there.
  assert.equal(codexPlatform('win32', 'x64'), null);
  assert.equal(codexPlatform('linux', 'ia32'), null);
});

test('codexPaths: versioned install under tools/, its own CODEX_HOME beside it', () => {
  const p = codexPaths('/data');
  assert.equal(p.toolsDir, path.join('/data', 'tools', 'codex'));
  assert.equal(p.installDir, path.join('/data', 'tools', 'codex', CODEX_VERSION));
  assert.equal(p.configDir, path.join('/data', 'codex-home'));
});

test('findCodexBinary finds only the platform package binary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bin-'));
  try {
    const plat = codexPlatform('linux', 'x64')!;
    assert.equal(findCodexBinary(dir, plat), null);
    const bin = codexBinaryPath(dir, plat);
    assert.equal(
      bin,
      path.join(
        dir,
        'node_modules',
        '@openai',
        'codex-linux-x64',
        'vendor',
        plat.triple,
        'bin',
        'codex',
      ),
    );
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    assert.equal(findCodexBinary(dir, plat), bin);
    assert.equal(findCodexBinary(dir, null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codexInstallArgs: pinned, --prefix (never -g), no scripts, exact platform', () => {
  const args = codexInstallArgs('/p', '/c', codexPlatform('linux', 'x64')!);
  assert.deepEqual(args, [
    'install',
    `@openai/codex@${CODEX_VERSION}`,
    '--prefix',
    '/p',
    '--cache',
    '/c',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-update-notifier',
    '--os=linux',
    '--cpu=x64',
  ]);
  assert.ok(!args.includes('-g'));
  assert.throws(() => codexInstallArgs('/p', '/c', codexPlatform('linux', 'x64')!, 'latest'));
});

test('codexEnv: its own CODEX_HOME, no inherited OpenAI / Codex overrides', () => {
  const env = codexEnv(
    {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-user',
      OPENAI_BASE_URL: 'http://evil',
      CODEX_HOME: '/home/u/.codex',
      CODEX_MANAGED_BY_NPM: '1',
      codex_home: '/x',
    },
    '/data/codex-home',
    'linux',
  );
  assert.deepEqual(env, { PATH: '/usr/bin', CODEX_HOME: '/data/codex-home' });
  // macOS: the system's root certificates file (the Keychain is out of the
  // cage's reach).
  assert.deepEqual(codexEnv({ SSL_CERT_FILE: '/elsewhere.pem' }, '/h', 'darwin'), {
    SSL_CERT_FILE: CODEX_MAC_CA_FILE,
    CODEX_HOME: '/h',
  });
  assert.equal(CODEX_MAC_CA_FILE, '/etc/ssl/cert.pem');
  assert.equal(isCodexOverrideEnv('OPENAI_API_KEY'), true);
  assert.equal(isCodexOverrideEnv('codex_sandbox'), true);
  assert.equal(isCodexOverrideEnv('ANTHROPIC_API_KEY'), false);
  assert.equal(isCodexOverrideEnv('HOME'), false);
});

test('codexLaunchArgs: no daemon, our cage instead of its own, settings as overrides, model + effort', () => {
  const args = codexLaunchArgs({
    hookCommand: "'/node' '/hook.js'",
    instructions: 'BUILT-IN "quoted"\nline two',
    model: 'gpt-6-luna',
    effort: 'high',
  });
  // The measured must-haves.
  assert.equal(args[0], '--no-daemon');
  assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(args.includes('--dangerously-bypass-hook-trust'));
  const overrides = args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []));
  for (const want of [
    'check_for_update_on_startup=false',
    'cli_auth_credentials_store="file"',
    'features.plugins=false',
    'tui.show_tooltips=false',
    'analytics.enabled=false',
    'feedback.enabled=false',
    'web_search="cached"',
    'allow_login_shell=false',
    'mcp_servers.codex_worktrees={command="false",enabled=false}',
    'mcp_servers.codex_tui={command="false",enabled=false}',
    'project_root_markers=[]',
    'developer_instructions="BUILT-IN \\"quoted\\"\\nline two"',
    'model_reasoning_effort="high"',
  ]) {
    assert.ok(overrides.includes(want), want);
  }
  // The features turned off (codex-upstream-drift.md), and the ones
  // deliberately kept on (not passed).
  for (const name of [
    'plugins',
    'apps',
    'remote_plugin',
    'plugin_sharing',
    'daemon_auto_start',
    'external_agent_memory_import',
  ]) {
    assert.ok(CODEX_OFF_FEATURES.includes(name), name);
    assert.ok(overrides.includes(`features.${name}=false`), name);
  }
  // Not passed: plugin_discovery_prefetch is `removed` since Codex 0.169.0,
  // and the self-test refuses a removed switch.
  for (const kept of [
    'image_generation',
    'multi_agent',
    'computer_use',
    'plugin_discovery_prefetch',
  ]) {
    assert.ok(!overrides.some((o) => o.startsWith(`features.${kept}=`)), kept);
  }
  // No worktrees switch: Codex 0.166.0 has no such feature.
  assert.ok(!overrides.some((o) => o.startsWith('features.worktrees')));
  // ADDED instructions, never the replacing model_instructions_file.
  assert.ok(!overrides.some((o) => o.startsWith('model_instructions_file')));
  assert.deepEqual(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2), ['-m', 'gpt-6-luna']);
  assert.ok(!args.includes('resume'));
});

test("codexLaunchArgs: an empty model = Codex's default; resume = its picker; no hooks = no trust bypass", () => {
  const args = codexLaunchArgs({
    hookCommand: null,
    instructions: 'X',
    model: '  ',
    effort: 'turbo',
    resume: true,
  });
  assert.ok(!args.includes('-m'));
  assert.ok(!args.includes('--dangerously-bypass-hook-trust'));
  assert.ok(!args.some((a) => a.startsWith('hooks.')));
  assert.ok(!args.some((a) => a.startsWith('model_reasoning_effort')), 'unknown effort dropped');
  assert.equal(args[args.length - 1], 'resume', 'the subcommand comes after every option');
  // A model that could be read as a flag is dropped.
  assert.ok(
    !codexLaunchArgs({ hookCommand: null, instructions: '', model: '-x', effort: '' }).includes(
      '-m',
    ),
  );
  assert.equal(isCodexModelArg('gpt-6-luna'), true);
  assert.equal(isCodexModelArg('--profile'), false);
  assert.equal(isCodexModelArg('a b'), false);
});

test('codexHookArgs: one -c per event, TOML inline tables, Interrupt capped at 3 s', () => {
  const args = codexHookArgs("A='x y' '/node' '/hook.js'");
  assert.deepEqual(Object.keys(CODEX_HOOK_SIGNALS), ['UserPromptSubmit', 'Stop', 'Interrupt']);
  assert.equal(args.length, 6);
  const cmd = tomlString("A='x y' '/node' '/hook.js'");
  assert.deepEqual(args, [
    '-c',
    `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${cmd},timeout=10}]}]`,
    '-c',
    `hooks.Stop=[{hooks=[{type="command",command=${cmd},timeout=10}]}]`,
    '-c',
    `hooks.Interrupt=[{hooks=[{type="command",command=${cmd},timeout=3}]}]`,
  ]);
  // Esc (Interrupt) ends the turn, like Stop.
  assert.equal(CODEX_HOOK_SIGNALS.Interrupt, 'turn-end');
  assert.equal(CODEX_HOOK_SIGNALS.UserPromptSubmit, 'turn-start');
});

test('tomlString: a TOML basic string (JSON escapes, plus DEL escaped)', () => {
  assert.equal(tomlString('a"b\\c\n\t'), '"a\\"b\\\\c\\n\\t"');
  assert.equal(tomlString('x\u007fy'), '"x\\u007Fy"');
  assert.equal(tomlString('é'), '"é"');
});

test('codexCageScope: the app scope + system software read-only + its own home, OpenAI hosts', () => {
  const base = {
    unconfined: false,
    read: ['/app', '/core'],
    write: ['/app', '/scratch'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  };
  const scope = codexCageScope(base as never, {
    installDir: '/data/tools/codex/1',
    configDir: '/data/codex-home',
    extraRead: ['/hooks'],
    isRealDir: (p) => p === '/lib64',
  });
  for (const p of [
    '/usr',
    '/etc',
    '/proc',
    '/dev/urandom',
    '/lib64',
    '/data/tools/codex/1',
    '/hooks',
  ]) {
    assert.ok(scope.read.includes(p), p);
  }
  assert.ok(!scope.read.includes('/bin'), 'a merged-/usr symlink is not granted');
  assert.deepEqual(scope.write, ['/app', '/scratch', '/data/codex-home', '/dev/null']);
  assert.deepEqual(scope.hosts, ['registry.npmjs.org', ...CODEX_EGRESS_HOSTS]);
  assert.deepEqual(codexEgressHosts(['chatgpt.com']), [
    'chatgpt.com',
    'auth.openai.com',
    'api.openai.com',
  ]);
});

test('codexMacCageScope: the app scope + macOS system folders + developer folder + its own home, OpenAI hosts', () => {
  const base = {
    unconfined: false,
    read: ['/app', '/core'],
    write: ['/app', '/scratch'],
    hosts: ['registry.npmjs.org'],
    grants: [],
  };
  const scope = codexMacCageScope(base as never, {
    installDir: '/data/tools/codex/1',
    configDir: '/data/codex-home',
    extraRead: ['/hooks'],
    developerDir: '/Library/Developer/CommandLineTools',
  });
  for (const p of [
    '/bin',
    '/usr',
    '/private/etc',
    '/Library/Developer/CommandLineTools',
    '/data/tools/codex/1',
    '/data/codex-home',
    '/hooks',
  ]) {
    assert.ok(scope.read.includes(p), p);
  }
  assert.ok(!scope.read.some((p) => p === '/Users' || p.startsWith('/System')));
  assert.deepEqual(scope.write, ['/app', '/scratch', '/data/codex-home']);
  assert.deepEqual(scope.hosts, ['registry.npmjs.org', ...CODEX_EGRESS_HOSTS]);
});

test('codex sign-in outside the cage: status + login argv, the exit code read, the login moved in', () => {
  assert.deepEqual(CODEX_LOGIN_STATUS_ARGS.slice(-2), ['login', 'status']);
  assert.equal(CODEX_LOGIN_ARGS[CODEX_LOGIN_ARGS.length - 1], 'login');
  const overrides = CODEX_LOGIN_ARGS.flatMap((a, i) =>
    CODEX_LOGIN_ARGS[i - 1] === '-c' ? [a] : [],
  );
  for (const want of [
    'cli_auth_credentials_store="file"',
    'check_for_update_on_startup=false',
    'features.plugins=false',
    'analytics.enabled=false',
    'feedback.enabled=false',
  ]) {
    assert.ok(overrides.includes(want), want);
  }
  // Nothing the agent could use: no hooks, no instructions, no device-code /
  // API-key mode.
  assert.ok(!CODEX_LOGIN_ARGS.some((a) => /hooks|instructions|device|api-key/.test(a)));
  assert.equal(codexSignedIn(0), true);
  assert.equal(codexSignedIn(1), false);
  assert.equal(codexSignedIn(null), null);
  assert.equal(codexSignedIn(2), null);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-'));
  try {
    const configDir = path.join(root, 'codex-home');
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, CODEX_AUTH_FILE), 'old');
    // A finished sign-in: auth.json moved in (replacing the old one, private),
    // the login folder gone.
    const home = path.join(root, 'login-1');
    fs.mkdirSync(path.join(home, 'log'), { recursive: true });
    fs.writeFileSync(path.join(home, CODEX_AUTH_FILE), 'new', { mode: 0o644 });
    assert.equal(moveCodexLogin(home, configDir), true);
    assert.equal(fs.readFileSync(path.join(configDir, CODEX_AUTH_FILE), 'utf8'), 'new');
    // Private: owner-only POSIX mode (Windows has no such mode bits - the file
    // is in the user's profile).
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(configDir, CODEX_AUTH_FILE)).mode & 0o777, 0o600);
    }
    assert.equal(fs.existsSync(home), false);
    // A cancelled one (no auth.json) or a symlink: nothing moved, the folder
    // still removed.
    const cancelled = path.join(root, 'login-2');
    fs.mkdirSync(cancelled);
    assert.equal(moveCodexLogin(cancelled, configDir), false);
    assert.equal(fs.existsSync(cancelled), false);
    // (A file symlink needs Developer Mode or elevation on Windows - checked
    // where the OS user can make one.)
    if (CAN_SYMLINK) {
      const linked = path.join(root, 'login-3');
      fs.mkdirSync(linked);
      fs.symlinkSync(path.join(root, 'elsewhere'), path.join(linked, CODEX_AUTH_FILE));
      assert.equal(moveCodexLogin(linked, configDir), false);
      assert.equal(fs.readFileSync(path.join(configDir, CODEX_AUTH_FILE), 'utf8'), 'new');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the sign-in prompt: asked in the panel language; Enter runs it, Ctrl+C cancels, other keys wait', () => {
  assert.match(
    codexSignInPrompt('en'),
    /Press Enter to open the sign-in page in your browser \(Ctrl\+C to cancel\)/,
  );
  assert.match(codexSignInPrompt('fr'), /Appuyez sur Entrée/);
  assert.match(codexSignInPrompt('de'), /Drücke Enter/);
  assert.match(codexSignInPrompt('ja'), /Enter/);
  assert.doesNotMatch(codexSignInPrompt('ja'), /Press Enter/);
  assert.ok(codexSignInPrompt('en').endsWith('\r\n'));
  assert.equal(codexSignInKey('\r'), 'go');
  assert.equal(codexSignInKey('\n'), 'go');
  assert.equal(codexSignInKey('\x03'), 'cancel');
  assert.equal(codexSignInKey('\x03\r'), 'cancel', 'a cancel wins');
  assert.equal(codexSignInKey('y'), null);
  assert.equal(codexSignInKey('\x1b[A'), null);
});

test('removeStaleCodexLogins: only old codex-login-* folders, never a fresh one or anything else', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stale-'));
  try {
    const now = Date.now();
    const mk = (name: string, ageMs: number, dir = true) => {
      const p = path.join(root, name);
      if (dir) fs.mkdirSync(p);
      else fs.writeFileSync(p, '');
      const t = new Date(now - ageMs);
      fs.utimesSync(p, t, t);
      return p;
    };
    const old = mk('codex-login-old', 2 * 60 * 60 * 1000);
    const fresh = mk('codex-login-fresh', 60 * 1000);
    const oldFile = mk('codex-login-file', 2 * 60 * 60 * 1000, false);
    const home = mk('codex-home', 2 * 60 * 60 * 1000);
    assert.deepEqual(removeStaleCodexLogins(root, now), [old]);
    for (const p of [fresh, oldFile, home]) assert.ok(fs.existsSync(p), p);
    assert.deepEqual(removeStaleCodexLogins(path.join(root, 'missing'), now), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('codexCageEnv: proxy to the broker, scratch as HOME / TMP, npm scripts off', () => {
  assert.deepEqual(codexCageEnv({ HTTPS_PROXY: 'http://127.0.0.1:9' }, '/scratch'), {
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HOME: '/scratch',
    TMPDIR: '/scratch',
    npm_config_ignore_scripts: 'true',
  });
});

test("isCodexSignInUrl: only OpenAI's OAuth sign-in page, over plain https", () => {
  // The URL Codex 0.162.1 hands $BROWSER (measured).
  const real =
    'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_X' +
    '&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=c' +
    '&code_challenge_method=S256&state=s&originator=codex-tui';
  assert.equal(isCodexSignInUrl(real), true);
  for (const bad of [
    'http://auth.openai.com/oauth/authorize',
    'https://auth.openai.com:8443/oauth/authorize',
    'https://user@auth.openai.com/oauth/authorize',
    'https://evil.example.com/oauth/authorize',
    'https://auth.openai.com.evil.example.com/oauth/authorize',
    'https://auth.openai.com/codex/device',
    'https://chatgpt.com/',
    'not a url',
  ]) {
    assert.equal(isCodexSignInUrl(bad), false, bad);
  }
  assert.equal(codexCallbackPort(real), CODEX_SIGN_IN_PORT);
  assert.equal(
    codexCallbackPort(
      'https://evil.example.com/oauth/authorize?redirect_uri=http://127.0.0.1:1455/',
    ),
    null,
  );
});

test('loopbackRedirectPort: a loopback http redirect only', () => {
  const at = (r: string) => `https://x.example.com/a?redirect_uri=${encodeURIComponent(r)}`;
  assert.equal(loopbackRedirectPort(at('http://localhost:54545/callback')), 54545);
  assert.equal(loopbackRedirectPort(at('http://127.0.0.1:1455/auth/callback')), 1455);
  assert.equal(loopbackRedirectPort(at('https://127.0.0.1:1455/')), null);
  assert.equal(loopbackRedirectPort(at('http://10.0.0.1:1455/')), null);
  assert.equal(loopbackRedirectPort(at('http://localhost/')), null);
  assert.equal(loopbackRedirectPort('https://x.example.com/a'), null);
});

test('agentCliInstructions: the shared contract names the agent and its vendor', () => {
  const t = agentCliInstructions('from "{{terminal}}"; network: {{vendor}} and {{vendor}}', {
    terminal: 'Codex terminal',
    vendor: 'OpenAI',
  });
  assert.equal(t, 'from "Codex terminal"; network: OpenAI and OpenAI');
});

test('codexConfigWithDefaults: adds the folder trust once, never a second table', () => {
  // A first start: no file yet.
  assert.equal(
    codexConfigWithDefaults('', '/home/u/app'),
    '\n[projects."/home/u/app"]\ntrust_level = "trusted"\n',
  );
  // What Codex itself writes later: the entry is appended, nothing else
  // touched.
  const codexWritten = 'model = "x"\n[tui]\nscreen_reader_detection_done = true';
  const once = codexConfigWithDefaults(codexWritten, '/home/u/app');
  assert.equal(once, `${codexWritten}\n\n[projects."/home/u/app"]\ntrust_level = "trusted"\n`);
  // Idempotent: a second start changes nothing.
  assert.equal(codexConfigWithDefaults(once, '/home/u/app'), once);
  // The user's own choice for that folder is kept, whatever its level.
  const user = '[projects."/home/u/app"]\ntrust_level = "untrusted"\n';
  assert.equal(codexConfigWithDefaults(user, '/home/u/app'), user);
  // Another folder's trust does not count.
  assert.ok(
    codexConfigWithDefaults('[projects."/other"]\ntrust_level = "trusted"\n', '/a').includes(
      '[projects."/a"]',
    ),
  );
  // A path with a quote stays a valid TOML key.
  assert.ok(codexConfigWithDefaults('', '/a"b').includes('[projects."/a\\"b"]'));
});

test('codexTrustRoot: the nearest git root at or above the folder, else the folder', () => {
  // Built with the platform's path rules (codexTrustRoot resolves: `/repo` is
  // `C:\repo` on Windows).
  const repo = path.resolve('/repo');
  const has = new Set([path.join(repo, '.git')]);
  assert.equal(
    codexTrustRoot(path.join(repo, 'kits', 'app'), (p) => has.has(p)),
    repo,
  );
  assert.equal(
    codexTrustRoot(repo, (p) => has.has(p)),
    repo,
  );
  const other = path.resolve('/data/apps/x');
  assert.equal(
    codexTrustRoot(other, (p) => has.has(p)),
    other,
  );
});

test("codexLaunchArgs: Codex's 'ultra' effort passes through (its level above max)", () => {
  const args = codexLaunchArgs({ hookCommand: null, instructions: '', model: '', effort: 'ultra' });
  assert.ok(args.includes('model_reasoning_effort="ultra"'));
});

test('CODEX_MODELS_ARGS: the catalog shipped in the binary - no network, no update check, no plugins', () => {
  assert.deepEqual(CODEX_MODELS_ARGS.slice(-3), ['debug', 'models', '--bundled']);
  for (const o of [
    'check_for_update_on_startup=false',
    'features.plugins=false',
    'analytics.enabled=false',
    'feedback.enabled=false',
  ]) {
    assert.equal(CODEX_MODELS_ARGS[CODEX_MODELS_ARGS.indexOf(o) - 1], '-c', o);
  }
});

/**
 * The shape `codex debug models` printed (measured 0.162.1), trimmed to the
 * fields read.
 */
const level = (effort: string) => ({ effort, description: `${effort} reasoning` });
const catalog = (models: unknown[]) => JSON.stringify({ models });
const model = (slug: string, priority: number, extra: Record<string, unknown> = {}) => ({
  slug,
  display_name: slug.toUpperCase(),
  description: `About ${slug}.`,
  visibility: 'list',
  priority,
  default_reasoning_level: 'medium',
  supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(level),
  base_instructions: 'x'.repeat(50),
  ...extra,
});

test("parseCodexModels: Codex's listed models in its order, with their effort levels", () => {
  const models = parseCodexModels(
    catalog([
      model('gpt-6-astra', 2, { default_reasoning_level: 'low' }),
      model('gpt-6.1-sol', 1),
      model('gpt-daybreak-blue-latest', 11, { visibility: 'hide' }),
      model('gpt-5.5', 13, {
        supported_reasoning_levels: ['xhigh', 'low', 'medium', 'high', 'minimal'].map(level),
      }),
      model('codex-auto-review', 43, { visibility: 'hide' }),
    ]),
  );
  assert.deepEqual(
    models?.map((m) => m.id),
    ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.5'],
    'hidden ones left out, sorted by priority',
  );
  assert.deepEqual(models?.[0], {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1-SOL',
    description: 'About gpt-6.1-sol.',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'medium',
  });
  assert.equal(models?.[1].defaultEffort, 'low');
  // Levels in our scale's order; one outside it (minimal) is not offered.
  assert.deepEqual(models?.[2].efforts, ['low', 'medium', 'high', 'xhigh']);
});

test('parseCodexModels: malformed entries are skipped; a non-catalog output is null', () => {
  const models = parseCodexModels(
    catalog([
      null,
      'gpt-x',
      model('--profile', 1),
      model('a b', 2),
      model('no-levels', 3, {
        supported_reasoning_levels: 'high',
        default_reasoning_level: 'ultra',
        display_name: 42,
        description: '  spread\n  over   lines  ',
      }),
      model('no-priority', 0, { priority: 'first' }),
    ]),
  );
  assert.deepEqual(
    models?.map((m) => m.id),
    ['no-levels', 'no-priority'],
  );
  assert.deepEqual(models?.[0], {
    id: 'no-levels',
    name: 'no-levels',
    description: 'spread over lines',
    efforts: [],
    defaultEffort: null,
  });
  assert.equal(parseCodexModels('not json'), null);
  assert.equal(parseCodexModels('{"data": []}'), null);
  assert.equal(parseCodexModels('null'), null);
  assert.deepEqual(parseCodexModels(catalog([])), []);
});

test("watchCodexSignInEnd: ready a moment after the Enter that leaves its 'Signed in' screen", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const configDir = path.join(os.tmpdir(), 'no-such-codex-home');
  let signedIn = false;
  const looked: string[] = [];
  const exists = (file: string) => {
    looked.push(file);
    return signedIn;
  };
  let ready = 0;
  const watch = watchCodexSignInEnd(configDir, () => ready++, exists);

  // Signed out: the Enter that picks a sign-in option, typed text: nothing.
  watch.key('\r');
  watch.key('a');
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS * 2);
  assert.equal(ready, 0);
  assert.equal(looked[0], path.join(configDir, 'auth.json'));

  // Signed in (its login file there): other keys or a paste do nothing, the
  // Enter does - after the wait, once.
  signedIn = true;
  watch.key('x');
  watch.key('\x1b[200~hello\r\x1b[201~');
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS * 2);
  assert.equal(ready, 0);
  watch.key('\r');
  watch.key('\r');
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS - 1);
  assert.equal(ready, 0);
  t.mock.timers.tick(1);
  assert.equal(ready, 1);
  watch.key('\r');
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS * 2);
  assert.equal(ready, 1, 'only once');

  // Stopped (the session ended) before or during the wait: never.
  const stopped = watchCodexSignInEnd(
    configDir,
    () => ready++,
    () => true,
  );
  stopped.key('\r');
  stopped.stop();
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS * 2);
  stopped.key('\r');
  t.mock.timers.tick(CODEX_READY_AFTER_ENTER_MS * 2);
  assert.equal(ready, 1);
});
