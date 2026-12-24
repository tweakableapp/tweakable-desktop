// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Mistral's Vibe CLI for the terminal panel (vibe.ts). Locks in what measuring
// Vibe 3.2.7 showed: two release archives per platform (the terminal UI inside
// `vibe-acp`, the `vibe-app-server` back end) under exact URLs + SHA-512, no
// build without glibc on Linux, a home of its own (VIBE_HOME) that survives
// the cage's env, the overrides removed and the off switches set, the launch
// flags, what its hook events mean for a turn, our answer for its tools, the
// four hosts and the one sign-in page the core may open. No download is run.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VIBE_APP_SERVER_DIR,
  VIBE_APPROVAL_POLICY,
  VIBE_DENIED_TOOLS,
  VIBE_DEVICE_URL,
  VIBE_DOWNLOAD_PREFIX,
  VIBE_EGRESS_HOSTS,
  VIBE_HOOK_EVENTS,
  VIBE_HOOK_FLAG,
  VIBE_HOOK_SIGNALS,
  VIBE_READY_HOOK,
  VIBE_OFF_ENV,
  VIBE_PIN,
  VIBE_PLATFORMS,
  VIBE_VERSION,
  currentVibePlatform,
  isVibeDeviceUrl,
  isVibeDownloadUrl,
  vibeDeviceCodeWatcher,
  isVibeOverrideEnv,
  isVibeSessionId,
  isVibeVersion,
  parseVibeVersion,
  vibeAppServerPath,
  vibeCageEnv,
  vibeCageScope,
  vibeMacCageScope,
  VIBE_MAC_PROFILE_OPTS,
  VIBE_WIN_CAGE_ENV,
  VIBE_WIN_ENV,
  removeVibeTree,
  vibeDownloadSize,
  vibeDownloadUrl,
  vibeEgressHosts,
  vibeEnv,
  vibeLaunchArgs,
  vibeModelCatalogPath,
  vibeModelThinkingLevels,
  vibeThinkingFor,
  vibeUiStartupPath,
  vibeOffConfigKeys,
  vibePaths,
  vibePinnedDownloads,
  vibePlatform,
  vibeToolDecision,
  vibeTokenFilePath,
  vibeForwardedEvent,
  vibeHooksWithOurs,
  vibeHookTables,
  vibeHookCommand,
  vibeAgentName,
  vibeAgentFile,
  vibeAgentFilePath,
  writeVibeAgentFile,
  writeVibeHookFile,
  isVibeAgentName,
  vibeUiArchivePath,
  vibeUiPath,
  type VibeBuildName,
} from '../src/vibe';

const BUILDS: VibeBuildName[] = [
  'linux-x86_64',
  'linux-aarch64',
  'darwin-x86_64',
  'darwin-aarch64',
  'windows-x86_64',
  'windows-aarch64',
];

test('the pin: both archives of all six builds, at the pinned version, with a SHA-512 and a size', () => {
  assert.equal(isVibeVersion(VIBE_VERSION), true);
  assert.deepEqual(Object.keys(VIBE_PIN).sort(), [...BUILDS].sort());
  const hashes = new Set<string>();
  for (const build of BUILDS) {
    for (const kind of ['acp', 'appServer'] as const) {
      const d = VIBE_PIN[build][kind];
      assert.equal(d.url, vibeDownloadUrl(VIBE_VERSION, kind, build));
      assert.equal(isVibeDownloadUrl(d.url), true, d.url);
      assert.match(d.sha512, /^[0-9a-f]{128}$/);
      assert.ok(d.size > 50_000_000 && d.size < 300_000_000, `${build} ${kind}`);
      hashes.add(d.sha512);
    }
  }
  assert.equal(hashes.size, 12, 'every file has its own hash');
  assert.equal(
    VIBE_PIN['linux-x86_64'].acp.url,
    'https://github.com/mistralai/mistral-vibe/releases/download/v3.2.7/vibe-acp-linux-x86_64-3.2.7.zip',
  );
});

