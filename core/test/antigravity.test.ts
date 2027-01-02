// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Google's Antigravity CLI for the terminal panel (antigravity.ts). Locks in
// what measuring Antigravity 1.5.25 showed: one build per platform under the
// exact URL + SHA-512 of Google's manifest, a home of its own given as HOME
// (it has no config-folder variable) that survives the cage's env, the two off
// switches and their exact values, launch flags + per-launch settings, what
// its hook events mean for a turn, our answer for each of its tools (its
// built-in command tool denied, ours approved), the four hosts, the sign-in
// pages the core may open, and the `agy models` output. No download is run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ANTIGRAVITY_BIND_PORTS,
  ANTIGRAVITY_BUILTIN_COMMAND_TOOL,
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_CONTEXT_HOOK,
  ANTIGRAVITY_DENIED_TOOLS,
  ANTIGRAVITY_DOWNLOAD_PREFIX,
  ANTIGRAVITY_EFFORT_LEVELS,
  ANTIGRAVITY_EGRESS_HOSTS,
  ANTIGRAVITY_HOOK_EVENTS,
  ANTIGRAVITY_HOOK_FLAG,
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_HOOK_TIMEOUT_S,
  ANTIGRAVITY_MANIFEST_BASE,
  ANTIGRAVITY_MCP_CWD_ENV,
  ANTIGRAVITY_MCP_HOME_ENV,
  ANTIGRAVITY_MCP_SERVER,
  ANTIGRAVITY_MAC_OPEN_SCRIPT,
  ANTIGRAVITY_MCP_TOOL,
  ANTIGRAVITY_MODELS_ARGS,
  ANTIGRAVITY_OAUTH_REDIRECT,
  ANTIGRAVITY_OFF_ENV,
  ANTIGRAVITY_PIN,
  ANTIGRAVITY_READY_POLL_MS,
  ANTIGRAVITY_PLATFORMS,
  ANTIGRAVITY_VERSION,
  antigravityBinaryMagicOk,
  antigravityBinaryPath,
  antigravityCageEnv,
  ANTIGRAVITY_WIN_NO_BROWSER_ENV,
  antigravityCageScope,
  antigravityAppInstructionsNote,
  antigravityConfigDir,
  antigravityDownloadMagicOk,
  antigravityEffortArg,
  antigravityEgressHosts,
  antigravityEnv,
  antigravityGlibcLoader,
  antigravityHomeEnv,
  antigravityHookCommand,
  antigravityHookEntry,
  antigravityHookFilePath,
  antigravityHooksWithOurs,
  antigravityHostLibc,
  antigravityLaunchArgs,
  antigravityHasNoServerFlag,
  ANTIGRAVITY_NO_SERVER_FROM,
  antigravityModelNamesEffort,
  antigravityLaunchSettings,
  antigravityMacCageScope,
  antigravityWinCageScope,
  antigravityManifestUrl,
  antigravityMcpConfigWithOurs,
  antigravityMcpFilePath,
  antigravityMcpServerEntry,
  antigravityOnboardingFilePath,
  antigravityOpensOnPrompt,
  antigravityPaths,
  antigravityPinnedDownload,
  antigravityPlatform,
  antigravityRulesFilePath,
  antigravitySessionRules,
  antigravitySessionRulesFilePath,
  antigravitySessionRulesMaxBytes,
  antigravitySignInLinkWatcher,
  antigravityTokenFilePath,
  antigravityToolDecision,
  currentAntigravityPlatform,
  findAntigravityBinary,
  isAntigravityConversationId,
  isAntigravityDownloadUrl,
  isAntigravityModelArg,
  isAntigravityOverrideEnv,
  isAntigravitySignInUrl,
  isAntigravityVersion,
  parseAntigravityManifest,
  parseAntigravityModels,
  parseAntigravityVersion,
  watchAntigravityReady,
  writeAntigravityMacOpen,
  writeAntigravityHookFile,
  writeAntigravityMcpFile,
  writeAntigravityRulesFile,
  writeAntigravitySessionRulesFile,
  ANTIGRAVITY_HOOK_SIGNALS,
  ANTIGRAVITY_RULES_BUDGET_CHARS,
  ANTIGRAVITY_RULES_FILE_MAX_BYTES,
  ANTIGRAVITY_SESSION_LOCK_FILE,
  ANTIGRAVITY_SESSION_LOCK_STALE_MS,
  ANTIGRAVITY_SESSION_REQUEST_FILE,
  ANTIGRAVITY_SESSION_REQUEST_VALID_MS,
  acquireAntigravitySessionLock,
  antigravitySessionLockLive,
  antigravitySessionRequestedBy,
  takeOverAntigravitySession,
} from '../src/antigravity.ts';
import { claudeWinCageEnv } from '../src/claude-code.ts';
import { agentCliInstructions } from '../src/agent-cli.ts';
import { CAGED_REALPATH_FLAGS } from '../src/node-runtime.ts';

const LINUX_X64 = antigravityPlatform('linux', 'x64')!;

test('the pin: a version, and a URL + SHA-512 for each of the seven builds', () => {
  assert.ok(isAntigravityVersion(ANTIGRAVITY_VERSION));
  assert.deepEqual(Object.keys(ANTIGRAVITY_PIN).sort(), [
    'darwin_amd64',
    'darwin_arm64',
    'linux_amd64',
    'linux_amd64_musl',
    'linux_arm64',
    'windows_amd64',
    'windows_arm64',
  ]);
  const seen = new Set<string>();
  for (const [name, pin] of Object.entries(ANTIGRAVITY_PIN)) {
    assert.ok(isAntigravityDownloadUrl(pin.url), `${name}: a download in Google's bucket`);
    assert.ok(
      pin.url.startsWith(`${ANTIGRAVITY_DOWNLOAD_PREFIX}${ANTIGRAVITY_VERSION}-`),
      `${name}: the pinned version's own folder`,
    );
    assert.match(pin.sha512, /^[0-9a-f]{128}$/, `${name}: a SHA-512`);
    assert.match(pin.url, name.startsWith('windows') ? /\.exe$/ : /\.tar\.gz$/);
    seen.add(pin.sha512);
    seen.add(pin.url);
  }
  assert.equal(seen.size, 14, 'no value copied from another build');
});

test('versions: X.Y.Z only', () => {
  for (const v of ['1.5.25', '0.0.1', '12.345.678901']) assert.ok(isAntigravityVersion(v), v);
  for (const v of ['1.5', '1.5.25-beta', 'v1.5.25', '1.5.25\n', '', null, 15, '../1.5.25']) {
    assert.ok(!isAntigravityVersion(v), String(v));
  }
  assert.equal(parseAntigravityVersion('1.5.25\n'), '1.5.25');
  assert.equal(parseAntigravityVersion('warning: something\n1.6.0\n'), '1.6.0');
  assert.equal(parseAntigravityVersion('Antigravity CLI'), null);
  assert.equal(parseAntigravityVersion(''), null);
});

