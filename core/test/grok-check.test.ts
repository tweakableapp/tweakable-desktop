// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok-check.ts - the test a Grok Build version must pass before the core uses
// it. The pure parts (the fake API's answers, the tools / inspect / off-switch
// judges, the argv, the config.toml), then the whole run (checkGrok) end to
// end with a FAKE grok: a node program that behaves like Grok 1.0.97 on our
// flags - `--version`; `-p`: runs the hook handler from our hook file (the
// REAL hook program + hook server), asks the custom model's base_url (the fake
// Chat Completions API) with our --rules and the tools minus
// --disallowed-tools, runs the read_file call the API asks for with the
// PreToolUse hook's context, prints the JSON answer, then both Stop hooks (the
// turn's, and the session-end one without a promptId); `inspect --json`: the
// compat cells from the env + the hooks from the file. Variants that drop the
// rules, keep a removed tool, ignore a compat switch, rename an off switch or
// report another version must fail; a Windows start whose in-cage forwarder
// lost its port is launched again, the fake API then reached through the port
// the launch names. With TWEAKABLE_GROK_BIN set to a real Grok binary, the
// same run uses it (uncaged here; measured with 1.0.97 on Linux + Windows).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CHECK_PROMPT } from '../src/agent-check.ts';
import { WIN_FORWARDER_FAILURE } from '../src/claude-code.ts';
import {
  checkGrok,
  fakeChatAnswer,
  grokCheckArgs,
  grokCheckConfigToml,
  GROK_CHECK_FILE,
  GROK_CHECK_MODEL,
  GROK_CHECK_TOOL,
  GROK_INSPECT_ARGS,
  GROK_VERSION_ARGS,
  judgeGrokInspect,
  grokInspectCell,
  judgeGrokTools,
  missingOffSwitches,
  requestToolNames,
  startFakeChatApi,
} from '../src/grok-check.ts';
import {
  GROK_DISALLOWED_TOOLS,
  GROK_HOOK_EVENTS,
  GROK_OFF_ENV,
  GROK_VERSION,
  grokEnv,
  grokHookHandler,
  grokLaunchArgs,
} from '../src/grok.ts';
import { HOOK_SOCKET_ENV, startHookServer } from '../src/agent-hooks.ts';

const unix = process.platform !== 'win32';

/**
 * A loopback port forwarding every connection to `port` (the Windows in-cage
 * forwarder's role in the check), and how many it forwarded.
 */
function forwardTo(
  port: number,
  listenOn: string | null = null,
): Promise<{ port: number; count: () => number; close: () => void }> {
  let count = 0;
  const server = net.createServer((sock) => {
    count++;
    const up = net.connect(port, '127.0.0.1');
    sock.pipe(up).pipe(sock);
    sock.on('error', () => up.destroy());
    up.on('error', () => sock.destroy());
  });
  return new Promise((resolve) => {
    const done = () =>
      resolve({
        port: listenOn ? 0 : (server.address() as net.AddressInfo).port,
        count: () => count,
        close: () => server.close(),
      });
    if (listenOn) server.listen(listenOn, done);
    else server.listen(0, '127.0.0.1', done);
  });
}
const HOOK_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'claude-hook.ts');

/**
 * Grok 1.0.97's tools (measured), as a request lists them.
 */
const GROK_TOOLS = [
  'run_terminal_command',
  'read_file',
  'search_replace',
  'list_dir',
  'grep',
  'spawn_subagent',
  'scheduler_create',
  'scheduler_delete',
  'scheduler_list',
  'workflow',
  'image_gen',
  'image_edit',
  'image_to_video',
  'reference_to_video',
  'write',
];

const request = (tools: string[], roles: string[] = ['system', 'user']) =>
  JSON.stringify({
    model: GROK_CHECK_MODEL,
    stream: true,
    messages: roles.map((role) => ({ role, content: CHECK_PROMPT })),
    tools: tools.map((name) => ({ type: 'function', function: { name } })),
  });