test('download URLs: only Mistral release zips of the two programs', () => {
  const ok = `${VIBE_DOWNLOAD_PREFIX}v3.2.8/vibe-app-server-darwin-aarch64-3.2.8.zip`;
  assert.equal(isVibeDownloadUrl(ok), true);
  for (const bad of [
    `${VIBE_DOWNLOAD_PREFIX}v3.2.7/vibe-acp-linux-x86_64-3.2.7.tar.gz`,
    `${VIBE_DOWNLOAD_PREFIX}v3.2.7/other-linux-x86_64-3.2.7.zip`,
    `${VIBE_DOWNLOAD_PREFIX}v3.2.7/../x/vibe-acp-linux-x86_64-3.2.7.zip`,
    'https://github.com/someone/mistral-vibe/releases/download/v3.2.7/vibe-acp-linux-x86_64-3.2.7.zip',
    'http://github.com/mistralai/mistral-vibe/releases/download/v3.2.7/vibe-acp-linux-x86_64-3.2.7.zip',
    42,
  ]) {
    assert.equal(isVibeDownloadUrl(bad), false, String(bad));
  }
});

test('version: X.Y.Z, and what `vibe-rs --version` prints', () => {
  assert.equal(parseVibeVersion('vibe 3.2.7\n'), '3.2.7');
  assert.equal(parseVibeVersion('Mistral Vibe 3.2.7'), null);
  assert.equal(parseVibeVersion(''), null);
  assert.equal(isVibeVersion('3.2'), false);
  assert.equal(isVibeVersion('v3.2.7'), false);
});

test('platforms: six builds, none for Linux without glibc or another arch', () => {
  assert.deepEqual(vibePlatform('linux', 'x64'), {
    build: 'linux-x86_64',
    ui: 'vibe-rs',
    appServer: 'vibe-app-server',
  });
  assert.equal(vibePlatform('linux', 'arm64')?.build, 'linux-aarch64');
  assert.equal(vibePlatform('linux', 'x64', false), null);
  assert.equal(vibePlatform('darwin', 'arm64')?.build, 'darwin-aarch64');
  assert.deepEqual(vibePlatform('win32', 'x64'), {
    build: 'windows-x86_64',
    ui: 'vibe-rs.exe',
    appServer: 'vibe-app-server.exe',
  });
  assert.equal(vibePlatform('linux', 'ia32'), null);
  assert.equal(vibePlatform('freebsd', 'x64'), null);
});

test('the offered platforms: Linux (only with its glibc loader), macOS and Windows', () => {
  assert.deepEqual(VIBE_PLATFORMS, ['linux', 'darwin', 'win32']);
  assert.equal(currentVibePlatform('darwin', 'arm64', () => false)?.build, 'darwin-aarch64');
  assert.equal(currentVibePlatform('darwin', 'x64', () => false)?.build, 'darwin-x86_64');
  assert.deepEqual(
    currentVibePlatform('win32', 'x64', () => false),
    {
      build: 'windows-x86_64',
      ui: 'vibe-rs.exe',
      appServer: 'vibe-app-server.exe',
    },
  );
  assert.equal(currentVibePlatform('win32', 'arm64', () => false)?.build, 'windows-aarch64');
  assert.equal(
    currentVibePlatform('freebsd', 'x64', () => true),
    null,
  );
  assert.equal(
    currentVibePlatform('linux', 'x64', (p) => p === '/lib64/ld-linux-x86-64.so.2')?.build,
    'linux-x86_64',
  );
  assert.equal(
    currentVibePlatform('linux', 'x64', () => false),
    null,
  );
  assert.equal(
    currentVibePlatform('linux', 'arm64', (p) => p === '/lib/ld-linux-aarch64.so.1')?.build,
    'linux-aarch64',
  );
});

test('paths: a versioned install, a home of its own, the UI + back end inside the install', () => {
  const p = vibePaths('/data');
  assert.equal(p.toolsDir, path.join('/data', 'tools', 'vibe'));
  assert.equal(p.installDir, path.join('/data', 'tools', 'vibe', VIBE_VERSION));
  assert.equal(p.homeDir, path.join('/data', 'vibe-home'));
  assert.equal(vibeTokenFilePath(p.homeDir), path.join('/data', 'vibe-home', 'oidc_tokens.json'));
  const plat = vibePlatform('linux', 'x64')!;
  assert.equal(vibeUiPath(p.installDir, plat), path.join(p.installDir, 'vibe-rs'));
  assert.equal(
    vibeAppServerPath(p.installDir, plat),
    path.join(p.installDir, VIBE_APP_SERVER_DIR, 'vibe-app-server'),
  );
  assert.equal(vibeUiArchivePath(plat), '_internal/vibe/_bin/vibe-rs');
  assert.equal(
    vibeUiArchivePath(vibePlatform('win32', 'arm64')!),
    '_internal/vibe/_bin/vibe-rs.exe',
  );
});

