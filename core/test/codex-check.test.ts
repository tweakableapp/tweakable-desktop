// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// codex-check.ts - the test a Codex version must pass before the core uses it.
// The argv (our exact terminal flags + the fake provider + `exec`), then the
// whole run (checkCodex) end to end with a FAKE codex: a node program that
// behaves like `codex exec` on our flags - it runs the hook command from the
// `-c hooks.*` overrides (the REAL hook program + hook server), sends the
// prompt with the developer instructions and the hook's context to the fake
// provider's base_url (the fake Responses API, SSE), prints the answer, then
// runs the Stop hook; on `features list` it prints a feature inventory with our
// `-c features.<name>=false` applied. Variants that drop the instructions, or
// break a feature switch (removed, no longer listed, ignored), must fail. With
// TWEAKABLE_CODEX_BIN set to a real Codex binary, the same run uses it
// (measured with 0.162.1, then 0.166.0 + 0.167.0 with the features probe).
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK_PROMPT, CHECK_REPLY } from '../src/agent-check.ts';
import {
  checkCodex,
  codexCheckArgs,
  codexFeaturesProbeArgs,
  CODEX_CHECK_KEY_ENV,
  CODEX_CHECK_PROVIDER,
  CODEX_FEATURES_PROBE,
  judgeOffFeatures,
  parseCodexFeatures,
  startFakeResponsesApi,
} from '../src/codex-check.ts';
import { CODEX_OFF_FEATURES, codexLaunchArgs } from '../src/codex.ts';
import { hookCommand, startHookServer } from '../src/agent-hooks.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const unix = process.platform !== 'win32';
const HOOK_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'claude-hook.ts');

test('codexCheckArgs: our exact terminal flags, the fake provider, then exec with the prompt', () => {
  const args = codexCheckArgs({ hookCommand: '/hook', instructions: 'INSTR', apiPort: 4321 });
  const terminal = codexLaunchArgs({
    hookCommand: '/hook',
    instructions: 'INSTR',
    model: CODEX_CHECK_PROVIDER,
    effort: 'low',
  });
  assert.deepEqual(args.slice(0, terminal.length), terminal);
  assert.ok(terminal.includes('--no-daemon'), 'the TUI-only flag is tested too');
  assert.deepEqual(args.slice(terminal.length), [
    '-c',
    `model_provider="${CODEX_CHECK_PROVIDER}"`,
    '-c',
    `model_providers.${CODEX_CHECK_PROVIDER}={name="Tweakable update check",base_url="http://127.0.0.1:4321/v1",env_key="${CODEX_CHECK_KEY_ENV}",wire_api="responses"}`,
    'exec',
    CHECK_PROMPT,
  ]);
});

test('codexFeaturesProbeArgs: the same flags as the check run, then `features list`', () => {
  const opts = { hookCommand: '/hook', instructions: 'INSTR', apiPort: 4321 };
  const run = codexCheckArgs(opts);
  const probe = codexFeaturesProbeArgs(opts);
  assert.deepEqual(probe.slice(0, -2), run.slice(0, -2));
  assert.deepEqual(probe.slice(-2), CODEX_FEATURES_PROBE);
  for (const name of CODEX_OFF_FEATURES) assert.ok(probe.includes(`features.${name}=false`), name);
});

/**
 * The shape `codex features list` printed (0.166.0, trimmed), with the warning
 * Codex prints when its home is under /tmp.
 */
const FEATURES_OUTPUT = [
  'WARNING: proceeding, even though we could not create PATH aliases: Refusing to create helper binaries',
  'agent_message_board                      under development  false',
  'apps                                     stable             false',
  'daemon_auto_start                        stable             false',
  'external_agent_memory_import             under development  false',
  'image_generation                         stable             true',
  'plugin_discovery_prefetch                stable             false',
  'plugin_sharing                           stable             false',
  'plugins                                  stable             false',
  'remote_plugin                            stable             false',
  'worktrees                                removed            true',
  '',
].join('\n');

test('parseCodexFeatures: name, stage (one or two words) and value; other lines skipped', () => {
  const f = parseCodexFeatures(FEATURES_OUTPUT);
  assert.equal(f.size, 10);
  assert.deepEqual(f.get('agent_message_board'), { stage: 'under development', enabled: false });
  assert.deepEqual(f.get('image_generation'), { stage: 'stable', enabled: true });
  assert.deepEqual(f.get('worktrees'), { stage: 'removed', enabled: true });
  assert.ok(!f.has('WARNING:'));
});