test('grokCheckArgs: our exact terminal flags on the fake model, then -p with the prompt + JSON', () => {
  assert.deepEqual(grokCheckArgs('RULES'), [
    ...grokLaunchArgs({ instructions: 'RULES', model: GROK_CHECK_MODEL, effort: '' }),
    '-p',
    CHECK_PROMPT,
    '--output-format',
    'json',
  ]);
  assert.deepEqual(GROK_VERSION_ARGS, ['--version']);
  assert.deepEqual(GROK_INSPECT_ARGS, ['inspect', '--json']);
});

test('the config.toml: the fake API as a custom chat_completions model with the dummy key env', () => {
  assert.equal(
    grokCheckConfigToml(4242),
    [
      '[model.tweakable-check]',
      'model = "tweakable-check"',
      'base_url = "http://127.0.0.1:4242/v1"',
      'env_key = "TWEAKABLE_CHECK_KEY"',
      'api_backend = "chat_completions"',
      '',
    ].join('\n'),
  );
});

test("the fake API: the turn's first request gets the tool call, everything else the reply", () => {
  assert.deepEqual(requestToolNames(request(['read_file', 'grep'])), ['read_file', 'grep']);
  assert.deepEqual(requestToolNames('not json'), []);
  assert.equal(fakeChatAnswer(request(GROK_TOOLS)), 'tool');
  assert.equal(
    fakeChatAnswer(request(GROK_TOOLS, ['system', 'user', 'assistant', 'tool'])),
    'reply',
  );
  assert.equal(fakeChatAnswer(request(['session_title'])), 'reply', 'the title request');
  assert.equal(fakeChatAnswer(request([])), 'reply', 'the summary request');
  assert.equal(fakeChatAnswer('garbage'), 'reply');
});