test('paths: installs under tools/antigravity/<version>, one home, its files in it', () => {
  const p = antigravityPaths('/data');
  assert.equal(p.toolsDir, path.join('/data', 'tools', 'antigravity'));
  assert.equal(p.installDir, path.join(p.toolsDir, ANTIGRAVITY_VERSION));
  assert.equal(p.homeDir, path.join('/data', 'antigravity-home'));
  assert.equal(antigravityPaths('/data', '1.6.0').installDir, path.join(p.toolsDir, '1.6.0'));
  assert.equal(antigravityPaths('/data', '1.6.0').homeDir, p.homeDir, 'every version, one home');

  const config = antigravityConfigDir(p.homeDir);
  assert.equal(config, path.join(p.homeDir, '.gemini', 'config'));
  assert.equal(antigravityHookFilePath(p.homeDir), path.join(config, 'hooks.json'));
  assert.equal(antigravityMcpFilePath(p.homeDir), path.join(config, 'mcp_config.json'));
  assert.equal(antigravityRulesFilePath(p.homeDir), path.join(config, 'AGENTS.md'));
  assert.equal(
    antigravityTokenFilePath(p.homeDir),
    path.join(p.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
  );
});

test("platforms: Google's seven builds, musl for Linux x64 only", () => {
  assert.deepEqual(antigravityPlatform('linux', 'x64'), {
    manifest: 'linux_amd64',
    archive: 'tar.gz',
    bin: 'antigravity',
  });
  assert.equal(antigravityPlatform('linux', 'arm64')?.manifest, 'linux_arm64');
  assert.equal(antigravityPlatform('linux', 'x64', 'musl')?.manifest, 'linux_amd64_musl');
  assert.equal(antigravityPlatform('linux', 'arm64', 'musl'), null, 'no musl arm64 build');
  assert.equal(antigravityPlatform('darwin', 'arm64')?.manifest, 'darwin_arm64');
  assert.equal(antigravityPlatform('darwin', 'x64')?.manifest, 'darwin_amd64');
  assert.deepEqual(antigravityPlatform('win32', 'x64'), {
    manifest: 'windows_amd64',
    archive: 'exe',
    bin: 'antigravity.exe',
  });
  assert.equal(antigravityPlatform('win32', 'arm64')?.manifest, 'windows_arm64');
  assert.equal(antigravityPlatform('linux', 'ia32'), null);
  assert.equal(antigravityPlatform('freebsd', 'x64'), null);
  for (const [platform, arch, libc] of [
    ['linux', 'x64', 'glibc'],
    ['linux', 'x64', 'musl'],
    ['linux', 'arm64', 'glibc'],
    ['darwin', 'x64', 'glibc'],
    ['darwin', 'arm64', 'glibc'],
    ['win32', 'x64', 'glibc'],
    ['win32', 'arm64', 'glibc'],
  ] as const) {
    const plat = antigravityPlatform(platform, arch, libc)!;
    assert.ok(ANTIGRAVITY_PIN[plat.manifest], `${plat.manifest} is pinned`);
  }
});

test('the Linux build follows the MACHINE: glibc when its loader is there', () => {
  assert.equal(antigravityGlibcLoader('x64'), '/lib64/ld-linux-x86-64.so.2');
  assert.equal(antigravityGlibcLoader('arm64'), '/lib/ld-linux-aarch64.so.1');
  assert.equal(antigravityGlibcLoader('ia32'), null);
  assert.equal(
    antigravityHostLibc('x64', (p) => p === '/lib64/ld-linux-x86-64.so.2'),
    'glibc',
  );
  assert.equal(
    antigravityHostLibc('x64', () => false),
    'musl',
  );
  assert.equal(
    antigravityHostLibc('arm64', (p) => p === '/lib64/ld-linux-x86-64.so.2'),
    'musl',
    "another arch's loader does not count",
  );
});

test('offered on Linux, macOS and Windows; the installed binary is found by its file', () => {
  assert.deepEqual([...ANTIGRAVITY_PLATFORMS], ['linux', 'darwin', 'win32']);
  assert.equal(currentAntigravityPlatform('linux', 'x64', 'glibc')?.manifest, 'linux_amd64');
  assert.equal(currentAntigravityPlatform('linux', 'x64', 'musl')?.manifest, 'linux_amd64_musl');
  assert.equal(currentAntigravityPlatform('linux', 'arm64', 'musl'), null);
  assert.equal(currentAntigravityPlatform('darwin', 'arm64')?.manifest, 'darwin_arm64');
  assert.equal(currentAntigravityPlatform('darwin', 'x64')?.manifest, 'darwin_amd64');
  assert.equal(currentAntigravityPlatform('win32', 'x64')?.manifest, 'windows_amd64');
  assert.equal(currentAntigravityPlatform('win32', 'arm64')?.manifest, 'windows_arm64');
  assert.equal(currentAntigravityPlatform('freebsd', 'x64'), null, 'not offered there');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-'));
  try {
    assert.equal(findAntigravityBinary(dir, LINUX_X64), null);
    assert.equal(findAntigravityBinary(dir, null), null);
    const bin = antigravityBinaryPath(dir, LINUX_X64);
    assert.equal(bin, path.join(dir, 'antigravity'));
    fs.mkdirSync(bin);
    assert.equal(findAntigravityBinary(dir, LINUX_X64), null, 'a folder is not the binary');
    fs.rmdirSync(bin);
    fs.writeFileSync(bin, '');
    assert.equal(findAntigravityBinary(dir, LINUX_X64), bin);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloads: only Google's bucket, a plain path", () => {
  for (const pin of Object.values(ANTIGRAVITY_PIN)) assert.ok(isAntigravityDownloadUrl(pin.url));
  for (const bad of [
    'http://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-1/linux-x64/a.tar.gz',
    'https://storage.googleapis.com/another-bucket/antigravity-cli/1.5.25-1/linux-x64/a.tar.gz',
    'https://example.com/antigravity-public/antigravity-cli/1.5.25-1/linux-x64/a.tar.gz',
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}1.5.25-1/../../other/a.tar.gz`,
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}1.5.25-1/linux-x64/a.tar.gz?x=1`,
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}1.5.25-1/linux-x64/a.tar.gz#x`,
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}a.tar.gz`,
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}1.5.25-1//a.tar.gz`,
    ANTIGRAVITY_DOWNLOAD_PREFIX,
    `${ANTIGRAVITY_DOWNLOAD_PREFIX}${'a/'.repeat(300)}a.tar.gz`,
    42,
    null,
  ]) {
    assert.ok(!isAntigravityDownloadUrl(bad), String(bad).slice(0, 80));
  }
});

test('the release manifest: its URL per build, and only a well-formed one parses', () => {
  assert.equal(antigravityManifestUrl(LINUX_X64), `${ANTIGRAVITY_MANIFEST_BASE}/linux_amd64.json`);
  assert.equal(
    antigravityManifestUrl(antigravityPlatform('win32', 'arm64')!),
    `${ANTIGRAVITY_MANIFEST_BASE}/windows_arm64.json`,
  );
  assert.ok(ANTIGRAVITY_MANIFEST_BASE.startsWith('https://'));

  // Google's own manifest, as served for 1.5.25 (linux_amd64).
  const pin = ANTIGRAVITY_PIN.linux_amd64;
  const real = JSON.stringify({ version: '1.5.25', url: pin.url, sha512: pin.sha512 }, null, 2);
  assert.deepEqual(parseAntigravityManifest(real), { version: '1.5.25', ...pin });

  const good = { version: '1.6.0', url: pin.url, sha512: pin.sha512 };
  assert.equal(parseAntigravityManifest(JSON.stringify(good))?.version, '1.6.0');
  for (const bad of [
    { ...good, version: '1.6.0-rc1' },
    { ...good, version: 160 },
    { ...good, url: 'https://example.com/cli.tar.gz' },
    { ...good, url: undefined },
    { ...good, sha512: pin.sha512.slice(1) },
    { ...good, sha512: pin.sha512.toUpperCase() },
    { ...good, sha512: `${pin.sha512.slice(0, 127)}g` },
    null,
    [],
    'text',
  ]) {
    assert.equal(parseAntigravityManifest(JSON.stringify(bad)), null, JSON.stringify(bad));
  }
  assert.equal(parseAntigravityManifest('<html>Service Unavailable</html>'), null);
  assert.equal(parseAntigravityManifest(''), null);
});

test('the pinned download: for the pinned version only', () => {
  assert.deepEqual(
    antigravityPinnedDownload(ANTIGRAVITY_VERSION, LINUX_X64),
    ANTIGRAVITY_PIN.linux_amd64,
  );
  assert.deepEqual(
    antigravityPinnedDownload(ANTIGRAVITY_VERSION, antigravityPlatform('win32', 'x64')!),
    ANTIGRAVITY_PIN.windows_amd64,
  );
  assert.equal(antigravityPinnedDownload('1.6.0', LINUX_X64), null, 'a channel version: no pin');
});

test('download magic: gzip for the archives, MZ for the Windows binary', () => {
  const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
  const mz = new Uint8Array([0x4d, 0x5a, 0x78, 0x00]);
  const html = new TextEncoder().encode('<htm');
  const win = antigravityPlatform('win32', 'x64')!;
  assert.ok(antigravityDownloadMagicOk(LINUX_X64, gzip));
  assert.ok(antigravityDownloadMagicOk(antigravityPlatform('darwin', 'arm64')!, gzip));
  assert.ok(antigravityDownloadMagicOk(win, mz));
  assert.ok(!antigravityDownloadMagicOk(LINUX_X64, mz));
  assert.ok(!antigravityDownloadMagicOk(win, gzip));
  assert.ok(!antigravityDownloadMagicOk(LINUX_X64, html));
  assert.ok(!antigravityDownloadMagicOk(win, html));
  assert.ok(!antigravityDownloadMagicOk(LINUX_X64, new Uint8Array()));
});

test('binary magic: ELF, Mach-O or MZ for the build, whatever the download was', () => {
  const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]);
  const macho = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]);
  const fat = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
  const mz = new Uint8Array([0x4d, 0x5a, 0x78, 0x00]);
  const mac = antigravityPlatform('darwin', 'arm64')!;
  const win = antigravityPlatform('win32', 'arm64')!;
  assert.ok(antigravityBinaryMagicOk(LINUX_X64, elf));
  assert.ok(antigravityBinaryMagicOk(antigravityPlatform('linux', 'x64', 'musl')!, elf));
  assert.ok(antigravityBinaryMagicOk(mac, macho));
  assert.ok(antigravityBinaryMagicOk(mac, fat));
  assert.ok(antigravityBinaryMagicOk(win, mz));
  assert.ok(!antigravityBinaryMagicOk(LINUX_X64, mz));
  assert.ok(!antigravityBinaryMagicOk(LINUX_X64, macho));
  assert.ok(!antigravityBinaryMagicOk(mac, elf));
  assert.ok(!antigravityBinaryMagicOk(win, elf));
  assert.ok(!antigravityBinaryMagicOk(LINUX_X64, new Uint8Array([0x1f, 0x8b])), 'still gzipped');
  assert.ok(!antigravityBinaryMagicOk(LINUX_X64, new Uint8Array()));
});