test('judgeOffFeatures: every switch must be listed, not removed, and off', () => {
  const ok = { code: 0, output: FEATURES_OUTPUT };
  assert.deepEqual(judgeOffFeatures(ok, en), {
    ok: true,
    detail: 'every feature we turn off is off',
  });
  // What 0.169.0 did to plugin_discovery_prefetch (once one of ours): removed.
  // Not ours any more, so a Codex listing it removed passes.
  const prefetchRemoved = FEATURES_OUTPUT.replace(
    /^plugin_discovery_prefetch .*$/m,
    'plugin_discovery_prefetch                removed            false',
  );
  assert.ok(!CODEX_OFF_FEATURES.includes('plugin_discovery_prefetch'));
  assert.deepEqual(judgeOffFeatures({ code: 0, output: prefetchRemoved }, en), {
    ok: true,
    detail: 'every feature we turn off is off',
  });
  // What 0.166.0 did to features.worktrees=false: still listed, but removed.
  const removed = judgeOffFeatures(ok, en, [...CODEX_OFF_FEATURES, 'worktrees']);
  assert.equal(removed.ok, false);
  assert.match(removed.detail, /worktrees is removed/);
  // Renamed or dropped: no longer listed.
  const missing = judgeOffFeatures(
    { code: 0, output: FEATURES_OUTPUT.replace(/^apps .*$/m, '') },
    en,
  );
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /apps is no longer listed/);
  // Our override no longer reaches it.
  const on = judgeOffFeatures(
    {
      code: 0,
      output: FEATURES_OUTPUT.replace(/^(plugins\s+stable\s+)false$/m, '$1true'),
    },
    en,
  );
  assert.equal(on.ok, false);
  assert.match(on.detail, /plugins stays on/);
  // A failed run, or an output that is no list at all.
  assert.match(
    judgeOffFeatures({ code: 2, output: 'error: unknown command' }, en).detail,
    /code 2/,
  );
  assert.match(
    judgeOffFeatures({ code: 0, output: 'Usage: codex [OPTIONS]' }, en).detail,
    /printed no feature/,
  );
});

test('the fake Responses API records the request and streams the check reply; anything else is a 404', async () => {
  const api = await startFakeResponsesApi();
  try {
    const base = `http://127.0.0.1:${api.port}/v1`;
    const res = await fetch(`${base}/responses`, { method: 'POST', body: '{"input":"hi"}' });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const text = await res.text();
    const events = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map(
        (l) => JSON.parse(l.slice(6)) as { type: string; item?: { content: { text: string }[] } },
      );
    assert.deepEqual(
      events.map((e) => e.type),
      ['response.created', 'response.output_item.done', 'response.completed'],
    );
    assert.equal(events[1].item?.content[0].text, CHECK_REPLY);
    assert.deepEqual(api.bodies, ['{"input":"hi"}']);
    assert.equal((await fetch(`${base}/models`)).status, 404);
    assert.equal(api.bodies.length, 1);
  } finally {
    api.close();
  }
});

/**
 * A stand-in for `codex exec` on our flags (see the header).
 */
const FAKE_CODEX = `
const { execSync } = require('child_process');
const argv = process.argv.slice(2);
const overrides = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '-c') overrides.push(argv[++i]);
const get = (key) => { const o = overrides.find((x) => x.startsWith(key + '=')); return o && o.slice(key.length + 1); };
const tomlStr = (s, field) => JSON.parse(s.match(new RegExp(field + '=("(?:[^"\\\\\\\\]|\\\\\\\\.)*")'))[1]);
if (argv.slice(-2).join(' ') === 'features list') {
  const inventory = ['plugins', 'apps', 'remote_plugin', 'plugin_sharing', 'plugin_discovery_prefetch', 'daemon_auto_start', 'external_agent_memory_import', 'image_generation'];
  for (const name of inventory) {
    if (name === process.env.DBG_FEATURE_MISSING) continue;
    const stage = name === process.env.DBG_FEATURE_REMOVED ? 'removed' : 'stable';
    const on = name === process.env.DBG_FEATURE_IGNORED || get('features.' + name) !== 'false';
    console.log(name.padEnd(41) + stage.padEnd(19) + on);
  }
  process.exit(0);
}
if (argv[argv.length - 2] !== 'exec') { console.error('not exec mode'); process.exit(2); }
const prompt = argv[argv.length - 1];
const hookCmd = tomlStr(get('hooks.UserPromptSubmit'), 'command');
const provider = get('model_providers.' + JSON.parse(get('model_provider')));
const baseUrl = tomlStr(provider, 'base_url');
const key = process.env[tomlStr(provider, 'env_key')];
const runHook = (event, extra) => execSync(hookCmd, { input: JSON.stringify({ hook_event_name: event, ...extra }), shell: '/bin/sh' }).toString();
let context = '';
const out = runHook('UserPromptSubmit', { prompt }).trim();
if (out) context = JSON.parse(out).hookSpecificOutput.additionalContext;
const instructions = process.env.DBG_DROP_INSTRUCTIONS ? '' : JSON.parse(get('developer_instructions'));
fetch(baseUrl + '/responses', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + key },
  body: JSON.stringify({ stream: true, input: [{ role: 'developer', content: instructions }, { role: 'developer', content: context }, { role: 'user', content: prompt }] }),
}).then((r) => r.text()).then((t) => {
  const done = t.split('\\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === 'response.output_item.done');
  console.log(done.item.content[0].text);
  runHook('Stop');
});
`;