test('the download size the consent card names = both archives', () => {
  const plat = vibePlatform('linux', 'x64')!;
  const d = vibePinnedDownloads(plat);
  assert.equal(vibeDownloadSize(plat), d.acp.size + d.appServer.size);
  assert.ok(vibeDownloadSize(plat) > 250_000_000 && vibeDownloadSize(plat) < 320_000_000);
});

test('env: overrides removed, its home + back end + file login + every off switch set', () => {
  const env = vibeEnv(
    {
      PATH: '/usr/bin',
      LANG: 'C.UTF-8',
      MISTRAL_API_KEY: 'user-key',
      VIBE_HOME: '/home/u/.vibe',
      vibe_default_approval_policy: 'auto-approve',
      UV_TOOL_DIR: '/x',
    },
    '/data/vibe-home',
    '/data/tools/vibe/3.2.7/app-server/vibe-app-server',
  );
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.MISTRAL_API_KEY, undefined);
  assert.equal(env.vibe_default_approval_policy, undefined);
  assert.equal(env.UV_TOOL_DIR, undefined);
  assert.equal(env.VIBE_HOME, '/data/vibe-home');
  assert.equal(env.VIBE_APP_SERVER_BIN, '/data/tools/vibe/3.2.7/app-server/vibe-app-server');
  assert.equal(env.VIBE_TOKEN_STORE, 'file');
  for (const [k, v] of Object.entries(VIBE_OFF_ENV)) assert.equal(env[k], v, k);
  assert.equal(isVibeOverrideEnv('Mistral_Anything'), true);
  assert.equal(isVibeOverrideEnv('HOME'), false);
});

test('off switches: every one turns a config key off, named as in its schema', () => {
  for (const v of Object.values(VIBE_OFF_ENV)) assert.equal(v, 'false');
  const keys = vibeOffConfigKeys();
  assert.equal(keys.length, Object.keys(VIBE_OFF_ENV).length);
  for (const k of [
    'enable_telemetry',
    'enable_update_checks',
    'enable_connectors',
    'enable_subagents',
    'enable_background_processes',
    'experimental_shared_app_server',
  ]) {
    assert.ok(keys.includes(k), k);
  }
  for (const k of keys) assert.match(k, /^[a-z][a-z_]+$/);
});

test('cage env: HOME + TMPDIR = the run scratch, the proxy, VIBE_HOME kept', () => {
  const env = vibeCageEnv({ HTTPS_PROXY: 'http://127.0.0.1:9' }, '/scratch', '/data/vibe-home');
  assert.equal(env.HOME, '/scratch');
  assert.equal(env.TMPDIR, '/scratch');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9');
  assert.equal(env.VIBE_HOME, '/data/vibe-home');
});

