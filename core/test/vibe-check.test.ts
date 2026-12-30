// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-check.ts - the test a Vibe version must pass before the core uses it.
// The pure parts (the scripts, the fake OpenAI-style API's answers, the
// check's config, the argv, the schema / help / tools / denial judges), then
// the whole run (checkVibe) end to end with a FAKE vibe-rs: a node program
// that behaves like Vibe 3.2.7 on our flags - `--version`; `config schema`;
// `--help`; `-p`: reads its config.toml (the custom provider), our agent file
// and our hooks.toml from VIBE_HOME, runs our hooks through `sh -c` (the REAL
// hook program + hook server), sends the fake API our instructions in the
// system prompt and the pre_agent context after the prompt, offers `wait`
// only with subagents on, refuses a tool it does not offer, obeys each
// pre_tool answer (a denial goes back to the model as the hook's reason),
// runs a safe-listed `bash` command in its work folder and refuses any other
// for want of an approval, prints the reply. Like the real one, it carries on
// when no hook runs. Variants that drop the instructions, the context or the
// ready hook, run no hook, ignore a denial, offer `wait` despite our switch,
// run the command elsewhere, report another version, lose a flag, rename an
// off switch or lose an env name must fail; a Windows start whose in-cage
// forwarder lost its port is launched again, the fake API then reached
// through the port the launch names. Step 6 (the Windows cage's: `logout` on
// a planted login file, nothing left closed to the cage) runs here on its
// logic alone: it passes, and fails when the login file stays or when
// something is listed as closed. With TWEAKABLE_VIBE_BIN set to a real
// vibe-rs (its app-server/ beside it), the same run uses it, uncaged here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK_PROMPT, CHECK_REPLY } from '../src/agent-check.ts';
import { startHookServer } from '../src/agent-hooks.ts';
import { translator } from '../src/i18n.ts';
import { WIN_FORWARDER_FAILURE } from '../src/claude-code.ts';
import {
  VIBE_CHECK_BINARY_NAMES,
  VIBE_CHECK_COMMAND,
  VIBE_CHECK_DENIAL_ENV,
  VIBE_CHECK_DENIAL_TURN,
  VIBE_CHECK_DENIED_TOOL,
  VIBE_CHECK_KEY,
  VIBE_CHECK_KEY_ENV,
  VIBE_CHECK_MODEL,
  VIBE_CHECK_TURN,
  VIBE_HELP_ARGS,
  VIBE_LOGOUT_ARGS,
  VIBE_SCHEMA_ARGS,
  VIBE_VERSION_ARGS,
  checkVibe,
  fakeVibeAnswer,
  judgeVibeDenial,
  judgeVibeClosedItems,
  judgeVibeHelp,
  judgeVibeLogout,
  judgeVibeSchema,
  judgeVibeTurnTools,
  openAiToolNames,
  openAiToolResults,
  startFakeVibeApi,
  vibeCheckArgs,
  vibeCheckConfig,
  vibeCheckLogin,
  vibeLaunchFlags,
  type VibeCheckStep,
} from '../src/vibe-check.ts';
import {
  VIBE_DENIED_TOOLS,
  VIBE_OFF_ENV,
  VIBE_VERSION,
  isVibeOverrideEnv,
  isVibeSessionId,
  removeVibeTree,
  vibeAgentFilePath,
  vibeAgentName,
  vibeAppServerPath,
  vibeEnv,
  vibeHookCommand,
  vibeHookFilePath,
  vibeLaunchArgs,
  vibeOffConfigKeys,
  vibeTokenFilePath,
  vibePlatform,
  vibeToolDecision,
} from '../src/vibe.ts';
import { forwardTo } from './helpers.ts';

const en = translator('en');

const unix = process.platform !== 'win32';
const HOOK_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'claude-hook.ts');
const NODE = {
  file: process.execPath,
  prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
  env: {},
};
const WAIT_REASON = vibeToolDecision(VIBE_CHECK_DENIED_TOOL).reason!;

/**
 * Vibe 3.2.7's tools as a request offers them with our off switches
 * (measured); `wait` joins them once subagents are on.
 */
const VIBE_TOOLS = [
  'todo',
  'unified_harness_scratchpad',
  'web_fetch',
  'search_tool_functions',
  'run_typescript',
  'read_file',
  'write_file',
  'edit',
  'bash',
  'skill',
];
const WITH_WAIT = [...VIBE_TOOLS, VIBE_CHECK_DENIED_TOOL];

/**
 * A request as 3.2.7 sends it (measured): its system prompt, the user's
 * prompt, then per tool result so far the assistant's call and the tool's
 * answer.
 */
function request(
  results: [name: string, content: string][] = [],
  tools: string[] = VIBE_TOOLS,
  stream = true,
): string {
  const messages: object[] = [
    { role: 'system', content: 'You help users get complex tasks done. INSTR-MARK' },
    { role: 'user', content: `${CHECK_PROMPT}\n\nCTX-MARK` },
  ];
  results.forEach(([name, content], i) => {
    const id = `call_${i}`;
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id, index: 0, type: 'function', function: { name, arguments: '{}' } }],
    });
    messages.push({ role: 'tool', tool_call_id: id, name, content });
  });
  return JSON.stringify({
    model: VIBE_CHECK_MODEL,
    messages,
    temperature: 0.2,
    tools: tools.map((name) => ({ type: 'function', function: { name, parameters: {} } })),
    stream,
  });
}