test('override env: anything that would change its account, endpoint or config', () => {
  for (const name of [
    'AGY_ADC_AUTH',
    'AGY_LLM_GATEWAY_URL',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'ANTIGRAVITY_PROJECT_ID',
    'GEMINI_API_KEY',
    'GOOGLE_GEMINI_BASE_URL',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT',
    'CLOUD_CODE_URL',
    'gemini_api_key',
  ]) {
    assert.ok(isAntigravityOverrideEnv(name), name);
  }
  for (const name of ['PATH', 'HOME', 'HTTPS_PROXY', 'TERM', 'XAI_API_KEY', 'MY_GOOGLE_THING']) {
    assert.ok(!isAntigravityOverrideEnv(name), name);
  }
});

test('the off switches: the exact values Antigravity reads', () => {
  assert.deepEqual(ANTIGRAVITY_OFF_ENV, {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
  });
});

test('env: overrides stripped, its own home as HOME + XDG, the off switches on top', () => {
  const env = antigravityEnv(
    {
      PATH: '/usr/bin',
      TERM: 'xterm-256color',
      HOME: '/home/u',
      XDG_CONFIG_HOME: '/home/u/.config',
      GEMINI_API_KEY: 'k',
      GOOGLE_GEMINI_BASE_URL: 'https://example.com',
      AGY_ADC_AUTH: 'true',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      ANTIGRAVITY_PROJECT_ID: 'p',
    },
    '/data/antigravity-home',
    'linux',
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.TERM, 'xterm-256color');
  assert.equal(env.HOME, '/data/antigravity-home');
  assert.equal(env.XDG_CONFIG_HOME, '/data/antigravity-home/.config');
  assert.equal(env.XDG_DATA_HOME, '/data/antigravity-home/.local/share');
  assert.equal(env.XDG_STATE_HOME, '/data/antigravity-home/.local/state');
  assert.equal(env.XDG_CACHE_HOME, '/data/antigravity-home/.cache');
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true', "ours wins over the user's value");
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  for (const gone of [
    'GEMINI_API_KEY',
    'GOOGLE_GEMINI_BASE_URL',
    'AGY_ADC_AUTH',
    'ANTIGRAVITY_PROJECT_ID',
  ]) {
    assert.ok(!(gone in env), gone);
  }
});

test('Windows home: USERPROFILE + APPDATA (+ HOME), no XDG', () => {
  const home = 'C:\\data\\antigravity-home';
  assert.deepEqual(antigravityHomeEnv(home, 'win32'), {
    HOME: home,
    USERPROFILE: home,
    APPDATA: `${home}\\AppData\\Roaming`,
  });
  const env = antigravityEnv({ USERPROFILE: 'C:\\Users\\u', Path: 'C:\\Windows' }, home, 'win32');
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.APPDATA, `${home}\\AppData\\Roaming`);
  assert.equal(env.Path, 'C:\\Windows');
  assert.ok(!('XDG_CONFIG_HOME' in env));
});