test('launch args: trusted for this start, its default policy, model / thinking, a session id or a resume', () => {
  assert.equal(VIBE_APPROVAL_POLICY, 'accept-edits');
  const id = 'c296044a-1e92-d8e7-25fe-cbda5ba48519';
  assert.deepEqual(vibeLaunchArgs({ agent: '', model: '', thinking: '' }), [
    '--trust',
    '--approval-policy',
    'accept-edits',
  ]);
  assert.deepEqual(
    vibeLaunchArgs({ agent: '', model: ' mistral-large ', thinking: 'high', sessionId: id }),
    [
      '--trust',
      '--approval-policy',
      'accept-edits',
      '--model',
      'mistral-large',
      '--thinking',
      'high',
      '--session-id',
      id,
    ],
  );
  assert.deepEqual(vibeLaunchArgs({ agent: '', model: '', thinking: '', resume: true }).slice(3), [
    '--continue',
  ]);
  // A resume never also gets a new session id.
  assert.deepEqual(
    vibeLaunchArgs({ agent: '', model: '', thinking: '', resume: true, sessionId: id }).slice(3),
    ['--continue'],
  );
  // Nor a model or a thinking level: the resumed session keeps its own (3.2.7
  // refuses to start with them, measured).
  assert.deepEqual(
    vibeLaunchArgs({ agent: '', model: 'mistral-large', thinking: 'high', resume: true }).slice(3),
    ['--continue'],
  );
  const agent = vibeAgentName('/apps/notes');
  assert.deepEqual(vibeLaunchArgs({ agent, model: '', thinking: '' }).slice(3), ['--agent', agent]);
  assert.equal(vibeLaunchArgs({ agent: '--yolo', model: '', thinking: '' }).length, 3);
  // Nothing that looks like a flag or an unknown level gets through.
  assert.deepEqual(vibeLaunchArgs({ agent: '', model: '--yolo', thinking: 'turbo' }).length, 3);
  assert.deepEqual(vibeLaunchArgs({ agent: '', model: 'a b', thinking: '' }).length, 3);
  assert.equal(isVibeSessionId('not-an-id'), false);
  assert.equal(isVibeSessionId(id.toUpperCase()), true);
});

test('hooks: what each Vibe event is forwarded as, and what that means for a turn', () => {
  for (const e of ['session_start', 'pre_agent', 'post_agent', 'notification', 'pre_tool']) {
    assert.ok(VIBE_HOOK_EVENTS.includes(e), e);
  }
  const ev = (more: Record<string, unknown>) =>
    vibeForwardedEvent({ session_id: 's', parent_session_id: null, ...more });
  assert.equal(ev({ hook_event_name: 'session_start', source: 'startup' }), VIBE_READY_HOOK);
  assert.equal(
    ev({ hook_event_name: 'pre_agent', input_kind: 'user', prompt: 'hi' }),
    'UserPromptSubmit',
  );
  assert.equal(ev({ hook_event_name: 'pre_agent' }), 'UserPromptSubmit');
  assert.equal(ev({ hook_event_name: 'pre_agent', input_kind: 'hook' }), null);
  assert.equal(ev({ hook_event_name: 'post_agent' }), 'Stop');
  assert.equal(
    ev({ hook_event_name: 'notification', notification_type: 'turn_failed' }),
    'StopFailure',
  );
  assert.equal(ev({ hook_event_name: 'notification', notification_type: 'turn_completed' }), null);
  assert.equal(
    ev({ hook_event_name: 'notification', notification_type: 'approval_requested' }),
    null,
  );
  assert.equal(ev({ hook_event_name: 'pre_tool', tool_name: 'file_system.bash' }), null);
  assert.equal(ev({ hook_event_name: 'session_end' }), null);
  // A subagent's events are not the user's turns.
  assert.equal(ev({ hook_event_name: 'post_agent', parent_session_id: 'p' }), null);
  assert.deepEqual(VIBE_HOOK_SIGNALS, {
    UserPromptSubmit: 'turn-start',
    Stop: 'turn-end',
    StopFailure: 'turn-end',
  });
  // The hook server takes letters only (agent-hooks.ts parseHookMessage).
  for (const name of [VIBE_READY_HOOK, ...Object.keys(VIBE_HOOK_SIGNALS)]) {
    assert.match(name, /^[A-Za-z]{1,64}$/);
  }
});

test('hook command: the bundled node + the hook program in its Vibe mode', () => {
  const cmd = vibeHookCommand(
    { file: '/kit/node', prefixArgs: [], env: {} } as never,
    '/kit/dist/claude-hook.js',
    'linux',
  );
  assert.ok(cmd.endsWith(` ${VIBE_HOOK_FLAG}`));
  assert.ok(cmd.includes('/kit/node') && cmd.includes('/kit/dist/claude-hook.js'));
});