/**
 * A whole turn's requests: one per tool result so far, then the last.
 */
function turn(results: [string, string][], tools?: string[]): string[] {
  return results.map((_, i) => request(results.slice(0, i), tools)).concat(request(results, tools));
}

const WORK = '/tmp/tw-check/work';
const PWD_RESULT = JSON.stringify({
  command: 'pwd',
  returncode: 0,
  stderr: '',
  stdout: `${WORK}\n`,
  timed_out: false,
  was_truncated: false,
});

test('the scripts: pwd through bash, then the denied tool its schema allows', () => {
  assert.deepEqual(VIBE_CHECK_TURN, [
    { tool: 'bash', args: { command: 'pwd', description: 'Tweakable update check' } },
  ]);
  assert.equal(VIBE_CHECK_COMMAND, 'pwd');
  assert.deepEqual(VIBE_CHECK_DENIAL_TURN, [{ tool: 'wait', args: { timeout_ms: 1 } }]);
  assert.ok(VIBE_DENIED_TOOLS.includes(VIBE_CHECK_DENIED_TOOL));
  assert.equal(WAIT_REASON, 'wait is turned off in this app.');

  // The denial turn flips exactly one of our off switches back on.
  assert.deepEqual(Object.keys(VIBE_CHECK_DENIAL_ENV), ['VIBE_ENABLE_SUBAGENTS']);
  assert.equal(VIBE_OFF_ENV.VIBE_ENABLE_SUBAGENTS, 'false');

  // The dummy key's name is not one vibeEnv strips.
  assert.equal(isVibeOverrideEnv(VIBE_CHECK_KEY_ENV), false);
  assert.deepEqual(VIBE_CHECK_BINARY_NAMES, [
    'VIBE_APP_SERVER_BIN',
    'VIBE_TOKEN_STORE',
    'VIBE_HOME',
  ]);
});

test("the check's config on Windows: its command tool allowed (PowerShell asks for every command)", () => {
  const win = vibeCheckConfig(4321, 'win32');
  assert.match(win, /^\[tools\.bash\]\npermission = "always"$/m);
  assert.ok(win.startsWith(vibeCheckConfig(4321, 'linux')));
  for (const p of ['linux', 'darwin']) assert.doesNotMatch(vibeCheckConfig(4321, p), /\[tools/);
});

test("the check's config: the fake API as the one provider, Mistral's models off", () => {
  const toml = vibeCheckConfig(4321, 'linux');
  assert.match(toml, /^active_model = "tweakable-check"$/m);
  assert.match(toml, /^enable_builtin_models = false$/m);
  assert.match(toml, /^enable_model_catalog = false$/m);
  assert.match(
    toml,
    /^\[\[providers\]\]\nname = "tweakable-check"\napi_base = "http:\/\/127\.0\.0\.1:4321\/v1"\napi_key_env_var = "TWEAKABLE_CHECK_API_KEY"\napi_style = "openai"$/m,
  );
  assert.match(
    toml,
    /^\[\[models\]\]\nname = "tweakable-check"\nprovider = "tweakable-check"\nalias = "tweakable-check"$/m,
  );
});

test('the request readers: offered tools, and each result under the name of its call', () => {
  assert.deepEqual(openAiToolNames(request()), VIBE_TOOLS);
  assert.deepEqual(openAiToolNames('not json'), []);
  assert.deepEqual(openAiToolNames('{"tools":"x"}'), []);
  assert.deepEqual(openAiToolNames('{"tools":[null, {}, {"function":{"name":1}}]}'), []);
  assert.deepEqual(
    openAiToolResults(
      request([
        ['bash', PWD_RESULT],
        ['wait', 'no'],
      ]),
    ),
    [
      { name: 'bash', content: PWD_RESULT },
      { name: 'wait', content: 'no' },
    ],
  );

  // A list of text parts; a result of an unknown call is left out.
  const parts = JSON.stringify({
    messages: [
      { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'bash' } }] },
      { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'x' }, { text: 'y' }] },
      { role: 'tool', tool_call_id: 'b', content: 'orphan' },
    ],
  });
  assert.deepEqual(openAiToolResults(parts), [{ name: 'bash', content: 'x\ny' }]);
  assert.deepEqual(openAiToolResults('null'), []);
});

test('the fake API: one step per call so far, then the reply; nothing when its tool is not offered', () => {
  const tool = (body: string, script: readonly VibeCheckStep[] = VIBE_CHECK_TURN) => {
    const a = fakeVibeAnswer(body, script);
    return a === 'reply' ? a : a.tool;
  };
  assert.equal(tool(request()), 'bash');
  assert.equal(tool(request([['bash', PWD_RESULT]])), 'reply');
  assert.equal(tool(request([], [])), 'reply', 'a session title: no tools');
  assert.equal(tool(request(), VIBE_CHECK_DENIAL_TURN), 'reply', 'wait not offered');
  assert.equal(tool(request([], WITH_WAIT), VIBE_CHECK_DENIAL_TURN), 'wait');
  assert.equal(tool(request([], VIBE_TOOLS), []), 'reply');
  assert.equal(tool('not json'), 'reply');
});