test('cage env: the proxy + the run scratch as TMPDIR, but HOME stays its own home', () => {
  const env = antigravityCageEnv(
    { HTTPS_PROXY: 'http://t@127.0.0.1:9' },
    '/scratch',
    '/data/antigravity-home',
    'linux',
  );
  assert.equal(env.HTTPS_PROXY, 'http://t@127.0.0.1:9');
  assert.equal(env.TMPDIR, '/scratch');
  assert.equal(env.HOME, '/data/antigravity-home', 'not the run scratch: its login lives there');
  assert.equal(env.XDG_CONFIG_HOME, '/data/antigravity-home/.config');
  // As the launch applies them: the env, then the cage env on top.
  const launched = {
    ...antigravityEnv({ PATH: '/usr/bin' }, '/data/antigravity-home', 'linux'),
    ...env,
  };
  assert.equal(launched.HOME, '/data/antigravity-home');
  assert.equal(launched.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.ok(!('SSH_CONNECTION' in env), 'the browser switch is Windows-only');
  assert.ok(!('SSH_CONNECTION' in antigravityCageEnv({}, '/s', '/h', 'darwin')));
});

test('hooks: the three events we listen to, the flag and the time limit', () => {
  assert.deepEqual([...ANTIGRAVITY_HOOK_EVENTS], ['PreInvocation', 'Stop', 'PreToolUse']);
  assert.ok(ANTIGRAVITY_HOOK_EVENTS.includes(ANTIGRAVITY_CONTEXT_HOOK));
  assert.equal(ANTIGRAVITY_HOOK_FLAG, '--antigravity');
  assert.ok(ANTIGRAVITY_HOOK_TIMEOUT_S > 3, 'longer than the hook program waits itself');
});

test('tools: its command tool denied with our tool named, ours approved, six more off', () => {
  assert.equal(ANTIGRAVITY_BUILTIN_COMMAND_TOOL, 'run_command');
  assert.equal(ANTIGRAVITY_COMMAND_TOOL, `mcp_${ANTIGRAVITY_MCP_SERVER}_${ANTIGRAVITY_MCP_TOOL}`);
  assert.equal(ANTIGRAVITY_COMMAND_TOOL, 'mcp_shell_run');

  const builtin = antigravityToolDecision('run_command');
  assert.equal(builtin.decision, 'deny');
  assert.match(builtin.reason ?? '', /mcp_shell_run/, 'the model is told where to go');

  assert.deepEqual(antigravityToolDecision('mcp_shell_run'), { decision: 'auto_approve' });

  assert.deepEqual([...ANTIGRAVITY_DENIED_TOOLS].sort(), [
    'define_subagent',
    'invoke_subagent',
    'manage_subagents',
    'run_workflow',
    'schedule',
    'swarm',
  ]);
  for (const tool of ANTIGRAVITY_DENIED_TOOLS) {
    const d = antigravityToolDecision(tool);
    assert.equal(d.decision, 'deny', tool);
    assert.ok(d.reason?.includes(tool), tool);
  }
  for (const tool of [
    'read_file',
    'write_file',
    'edit_file',
    'search_web',
    'ask_question',
    'mcp_other_tool',
  ]) {
    assert.deepEqual(antigravityToolDecision(tool), { decision: 'allow' }, tool);
  }
  // Always a decision: Antigravity denies the tool when a hook answers none.
  for (const odd of [undefined, null, 42, '']) {
    assert.deepEqual(antigravityToolDecision(odd), { decision: 'allow' });
  }
});

test('effort + model + conversation id: only what Antigravity takes', () => {
  assert.deepEqual([...ANTIGRAVITY_EFFORT_LEVELS], ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const e of ANTIGRAVITY_EFFORT_LEVELS) assert.equal(antigravityEffortArg(e), e);
  assert.equal(antigravityEffortArg('ultra'), 'max');
  for (const e of ['', 'none', 'minimal', 'High', 'turbo']) {
    assert.equal(antigravityEffortArg(e), null, e);
  }

  for (const m of ['gemini-4-hydrogen-high', 'gemini-4-hydrogen', 'claude-opus-5.5', 'a']) {
    assert.ok(isAntigravityModelArg(m), m);
  }
  for (const m of ['', '-flag', '--model', 'a b', 'a;b', 'Gemini 4 Hydrogen (High)', 'a\nb']) {
    assert.ok(!isAntigravityModelArg(m), JSON.stringify(m));
  }

  assert.ok(isAntigravityConversationId('4037eedb-584d-4a96-b218-34fd67aa7c4a'));
  for (const id of ['', '4037eedb', '4037EEDB-584D-4A96-B218-34FD67AA7C4A', '--continue', 42]) {
    assert.ok(!isAntigravityConversationId(id), String(id));
  }
});

test('launch settings: this launch only - folder trust, no nested sandbox, no credits', () => {
  assert.deepEqual(antigravityLaunchSettings('/apps/notes'), {
    trustedWorkspaces: ['/apps/notes'],
    enableTerminalSandbox: false,
    useG1Credits: false,
    showFeedbackSurvey: false,
  });
});

test('launch args: accept-edits + the settings, then model, effort and History', () => {
  const settings = JSON.stringify(antigravityLaunchSettings('/apps/notes'));
  assert.deepEqual(
    antigravityLaunchArgs({ appDir: '/apps/notes', model: '', effort: '', version: '1.5.25' }),
    ['--mode', 'accept-edits', '--settings', settings],
  );
  assert.deepEqual(
    antigravityLaunchArgs({
      appDir: '/apps/notes',
      version: '1.5.25',
      model: ' gemini-4-hydrogen ',
      effort: 'ultra',
    }).slice(4),
    ['--model', 'gemini-4-hydrogen', '--effort', 'max'],
  );
  // A row of `agy models` names its own level: another --effort beside it is
  // refused (measured), so none is passed.
  assert.equal(antigravityModelNamesEffort('gemini-4-hydrogen-low'), true);
  assert.equal(antigravityModelNamesEffort('gemini-4-hydrogen'), false);
  assert.equal(antigravityModelNamesEffort(''), false);
  assert.deepEqual(
    antigravityLaunchArgs({
      appDir: '/apps/notes',
      version: '1.5.25',
      model: 'gemini-4-hydrogen-low',
      effort: 'high',
    }).slice(4),
    ['--model', 'gemini-4-hydrogen-low'],
  );
  assert.deepEqual(
    antigravityLaunchArgs({
      appDir: '/apps/notes',
      model: '',
      effort: 'low',
      version: '1.5.25',
    }).slice(4),
    ['--effort', 'low'],
  );
  assert.deepEqual(
    antigravityLaunchArgs({
      appDir: '/apps/notes',
      model: '--evil',
      effort: 'turbo',
      version: '1.5.25',
    }).slice(4),
    [],
    'a model or effort it would not take is dropped',
  );
  const id = '4037eedb-584d-4a96-b218-34fd67aa7c4a';
  assert.deepEqual(
    antigravityLaunchArgs({
      appDir: '/apps/notes',
      version: '1.5.25',
      model: '',
      effort: '',
      resume: true,
      resumeConversation: id,
    }).slice(4),
    ['--conversation', id],
  );
  for (const resumeConversation of [null, undefined, 'not-an-id']) {
    assert.deepEqual(
      antigravityLaunchArgs({
        appDir: '/apps/notes',
        version: '1.5.25',
        model: '',
        effort: '',
        resume: true,
        resumeConversation,
      }).slice(4),
      ['--continue'],
    );
  }
  assert.ok(
    !antigravityLaunchArgs({
      appDir: '/apps/notes',
      version: '1.5.25',
      model: '',
      effort: '',
      resumeConversation: id,
    }).includes('--conversation'),
    'only when History asked for it',
  );
  // An app folder with a quote or a space stays ONE argv element of JSON.
  const odd = antigravityLaunchArgs({
    appDir: '/apps/my "notes" app',
    model: '',
    effort: '',
    version: '1.5.25',
  });
  assert.deepEqual(JSON.parse(odd[3]).trustedWorkspaces, ['/apps/my "notes" app']);
  for (const never of ['--dangerously-skip-permissions', '--sandbox', '--remote-control']) {
    assert.ok(!odd.includes(never), never);
  }
});

test('launch args: --no-server from 1.6.7 (its shared CLI server), never before (1.5.25 refuses it)', () => {
  assert.equal(ANTIGRAVITY_NO_SERVER_FROM, '1.6.7');
  for (const v of ['1.6.7', '1.6.10', '1.7.0', '2.0.0'])
    assert.ok(antigravityHasNoServerFlag(v), v);
  for (const v of ['1.5.25', '1.6.6', '1.5.99']) assert.ok(!antigravityHasNoServerFlag(v), v);
  const settings = JSON.stringify(antigravityLaunchSettings('/apps/notes'));
  assert.deepEqual(
    antigravityLaunchArgs({ appDir: '/apps/notes', model: '', effort: '', version: '1.6.7' }),
    ['--mode', 'accept-edits', '--no-server', '--settings', settings],
  );
  assert.ok(
    !antigravityLaunchArgs({
      appDir: '/apps/notes',
      model: '',
      effort: '',
      version: '1.5.25',
    }).includes('--no-server'),
  );
});

test('the cage: four hosts, its install read-only, its home written, ephemeral binds', () => {
  // play.googleapis.com: a Google AI Pro account new to Antigravity gets a
  // 404 mid-turn until it has reached that host once (measured).
  assert.deepEqual(ANTIGRAVITY_EGRESS_HOSTS, [
    'daily-cloudcode-pa.googleapis.com',
    'www.googleapis.com',
    'oauth2.googleapis.com',
    'play.googleapis.com',
  ]);
  assert.deepEqual(antigravityEgressHosts(['registry.npmjs.org', 'www.googleapis.com']), [
    'registry.npmjs.org',
    'www.googleapis.com',
    'daily-cloudcode-pa.googleapis.com',
    'oauth2.googleapis.com',
    'play.googleapis.com',
  ]);
  for (const refused of ['accounts.google.com', 'aicode.googleapis.com', 'www.gstatic.com']) {
    assert.ok(!ANTIGRAVITY_EGRESS_HOSTS.includes(refused), refused);
  }
  const scope = antigravityCageScope(
    {
      read: ['/app'],
      write: ['/app', '/scratch'],
      hosts: ['registry.npmjs.org'],
    } as unknown as Parameters<typeof antigravityCageScope>[0],
    {
      installDir: '/data/tools/antigravity/1.5.25',
      homeDir: '/data/antigravity-home',
      extraRead: ['/hooks'],
      isRealDir: () => false,
    },
  );
  assert.ok(scope.read.includes('/data/tools/antigravity/1.5.25'));
  assert.ok(scope.read.includes('/data/antigravity-home'));
  assert.ok(scope.read.includes('/hooks'));
  assert.ok(scope.write.includes('/data/antigravity-home'));
  assert.ok(
    !scope.write.includes('/data/tools/antigravity/1.5.25'),
    'its install stays read-only: that is also what stops its self-update',
  );
  assert.deepEqual(scope.hosts, antigravityEgressHosts(['registry.npmjs.org']));
  assert.deepEqual([...ANTIGRAVITY_BIND_PORTS], [0]);
});

test('Windows: the cage scope, and its home kept over the cage profile folders', () => {
  const install = 'C:\\data\\tools\\antigravity\\1.5.25';
  const home = 'C:\\data\\antigravity-home';
  const scope = antigravityWinCageScope(
    {
      read: ['C:\\app'],
      write: ['C:\\app', 'C:\\scratch'],
      hosts: ['registry.npmjs.org'],
    } as unknown as Parameters<typeof antigravityWinCageScope>[0],
    { installDir: install, homeDir: home, extraRead: ['C:\\hooks'] },
  );
  for (const dir of ['C:\\app', install, home, 'C:\\hooks']) {
    assert.ok(scope.read.includes(dir), dir);
  }
  assert.deepEqual(scope.write, ['C:\\app', 'C:\\scratch', home]);
  assert.ok(
    !scope.write.includes(install),
    'its install stays read-only: that is also what stops its self-update',
  );
  assert.deepEqual(scope.hosts, antigravityEgressHosts(['registry.npmjs.org']));

  // As a start applies them (terminal-agents.ts agentWinLaunchCommand): the
  // cage's profile folders in the run scratch, then its own cage env - its
  // home is where its login is, the rest stays in the scratch.
  const scratch = 'C:\\scratch';
  const env = {
    ...claudeWinCageEnv(scratch),
    ...antigravityCageEnv({ HTTPS_PROXY: 'http://t@127.0.0.1:9' }, scratch, home, 'win32'),
  };
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.HOME, home);
  assert.equal(env.APPDATA, `${home}\\AppData\\Roaming`);
  assert.equal(env.LOCALAPPDATA, path.join(scratch, 'AppData', 'Local'));
  assert.equal(env.TEMP, scratch);
  assert.equal(env.TMPDIR, scratch);
  assert.equal(env.HTTPS_PROXY, 'http://t@127.0.0.1:9');
  // It must not start the browser from the cage (an Edge there = a gray,
  // empty window): with SSH_CONNECTION it takes the session for SSH.
  assert.deepEqual(ANTIGRAVITY_WIN_NO_BROWSER_ENV, {
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
  });
  assert.equal(env.SSH_CONNECTION, ANTIGRAVITY_WIN_NO_BROWSER_ENV.SSH_CONNECTION);
});