test('hook command on Windows: a bare node, the realpath flags, the script double-quoted', () => {
  // A line Windows PowerShell (the cage), Git Bash and cmd all read the same
  // way; the bundled node comes first on the PATH, so no full path (and no
  // POSIX `VAR=value` prefix, which PowerShell cannot run - measured 3.2.7).
  const cmd = vibeHookCommand(
    {
      file: 'C:\\Kit\\node\\node.exe',
      prefixArgs: ['--disable-warning=ExperimentalWarning'],
      env: { OPENSSL_CONF: 'C:\\Kit\\openssl.cnf' },
    } as never,
    'C:\\Kit\\dist\\claude-hook.js',
    'win32',
  );
  assert.equal(
    cmd,
    'node --preserve-symlinks --preserve-symlinks-main --disable-warning=ExperimentalWarning ' +
      `"C:\\Kit\\dist\\claude-hook.js" ${VIBE_HOOK_FLAG}`,
  );
});

test('Windows: the device-code sign-in + no keyring in its env, the cage shim switches in its cage env', () => {
  const win = vibeEnv(
    { VIBE_CLI_OIDC_FLOW: 'browser', PYTHON_KEYRING_BACKEND: 'x.Y', PATH: 'p' },
    'H',
    'S',
    'win32',
  );
  assert.equal(win.VIBE_CLI_OIDC_FLOW, 'device');
  // The user's own keyring backend never wins: ours is the "nothing" one.
  assert.equal(win.PYTHON_KEYRING_BACKEND, 'keyring.backends.null.Keyring');
  assert.deepEqual(VIBE_WIN_ENV, {
    VIBE_CLI_OIDC_FLOW: 'device',
    PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
  });
  // Elsewhere: none, and the shell's own value is dropped as any override.
  const linux = vibeEnv({ VIBE_CLI_OIDC_FLOW: 'browser' }, 'H', 'S', 'linux');
  assert.equal(linux.VIBE_CLI_OIDC_FLOW, undefined);
  assert.equal(linux.PYTHON_KEYRING_BACKEND, undefined);
  assert.deepEqual(VIBE_WIN_CAGE_ENV, {
    CAGE_SHIM_HIDE_NAMES: 'bash.exe|pwsh.exe',
    CAGE_SHIM_COMMAND_JOBS: 'vibe-app-server.exe',
    CAGE_SHIM_PRIVATE_ACL: '1',
  });
});