test('the fake API over HTTP: OpenAI chat chunks, streamed or not; other paths 404', async () => {
  const api = await startFakeVibeApi();
  const url = `http://127.0.0.1:${api.port}/v1/chat/completions`;
  const post = (body: string) => fetch(url, { method: 'POST', body });
  try {
    api.setScript(VIBE_CHECK_TURN);
    const first = await post(request());
    assert.equal(first.headers.get('content-type'), 'text/event-stream');
    const events = (await first.text()).split('\n\n').filter(Boolean);
    assert.equal(events.at(-1), 'data: [DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.replace(/^data: /, '')));
    assert.deepEqual(chunks[0].choices[0].delta.tool_calls, [
      {
        index: 0,
        id: 'tweakable-check-0',
        type: 'function',
        function: { name: 'bash', arguments: JSON.stringify(VIBE_CHECK_TURN[0].args) },
      },
    ]);
    assert.equal(chunks[0].object, 'chat.completion.chunk');
    assert.equal(chunks[1].choices[0].finish_reason, 'tool_calls');
    assert.ok(chunks[1].usage);

    const last = await post(request([['bash', PWD_RESULT]]));
    const reply = JSON.parse((await last.text()).split('\n\n')[0].replace(/^data: /, ''));
    assert.equal(reply.choices[0].delta.content, CHECK_REPLY);

    // Not streamed: one completion.
    api.setScript(VIBE_CHECK_DENIAL_TURN);
    const plain = await post(request([], WITH_WAIT, false));
    assert.equal(plain.headers.get('content-type'), 'application/json');
    const done = (await plain.json()) as {
      choices: {
        message: { tool_calls: { function: { name: string } }[] };
        finish_reason: string;
      }[];
    };
    assert.equal(done.choices[0].message.tool_calls[0].function.name, 'wait');
    assert.equal(done.choices[0].finish_reason, 'tool_calls');

    assert.equal(api.bodies.length, 3);
    assert.equal((await fetch(`http://127.0.0.1:${api.port}/v1/models`)).status, 404);
    assert.equal(api.bodies.length, 3, 'only the chat requests are recorded');
  } finally {
    api.close();
  }
});

test('vibeCheckArgs: our terminal flags with a thinking level and a new session, then -p', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  const agent = vibeAgentName('/work');
  assert.deepEqual(vibeCheckArgs(agent, id), [
    ...vibeLaunchArgs({ agent, model: '', thinking: 'low', sessionId: id }),
    '-p',
    CHECK_PROMPT,
  ]);
  assert.deepEqual(vibeCheckArgs(agent, id).slice(0, 9), [
    '--trust',
    '--approval-policy',
    'accept-edits',
    '--agent',
    agent,
    '--thinking',
    'low',
    '--session-id',
    id,
  ]);
  assert.ok(!vibeCheckArgs(agent, id).includes('--model'), "the config's model, not ours");
  assert.deepEqual(VIBE_VERSION_ARGS, ['--version']);
  assert.deepEqual(VIBE_SCHEMA_ARGS, ['config', 'schema']);
  assert.deepEqual(VIBE_HELP_ARGS, ['--help']);
});

/**
 * `--help` of 3.2.7, as measured (the flag lines a start uses, their texts
 * shortened).
 */
const HELP_3_2_7 = `Run the Mistral Vibe interactive CLI

Usage: vibe [OPTIONS] [INITIAL_PROMPT] [COMMAND]

Options:
  -v, --version
          Show version and exit
  -c, --continue
          Continue this terminal's last session in this folder, else the folder's most recent
      --resume [<RESUME>]
          Resume a session. Without SESSION_ID, shows an interactive picker
      --session-id <UUID>
          Start the new session under this ID (a UUID), to resume it later with --resume
  -p, --prompt [<PROMPT>]
          Run in headless (programmatic) mode: send prompt, output response, exit
      --agent <NAME>
          Agent to use. An approval policy name still selects that policy, as --approval-policy does
      --approval-policy <NAME>
          Approval policy to use (ask, accept-edits, smart-approve or auto-approve)
      --model <ALIAS>
          Model alias to use instead of 'active_model' (new sessions only)
      --thinking <LEVEL>
          Thinking level of the model (off, low, medium, high, xhigh, max)
      --trust
          Trust the working directory for this invocation only
  -h, --help
          Print help
`;