test(
  'macOS: the cage scope, and the `open` it finds first',
  { skip: process.platform === 'win32' },
  () => {
    const scope = antigravityMacCageScope(
      {
        read: ['/app'],
        write: ['/app', '/scratch'],
        hosts: ['registry.npmjs.org'],
      } as unknown as Parameters<typeof antigravityMacCageScope>[0],
      {
        installDir: '/data/tools/antigravity/1.5.25',
        homeDir: '/data/antigravity-home',
        extraRead: ['/hooks'],
        developerDir: '/Library/Developer/CommandLineTools',
      },
    );
    for (const dir of [
      '/usr',
      '/Library/Developer/CommandLineTools',
      '/data/tools/antigravity/1.5.25',
      '/data/antigravity-home',
      '/hooks',
    ]) {
      assert.ok(scope.read.includes(dir), dir);
    }
    assert.ok(scope.write.includes('/data/antigravity-home'));
    assert.ok(
      !scope.write.includes('/data/tools/antigravity/1.5.25'),
      'its install stays read-only: that is also what stops its self-update',
    );
    assert.deepEqual(scope.hosts, antigravityEgressHosts(['registry.npmjs.org']));

    // Its own `open`: it only says no (the system's one crashes in the cage),
    // and a start writes it again whatever the agent left there.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-open-'));
    try {
      const dir = writeAntigravityMacOpen(scratch);
      assert.equal(dir, path.join(scratch, 'antigravity-bin'));
      const open = path.join(dir, 'open');
      const run = spawnSync(open, ['https://accounts.google.com/'], { encoding: 'utf8' });
      assert.equal(run.status, 1);
      assert.equal(run.stdout, '');
      assert.match(run.stderr, /^open: not available in the Assistant's sandbox\n$/);
      fs.writeFileSync(open, '#!/bin/sh\nexit 0\n');
      assert.equal(writeAntigravityMacOpen(scratch), dir);
      assert.equal(fs.readFileSync(open, 'utf8'), ANTIGRAVITY_MAC_OPEN_SCRIPT);
      assert.ok(fs.statSync(open).mode & 0o100, 'executable');
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  },
);

test("sign-in URLs: Google's sign-in for Antigravity and its verify page, nothing else", () => {
  // As the 1.5.25 TUI prints it (client id shortened).
  const signIn =
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1-a.apps.googleusercontent.com' +
    '&code_challenge=NP70VZv1yF&code_challenge_method=S256&prompt=consent' +
    '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code' +
    '&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+openid&state=tgWKa';
  assert.ok(isAntigravitySignInUrl(signIn));
  assert.equal(ANTIGRAVITY_OAUTH_REDIRECT, 'https://antigravity.google/oauth-callback');
  assert.ok(isAntigravitySignInUrl('https://accounts.google.com/v3/signin/continue?x=1&y=2'));
  for (const bad of [
    signIn.replace('https://accounts', 'http://accounts'),
    signIn.replace('accounts.google.com', 'accounts.google.com.example.com'),
    signIn.replace('accounts.google.com', 'user@accounts.google.com'),
    signIn.replace('accounts.google.com', 'accounts.google.com:8443'),
    signIn.replace('antigravity.google%2Foauth-callback', 'example.com%2Fcallback'),
    signIn.replace('&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback', ''),
    'https://accounts.google.com/o/oauth2/auth',
    'https://accounts.google.com/',
    'https://accounts.google.com/v3/signin/continue/../../other',
    'https://www.google.com/v3/signin/continue',
    'https://example.com/?next=https://accounts.google.com/o/oauth2/auth',
    `${signIn}&pad=${'x'.repeat(4000)}`,
    'not a url',
    '',
  ]) {
    assert.ok(!isAntigravitySignInUrl(bad), bad.slice(0, 90));
  }
});

test('`agy models`: one `<id>\\t<label>` line per model; nothing when signed out', () => {
  assert.deepEqual(ANTIGRAVITY_MODELS_ARGS, ['models']);
  // Measured 1.5.25, the free account.
  const out =
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n' +
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\n' +
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n' +
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  assert.deepEqual(parseAntigravityModels(out), [
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  ]);
  assert.deepEqual(
    parseAntigravityModels('Fetching available models...\r\na-1\tA One\r\na-1\tAgain\r\n'),
    [{ id: 'a-1', label: 'A One' }],
    'CRLF, a status line and a repeated id',
  );
  assert.deepEqual(parseAntigravityModels('--evil\tLabel\nok-1\tFine\n'), [
    { id: 'ok-1', label: 'Fine' },
  ]);
  assert.equal(parseAntigravityModels(''), null, 'signed out: stdout is empty');
  assert.equal(parseAntigravityModels('Please sign in to view available models.\n'), null);
});

/**
 * The bundled node as Linux launches it: the musl loader first, node's own
 * flags, the env it needs.
 */
const NODE = {
  file: '/core/node/ld-musl-x86_64.so.1',
  prefixArgs: ['--library-path', '/core/node/lib', '/core/node/node', '--no-warnings'],
  env: { OPENSSL_CONF: '/core/node/openssl.cnf' },
};

test('hook command: one shell string - quoted on POSIX, a bare `node` on Windows', () => {
  assert.equal(
    antigravityHookCommand(NODE, '/core/dist/claude-hook.js', 'linux'),
    "OPENSSL_CONF='/core/node/openssl.cnf' '/core/node/ld-musl-x86_64.so.1' '--library-path' " +
      "'/core/node/lib' '/core/node/node' '--no-warnings' '/core/dist/claude-hook.js' --antigravity",
  );
  // A path with a space and a quote stays one shell word.
  const odd = antigravityHookCommand(
    { file: "/my core/it's/node", prefixArgs: [], env: {} },
    '/my core/hook.js',
    'darwin',
  );
  assert.equal(odd, `'/my core/it'\\''s/node' '/my core/hook.js' --antigravity`);

  const win = antigravityHookCommand(
    { file: 'C:\\Core\\node\\node.exe', prefixArgs: ['--no-warnings'], env: { OPENSSL_CONF: 'x' } },
    'C:\\Core\\resources\\app.asar.unpacked\\dist\\claude-hook.js',
    'win32',
  );
  assert.equal(
    win,
    `node ${CAGED_REALPATH_FLAGS.join(' ')} --no-warnings ` +
      '"C:\\Core\\resources\\app.asar.unpacked\\dist\\claude-hook.js" --antigravity',
  );
  assert.ok(
    !win.includes('node.exe'),
    'never a full path to the program: cmd.exe refuses it caged',
  );
});

test('hooks.json: our named hook on the three events; other named hooks kept', () => {
  const entry = antigravityHookEntry('CMD');
  const handler = { type: 'command', command: 'CMD', timeout: ANTIGRAVITY_HOOK_TIMEOUT_S };
  assert.deepEqual(entry, {
    PreInvocation: [handler],
    Stop: [handler],
    PreToolUse: [{ matcher: '*', hooks: [handler] }],
  });
  assert.equal(ANTIGRAVITY_HOOK_NAME, 'tweakable');

  const fresh = antigravityHooksWithOurs(null, 'CMD');
  assert.deepEqual(JSON.parse(fresh), { tweakable: entry });
  assert.ok(fresh.endsWith('}\n'));

  const theirs = { lint: { PostToolUse: [{ matcher: 'edit_file', hooks: [{ command: './l' }] }] } };
  const merged = JSON.parse(
    antigravityHooksWithOurs(JSON.stringify({ ...theirs, tweakable: { Stop: [] } }), 'NEW'),
  );
  assert.deepEqual(merged.lint, theirs.lint, 'a hook the user made in Antigravity is kept');
  assert.deepEqual(merged.tweakable, antigravityHookEntry('NEW'), 'ours is replaced whole');

  for (const broken of ['', 'not json', '[]', '"text"', 'null', '42']) {
    assert.deepEqual(JSON.parse(antigravityHooksWithOurs(broken, 'CMD')), { tweakable: entry });
  }
});

test('the files in its home: hooks, MCP config and rules are written whole, in place', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-home-'));
  try {
    const hookFile = writeAntigravityHookFile(home, 'ONE');
    assert.equal(hookFile, antigravityHookFilePath(home));
    fs.writeFileSync(
      hookFile,
      JSON.stringify({ mine: { Stop: [] }, ...JSON.parse(fs.readFileSync(hookFile, 'utf8')) }),
    );
    writeAntigravityHookFile(home, 'TWO');
    const hooks = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
    assert.deepEqual(Object.keys(hooks).sort(), ['mine', 'tweakable']);
    assert.equal(hooks.tweakable.Stop[0].command, 'TWO');

    const entry = antigravityMcpServerEntry(NODE, '/core/dist/antigravity-mcp.js', {
      appDir: '/apps/notes',
      commandHome: '/scratch',
    });
    const mcpFile = writeAntigravityMcpFile(home, entry);
    assert.equal(mcpFile, antigravityMcpFilePath(home));
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpFile, 'utf8')), {
      mcpServers: { shell: entry },
    });

    const rules = writeAntigravityRulesFile(home, '# Rules\n\nBe careful.\n\n\n');
    assert.equal(rules, antigravityRulesFilePath(home));
    assert.equal(fs.readFileSync(rules, 'utf8'), '# Rules\n\nBe careful.\n');
    writeAntigravityRulesFile(home, '   \n');
    assert.ok(!fs.existsSync(rules), 'no instructions: no stale rules file');
    writeAntigravityRulesFile(home, '');

    assert.deepEqual(
      fs.readdirSync(antigravityConfigDir(home)).sort(),
      ['hooks.json', 'mcp_config.json'],
      'no temporary file left',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('MCP config: our server = the bundled node on the program; other servers kept', () => {
  assert.equal(ANTIGRAVITY_MCP_CWD_ENV, 'TWEAKABLE_COMMAND_CWD');
  assert.equal(ANTIGRAVITY_MCP_HOME_ENV, 'TWEAKABLE_COMMAND_HOME');
  const entry = antigravityMcpServerEntry(
    NODE,
    '/core/dist/antigravity-mcp.js',
    { appDir: '/apps/notes', commandHome: '/scratch' },
    'linux',
  );
  assert.deepEqual(entry, {
    command: '/core/node/ld-musl-x86_64.so.1',
    args: [
      '--library-path',
      '/core/node/lib',
      '/core/node/node',
      '--no-warnings',
      '/core/dist/antigravity-mcp.js',
    ],
    env: {
      OPENSSL_CONF: '/core/node/openssl.cnf',
      TWEAKABLE_COMMAND_CWD: '/apps/notes',
      TWEAKABLE_COMMAND_HOME: '/scratch',
    },
    tools: { run: { eager: true } },
  });
  const uncaged = antigravityMcpServerEntry(NODE, '/s.js', { appDir: '/a', commandHome: null });
  assert.ok(!('TWEAKABLE_COMMAND_HOME' in (uncaged.env as object)), 'no scratch: HOME as it is');

  const win = antigravityMcpServerEntry(
    { file: 'C:\\Core\\node.exe', prefixArgs: [], env: {} },
    'C:\\Core\\dist\\antigravity-mcp.js',
    { appDir: 'C:\\apps\\notes', commandHome: null },
    'win32',
  );
  assert.equal(win.command, 'C:\\Core\\node.exe', 'no shell here: the full path is fine');
  assert.deepEqual(win.args, [...CAGED_REALPATH_FLAGS, 'C:\\Core\\dist\\antigravity-mcp.js']);

  assert.deepEqual(JSON.parse(antigravityMcpConfigWithOurs(null, entry)), {
    mcpServers: { [ANTIGRAVITY_MCP_SERVER]: entry },
  });
  const theirs = { command: 'sqlite-mcp', args: ['/db'] };
  const merged = JSON.parse(
    antigravityMcpConfigWithOurs(
      JSON.stringify({ other: 1, mcpServers: { db: theirs, shell: { command: 'old' } } }),
      entry,
    ),
  );
  assert.deepEqual(merged, { other: 1, mcpServers: { db: theirs, shell: entry } });
  for (const broken of ['', 'nope', '[]', '{"mcpServers": []}', '{"mcpServers": "x"}']) {
    assert.deepEqual(JSON.parse(antigravityMcpConfigWithOurs(broken, entry)).mcpServers, {
      shell: entry,
    });
  }
});

test('the hook signals: what the hook program forwards, as the turn tracker reads it', () => {
  assert.deepEqual(ANTIGRAVITY_HOOK_SIGNALS, { PreInvocation: 'turn-start', Stop: 'turn-end' });
});

test('the rules files: the contract, then what changes at each start, both written whole', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-home-'));
  try {
    assert.equal(antigravityRulesFilePath(home), path.join(home, '.gemini/config/AGENTS.md'));
    assert.equal(
      antigravitySessionRulesFilePath(home),
      path.join(home, '.gemini/config/GEMINI.md'),
    );
    const file = writeAntigravitySessionRulesFile(home, 'Apply mode: manual.\n\n\n');
    assert.equal(file, antigravitySessionRulesFilePath(home));
    assert.equal(fs.readFileSync(file, 'utf8'), 'Apply mode: manual.\n');
    writeAntigravityRulesFile(home, 'The contract.');
    assert.deepEqual(fs.readdirSync(antigravityConfigDir(home)).sort(), ['AGENTS.md', 'GEMINI.md']);
    writeAntigravitySessionRulesFile(home, ' \n');
    assert.deepEqual(fs.readdirSync(antigravityConfigDir(home)), ['AGENTS.md'], 'none: removed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("its limits on rules: a file's size, a budget for all - and what that leaves us", () => {
  assert.equal(ANTIGRAVITY_RULES_FILE_MAX_BYTES, 24_000);
  assert.equal(ANTIGRAVITY_RULES_BUDGET_CHARS, 60_000);
  // The budget minus a margin, minus a full app AGENTS.md, minus the contract.
  assert.equal(antigravitySessionRulesMaxBytes(18_000), 60_000 - 2_000 - 24_000 - 18_000);
  assert.equal(antigravitySessionRulesMaxBytes(0), 24_000, 'never more than one file holds');
  assert.equal(antigravitySessionRulesMaxBytes(24_000), 10_000);
  // A contract over a file's size is cut there by Antigravity: it counts as
  // one full file.
  assert.equal(antigravitySessionRulesMaxBytes(40_000), 10_000);
  // Whatever the contract, the three files stay inside the budget.
  for (const contract of [0, 12_000, 18_100, 24_000, 30_000]) {
    const total =
      Math.min(contract, 24_000) + 24_000 + antigravitySessionRulesMaxBytes(contract) + 2_000;
    assert.ok(total <= ANTIGRAVITY_RULES_BUDGET_CHARS, `${contract}: ${total}`);
  }
});

test('the contract fits one rules file, and names the tools as the hook knows them', () => {
  const asset = (name: string) =>
    fs.readFileSync(path.join(import.meta.dirname, '..', 'assets', name), 'utf8').trim();
  const own = asset('antigravity-instructions.md');
  const contract =
    agentCliInstructions(asset('agent-cli-instructions.md'), {
      terminal: 'Antigravity terminal',
      vendor: 'Google',
    }) + `\n\n${own}`;
  const bytes = Buffer.byteLength(contract, 'utf8');
  // Past this size Antigravity cuts the contract's end without a word: split
  // it (or shorten it) before it gets there.
  assert.ok(bytes <= ANTIGRAVITY_RULES_FILE_MAX_BYTES, `the contract is ${bytes} bytes`);
  assert.ok(own.includes(`\`${ANTIGRAVITY_COMMAND_TOOL}\``));
  assert.ok(own.includes(`\`${ANTIGRAVITY_BUILTIN_COMMAND_TOOL}\``));
  for (const tool of ['schedule', 'swarm', 'run_workflow']) {
    assert.ok(ANTIGRAVITY_DENIED_TOOLS.includes(tool));
    assert.ok(own.includes(`\`${tool}\``), tool);
  }
  // The command tool's own limits (antigravity-mcp.ts).
  const mcp = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'antigravity-mcp.ts'),
    'utf8',
  );
  assert.match(mcp, /const DEFAULT_TIMEOUT_S = 120;/);
  assert.match(mcp, /const MAX_TIMEOUT_S = 600;/);
  assert.match(own, /after 120 seconds unless you\s+give `timeout_seconds` \(at most 600\)/);
});

test("an app's AGENTS.md longer than Antigravity reads: the model is told to read the rest", () => {
  assert.equal(antigravityAppInstructionsNote(''), '');
  assert.equal(antigravityAppInstructionsNote('x'.repeat(24_000)), '');
  // 300 lines of 100 bytes: the first 24,000 bytes are its first 240 lines.
  const lines = Array.from({ length: 300 }, (_, i) =>
    `${String(i + 1).padStart(3, '0')} `.padEnd(99, 'r'),
  );
  const long = lines.join('\n');
  assert.equal(Buffer.byteLength(long), 29_999);
  const note = antigravityAppInstructionsNote(long);
  assert.match(note, /only its first 24000 bytes; the file is 29999 bytes long\./);
  assert.match(
    note,
    /read the rest of `AGENTS\.md` in the app folder with your file tool, from line 241 to its end/,
  );
  // A cut inside a line: the rest starts with that line.
  assert.match(antigravityAppInstructionsNote(`x${long}`), /from line 240 to its end/);
  // Bytes, not characters.
  assert.equal(antigravityAppInstructionsNote('é'.repeat(12_000)), '');
  assert.notEqual(antigravityAppInstructionsNote('é'.repeat(12_001)), '');
});

test('the rules of a start: the fixed parts in order, then the imports that fit - never a cut one', () => {
  const imp = (file: string, size: number) =>
    `[Imported from \`${file}\` - a relative link in it is relative to that file's folder]\n` +
    `${'i'.repeat(size)}\n[End of \`${file}\`]`;
  // No import: the non-empty blocks, a blank line between them.
  assert.deepEqual(antigravitySessionRules(['Mode.', '', '  Audience.\n', 'Log.'], [], 10_000), {
    text: 'Mode.\n\nAudience.\n\nLog.',
    importsLeftOut: [],
    blocksLeftOut: 0,
  });
  assert.deepEqual(antigravitySessionRules([], [], 10_000), {
    text: '',
    importsLeftOut: [],
    blocksLeftOut: 0,
  });

  // Imports that fit come after an intro line, whole.
  const small = antigravitySessionRules(
    ['Mode.'],
    [imp('/app/a.md', 500), imp('/app/b.md', 500)],
    10_000,
  );
  assert.deepEqual([small.importsLeftOut, small.blocksLeftOut], [[], 0]);
  assert.match(small.text, /^Mode\.\n\nThis app's `AGENTS\.md` has `@<path>` lines/);
  assert.ok(
    small.text.includes(imp('/app/a.md', 500)) && small.text.includes(imp('/app/b.md', 500)),
  );
  assert.ok(!small.text.includes('did not fit'));

  // One that does not fit is named, not cut; a later, smaller one still goes
  // in.
  const tight = antigravitySessionRules(
    ['Mode.'],
    [imp('/app/a.md', 500), imp('/shared/big.md', 9_000), imp('/app/c.md', 300)],
    4_000,
  );
  assert.deepEqual(tight.importsLeftOut, ['/shared/big.md']);
  assert.equal(tight.blocksLeftOut, 0);
  assert.ok(
    tight.text.includes(imp('/app/a.md', 500)) && tight.text.includes(imp('/app/c.md', 300)),
  );
  assert.ok(!tight.text.includes('i'.repeat(600)), 'nothing of the big one');
  assert.match(
    tight.text,
    /These imported files did not fit here\. Read each of them with your file tool before you change anything - they are part of your instructions:\n- `\/shared\/big\.md`$/,
  );
  assert.ok(Buffer.byteLength(tight.text) <= 4_000, `${Buffer.byteLength(tight.text)} bytes`);

  // None fits: only the names.
  const none = antigravitySessionRules(
    ['Mode.'],
    [imp('/a.md', 5_000), imp('/b.md', 5_000)],
    2_000,
  );
  assert.deepEqual(none.importsLeftOut, ['/a.md', '/b.md']);
  assert.ok(!none.text.includes('The imported files:'));
  assert.match(none.text, /- `\/a\.md`\n- `\/b\.md`$/);
  assert.ok(Buffer.byteLength(none.text) <= 2_000);

  // A fixed part too large for what is left is left out whole, and counted.
  const full = antigravitySessionRules(['Mode.', 'x'.repeat(300), 'Log.'], [], 200);
  assert.deepEqual(full, { text: 'Mode.\n\nLog.', importsLeftOut: [], blocksLeftOut: 1 });
  // Bytes, not characters: 60 two-byte letters do not fit in 100 bytes.
  assert.equal(antigravitySessionRules(['é'.repeat(60)], [], 100).blocksLeftOut, 1);
  assert.equal(antigravitySessionRules(['e'.repeat(60)], [], 100).blocksLeftOut, 0);
  // Always inside the limit, whatever comes.
  for (const max of [0, 50, 500, 3_000, 16_000]) {
    const r = antigravitySessionRules(
      ['Mode.', 'Audience.'.repeat(40), 'Log.'.repeat(100)],
      [imp('/a.md', 2_000), imp('/b.md', 20_000), imp('/c.md', 100)],
      max,
    );
    assert.ok(Buffer.byteLength(r.text) <= max, `${max}: ${Buffer.byteLength(r.text)}`);
  }
});

test("the sign-in link: read from the terminal's hyperlink sequence, once per link", () => {
  const url = (state: string) =>
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1-x.apps.googleusercontent.com' +
    `&code_challenge=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=${state}`;
  const link = (u: string, end = '\x07') =>
    `\x1b]8;;${u}${end}Click here to authenticate\x1b]8;;${end}`;
  const watch = antigravitySignInLinkWatcher();
  assert.equal(watch('Welcome to the Antigravity CLI. You are currently not signed in.'), null);
  // The wrapped URL on the screen is not what is read: only the link is.
  assert.equal(
    watch(` Your browser should open automatically. If not:\r\n ${url('s1').slice(0, 90)}\r\n`),
    null,
  );
  assert.equal(watch(link(url('s1'))), url('s1'));
  // The TUI draws the same link again at every frame.
  assert.equal(watch(link(url('s1'))), null);
  assert.equal(watch(`\x1b[2J${link(url('s1'))}`), null);
  // A new sign-in is a new link; the other terminator works too.
  assert.equal(watch(link(url('s2'), '\x1b\\')), url('s2'));
  // A sequence split over two chunks.
  const text = link(url('s3'));
  assert.equal(watch(text.slice(0, 40)), null);
  assert.equal(watch(text.slice(40)), url('s3'));
  // Any other link is never answered: not Google's sign-in for Antigravity.
  const other = antigravitySignInLinkWatcher();
  for (const u of [
    'https://example.com/',
    'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fexample.com%2Fcb',
    'file:///etc/passwd',
  ]) {
    assert.equal(other(link(u)), null, u);
  }
  // Google's "Verify your info" page is one of the two it opens.
  const verify = 'https://accounts.google.com/v3/signin/continue?x=1';
  assert.equal(other(link(verify)), verify);
  // Old output is dropped: only the end of the stream is kept.
  const long = antigravitySignInLinkWatcher();
  assert.equal(long(link(url('s4')).slice(0, 50) + 'x'.repeat(9_000)), null);
  assert.equal(long(link(url('s4')).slice(50)), null);
});

test('ready at start: signed in AND past its first-run screens, by two files of its home', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-home-'));
  try {
    const token = antigravityTokenFilePath(home);
    const onboarding = antigravityOnboardingFilePath(home);
    assert.equal(onboarding, path.join(home, '.gemini/antigravity-cli/cache/onboarding.json'));
    assert.equal(antigravityOpensOnPrompt(home), false, 'a new home');
    fs.mkdirSync(path.dirname(onboarding), { recursive: true });
    // As 1.5.25 writes it.
    const done = {
      consumerOnboardingComplete: true,
      enterpriseOnboardingComplete: false,
      onboardingComplete: true,
    };
    fs.writeFileSync(onboarding, JSON.stringify(done));
    assert.equal(antigravityOpensOnPrompt(home), false, 'onboarded but signed out');
    fs.writeFileSync(token, 'never read');
    assert.equal(antigravityOpensOnPrompt(home), true);
    // The token file is only looked for.
    const read: string[] = [];
    antigravityOpensOnPrompt(home, (file) => {
      read.push(file);
      return fs.readFileSync(file, 'utf8');
    });
    assert.deepEqual(read, [onboarding]);
    for (const text of [
      JSON.stringify({ ...done, onboardingComplete: false }),
      JSON.stringify({ onboardingComplete: 'true' }),
      '{}',
      'null',
      '{',
    ]) {
      fs.writeFileSync(onboarding, text);
      assert.equal(antigravityOpensOnPrompt(home), false, text);
    }
    fs.rmSync(onboarding);
    assert.equal(antigravityOpensOnPrompt(home), false, 'signed in, its first-run screens next');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('ready later: a start on its sign-in or first-run screens is watched until its prompt', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tick = () => t.mock.timers.tick(ANTIGRAVITY_READY_POLL_MS);
  let onPrompt = false;
  let looks = 0;
  let ready = 0;
  const watch = () =>
    watchAntigravityReady(
      '/home',
      () => ready++,
      (homeDir) => {
        assert.equal(homeDir, '/home');
        looks++;
        return onPrompt;
      },
    );

  // Nothing before the first look; signed out, it goes on looking.
  watch();
  assert.equal(looks, 0);
  tick();
  tick();
  tick();
  assert.deepEqual([looks, ready], [3, 0]);
  // The record is written as the last screen is confirmed: told on the next
  // look only, once, and it stops looking.
  onPrompt = true;
  tick();
  assert.deepEqual([looks, ready], [4, 0]);
  tick();
  assert.deepEqual([looks, ready], [5, 1]);
  tick();
  tick();
  assert.deepEqual([looks, ready], [5, 1]);

  // A file that goes away again (a sign-out on the way) starts the count over.
  looks = 0;
  ready = 0;
  onPrompt = true;
  const stop = watch();
  tick();
  onPrompt = false;
  tick();
  onPrompt = true;
  tick();
  assert.deepEqual([looks, ready], [3, 0]);
  // Stopped (the session ended, or a prompt came first): nothing more.
  stop();
  tick();
  tick();
  assert.deepEqual([looks, ready], [3, 0]);
  stop();
});

test('ready later: the watch reads the two files of the home it is given', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-home-'));
  try {
    let ready = 0;
    watchAntigravityReady(home, () => ready++);
    t.mock.timers.tick(ANTIGRAVITY_READY_POLL_MS * 3);
    assert.equal(ready, 0, 'a new home');
    // Its sign-in, then its last first-run screen.
    const onboarding = antigravityOnboardingFilePath(home);
    fs.mkdirSync(path.dirname(onboarding), { recursive: true });
    fs.writeFileSync(antigravityTokenFilePath(home), 'never read');
    t.mock.timers.tick(ANTIGRAVITY_READY_POLL_MS * 3);
    assert.equal(ready, 0, 'signed in, on its first-run screens');
    fs.writeFileSync(onboarding, '{"onboardingComplete":true}');
    t.mock.timers.tick(ANTIGRAVITY_READY_POLL_MS * 2);
    assert.equal(ready, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the Antigravity session lock: one app at a time on the machine, named to the others', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-lock-')), 'tools');
  const file = path.join(dir, ANTIGRAVITY_SESSION_LOCK_FILE);
  const now = 1_000_000_000;
  const alive = (pid: number) => pid === 1 || pid === 2;
  const take = (pid: number, at = now) =>
    acquireAntigravitySessionLock(dir, `App ${pid}`, { pid, now: at, isAlive: alive });
  try {
    const first = take(1);
    assert.ok('lock' in first);
    // Refreshed well within the stale time.
    assert.ok(first.lock.refreshEveryMs * 2 <= ANTIGRAVITY_SESSION_LOCK_STALE_MS);
    // Another app's core: refused, told who holds it.
    assert.deepEqual(take(2), { heldBy: 'App 1', yields: true });
    // The file appears whole; no temporary file stays beside it.
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_LOCK_FILE]);
    const held = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(held.pid, 1);
    assert.equal(held.app, 'App 1');
    // Refreshed, it stays live past the stale time; not refreshed, it is
    // stale even with its pid alive (a pid can be reused).
    const later = now + ANTIGRAVITY_SESSION_LOCK_STALE_MS + 1000;
    first.lock.refresh(later);
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_LOCK_FILE]);
    assert.deepEqual(take(2, later), { heldBy: 'App 1', yields: true });
    const second = take(2, later + ANTIGRAVITY_SESSION_LOCK_STALE_MS);
    assert.ok('lock' in second);
    // The first holder, late: its refresh and release leave the new lock be.
    first.lock.refresh(later);
    first.lock.release();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 2);
    second.lock.release();
    assert.equal(fs.existsSync(file), false);
    // A dead holder, or an unreadable file: taken over.
    fs.writeFileSync(file, JSON.stringify({ pid: 3, token: 'x', app: 'App 3', at: now }));
    const third = take(2);
    assert.ok('lock' in third);
    fs.writeFileSync(file, '{"pid":');
    assert.ok('lock' in take(1));
    // This core's own earlier session, still ending (a restart): taken over,
    // and that session's release then leaves the new lock alone.
    const again = take(1);
    assert.ok('lock' in again);
    third.lock.release();
    assert.equal(fs.existsSync(file), true);
    again.lock.release();
    assert.equal(fs.existsSync(file), false);
    // The real process check: this process is alive.
    const real = acquireAntigravitySessionLock(dir, 'Real');
    assert.ok('lock' in real);
    assert.deepEqual(acquireAntigravitySessionLock(dir, 'Other', { pid: process.pid + 1 }), {
      heldBy: 'Real',
      yields: true,
    });
    real.lock.release();
    // A lock written by a core from before the requests: it does not yield.
    fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 'old', app: 'Old', at: now }));
    assert.deepEqual(take(2), { heldBy: 'Old', yields: false });
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('the Antigravity session request: the holder is asked, stops, and the lock goes', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-agy-request-')), 'tools');
  const file = path.join(dir, ANTIGRAVITY_SESSION_LOCK_FILE);
  const requestFile = path.join(dir, ANTIGRAVITY_SESSION_REQUEST_FILE);
  const alive = (pid: number) => pid === 1 || pid === 2;
  const take = (pid: number) =>
    acquireAntigravitySessionLock(dir, `App ${pid}`, { pid, isAlive: alive });
  const ask = (opts: { cancelled?: () => boolean; waitMs?: number } = {}) =>
    takeOverAntigravitySession(dir, 'App 2', { pid: 2, isAlive: alive, pollMs: 10, ...opts });
  try {
    // Nothing held: nothing asked.
    await ask();
    assert.equal(fs.existsSync(requestFile), false);

    const first = take(1);
    assert.ok('lock' in first);
    assert.equal(first.lock.requestedBy(), null);
    // Checked often enough for the asking app's wait.
    assert.ok(first.lock.requestCheckEveryMs * 5 <= ANTIGRAVITY_SESSION_REQUEST_VALID_MS);

    // Asked: the holder sees who asks, stops (its release) - the asking app's
    // wait ends, both files are gone, and the lock is free to take.
    let seen: string | null = null;
    const holder = setInterval(() => {
      seen = first.lock.requestedBy();
      if (seen === null) return;
      clearInterval(holder);
      first.lock.release();
    }, 10);
    try {
      await ask({ waitMs: 5000 });
    } finally {
      clearInterval(holder);
    }
    assert.equal(seen, 'App 2');
    assert.deepEqual(fs.readdirSync(dir), []);
    const second = take(2);
    assert.ok('lock' in second);

    // A holder that does not answer: the wait ends, the request is withdrawn
    // and the lock is still its holder's.
    const before = fs.readFileSync(file, 'utf8');
    const asking = takeOverAntigravitySession(dir, 'App 1', {
      pid: 1,
      isAlive: alive,
      pollMs: 10,
      waitMs: 150,
    });
    assert.equal(second.lock.requestedBy(), 'App 1');
    await asking;
    assert.equal(second.lock.requestedBy(), null);
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_LOCK_FILE]);
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    // A start dropped while it waits: the same.
    let dropped = false;
    const waiting = takeOverAntigravitySession(dir, 'App 1', {
      pid: 1,
      isAlive: alive,
      pollMs: 10,
      waitMs: 5000,
      cancelled: () => dropped,
    });
    dropped = true;
    await waiting;
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_LOCK_FILE]);

    // A request for another lock (an earlier holder's), or an old one, is not
    // this holder's; its release leaves another lock's request in place.
    const token = (JSON.parse(before) as { token: string }).token;
    const request = (over: object) =>
      fs.writeFileSync(
        requestFile,
        JSON.stringify({ token, id: 'r', app: 'App 1', at: Date.now(), ...over }),
      );
    request({});
    assert.equal(second.lock.requestedBy(), 'App 1');
    request({ at: Date.now() - ANTIGRAVITY_SESSION_REQUEST_VALID_MS });
    assert.equal(second.lock.requestedBy(), null);
    request({ app: 7 });
    assert.equal(second.lock.requestedBy(), '');
    request({ token: 'another' });
    assert.equal(second.lock.requestedBy(), null);
    fs.writeFileSync(requestFile, '{"token":');
    assert.equal(second.lock.requestedBy(), null);
    request({ token: 'another' });
    second.lock.release();
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_REQUEST_FILE]);
    fs.rmSync(requestFile);

    // A core from before the requests is not asked: it would not answer.
    fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 'old', app: 'Old', at: Date.now() }));
    await ask({ waitMs: 5000 });
    assert.deepEqual(fs.readdirSync(dir), [ANTIGRAVITY_SESSION_LOCK_FILE]);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('antigravitySessionRequestedBy: this lock, asked recently', () => {
  const now = 1_000_000_000;
  const by = (request: object | null) => antigravitySessionRequestedBy(request, 't', now);
  assert.equal(by({ token: 't', app: 'A', at: now }), 'A');
  assert.equal(
    by({ token: 't', app: 'A', at: now - ANTIGRAVITY_SESSION_REQUEST_VALID_MS + 1 }),
    'A',
  );
  assert.equal(by({ token: 't', app: 'A', at: now - ANTIGRAVITY_SESSION_REQUEST_VALID_MS }), null);
  // (A clock set back since.)
  assert.equal(by({ token: 't', app: 'A', at: now + ANTIGRAVITY_SESSION_REQUEST_VALID_MS }), null);
  assert.equal(by({ token: 'u', app: 'A', at: now }), null);
  assert.equal(by({ token: 't', app: 'A', at: String(now) }), null);
  assert.equal(by({ token: 't', at: now }), '');
  assert.equal(by(null), null);
});

test('antigravitySessionLockLive: another live pid, refreshed recently', () => {
  const now = 1_000_000_000;
  const opts = { pid: 1, now, isAlive: (pid: number) => pid !== 9 };
  assert.equal(antigravitySessionLockLive({ pid: 2, at: now }, opts), true);
  assert.equal(antigravitySessionLockLive({ pid: 1, at: now }, opts), false);
  assert.equal(antigravitySessionLockLive({ pid: 9, at: now }, opts), false);
  assert.equal(
    antigravitySessionLockLive({ pid: 2, at: now - ANTIGRAVITY_SESSION_LOCK_STALE_MS }, opts),
    false,
  );
  // A time far ahead (a clock set back since): stale too.
  assert.equal(
    antigravitySessionLockLive({ pid: 2, at: now + 2 * ANTIGRAVITY_SESSION_LOCK_STALE_MS }, opts),
    false,
  );
  assert.equal(antigravitySessionLockLive({ pid: '2', at: now }, opts), false);
  assert.equal(antigravitySessionLockLive(null, opts), false);
});