const realBinary = process.env.TWEAKABLE_CODEX_BIN ?? '';
/**
 * The features probe's failure variants: the env var the fake codex reads, the
 * detail expected.
 */
const FEATURE_BREAKS = {
  'feature-removed': [{ DBG_FEATURE_REMOVED: 'apps' }, /apps is removed/],
  'feature-missing': [
    { DBG_FEATURE_MISSING: 'daemon_auto_start' },
    /daemon_auto_start is no longer listed/,
  ],
  'feature-ignored': [{ DBG_FEATURE_IGNORED: 'plugins' }, /plugins stays on/],
} as const;
for (const variant of [
  'pass',
  'drop-instructions',
  'feature-removed',
  'feature-missing',
  'feature-ignored',
  'real',
] as const) {
  const skip = !unix || (variant === 'real' && !realBinary);
  test(`checkCodex end to end: ${variant}`, { skip }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cxc-'));
    const server = await startHookServer(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cxc-hooks-')));
    try {
      const fake = path.join(dir, 'fake-codex.cjs');
      fs.writeFileSync(fake, FAKE_CODEX);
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
        return e === 'UserPromptSubmit' ? 'CTX-MARK' : undefined;
      });
      const home = path.join(dir, 'home');
      fs.mkdirSync(home);
      const work = path.join(dir, 'work');
      fs.mkdirSync(work);
      const launches: string[][] = [];
      const result = await checkCodex({
        tr: en,
        binary: variant === 'real' ? realBinary : fake,
        cwd: work,
        hookCommand: hookCommand(node, HOOK_PROGRAM),
        instructions: 'Follow the rules. INSTR-MARK',
        instructionsMarker: 'INSTR-MARK',
        contextMarker: 'CTX-MARK',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          CODEX_HOME: home,
          ...reg.env,
          ...(variant === 'drop-instructions' ? { DBG_DROP_INSTRUCTIONS: '1' } : {}),
          ...(variant in FEATURE_BREAKS
            ? FEATURE_BREAKS[variant as keyof typeof FEATURE_BREAKS][0]
            : {}),
        },
        events: () => events,
        prompts: () => prompts,
        launch: (file, args, env) => {
          launches.push(args);
          return variant === 'real'
            ? { file, args, env }
            : { file: process.execPath, args: [file, ...args], env };
        },
        timeoutMs: 60_000,
      });
      assert.deepEqual(launches[0].slice(-2), ['exec', CHECK_PROMPT]);
      if (variant === 'drop-instructions') {
        assert.equal(result.ok, false);
        assert.match(result.detail, /developer_instructions/);
        assert.equal(launches.length, 1, 'no probe after a failed run');
      } else if (variant in FEATURE_BREAKS) {
        assert.equal(result.ok, false);
        assert.match(result.detail, FEATURE_BREAKS[variant as keyof typeof FEATURE_BREAKS][1]);
        assert.deepEqual(launches[1].slice(-2), CODEX_FEATURES_PROBE);
      } else {
        assert.deepEqual(result, {
          ok: true,
          detail: 'started in the sandbox; flags, instructions, hooks and off switches all work',
        });
        assert.deepEqual(launches[1].slice(-2), CODEX_FEATURES_PROBE);
        assert.deepEqual(events, ['UserPromptSubmit', 'Stop']);
        assert.deepEqual(prompts, [CHECK_PROMPT]);
      }
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('checkCodex: a sandbox that cannot be prepared, and a program that fails, both fail the check', async () => {
  const base = {
    tr: en,
    binary: 'unused',
    cwd: os.tmpdir(),
    hookCommand: '/hook',
    instructions: 'I',
    instructionsMarker: 'I',
    contextMarker: 'C',
    env: { PATH: process.env.PATH ?? '' },
    events: () => [],
    prompts: () => [],
    timeoutMs: 30_000,
  };
  const broken = await checkCodex({
    ...base,
    launch: () => {
      throw new Error('no scope');
    },
  });
  assert.deepEqual(broken, { ok: false, detail: 'could not prepare the sandbox: Error: no scope' });
  let cleanups = 0;
  const failed = await checkCodex({
    ...base,
    launch: () => ({
      file: process.execPath,
      args: [
        '-e',
        'process.stderr.write("error: unexpected argument --no-daemon"); process.exit(2)',
      ],
      env: { PATH: process.env.PATH ?? '' },
      cleanup: () => cleanups++,
    }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /exited with code 2: error: unexpected argument --no-daemon/);
  assert.equal(cleanups, 1);
});