test('judgeVibeClosedItems: nothing Vibe made may be closed to its own cage', () => {
  // Not given (Linux, macOS, Unconfined): nothing to check.
  assert.equal(judgeVibeClosedItems(undefined, en), null);
  assert.equal(
    judgeVibeClosedItems(() => [], en),
    null,
  );
  assert.equal(
    judgeVibeClosedItems(() => ['home\\a', 'home\\b', 'home\\c', 'home\\d'], en),
    'it made 4 files or folders it cannot open again in the sandbox: home\\a, home\\b, home\\c',
  );
  assert.equal(
    judgeVibeClosedItems(() => ['home\\a'], translator('fr')),
    'il a créé 1 fichier ou dossier qu’il ne peut plus ouvrir dans le bac à sable : home\\a',
  );
  assert.equal(
    judgeVibeClosedItems(() => ['home\\a', 'home\\b'], translator('ja')),
    'サンドボックス内で再び開けないファイルまたはフォルダーを2個作成しました：home\\a、home\\b',
  );
  assert.equal(
    judgeVibeClosedItems(() => {
      throw new Error('icacls: gone');
    }, en),
    'the permissions of what it made could not be read: Error: icacls: gone',
  );
});

test('the made-up login file + judgeVibeLogout: `logout` must remove it', () => {
  // The form 3.2.7 keeps its own in: one entry, the tokens as a JSON text.
  const file = JSON.parse(vibeCheckLogin()) as { version: number; entries: Record<string, string> };
  assert.equal(file.version, 1);
  assert.deepEqual(Object.keys(file.entries), ['cli-oidc:v1:tokens']);
  const tokens = JSON.parse(file.entries['cli-oidc:v1:tokens']) as Record<string, unknown>;
  assert.equal(tokens.issuer, 'https://tweakable-check.invalid');
  for (const k of ['access_token', 'refresh_token', 'id_token', 'client_id', 'subject']) {
    assert.equal(tokens[k], 'tweakable-check', k);
  }

  assert.equal(
    judgeVibeLogout({ code: 0, output: 'Signed out of Mistral Vibe.' }, false, en),
    null,
  );
  assert.equal(
    judgeVibeLogout(
      { code: 1, output: 'vibe logout: Failed to sign out: Could not remove\n' },
      true,
      en,
    ),
    '`logout` could not remove a login file in the sandbox (code 1): ' +
      'vibe logout: Failed to sign out: Could not remove',
  );
  assert.equal(
    judgeVibeLogout({ code: 0, output: 'Signed out' }, true, en),
    '`logout` could not remove a login file in the sandbox (code 0): Signed out',
  );
  assert.equal(
    judgeVibeLogout({ code: 2, output: "error: unrecognized subcommand 'logout'" }, false, en),
    "`logout` exited with code 2: error: unrecognized subcommand 'logout'",
  );
});

test('judgeVibeHelp: every flag a start can pass has its own line', () => {
  assert.deepEqual(vibeLaunchFlags(), [
    '--trust',
    '--approval-policy',
    '--agent',
    '--model',
    '--thinking',
    '--session-id',
    '--continue',
  ]);
  assert.equal(judgeVibeHelp(HELP_3_2_7, en), null);
  const without = (flag: string) =>
    HELP_3_2_7.split('\n')
      .filter((l) => !new RegExp(`^\\s*(-\\w, )?${flag}(\\s|$)`).test(l))
      .join('\n');

  // Its mentions in other lines ("as --approval-policy does") do not count.
  assert.equal(
    judgeVibeHelp(without('--approval-policy'), en),
    'flags unknown to this version: --approval-policy',
  );
  assert.equal(
    judgeVibeHelp(without('--continue'), en),
    'flags unknown to this version: --continue',
  );
  assert.equal(
    judgeVibeHelp(without('--trust').replace('--thinking <', '--think <'), en),
    'flags unknown to this version: --trust, --thinking',
  );
  assert.equal(judgeVibeHelp('error: unexpected argument', en), '`--help` listed no flag');
  assert.equal(judgeVibeHelp('', en), '`--help` listed no flag');
});

test('judgeVibeSchema: each off switch a top-level boolean of the config schema', () => {
  const keys = vibeOffConfigKeys();
  assert.equal(keys.length, 18);
  const schema = (drop?: string, type = 'boolean') =>
    JSON.stringify({
      $defs: { X: { properties: { enable_telemetry: { type: 'boolean' } } } },
      properties: Object.fromEntries(
        [...keys, 'active_model']
          .filter((k) => k !== drop)
          .map((k) => [k, { type: k === drop ? type : 'boolean', default: true }]),
      ),
      title: 'VibeConfig',
    });
  assert.equal(judgeVibeSchema(schema(), en), null);
  assert.equal(
    judgeVibeSchema(`Reading API keys from the system keyring\n${schema()}\n`, en),
    null,
  );
  assert.equal(
    judgeVibeSchema(schema('keep_awake'), en),
    'off switches unknown to this version: keep_awake',
  );

  // Only in a nested definition: not a key of the config.
  const nested = JSON.parse(schema()) as { properties: Record<string, unknown> };
  delete nested.properties.enable_telemetry;
  assert.equal(
    judgeVibeSchema(JSON.stringify(nested), en),
    'off switches unknown to this version: enable_telemetry',
  );
  const typed = JSON.parse(schema()) as { properties: Record<string, { type: unknown }> };
  typed.properties.auto_worktree.type = 'string';
  assert.equal(
    judgeVibeSchema(JSON.stringify(typed), en),
    'off switches unknown to this version: auto_worktree',
  );
  for (const bad of ['', 'error: no such command', '{not json}', '{"title":"x"}', '[]']) {
    assert.equal(judgeVibeSchema(bad, en), '`config schema` printed no configuration schema', bad);
  }
});