test('the fake API over HTTP: streamed tool call, then streamed reply; other paths 404', async () => {
  const api = await startFakeChatApi();
  try {
    const url = `http://127.0.0.1:${api.port}/v1/chat/completions`;
    const post = (body: string) => fetch(url, { method: 'POST', body }).then((r) => r.text());
    const first = await post(request(GROK_TOOLS));
    assert.match(first, /"tool_calls":\[\{"index":0,"id":"call_tweakable_check_1"/);
    assert.ok(first.includes(JSON.stringify(JSON.stringify({ target_file: GROK_CHECK_FILE }))));
    assert.match(first, /"finish_reason":"tool_calls"[\s\S]*data: \[DONE\]/);
    const second = await post(request(GROK_TOOLS, ['system', 'user', 'assistant', 'tool']));
    assert.match(second, /"content":"TWEAKABLE-CHECK-REPLY"[\s\S]*"finish_reason":"stop"/);
    const plain = await post(JSON.stringify({ model: 'x', messages: [] }));
    assert.equal(JSON.parse(plain).choices[0].message.content, 'TWEAKABLE-CHECK-REPLY');
    assert.equal((await fetch(`http://127.0.0.1:${api.port}/`)).status, 404);
    assert.equal(api.bodies.length, 3);
  } finally {
    api.close();
  }
});

test('judgeGrokTools: the tool offered + its result returned, none of the removed tools offered', () => {
  const kept = GROK_TOOLS.filter((t) => !(GROK_DISALLOWED_TOOLS as readonly string[]).includes(t));
  const after = ['system', 'user', 'assistant', 'tool'];
  assert.equal(
    judgeGrokTools([request(['session_title']), request(kept), request(kept, after)]),
    null,
  );
  assert.match(judgeGrokTools([request(['session_title'])]) ?? '', /read_file was not offered/);
  assert.match(judgeGrokTools([request(kept)]) ?? '', /never came back/);
  assert.match(
    judgeGrokTools([request([...kept, 'workflow']), request(kept, after)]) ?? '',
    /tools we remove were offered: workflow/,
  );
});

/**
 * Grok 1.0.97's `inspect --json` under our env, the parts the judge reads
 * (measured shape: the 13 compat cells, all off from the env).
 */
function inspectJson(hookDir: string, change: (doc: InspectDoc) => void = () => {}): string {
  const cells = [
    ...['cursor', 'claude'].flatMap((vendor) =>
      ['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'].map((surface) => ({
        vendor,
        surface,
        enabled: false,
        source: 'env',
      })),
    ),
    { vendor: 'codex', surface: 'sessions', enabled: false, source: 'env' },
  ];
  const hooks = GROK_HOOK_EVENTS.map((e) => ({
    event: e.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(),
    hookType: 'command',
    source: { type: 'user', path: hookDir },
    matcher: null,
    waitsForFolderTrust: true,
  }));
  const doc: InspectDoc = { grokVersion: '1.0.97', externalCompat: { cells }, hooks };
  change(doc);
  return JSON.stringify(doc, null, 2);
}

interface InspectDoc {
  grokVersion: string;
  externalCompat: { cells: { vendor: string; surface: string; enabled: boolean }[] };
  hooks: { event: string; source: { path: string } }[];
}

test('grokInspectCell: the 13 cells Grok reads back, none for Codex beyond its sessions', () => {
  const cells = Object.keys(GROK_OFF_ENV)
    .map(grokInspectCell)
    .filter((c) => c !== null)
    .map((c) => `${c.vendor}/${c.surface}`);
  assert.equal(cells.length, 13);
  assert.ok(cells.includes('codex/sessions'));
  assert.ok(cells.includes('claude/sessions') && cells.includes('cursor/skills'));
  for (const s of ['AGENTS', 'HOOKS', 'MCPS', 'RULES', 'SKILLS']) {
    assert.ok(`GROK_CODEX_${s}_ENABLED` in GROK_OFF_ENV, `Codex ${s} is switched off`);
    assert.equal(grokInspectCell(`GROK_CODEX_${s}_ENABLED`), null, `no cell for Codex ${s}`);
  }
  assert.equal(grokInspectCell('GROK_TELEMETRY_ENABLED'), null);
});

test('judgeGrokInspect: compat surfaces off from the env, our hook loaded on every event', () => {
  const dir = '/data/grok-home/hooks';
  assert.equal(judgeGrokInspect(inspectJson(dir), dir), null);
  assert.equal(
    judgeGrokInspect(`warning: something\n${inspectJson(dir)}\n`, dir),
    null,
    'a stderr line around the JSON',
  );
  assert.match(
    judgeGrokInspect(
      inspectJson(dir, (d) => {
        d.externalCompat.cells.find(
          (c) => c.vendor === 'claude' && c.surface === 'hooks',
        )!.enabled = true;
      }),
      dir,
    ) ?? '',
    /GROK_CLAUDE_HOOKS_ENABLED=0 did not turn claude hooks off/,
  );
  assert.match(
    judgeGrokInspect(
      inspectJson(dir, (d) => {
        d.externalCompat.cells = d.externalCompat.cells.filter((c) => c.surface !== 'mcps');
      }),
      dir,
    ) ?? '',
    /no longer reports its (cursor|claude) mcps compatibility/,
  );
  assert.match(
    judgeGrokInspect(
      inspectJson(dir, (d) => {
        d.externalCompat.cells.find((c) => c.vendor === 'codex')!.enabled = true;
      }),
      dir,
    ) ?? '',
    /GROK_CODEX_SESSIONS_ENABLED=0 did not turn codex sessions off/,
  );
  assert.match(
    judgeGrokInspect(
      inspectJson(dir, (d) => {
        d.hooks = d.hooks.filter((h) => h.event !== 'stop_cancelled');
      }),
      dir,
    ) ?? '',
    /our StopCancelled hook is not loaded/,
  );
  assert.match(
    judgeGrokInspect(inspectJson('/elsewhere/hooks'), dir) ?? '',
    /our UserPromptSubmit hook is not loaded/,
    'hooks from another folder are not ours',
  );
  assert.match(judgeGrokInspect('nope', dir) ?? '', /did not print JSON/);
});

test('missingOffSwitches: every GROK_OFF_ENV name, found across read chunks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-check-'));
  try {
    const names = Object.keys(GROK_OFF_ENV);
    const file = path.join(dir, 'bin');
    // The last name straddles the 4 MB read boundary.
    const last = names[names.length - 1];
    const pad = Buffer.alloc(4 * 1024 * 1024 - Math.floor(last.length / 2), 0x20);
    fs.writeFileSync(
      file,
      Buffer.concat([Buffer.from(names.slice(0, -1).join('\0')), pad, Buffer.from(last)]),
    );
    assert.deepEqual(await missingOffSwitches(file), []);
    fs.writeFileSync(file, names.filter((n) => n !== 'GROK_CHANGELOG_OFFLINE').join('\0'));
    assert.deepEqual(await missingOffSwitches(file), ['GROK_CHANGELOG_OFFLINE']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in for Grok 1.0.97 on our flags (see the header). The off-switch
 * names it "knows" are in its text (missingOffSwitches scans the file).
 */
function fakeGrok(knownSwitches: string[]): string {
  return `
// Off switches known: ${knownSwitches.join(' ')}
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const argv = process.argv.slice(2);
const home = process.env.GROK_HOME;
const hookFile = path.join(home, 'hooks', 'tweakable.json');
const hooks = JSON.parse(fs.readFileSync(hookFile, 'utf8')).hooks;
const snake = (e) => e.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
if (argv.includes('--version')) {
  console.log('grok ' + (process.env.DBG_VERSION || '${GROK_VERSION}') + ' (fake)');
  process.exit(0);
}
if (argv[0] === 'inspect') {
  const cells = [];
  const surfaces = { cursor: ['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'], claude: ['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'], codex: ['sessions'] };
  for (const [vendor, list] of Object.entries(surfaces))
    for (const surface of list) {
      const v = process.env['GROK_' + vendor.toUpperCase() + '_' + surface.toUpperCase() + '_ENABLED'];
      const ignored = process.env.DBG_COMPAT_IGNORED === vendor + '.' + surface;
      cells.push({ vendor, surface, enabled: ignored || v !== '0', source: v ? 'env' : 'default' });
    }
  const loaded = Object.keys(hooks).map((e) => ({ event: snake(e), source: { type: 'user', path: path.dirname(hookFile) } }));
  console.log(JSON.stringify({ grokVersion: '1.0.97', externalCompat: { cells }, hooks: loaded }));
  process.exit(0);
}
const flag = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const prompt = flag('-p');
const rules = process.env.DBG_DROP_RULES ? '' : flag('--rules');
const removed = (flag('--disallowed-tools') || '').split(',').filter((t) => t !== process.env.DBG_KEEP_TOOL);
const tools = ${JSON.stringify(GROK_TOOLS)}.filter((t) => !removed.includes(t));
const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
const baseUrl = /base_url = "([^"]+)"/.exec(config)[1];
const key = process.env[/env_key = "([^"]+)"/.exec(config)[1]];
const runHook = (event, extra) => {
  const h = hooks[event][0].hooks[0];
  const r = spawnSync(h.command, h.args, { input: JSON.stringify({ hook_event_name: event, ...extra }), env: { ...process.env, ...(h.env || {}) } });
  return r.stdout.toString().trim();
};
const ask = (messages) => fetch(baseUrl + '/chat/completions', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + key },
  body: JSON.stringify({ model: flag('-m'), stream: false, messages, tools: tools.map((name) => ({ type: 'function', function: { name } })) }),
}).then((r) => r.json());
(async () => {
  runHook('UserPromptSubmit', { prompt, promptId: 'p1' });
  const messages = [{ role: 'system', content: '<human_rules>' + rules + '</human_rules>' }, { role: 'user', content: prompt }];
  const first = await ask(messages);
  const call = first.choices[0].message.tool_calls[0];
  const out = runHook('PreToolUse', { toolName: call.function.name, toolInput: JSON.parse(call.function.arguments) });
  const context = out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  const file = JSON.parse(call.function.arguments).target_file;
  messages.push(first.choices[0].message, { role: 'tool', tool_call_id: call.id, content: fs.readFileSync(file, 'utf8') });
  if (context) messages.push({ role: 'user', content: '<system-reminder>' + context + '</system-reminder>' });
  const second = await ask(messages);
  console.log(JSON.stringify({ text: second.choices[0].message.content, stopReason: 'end_turn' }));
  runHook('Stop', { promptId: 'p1' });
  runHook('Stop', {});
})();
`;
}

const realBinary = process.env.TWEAKABLE_GROK_BIN ?? '';
/**
 * The failure variants: the env the fake grok reads (or the switch it does not
 * know), the detail expected.
 */
const BREAKS = {
  'drop-rules': [{ DBG_DROP_RULES: '1' }, /our instructions \(--rules\) were not sent/],
  'keep-tool': [{ DBG_KEEP_TOOL: 'workflow' }, /tools we remove were offered: workflow/],
  'compat-ignored': [
    { DBG_COMPAT_IGNORED: 'cursor.rules' },
    /GROK_CURSOR_RULES_ENABLED=0 did not turn cursor rules off/,
  ],
  'other-version': [{ DBG_VERSION: '1.0.42' }, /`--version` did not name 1\.0\.97/],
  'switch-renamed': [{}, /off switches unknown to this version: GROK_MEMORY/],
} as const;
for (const variant of ['pass', ...Object.keys(BREAKS), 'forwarder', 'real'] as const) {
  const skip = variant === 'real' && !realBinary;
  test(`checkGrok end to end: ${variant}`, { skip }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-grc-'));
    // Windows: the hook server on loopback TCP, as the core's.
    const server = await startHookServer(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-grc-hooks-')), {
      tcp: !unix,
    });
    const forwarders: { port: number; count: () => number; close: () => void }[] = [];
    // Windows: the hook program reaches the TCP server through a named pipe
    // (the core's pipe bridge in a real start).
    const hookPipe = unix ? null : String.raw`\\.\pipe\tw-grc-` + `${process.pid}-${variant}`;
    const bridge = hookPipe && server.port ? await forwardTo(server.port, hookPipe) : null;
    try {
      const known = Object.keys(GROK_OFF_ENV).filter(
        (n) => !(variant === 'switch-renamed' && n === 'GROK_MEMORY'),
      );
      const fake = path.join(dir, 'fake-grok.cjs');
      fs.writeFileSync(fake, fakeGrok(known));
      const node = {
        file: process.execPath,
        prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
        env: {},
      };
      const events: string[] = [];
      const prompts: string[] = [];
      const reg = server.register((e, p) => {
        events.push(e);
        if (p !== undefined) prompts.push(p);
        return e === 'PreToolUse' ? 'CTX-MARK' : undefined;
      });
      const configDir = path.join(dir, 'grok-home');
      const work = path.join(dir, 'work');
      fs.mkdirSync(work);
      const launches: string[][] = [];
      const breaks = variant in BREAKS ? BREAKS[variant as keyof typeof BREAKS] : null;
      const result = await checkGrok({
        binary: variant === 'real' ? realBinary : fake,
        version: GROK_VERSION,
        cwd: work,
        configDir,
        hookHandler: grokHookHandler(node, HOOK_PROGRAM, unix ? 'linux' : 'win32'),
        instructions: 'Follow the rules. INSTR-MARK',
        instructionsMarker: 'INSTR-MARK',
        contextMarker: 'CTX-MARK',
        env: {
          ...grokEnv({ PATH: process.env.PATH ?? '' }, configDir, 'linux'),
          ...reg.env,
          ...(hookPipe ? { [HOOK_SOCKET_ENV]: hookPipe } : {}),
          HOME: dir,
          TMPDIR: dir,
          ...(breaks ? breaks[0] : {}),
        },
        events: () => events,
        prompts: () => prompts,
        launch: async (file, args, env, apiPort) => {
          launches.push(args);
          const cmd =
            variant === 'real'
              ? { file, args, env }
              : { file: process.execPath, args: [file, ...args], env };
          if (variant !== 'forwarder') return cmd;
          // The first start loses its forwarder port (the helper exits 8);
          // the next ones reach the fake API through another port.
          if (launches.length === 1) {
            const said = `${WIN_FORWARDER_FAILURE} 127.0.0.1:1 is taken`;
            return {
              file: process.execPath,
              args: ['-e', `process.stderr.write(${JSON.stringify(said)}); process.exit(8)`],
              env,
            };
          }
          const fwd = await forwardTo(apiPort);
          forwarders.push(fwd);
          return { ...cmd, apiPort: fwd.port, cleanup: () => fwd.close() };
        },
        timeoutMs: 60_000,
      });
      if (breaks) {
        assert.equal(result.ok, false, result.detail);
        assert.match(result.detail, breaks[1]);
        if (variant === 'switch-renamed') assert.equal(launches.length, 0, 'nothing run');
      } else {
        assert.deepEqual(result, {
          ok: true,
          detail:
            'started in the sandbox; flags, instructions, hooks, tools and off switches all work',
        });
        // (forwarder: the lost start, then the same --version again.)
        const runs = variant === 'forwarder' ? launches.slice(1) : launches;
        if (variant === 'forwarder') assert.deepEqual(launches[0], GROK_VERSION_ARGS);
        assert.equal(runs.length, 3);
        assert.deepEqual(runs[0], GROK_VERSION_ARGS);
        assert.deepEqual(runs[1].slice(-4), ['-p', CHECK_PROMPT, '--output-format', 'json']);
        assert.deepEqual(runs[2], GROK_INSPECT_ARGS);
        if (variant === 'forwarder') {
          // The turn's two requests went through its forwarder, whose port the
          // config named.
          assert.equal(forwarders.length, 3);
          assert.ok(forwarders[1].count() >= 1, 'the turn reached the fake API through it');
          const config = fs.readFileSync(path.join(configDir, 'config.toml'), 'utf8');
          assert.ok(config.includes(`127.0.0.1:${forwarders[2].port}/v1`), config);
        }
        // The real Grok also fires SessionStart (in our hook file since core
        // 1.0.482), before or after UserPromptSubmit - the order varies
        // (measured); the fake does not.
        assert.deepEqual(
          events.filter((e) => e !== 'SessionStart'),
          ['UserPromptSubmit', 'PreToolUse', 'Stop'],
        );
        if (variant === 'real') assert.ok(events.includes('SessionStart'), 'SessionStart fired');
        assert.deepEqual(prompts, [CHECK_PROMPT]);
        assert.ok(fs.existsSync(path.join(work, GROK_CHECK_FILE)));
        assert.equal(GROK_CHECK_TOOL, 'read_file');
      }
    } finally {
      for (const f of forwarders) f.close();
      bridge?.close();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('checkGrok: a sandbox that cannot be prepared fails the check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-grc-'));
  try {
    const bin = path.join(dir, 'grok');
    fs.writeFileSync(bin, Object.keys(GROK_OFF_ENV).join('\n'));
    const result = await checkGrok({
      binary: bin,
      version: GROK_VERSION,
      cwd: dir,
      configDir: path.join(dir, 'home'),
      hookHandler: { command: 'node', args: [], env: {} },
      instructions: 'I',
      instructionsMarker: 'I',
      contextMarker: 'C',
      env: { PATH: process.env.PATH ?? '' },
      events: () => [],
      prompts: () => [],
      launch: () => {
        throw new Error('no helper');
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /`--version` did not name 1\.0\.97: could not prepare the sandbox/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