test('hooks.toml: our tables replace the previous ones, the user own hooks + comments kept', () => {
  const ours = vibeHookTables('node hook.js --vibe');
  for (const e of VIBE_HOOK_EVENTS) {
    assert.ok(ours.includes(`type = "${e}"`), e);
    assert.ok(ours.includes(`name = "tweakable-${e.replace(/_/g, '-')}"`), e);
  }
  assert.equal((ours.match(/\[\[hooks\]\]/g) ?? []).length, VIBE_HOOK_EVENTS.length);
  assert.equal(vibeHooksWithOurs(null, 'node hook.js --vibe'), ours);
  const user = [
    '# my hooks',
    '[[hooks]]',
    'name = "deny-rm-rf"',
    'type = "pre_tool"',
    'command = "guard"',
    '',
  ].join('\n');
  const first = vibeHooksWithOurs(user, 'old --vibe');
  const second = vibeHooksWithOurs(first, 'new --vibe');
  assert.ok(second.startsWith('# my hooks\n[[hooks]]\nname = "deny-rm-rf"'));
  assert.ok(!second.includes('old --vibe'));
  assert.equal((second.match(/name = "tweakable-/g) ?? []).length, VIBE_HOOK_EVENTS.length);
  assert.equal((second.match(/deny-rm-rf/g) ?? []).length, 1);
  // Another table after the hooks is kept too.
  const withOther = vibeHooksWithOurs(`${first}\n[tools.bash]\npermission = "ask"\n`, 'x --vibe');
  assert.ok(withOther.includes('[tools.bash]\npermission = "ask"'));
  assert.equal((withOther.match(/name = "tweakable-/g) ?? []).length, VIBE_HOOK_EVENTS.length);
  // Quotes and backslashes in the command stay valid TOML strings.
  assert.ok(vibeHookTables('a "b" \\c').includes('command = "a \\"b\\" \\\\c"'));
  // No hook channel (null): ours taken out, the user's kept.
  assert.equal(vibeHooksWithOurs(second, null), user);
  assert.equal(vibeHooksWithOurs(ours, null), '');
  assert.equal(vibeHooksWithOurs(null, null), '');
});

test('the agent file: one per app, a stable name, our instructions as its text', () => {
  const a = vibeAgentName('/apps/notes');
  assert.equal(a, vibeAgentName('/apps/notes'));
  assert.notEqual(a, vibeAgentName('/apps/other'));
  assert.equal(isVibeAgentName(a), true);
  assert.equal(isVibeAgentName('default'), false);
  assert.equal(isVibeAgentName('tweakable-../x'), false);
  const text = vibeAgentFile('Line 1\n"quoted" \\ end');
  assert.ok(text.includes('display_name = "Tweakable"'));
  assert.ok(text.includes('instructions = "Line 1\\n\\"quoted\\" \\\\ end"'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-agent-test-'));
  try {
    const name = writeVibeAgentFile(home, '/apps/notes', 'Our rules.');
    assert.equal(name, a);
    assert.equal(fs.readFileSync(vibeAgentFilePath(home, a), 'utf8'), vibeAgentFile('Our rules.'));
    const hooks = writeVibeHookFile(home, 'node h.js --vibe');
    assert.equal(fs.readFileSync(hooks, 'utf8'), vibeHookTables('node h.js --vibe'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('tools: the denied kinds refused with a reason, by the name after its group', () => {
  for (const t of VIBE_DENIED_TOOLS) {
    const d = vibeToolDecision(t);
    assert.equal(d.decision, 'deny', t);
    assert.match(d.reason ?? '', new RegExp(`^${t} is turned off`));
    assert.equal(vibeToolDecision(`subagent.${t}`).decision, 'deny');
  }
  assert.deepEqual(VIBE_DENIED_TOOLS, ['task', 'wait']);
  // Allowed: the only way to its web_search, and every tool a script calls
  // still meets this hook.
  for (const t of [
    'file_system.bash',
    'bash',
    'read_file',
    'edit',
    'web_fetch',
    'todo',
    'skill',
    'run_typescript',
    'search_tool_functions',
  ]) {
    assert.deepEqual(vibeToolDecision(t), { decision: 'allow' }, t);
  }
  assert.deepEqual(vibeToolDecision(undefined), { decision: 'allow' });
});

test('sign-in: only Mistral device-code page, bare or with its user code', () => {
  assert.equal(isVibeDeviceUrl(VIBE_DEVICE_URL), true);
  assert.equal(isVibeDeviceUrl(`${VIBE_DEVICE_URL}?user_code=6q3uzV9D`), true);
  for (const bad of [
    `${VIBE_DEVICE_URL}?user_code=6q3uzV9D&next=https://example.com`,
    `${VIBE_DEVICE_URL}?redirect=x`,
    `${VIBE_DEVICE_URL}#x`,
    'https://auth.mistral.ai/oauth2/device/other',
    'https://auth.mistral.ai.example.com/oauth2/device/verify',
    'http://auth.mistral.ai/oauth2/device/verify',
    'https://user@auth.mistral.ai/oauth2/device/verify',
    `${VIBE_DEVICE_URL}?user_code=<script>`,
  ]) {
    assert.equal(isVibeDeviceUrl(bad), false, bad);
  }
});

test("sign-in: the device page's direct link read from the screen, once per code", () => {
  const watch = vibeDeviceCodeWatcher();

  // As 3.2.7 draws it (measured, caged): cursor moves between its lines, the
  // direct link split over two chunks.
  assert.equal(watch('\x1b[13;28H2. Enter this code:\x1b[15;30H\x1b[1mmXd6fufv\x1b[0m'), null);
  assert.equal(
    watch('\x1b[17;28HOr open directly:\x1b[18;28Hhttps://auth.mistral.ai/oauth2/de'),
    null,
  );
  assert.equal(
    watch('vice/verify?user_code=mXd6fufv\x1b[K\x1b[19;28HWaiting for authentication...'),
    `${VIBE_DEVICE_URL}?user_code=mXd6fufv`,
  );

  // A redraw of the same screen: nothing new. Another sign-in: its code.
  assert.equal(
    watch('\x1b[18;28Hhttps://auth.mistral.ai/oauth2/device/verify?user_code=mXd6fufv'),
    null,
  );
  assert.equal(watch('\r\nhttps://auth.mistral.ai/oauth2/device/verify?user_code=Q2w'), null);
  assert.equal(watch('3E4r5'), null, 'not yet: the code may go on');
  assert.equal(watch('  \r\n'), `${VIBE_DEVICE_URL}?user_code=Q2w3E4r5`);

  // The bare page (no code) or another host is never opened from here.
  const other = vibeDeviceCodeWatcher();
  assert.equal(
    other('1. Open this URL in a browser: https://auth.mistral.ai/oauth2/device/verify\n'),
    null,
  );
  assert.equal(
    other('https://auth.mistral.ai.example.com/oauth2/device/verify?user_code=abcd1234'),
    null,
  );
});

test('the cage: Mistral four hosts, its install read-only, its home writable', () => {
  assert.deepEqual([...VIBE_EGRESS_HOSTS].sort(), [
    'api.mistral.ai',
    'auth.mistral.ai',
    'chat.mistral.ai',
    'console.mistral.ai',
  ]);
  assert.deepEqual(vibeEgressHosts(['example.com', 'api.mistral.ai']), [
    'example.com',
    'api.mistral.ai',
    'auth.mistral.ai',
    'chat.mistral.ai',
    'console.mistral.ai',
  ]);
  const scope = vibeCageScope(
    {
      level: 'standard',
      unconfined: false,
      read: ['/app'],
      write: ['/app'],
      hosts: [],
      grants: [],
    } as never,
    { installDir: '/data/tools/vibe/3.2.7', homeDir: '/data/vibe-home', isRealDir: () => false },
  );
  assert.ok(scope.read.includes('/data/tools/vibe/3.2.7'));
  assert.ok(!scope.write.includes('/data/tools/vibe/3.2.7'));
  assert.ok(scope.write.includes('/data/vibe-home'));
  assert.ok(scope.write.includes('/app'));
  assert.deepEqual(scope.hosts, [...VIBE_EGRESS_HOSTS]);
});

test('vibeMacCageScope: its install read-only, its home writable, the developer folder, its hosts', () => {
  const scope = vibeMacCageScope(
    {
      level: 'standard',
      unconfined: false,
      read: ['/app'],
      write: ['/app'],
      hosts: [],
      grants: [],
    } as never,
    {
      installDir: '/data/tools/vibe/3.2.7',
      homeDir: '/data/vibe-home',
      extraRead: ['/tmp/hooks'],
      developerDir: '/Library/Developer/CommandLineTools',
    },
  );
  assert.ok(scope.read.includes('/data/tools/vibe/3.2.7'));
  assert.ok(!scope.write.includes('/data/tools/vibe/3.2.7'));
  assert.ok(scope.write.includes('/data/vibe-home'));
  assert.ok(scope.read.includes('/tmp/hooks'));
  assert.ok(scope.read.includes('/Library/Developer/CommandLineTools'));
  assert.deepEqual(scope.hosts, [...VIBE_EGRESS_HOSTS]);
});

test("VIBE_MAC_PROFILE_OPTS: the OS version file (its back end's Python needs it), nothing else", () => {
  assert.deepEqual(VIBE_MAC_PROFILE_OPTS, { macOsVersionFile: true });
});

test('removeVibeTree: removes a home with read-only folders and files in it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-vibe-tree-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-vibe-outside-'));
  try {
    const pkg = path.join(dir, 'logs', 'session', 'plugins', 'packages', 'ab', 'abc');
    fs.mkdirSync(path.join(pkg, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'skills', 'SKILL.md'), 'x');
    fs.writeFileSync(path.join(pkg, 'plugin.json'), '{}');
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'kept');
    fs.chmodSync(path.join(outside, 'keep.txt'), 0o444);
    fs.chmodSync(outside, 0o555);

    // (A junction on Windows: no Developer Mode needed.)
    fs.symlinkSync(outside, path.join(pkg, 'link'), 'junction');

    // As Vibe leaves them (measured 3.2.7): r-- files, r-x folders.
    fs.chmodSync(path.join(pkg, 'skills', 'SKILL.md'), 0o400);
    fs.chmodSync(path.join(pkg, 'plugin.json'), 0o400);
    fs.chmodSync(path.join(pkg, 'skills'), 0o500);
    fs.chmodSync(pkg, 0o500);

    // (Windows: a mode is only the read-only attribute - compared as it was.)
    const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
    const before = [modeOf(outside), modeOf(path.join(outside, 'keep.txt'))];
    removeVibeTree(dir);
    assert.equal(fs.existsSync(dir), false);
    // A link inside is removed, never followed.
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'kept');
    assert.deepEqual([modeOf(outside), modeOf(path.join(outside, 'keep.txt'))], before);
    if (process.platform !== 'win32') assert.deepEqual(before, [0o555, 0o444]);
    // A folder that is already gone is fine.
    removeVibeTree(dir);
  } finally {
    removeVibeTree(dir);
    fs.chmodSync(outside, 0o755);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('vibeThinkingFor: the level the model offers, else the nearest below, else above', () => {
  // Unknown model: as asked.
  assert.equal(vibeThinkingFor('medium', null), 'medium');
  // Mistral 5 Nano (measured catalog, 3.2.7): low / high / max.
  const nano = ['low', 'high', 'max'];
  assert.equal(vibeThinkingFor('high', nano), 'high');
  assert.equal(vibeThinkingFor('medium', nano), 'low');
  assert.equal(vibeThinkingFor('xhigh', nano), 'high');
  // Mistral Large 4: low / medium / high.
  assert.equal(vibeThinkingFor('max', ['low', 'medium', 'high']), 'high');
  // Mistral Medium 3.5: none / high - nothing below Low, so the lowest above.
  assert.equal(vibeThinkingFor('low', ['none', 'high']), 'high');
  // None of ours: no --thinking (its own default).
  assert.equal(vibeThinkingFor('high', ['none']), null);
  assert.equal(vibeThinkingFor('high', []), null);
});

test('vibeModelThinkingLevels: the typed model, else the one its UI last ran, from its catalog', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vibe-levels-'));
  try {
    // Nothing yet (before the first sign-in): unknown.
    assert.equal(vibeModelThinkingLevels(home, ''), null);
    const model = (id: string, label: string, aliases: string[], reasoning: string[]) => ({
      id,
      label,
      aliases,
      parameters: { temperature: 1, reasoning },
    });
    fs.writeFileSync(
      vibeModelCatalogPath(home),
      JSON.stringify({
        'oidc:v1:old': {
          stored_at_timestamp: 1,
          payload: { models: [model('mistral-5-0-nano', 'Mistral 5 Nano (Preview)', [], ['low'])] },
        },
        'oidc:v1:new': {
          stored_at_timestamp: 2,
          payload: {
            models: [
              model(
                'mistral-large-4-0',
                'Mistral Large 4',
                ['mistral-large-4'],
                ['low', 'medium', 'high'],
              ),
              model(
                'mistral-5-0-nano',
                'Mistral 5 Nano (Preview)',
                ['mistral-5-nano'],
                ['low', 'high', 'max'],
              ),
              { id: 'odd', label: 'Odd', aliases: [], parameters: {} },
            ],
          },
        },
      }),
    );
    // A typed alias or id, from the newest sign-in's list.
    assert.deepEqual(vibeModelThinkingLevels(home, 'mistral-large-4'), ['low', 'medium', 'high']);
    assert.deepEqual(vibeModelThinkingLevels(home, ' mistral-5-0-nano '), ['low', 'high', 'max']);
    assert.equal(vibeModelThinkingLevels(home, 'not-listed'), null);
    assert.equal(vibeModelThinkingLevels(home, 'odd'), null);
    // Empty: the model its terminal UI last showed; unknown without that file.
    assert.equal(vibeModelThinkingLevels(home, ''), null);
    fs.writeFileSync(
      vibeUiStartupPath(home),
      JSON.stringify({
        activeModel: 'Mistral 5 Nano (Preview)[high]',
        activeModelDisplayName: 'Mistral 5 Nano (Preview)',
      }),
    );
    assert.deepEqual(vibeModelThinkingLevels(home, ''), ['low', 'high', 'max']);
    // Unreadable files: unknown, never a throw.
    fs.writeFileSync(vibeModelCatalogPath(home), '{not json');
    assert.equal(vibeModelThinkingLevels(home, 'mistral-large-4'), null);
    fs.writeFileSync(vibeModelCatalogPath(home), JSON.stringify({ a: null, b: { payload: 'x' } }));
    assert.equal(vibeModelThinkingLevels(home, ''), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