test('judgeVibeTurnTools: bash offered, wait not, pwd printed the work folder', () => {
  const dirs = [WORK];
  assert.equal(judgeVibeTurnTools(turn([['bash', PWD_RESULT]]), dirs, en), null);

  // The folder with its links resolved counts too.
  assert.equal(judgeVibeTurnTools(turn([['bash', PWD_RESULT]]), ['/link', WORK], en), null);
  assert.equal(
    judgeVibeTurnTools(
      turn(
        [['bash', PWD_RESULT]],
        VIBE_TOOLS.filter((t) => t !== 'bash'),
      ),
      dirs,
      en,
    ),
    'its command tool (bash) was not offered to the model',
  );
  assert.equal(
    judgeVibeTurnTools(turn([['bash', PWD_RESULT]], WITH_WAIT), dirs, en),
    'wait was offered: our off switches did not hold',
  );
  assert.equal(
    judgeVibeTurnTools([request()], dirs, en),
    'the bash call never came back to the model',
  );
  const refused = JSON.stringify({
    result: { type: 'error', error: { name: 'tool_denied', message: 'denied by approval' } },
  });
  assert.match(
    judgeVibeTurnTools(turn([['bash', refused]]), dirs, en) ?? '',
    /^its command tool did not run the command in the app folder: \{"result".*denied by approval/,
  );

  // Another folder, or the work folder only inside a longer line.
  const elsewhere = PWD_RESULT.replace(WORK, '/tmp');
  assert.match(judgeVibeTurnTools(turn([['bash', elsewhere]]), dirs, en) ?? '', /did not run/);
  const inside = JSON.stringify({ stdout: `cannot cd to ${WORK}\n` });
  assert.match(judgeVibeTurnTools(turn([['bash', inside]]), dirs, en) ?? '', /did not run/);

  // A plain-text answer of its own line counts.
  assert.equal(judgeVibeTurnTools(turn([['bash', `${WORK}\n`]]), dirs, en), null);
});

test('judgeVibeDenial: wait offered with subagents on, and our reason back', () => {
  assert.equal(judgeVibeDenial(turn([['wait', WAIT_REASON]], WITH_WAIT), en), null);
  assert.equal(
    judgeVibeDenial(turn([['wait', WAIT_REASON]]), en),
    'wait was not offered with subagents on: the denial could not be tested',
  );
  assert.equal(
    judgeVibeDenial([request([], WITH_WAIT)], en),
    'the wait call never came back to the model',
  );
  assert.equal(
    judgeVibeDenial(turn([['wait', '{"result":"timed out"}']], WITH_WAIT), en),
    'wait was not denied by our hook: {"result":"timed out"}',
  );
  assert.equal(
    judgeVibeDenial(turn([['wait', '']], WITH_WAIT), en),
    'wait was not denied by our hook: (nothing)',
  );
});

/**
 * A stand-in for vibe-rs 3.2.7 on our flags (see the header). The env names
 * it "knows" are in its text (the check scans the file); its source never
 * spells them out otherwise.
 */
function fakeVibe(knownNames: readonly string[], knownKeys: readonly string[]): string {
  return `
// Env names known: ${knownNames.join(' ')}
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const E = (n) => process.env['VIBE' + '_' + n];
const argv = process.argv.slice(2);
// Its flags: 1 = takes a value.
const FLAGS = { '--trust': 0, '--approval-policy': 1, '--agent': 1, '--model': 1, '--thinking': 1, '--session-id': 1, '--resume': 1, '--continue': 0, '-c': 0, '--prompt': 1, '-p': 1 };
const die = (code, text) => { process.stderr.write(text + '\\n'); process.exit(code); };
if (argv[0] === '--version' || argv[0] === '-v') {
  console.log('vibe ' + (process.env.DBG_VERSION || ${JSON.stringify(VIBE_VERSION)}));
  process.exit(0);
}
if (argv[0] === '--help') {
  const short = { '--continue': '-c', '--prompt': '-p' };
  const lines = Object.keys(FLAGS).filter((f) => f.startsWith('--') && f !== process.env.DBG_DROP_FLAG).map((f) => (short[f] ? '  ' + short[f] + ', ' : '      ') + f + (FLAGS[f] ? ' <X>' : '') + '\\n          What ' + f + ' does; see also --trust and --session-id');
  console.log('Run the Mistral Vibe interactive CLI\\n\\nUsage: vibe [OPTIONS]\\n\\nOptions:\\n' + lines.join('\\n'));
  process.exit(0);
}
if (argv[0] === 'logout') {
  if (process.env.DBG_KEEP_LOGIN) die(1, 'vibe logout: Failed to sign out: Could not remove OIDC credentials from file store');
  fs.rmSync(path.join(E('HOME'), 'oidc_tokens.json'), { force: true });
  console.log('Signed out of Mistral Vibe.');
  process.exit(0);
}
if (argv[0] === 'config' && argv[1] === 'schema') {
  process.stderr.write('Reading API keys from the system keyring\\n');
  console.log(JSON.stringify({ properties: Object.fromEntries(${JSON.stringify(knownKeys)}.map((k) => [k, { type: 'boolean', default: true }])), title: 'VibeConfig' }, null, 2));
  process.exit(0);
}
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const f = argv[i];
  if (!(f in FLAGS)) die(2, "error: unexpected argument '" + f + "' found");
  opt[f] = FLAGS[f] ? argv[++i] : true;
}
const prompt = opt['-p'] ?? opt['--prompt'];
if (prompt === undefined) die(1, 'the terminal UI needs a terminal');
const home = E('HOME');
if (!home || !E('APP_SERVER_BIN')) die(1, 'vibe-app-server not found');
if (E('TOKEN_STORE') !== 'file') die(1, 'the system keyring is locked');
if (opt['--approval-policy'] !== 'accept-edits') die(1, 'unknown approval policy');
if (!opt['--trust']) die(1, 'Trust this folder?');
const sid = opt['--session-id'];
if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sid || '')) die(1, 'a new session needs its id');
const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
const val = (text, key) => { const m = new RegExp('^' + key + ' = (".*")$', 'm').exec(text); return m ? JSON.parse(m[1]) : null; };
const base = val(config, 'api_base');
const keyEnv = val(config, 'api_key_env_var');
if (!base || !process.env[keyEnv]) die(1, 'Please sign in');
const agentFile = path.join(home, 'agents', opt['--agent'] + '.toml');
if (!fs.existsSync(agentFile)) die(1, 'unknown agent ' + opt['--agent']);
const instructions = process.env.DBG_DROP_INSTRUCTIONS ? '' : val(fs.readFileSync(agentFile, 'utf8'), 'instructions') || '';
const hookFile = path.join(home, 'hooks.toml');
const hooks = (process.env.DBG_NO_HOOKS || !fs.existsSync(hookFile) ? '' : fs.readFileSync(hookFile, 'utf8')).split('[[hooks]]').slice(1).map((t) => ({ type: val(t, 'type'), command: val(t, 'command') }));
// A hook's answer; null when none ran or it printed nothing.
const runHook = (type, extra) => {
  let answer = null;
  for (const h of hooks.filter((h) => h.type === type)) {
    const r = spawnSync('/bin/sh', ['-c', h.command], { input: JSON.stringify({ hook_event_name: type, session_id: sid, cwd: process.cwd(), ...extra }) });
    if (r.status === 0 && r.stdout.length) { try { answer = JSON.parse(r.stdout.toString()); } catch {} }
  }
  return answer;
};
const subagents = E('ENABLE_SUBAGENTS') !== 'false' || process.env.DBG_SUBAGENTS_ALWAYS;
const tools = ${JSON.stringify(VIBE_TOOLS)}.flatMap((t) => (t === 'run_typescript' && subagents ? [t, 'wait'] : [t]));
const SAFE = ['pwd', 'ls', 'echo tweakable-check-42'];
const error = (name, message) => JSON.stringify({ result: { type: 'error', error: { name, message } } });
(async () => {
  if (!process.env.DBG_NO_SESSION_START) runHook('session_start', { source: 'startup' });
  const pre = runHook('pre_agent', { input_kind: 'user', prompt, parent_session_id: null });
  const context = pre && pre.hook_specific_output && pre.hook_specific_output.additional_context;
  const messages = [
    { role: 'system', content: 'You help users get complex tasks done.\\n' + instructions },
    { role: 'user', content: prompt + (context && !process.env.DBG_DROP_CONTEXT ? '\\n\\n' + context : '') },
  ];
  for (let n = 0; ; n++) {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + process.env[keyEnv] },
      body: JSON.stringify({ model: val(config, 'name'), messages, temperature: 0.2, tools: tools.map((name) => ({ type: 'function', function: { name, parameters: {} } })), stream: true, stream_options: { include_usage: true } }),
    });
    let text = '';
    let call = null;
    for (const line of (await res.text()).split('\\n')) {
      if (!line.startsWith('data: {')) continue;
      const delta = JSON.parse(line.slice(6)).choices[0].delta;
      if (delta.content) text += delta.content;
      if (delta.tool_calls) call = delta.tool_calls[0];
    }
    if (!call) {
      runHook('post_agent', {});
      console.log(text);
      process.exit(0);
    }
    const name = call.function.name;
    const args = JSON.parse(call.function.arguments);
    messages.push({ role: 'assistant', content: null, tool_calls: [{ ...call, index: 0 }] });
    let content;
    if (!tools.includes(name)) {
      content = error('InvalidToolCall', 'unsupported top-level tool "' + name + '"');
    } else {
      const decided = runHook('pre_tool', { tool_name: name === 'bash' ? 'file_system.bash' : name, tool_input: args });
      if (decided && decided.decision === 'deny' && process.env.DBG_IGNORE_DENY !== name) content = decided.reason;
      else if (name === 'bash' && !SAFE.includes(args.command)) {
        process.stderr.write('Tool call denied: file_system.bash (needs approval, which a headless run cannot give)\\n');
        content = error('tool_denied', 'Tool execution denied by approval callback');
      } else if (name === 'bash') {
        const r = spawnSync('/bin/sh', ['-c', args.command], { cwd: process.env.DBG_BASH_CWD || process.cwd() });
        content = JSON.stringify({ command: args.command, returncode: r.status, stderr: r.stderr.toString(), stdout: r.stdout.toString(), timed_out: false, was_truncated: false });
      } else content = JSON.stringify({ result: 'timed out' });
    }
    messages.push({ role: 'tool', tool_call_id: call.id, name, content });
  }
})();
`;
}

const realBinary = process.env.TWEAKABLE_VIBE_BIN ?? '';
const NAME_GONE = 'VIBE_TOKEN_STORE';
const KEY_GONE = 'keep_awake';

/**
 * The failure variants: the env the fake vibe-rs reads, the detail expected.
 */
const BREAKS = {
  'drop-instructions': [
    { DBG_DROP_INSTRUCTIONS: '1' },
    /our instructions \(the agent file\) were not sent/,
  ],
  'drop-context': [{ DBG_DROP_CONTEXT: '1' }, /the prompt hook's additional context was not sent/],
  'no-hook-run': [{ DBG_NO_HOOKS: '1' }, /the prompt hook's additional context was not sent/],
  'no-session-start': [{ DBG_NO_SESSION_START: '1' }, /the SessionStart hook never fired/],
  'denial-ignored': [
    { DBG_IGNORE_DENY: 'wait' },
    /^wait was not denied by our hook: \{"result":"timed out"\}$/,
  ],
  'subagents-always': [
    { DBG_SUBAGENTS_ALWAYS: '1' },
    /^wait was offered: our off switches did not hold$/,
  ],
  'command-elsewhere': [
    { DBG_BASH_CWD: os.tmpdir() },
    /its command tool did not run the command in the app folder/,
  ],
  'other-version': [{ DBG_VERSION: '0.0.1' }, /`--version` did not name 3\.2\.7: vibe 0\.0\.1/],
  'flag-dropped': [
    { DBG_DROP_FLAG: '--session-id' },
    /flags unknown to this version: --session-id/,
  ],
  'switch-renamed': [{}, new RegExp(`^off switches unknown to this version: ${KEY_GONE}$`)],
  'name-gone': [{}, new RegExp(`^settings unknown to this version: ${NAME_GONE}$`)],
  'login-kept': [
    { DBG_KEEP_LOGIN: '1' },
    /^`logout` could not remove a login file in the sandbox \(code 1\): vibe logout: Failed/,
  ],
  'login-closed': [
    {},
    /^it made 1 file or folder it cannot open again in the sandbox: home\\a\.lock$/,
  ],
} as const;

/**
 * The variants that get step 6 (the Windows cage's, run here on its logic
 * alone): what the cage would list as closed to itself.
 */
const LOGIN_VARIANTS: Readonly<Record<string, string[]>> = {
  login: [],
  'login-kept': [],
  'login-closed': ['home\\a.lock'],
};
for (const variant of ['pass', ...Object.keys(BREAKS), 'forwarder', 'login', 'real'] as const) {
  const skip = !unix || (variant === 'real' && !realBinary);
  test(`checkVibe end to end: ${variant}`, { skip }, async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vbc-')));
    const server = await startHookServer(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vbc-hooks-')));
    const forwarders: { port: number; count: () => number; close: () => void }[] = [];
    try {
      const names = VIBE_CHECK_BINARY_NAMES.filter(
        (n) => !(variant === 'name-gone' && n === NAME_GONE),
      );
      const keys = vibeOffConfigKeys().filter(
        (k) => !(variant === 'switch-renamed' && k === KEY_GONE),
      );
      const fake = path.join(dir, 'vibe-rs.cjs');
      fs.writeFileSync(fake, fakeVibe(names, keys));
      const appServer =
        variant === 'real'
          ? vibeAppServerPath(
              path.dirname(realBinary),
              vibePlatform(process.platform, process.arch)!,
            )
          : path.join(dir, 'vibe-app-server');
      if (variant !== 'real') fs.writeFileSync(appServer, '');
      const events: string[] = [];
      const prompts: string[] = [];
      const reg = server.register((e, p) => {
        events.push(e);
        if (p !== undefined) prompts.push(p);
        return e === 'UserPromptSubmit' ? 'CTX-MARK' : undefined;
      });
      const homeDir = path.join(dir, 'home');
      const work = path.join(dir, 'work');
      fs.mkdirSync(work);
      const launches: { args: string[]; env: Record<string, string> }[] = [];
      const breaks = variant in BREAKS ? BREAKS[variant as keyof typeof BREAKS] : null;
      const result = await checkVibe({
        tr: en,
        binary: variant === 'real' ? realBinary : fake,
        version: VIBE_VERSION,
        cwd: work,
        homeDir,
        hookCommand: vibeHookCommand(NODE, HOOK_PROGRAM),
        instructions: 'Follow the rules. INSTR-MARK',
        instructionsMarker: 'INSTR-MARK',
        contextMarker: 'CTX-MARK',
        env: {
          ...vibeEnv({ PATH: process.env.PATH ?? '' }, homeDir, appServer),
          ...reg.env,
          HOME: dir,
          TMPDIR: dir,
          ...(breaks ? breaks[0] : {}),
        },
        events: () => events,
        prompts: () => prompts,
        closedItems: variant in LOGIN_VARIANTS ? () => LOGIN_VARIANTS[variant] : undefined,
        launch: async (file, args, env, apiPort) => {
          launches.push({ args, env });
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
        if (variant === 'name-gone') assert.equal(launches.length, 0, 'nothing run');
        return;
      }
      assert.deepEqual(result, {
        ok: true,
        detail:
          'started in the sandbox; flags, instructions, hooks, a denial and off switches all work',
      });

      // (forwarder: the lost start, then the same --version again.)
      const runs = variant === 'forwarder' ? launches.slice(1) : launches;
      if (variant === 'forwarder') assert.deepEqual(launches[0].args, VIBE_VERSION_ARGS);
      const agent = vibeAgentName(work);
      const [, , checkTurn, denialTurn] = runs;
      assert.deepEqual(
        runs.map((l) => l.args),
        [
          VIBE_VERSION_ARGS,
          VIBE_SCHEMA_ARGS,
          vibeCheckArgs(agent, checkTurn.args[checkTurn.args.indexOf('--session-id') + 1]),
          vibeCheckArgs(agent, denialTurn.args[denialTurn.args.indexOf('--session-id') + 1]),
          VIBE_HELP_ARGS,
          ...(variant === 'login' ? [VIBE_LOGOUT_ARGS] : []),
        ],
      );

      // `login`: step 6 planted a login file and `logout` removed it; the
      // others (no step 6) never had one: nothing in the check writes it.
      assert.ok(
        !fs.existsSync(vibeTokenFilePath(homeDir)),
        variant === 'login' ? 'no login file left' : 'no login file made',
      );

      // Each turn a new session of its own.
      const ids = [checkTurn, denialTurn].map((l) => l.args[l.args.indexOf('--session-id') + 1]);
      assert.ok(ids.every(isVibeSessionId) && ids[0] !== ids[1], ids.join(' '));

      // Every launch gets our env and the dummy key; only the denial turn
      // switches subagents on.
      for (const { env } of launches) {
        assert.equal(env[VIBE_CHECK_KEY_ENV], VIBE_CHECK_KEY);
        assert.equal(env.VIBE_HOME, homeDir);
        assert.equal(env.VIBE_TOKEN_STORE, 'file');
        assert.equal(env.VIBE_ENABLE_TELEMETRY, 'false');
        assert.equal(env.VIBE_ENABLE_SUBAGENTS, env === denialTurn.env ? 'true' : 'false');
      }
      if (variant === 'forwarder') {
        // The turns went through their forwarders: the check pointed Vibe's
        // config at the port each launch named.
        assert.equal(forwarders.length, 5);
        assert.ok(forwarders[2].count() >= 1, 'the check turn reached the fake API through it');
        assert.ok(forwarders[3].count() >= 1, 'the denial turn too');
        const config = fs.readFileSync(path.join(homeDir, 'config.toml'), 'utf8');
        assert.ok(config.includes(`127.0.0.1:${forwarders[4].port}/v1`), config);
      }

      // Both turns: ready, the turn's start with the prompt, its end.
      assert.deepEqual(events, [
        'SessionStart',
        'UserPromptSubmit',
        'Stop',
        'SessionStart',
        'UserPromptSubmit',
        'Stop',
      ]);
      assert.deepEqual(prompts, [CHECK_PROMPT, CHECK_PROMPT]);

      // The files a start writes, and the check's config, in the throwaway
      // home.
      for (const file of [
        vibeHookFilePath(homeDir),
        vibeAgentFilePath(homeDir, agent),
        path.join(homeDir, 'config.toml'),
      ]) {
        assert.ok(fs.existsSync(file), file);
      }
    } finally {
      for (const f of forwarders) f.close();
      server.close();
      // (A real Vibe leaves read-only folders in its home.)
      removeVibeTree(dir);
    }
  });
}

test('checkVibe: a sandbox that cannot be prepared fails the check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vbc-'));
  try {
    const bin = path.join(dir, 'vibe-rs');
    fs.writeFileSync(bin, VIBE_CHECK_BINARY_NAMES.join('\n'));
    const result = await checkVibe({
      tr: en,
      binary: bin,
      version: VIBE_VERSION,
      cwd: dir,
      homeDir: path.join(dir, 'home'),
      hookCommand: 'node hook',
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
    assert.match(result.detail, /`--version` did not name 3\.2\.7: could not prepare the sandbox/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
