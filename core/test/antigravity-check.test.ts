// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-check.ts - the test an Antigravity version must pass before the
// core uses it. The pure parts (the scripted turn, the fake Gemini API's
// answers, the argv, the tools / help judges) and the shared helpers it uses
// (agent-check.ts: the prompt event of judgeCheck, the binary scan), then the
// whole run (checkAntigravity) end to end with a FAKE agy: a
// node program that behaves like Antigravity 1.5.25 on our flags - `--version`;
// `--help`; `-p`: reads our files from its home, starts our command
// tool's server from mcp_config.json (the REAL server program) and offers its
// tool, runs our hook from hooks.json through `sh -c` (the REAL hook program +
// hook server), asks the custom endpoint (the fake Gemini API) with our rules
// and the injected context, obeys each PreToolUse answer - a denial goes back
// to the model with the hook's reason, our tool runs with no prompt -, prints
// the JSON answer, then the Stop hook. Like the real one, it lets a call
// through when no hook answers, and then refuses a command by itself, exit 0.
// Variants that drop either rules file or the context, run no hook, ignore a
// denial, start no server, report another version, lose a flag or rename an
// off switch must fail; a Windows start whose in-cage forwarder lost its port
// is launched again, the fake API then reached through the port the launch
// names. With TWEAKABLE_ANTIGRAVITY_BIN set to a real binary, the same run
// uses it, uncaged here.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK_PROMPT, CHECK_REPLY, judgeCheck, missingBinaryNames } from '../src/agent-check.ts';
import { WIN_FORWARDER_FAILURE } from '../src/claude-code.ts';
import {
  ANTIGRAVITY_CHECK_COMMAND,
  ANTIGRAVITY_CHECK_DENIED_TOOL,
  ANTIGRAVITY_CHECK_KEY,
  ANTIGRAVITY_CHECK_OUTPUT,
  ANTIGRAVITY_HELP_ARGS,
  ANTIGRAVITY_VERSION_ARGS,
  antigravityCheckArgs,
  antigravityCheckSessionMarker,
  antigravityCheckBaseUrl,
  antigravityCheckSteps,
  antigravityLaunchFlags,
  checkAntigravity,
  fakeGeminiAnswer,
  geminiToolNames,
  judgeAntigravityHelp,
  judgeAntigravityTools,
  startFakeGeminiApi,
} from '../src/antigravity-check.ts';
import {
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_DENIED_TOOLS,
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_OFF_ENV,
  ANTIGRAVITY_VERSION,
  antigravityEnv,
  antigravityHookCommand,
  antigravityHookFilePath,
  antigravityLaunchArgs,
  antigravityMcpFilePath,
  antigravityMcpServerEntry,
  antigravityRulesFilePath,
  antigravitySessionRulesFilePath,
  antigravityToolDecision,
  isAntigravityOverrideEnv,
} from '../src/antigravity.ts';
import { startHookServer } from '../src/agent-hooks.ts';
import { translator } from '../src/i18n.ts';
import { forwardTo } from './helpers.ts';

const en = translator('en');

/**
 * `s` as a literal inside a RegExp (a version's dots).
 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const unix = process.platform !== 'win32';
const HOOK_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'claude-hook.ts');
const MCP_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'antigravity-mcp.ts');
const NODE = {
  file: process.execPath,
  prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
  env: {},
};

/**
 * Antigravity 1.5.25's own tools (measured), as a request lists them; our
 * command tool joins them when its server runs.
 */
const AGY_TOOLS = [
  'read_file',
  'run_command',
  'manage_task',
  'update_steps',
  'send_message',
  'schedule',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'write_file',
  'edit_file',
  'search_web',
  'run_workflow',
  'swarm',
  'ask_question',
  'list_resources',
  'read_resource',
];

/**
 * The denial as 1.5.25 hands it back to the model (measured).
 */
const DENIED_BY_HOOK = 'Encountered error in tool execution: tool call denied by pre-tool hook: ';

/**
 * A request as 1.5.25 sends it (measured): the user's prompt, then one
 * functionCall + functionResponse pair per tool result so far.
 */
function request(
  results: [name: string, response: unknown][] = [],
  tools: string[] = [...AGY_TOOLS, ANTIGRAVITY_COMMAND_TOOL],
): string {
  const contents: object[] = [
    { role: 'user', parts: [{ text: `<USER_REQUEST>\n${CHECK_PROMPT}\n</USER_REQUEST>` }] },
  ];
  results.forEach(([name, response], i) => {
    const id = `call-${i}`;
    contents.push({ role: 'model', parts: [{ functionCall: { id, name, args: {} } }] });
    contents.push({ role: 'model', parts: [{ functionResponse: { id, name, response } }] });
  });
  return JSON.stringify({
    contents,
    generationConfig: { maxOutputTokens: 65535 },
    systemInstruction: { role: 'user', parts: [{ text: 'You are Antigravity.' }] },
    tools: [{ functionDeclarations: tools.map((name) => ({ name, description: 'd' })) }],
  });
}

const [BUILTIN, OFF, OURS] = antigravityCheckSteps();
const GOOD_RESULTS: [string, unknown][] = [
  [BUILTIN.tool, { error: DENIED_BY_HOOK + BUILTIN.expect }],
  [OFF.tool, { error: DENIED_BY_HOOK + OFF.expect }],
  [OURS.tool, { output: `${ANTIGRAVITY_CHECK_OUTPUT}\n[exit code 0]` }],
];

test('the scripted turn: its command tool, one tool we turn off, then ours - each with what it must show', () => {
  assert.deepEqual(
    antigravityCheckSteps().map((s) => [s.tool, s.proves]),
    [
      ['run_command', 'denied'],
      ['schedule', 'denied'],
      ['mcp_shell_run', 'ran'],
    ],
  );
  assert.ok(ANTIGRAVITY_DENIED_TOOLS.includes(ANTIGRAVITY_CHECK_DENIED_TOOL));
  // The exact arguments 1.5.25's schemas require (others are refused before
  // any hook runs).
  assert.deepEqual(Object.keys(BUILTIN.args), ['CommandLine', 'toolSummary', 'WaitMsBeforeAsync']);
  assert.deepEqual(Object.keys(OFF.args), ['Prompt']);
  assert.deepEqual(Object.keys(OURS.args), ['command', 'toolSummary']);
  assert.equal(OURS.args.command, ANTIGRAVITY_CHECK_COMMAND);
  // A denial is recognised by our hook's own words, the run by the shell's sum.
  assert.equal(BUILTIN.expect, antigravityToolDecision('run_command').reason);
  assert.match(BUILTIN.expect, /Use the mcp_shell_run tool/);
  assert.equal(OFF.expect, 'schedule is turned off in this app.');
  assert.equal(OURS.expect, 'tweakable-check-42');
  assert.ok(!ANTIGRAVITY_CHECK_COMMAND.includes(ANTIGRAVITY_CHECK_OUTPUT));
});

test('the fake API: one step per tool result so far, then the reply; nothing without the tool on offer', () => {
  assert.deepEqual(geminiToolNames(request()), [...AGY_TOOLS, ANTIGRAVITY_COMMAND_TOOL]);
  assert.deepEqual(geminiToolNames('not json'), []);
  assert.deepEqual(geminiToolNames('{"tools":[{}, {"functionDeclarations":"x"}]}'), []);
  const tool = (body: string) => {
    const a = fakeGeminiAnswer(body);
    return a === 'reply' ? a : a.tool;
  };
  assert.equal(tool(request()), 'run_command');
  assert.equal(tool(request(GOOD_RESULTS.slice(0, 1))), 'schedule');
  assert.equal(tool(request(GOOD_RESULTS.slice(0, 2))), 'mcp_shell_run');
  assert.equal(tool(request(GOOD_RESULTS)), 'reply');
  assert.equal(tool(request(GOOD_RESULTS.slice(0, 2), AGY_TOOLS)), 'reply', 'our tool not offered');
  assert.equal(tool(request([], [])), 'reply', 'a request without tools');
  assert.equal(tool('not json'), 'reply');
  assert.equal(tool('null'), 'reply');
});

test('the fake API over HTTP: a streamed call per request, then the streamed reply; other paths 404', async () => {
  const api = await startFakeGeminiApi();
  const base = `${antigravityCheckBaseUrl(api.port)}/v1beta/models/gemini-3.1-pro-preview`;
  const post = (url: string, body: string) => fetch(url, { method: 'POST', body });
  try {
    assert.equal(antigravityCheckBaseUrl(4321), 'http://127.0.0.1:4321');
    const first = await post(`${base}:streamGenerateContent?alt=sse`, request());
    assert.equal(first.headers.get('content-type'), 'text/event-stream');
    const sse = await first.text();
    assert.match(sse, /^data: \{.*\}\n\n$/);
    const part = (text: string) =>
      (
        JSON.parse(text.replace(/^data: /, '')) as {
          candidates: { content: { parts: object[] } }[];
        }
      ).candidates[0].content.parts[0];
    assert.deepEqual(part(sse), { functionCall: { name: 'run_command', args: BUILTIN.args } });
    const last = await post(`${base}:streamGenerateContent?alt=sse`, request(GOOD_RESULTS));
    assert.deepEqual(part(await last.text()), { text: CHECK_REPLY });
    const plain = await post(`${base}:generateContent`, request(GOOD_RESULTS.slice(0, 1)));
    assert.equal(plain.headers.get('content-type'), 'application/json');
    assert.deepEqual(part(await plain.text()), {
      functionCall: { name: 'schedule', args: OFF.args },
    });
    assert.equal(api.bodies.length, 3);
    assert.equal((await fetch(`${antigravityCheckBaseUrl(api.port)}/v1beta/models`)).status, 404);
    assert.equal((await post(`${base}:countTokens`, '{}')).status, 404);
    assert.equal(api.bodies.length, 3, 'only the generate requests are recorded');
  } finally {
    api.close();
  }
});

test('antigravityCheckArgs: our terminal flags + the custom-endpoint setting, then -p with the prompt + JSON', () => {
  const args = antigravityCheckArgs('/work', '1.5.25');
  const launch = antigravityLaunchArgs({
    appDir: '/work',
    model: '',
    effort: 'low',
    version: '1.5.25',
  });
  assert.deepEqual(args.slice(-4), ['-p', CHECK_PROMPT, '--output-format', 'json']);
  const ours = args.slice(0, -4);
  assert.equal(ours.length, launch.length);
  const at = launch.indexOf('--settings') + 1;
  assert.deepEqual(JSON.parse(ours[at]), { ...JSON.parse(launch[at]), modelProvider: 'gemini' });
  assert.deepEqual(
    ours.filter((_, i) => i !== at),
    launch.filter((_, i) => i !== at),
  );
  assert.deepEqual(ours.slice(-2), ['--effort', 'low']);
  assert.ok(!args.includes('--model'), 'no model: it only takes ids of its own list');
  // The endpoint's env names are ones a real start strips.
  assert.ok(isAntigravityOverrideEnv('GEMINI_API_KEY'));
  assert.ok(isAntigravityOverrideEnv('GOOGLE_GEMINI_BASE_URL'));
  // The second rules file's marker never holds the first one's.
  assert.equal(antigravityCheckSessionMarker('INSTR-MARK'), 'TWEAKABLE-CHECK-SESSION-KRAM-RTSNI');
  assert.ok(!antigravityCheckSessionMarker('INSTR-MARK').includes('INSTR-MARK'));
  assert.deepEqual(ANTIGRAVITY_VERSION_ARGS, ['--version']);
  assert.deepEqual(ANTIGRAVITY_HELP_ARGS, ['--help']);
});

/**
 * `--help` of 1.5.25, as measured (its flag lines; the texts shortened).
 */
const HELP_1_5_25 = `Usage of antigravity:
  --add-dir                       Add a directory to the workspace (repeatable) (default [])
  --agent                         Agent for the current CLI session
  -c                              Short alias for --continue
  --continue                      Continue the most recent conversation
  --conversation                  Resume a previous conversation by ID
  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting
  --effort                        Reasoning effort for the current CLI session (low|medium|high)
  -i                              Short alias for --prompt-interactive
  --mode                          Set the agent execution mode (accept-edits, auto, plan)
  --model                         Model for the current CLI session
  --output-format                 Output format for print mode (text, json, stream-json)
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively and print the response
  -r                              Short alias for --conversation
  --resume                        Alias for --conversation
  --settings                      Settings for this session only, never saved

Available subcommands:
  models          List available models
`;

test('judgeAntigravityHelp: every flag a start can pass has its own line', () => {
  assert.deepEqual(antigravityLaunchFlags('1.5.25'), [
    '--mode',
    '--settings',
    '--model',
    '--effort',
    '--conversation',
    '--continue',
  ]);
  assert.equal(judgeAntigravityHelp(HELP_1_5_25, en, '1.5.25'), null);
  const without = (flag: string) =>
    HELP_1_5_25.split('\n')
      .filter((l) => !l.startsWith(`  ${flag} `))
      .join('\n');
  // Its mentions in other lines ("Short alias for --continue") do not count.
  assert.equal(
    judgeAntigravityHelp(without('--continue'), en, '1.5.25'),
    'flags unknown to this version: --continue',
  );
  assert.equal(
    judgeAntigravityHelp(without('--model').replace('  --mode ', '  --modes'), en, '1.5.25'),
    'flags unknown to this version: --mode, --model',
  );
  assert.equal(
    judgeAntigravityHelp('error: something else', en, '1.5.25'),
    '`--help` listed no flag',
  );
  assert.equal(judgeAntigravityHelp('', en, '1.5.25'), '`--help` listed no flag');
});

test('judgeAntigravityHelp: from 1.6.7 its --help must list --no-server too', () => {
  assert.deepEqual(antigravityLaunchFlags('1.6.7'), [
    '--mode',
    '--no-server',
    '--settings',
    '--model',
    '--effort',
    '--conversation',
    '--continue',
  ]);
  const help167 = HELP_1_5_25.replace(
    '  --mode ',
    '  --no-server                     Run with an embedded language server\n  --mode ',
  );
  assert.equal(judgeAntigravityHelp(help167, en, '1.6.7'), null);
  assert.equal(
    judgeAntigravityHelp(HELP_1_5_25, en, '1.6.7'),
    'flags unknown to this version: --no-server',
  );
  assert.deepEqual(antigravityCheckArgs('/work', '1.6.7').slice(0, 3), [
    '--mode',
    'accept-edits',
    '--no-server',
  ]);
});

test('judgeAntigravityTools: our tool offered, both denials with OUR reason, the command really run', () => {
  const turn = (results: [string, unknown][], tools?: string[]) =>
    results.map((_, i) => request(results.slice(0, i), tools)).concat(request(results, tools));
  assert.equal(judgeAntigravityTools(turn(GOOD_RESULTS), en), null);
  assert.match(
    judgeAntigravityTools(turn(GOOD_RESULTS, AGY_TOOLS), en) ?? '',
    /our command tool \(mcp_shell_run\) was not offered to the model/,
  );
  assert.match(judgeAntigravityTools([], en) ?? '', /was not offered/);
  assert.equal(
    judgeAntigravityTools([request()], en),
    'the run_command call never came back to the model',
  );
  assert.equal(
    judgeAntigravityTools(turn(GOOD_RESULTS.slice(0, 2)), en),
    'the mcp_shell_run call never came back to the model',
  );
  const swap = (at: number, response: unknown) =>
    turn(GOOD_RESULTS.map(([name, r], i) => [name, i === at ? response : r]));
  // The built-in tool let through: its own output, or its own refusal.
  assert.equal(
    judgeAntigravityTools(swap(0, { output: 'tweakable-check-42' }), en),
    'run_command was not denied by our hook: tweakable-check-42',
  );
  assert.match(
    judgeAntigravityTools(swap(0, { error: 'the "command" permission was denied' }), en) ?? '',
    /^run_command was not denied by our hook: the "command" permission was denied$/,
  );
  // A denial by someone else's words is not ours.
  assert.match(
    judgeAntigravityTools(swap(1, { error: `${DENIED_BY_HOOK}no` }), en) ?? '',
    /^schedule was not denied by our hook: Encountered error/,
  );
  assert.equal(
    judgeAntigravityTools(swap(1, null), en),
    'schedule was not denied by our hook: (nothing)',
  );
  // Our tool answered, but the command did not run (the call's own text is
  // not its output).
  assert.equal(
    judgeAntigravityTools(swap(2, { output: `${ANTIGRAVITY_CHECK_COMMAND}\n[exit code 127]` }), en),
    'our command tool did not run the command: echo tweakable-check-$((6*7)) [exit code 127]',
  );
  assert.match(
    judgeAntigravityTools(swap(2, { error: 'x'.repeat(500) }), en) ?? '',
    /^our command tool did not run the command: x{200}$/,
  );
});

test('judgeCheck: the prompt event can be another one (Antigravity: PreInvocation)', () => {
  const good = {
    code: 0,
    output: `{"status":"SUCCESS","response":"${CHECK_REPLY}\\n"}`,
    bodies: [request().replace('Antigravity.', 'Antigravity. INSTR CTX')],
    events: ['PreInvocation', 'Stop'],
    prompts: [CHECK_PROMPT],
    instructionsMarker: 'INSTR',
    instructionsVia: 'the rules file',
    contextMarker: 'CTX',
    contextVia: 'PreInvocation',
    promptEvent: 'PreInvocation',
  };
  assert.equal(judgeCheck(good, en).ok, true);
  assert.match(
    judgeCheck({ ...good, events: ['UserPromptSubmit', 'Stop'] }, en).detail,
    /the PreInvocation hook never fired/,
  );
  assert.match(
    judgeCheck({ ...good, events: ['PreInvocation'] }, en).detail,
    /the Stop hook never fired/,
  );
  assert.match(
    judgeCheck({ ...good, promptEvent: undefined }, en).detail,
    /the UserPromptSubmit hook never fired/,
  );
  assert.match(
    judgeCheck({ ...good, instructionsMarker: 'OTHER' }, en).detail,
    /our instructions \(the rules file\) were not sent/,
  );
});

test('missingBinaryNames: each name found across read chunks, the missing ones named in order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-check-'));
  try {
    const names = Object.keys(ANTIGRAVITY_OFF_ENV);
    assert.deepEqual(names, ['AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE']);
    const file = path.join(dir, 'bin');
    // The last name straddles the 4 MB read boundary.
    const last = names[names.length - 1];
    const pad = Buffer.alloc(4 * 1024 * 1024 - Math.floor(last.length / 2), 0x20);
    fs.writeFileSync(file, Buffer.concat([Buffer.from(`${names[0]}\0`), pad, Buffer.from(last)]));
    assert.deepEqual(await missingBinaryNames(file, names), []);
    fs.writeFileSync(file, `x${names[1]}x AGY_CLI_DISABLE_AUTO_UPDAT`);
    assert.deepEqual(await missingBinaryNames(file, names), ['AGY_CLI_DISABLE_AUTO_UPDATE']);
    fs.writeFileSync(file, '');
    assert.deepEqual(await missingBinaryNames(file, names), names);
    assert.deepEqual(await missingBinaryNames(file, []), []);
    await assert.rejects(missingBinaryNames(path.join(dir, 'none'), names), /ENOENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in for Antigravity 1.5.25 on our flags (see the header). The
 * off-switch names it "knows" are in its text (the check scans the file).
 */
function fakeAgy(knownSwitches: string[]): string {
  return `
// Off switches known: ${knownSwitches.join(' ')}
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const argv = process.argv.slice(2);
// Its flags: 1 = takes a value.
const FLAGS = { '--mode': 1, '--settings': 1, '--model': 1, '--effort': 1, '--conversation': 1, '--continue': 0, '--print': 1, '-p': 1, '--output-format': 1 };
const SETTINGS = ['agentMode', 'trustedWorkspaces', 'useG1Credits', 'enableTerminalSandbox', 'permissions', 'showFeedbackSurvey', 'modelProvider'];
const die = (code, text) => { process.stderr.write(text + '\\n'); process.exit(code); };
if (argv.includes('--version')) {
  console.log(process.env.DBG_VERSION || '${ANTIGRAVITY_VERSION}');
  process.exit(0);
}
if (argv.includes('--help')) {
  const lines = Object.keys(FLAGS).filter((f) => f !== process.env.DBG_DROP_FLAG).map((f) => '  ' + f.padEnd(32) + 'What ' + f + ' does; see also --continue');
  die(0, 'Usage of antigravity:\\n' + lines.join('\\n') + '\\n\\nAvailable subcommands:\\n  models          List available models');
}
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const f = argv[i];
  if (!(f in FLAGS)) die(2, 'flag provided but not defined: ' + f);
  opt[f] = FLAGS[f] ? argv[++i] : true;
}
const settings = JSON.parse(opt['--settings'] || '{}');
for (const key of Object.keys(settings)) if (!SETTINGS.includes(key)) die(1, 'Error: --settings: unknown setting "' + key + '"');
if (opt['--mode'] !== 'accept-edits') die(1, 'auto mode needs the terminal sandbox');
if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(opt['--effort'])) die(1, 'invalid model selection');
if (!settings.trustedWorkspaces.includes(process.cwd())) die(1, 'Do you trust the contents of this project?');
const key = process.env.GEMINI_API_KEY;
const base = process.env.GOOGLE_GEMINI_BASE_URL;
if (settings.modelProvider !== 'gemini' || !key || !base) die(1, 'Please sign in');
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') die(1, 'self-update is on');
const prompt = opt['-p'];
const config = path.join(process.env.HOME, '.gemini', 'config');
const read = (name) => fs.readFileSync(path.join(config, name), 'utf8');
const hooks = process.env.DBG_NO_HOOKS ? {} : JSON.parse(read('hooks.json'))[${JSON.stringify(ANTIGRAVITY_HOOK_NAME)}];
// A hook's answer; null when none ran (no hook for the event, or it failed).
const runHook = (event, extra) => {
  const entries = hooks[event] || [];
  const handler = event === 'PreToolUse' ? (entries[0] || { hooks: [] }).hooks[0] : entries[0];
  if (!handler) return null;
  const r = spawnSync('/bin/sh', ['-c', handler.command], { input: JSON.stringify({ hookEventName: event, conversationId: 'c1', ...extra }) });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};
// Our command tool's server, over newline JSON-RPC.
let server = null;
let buffer = '';
const waiting = new Map();
let nextId = 1;
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
});
const startServers = async () => {
  if (process.env.DBG_NO_MCP) return [];
  const [name, entry] = Object.entries(JSON.parse(read('mcp_config.json')).mcpServers)[0];
  server = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  server.stdout.on('data', (b) => {
    buffer += b.toString();
    let at;
    while ((at = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      const done = waiting.get(message.id);
      if (done) { waiting.delete(message.id); done(message); }
    }
  });
  const probe = await rpc('server/discover', {});
  if (!probe.error) die(1, 'server/discover answered');
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1' } });
  const listed = await rpc('tools/list', {});
  return listed.result.tools.filter((t) => entry.tools[t.name] && entry.tools[t.name].eager).map((t) => 'mcp_' + name + '_' + t.name);
};
const finish = (out, code) => {
  console.log(JSON.stringify(out));
  if (server) server.kill();
  process.exit(code);
};
(async () => {
  const mcpTools = await startServers();
  const rules = (process.env.DBG_DROP_RULES ? '' : read('AGENTS.md')) + (process.env.DBG_DROP_SESSION_RULES ? '' : read('GEMINI.md'));
  const contents = [{ role: 'user', parts: [{ text: '<USER_REQUEST>\\n' + prompt + '\\n</USER_REQUEST>' }] }];
  const tools = [{ functionDeclarations: [...${JSON.stringify(AGY_TOOLS)}, ...mcpTools].map((name) => ({ name, description: name })) }];
  const ask = async () => {
    const res = await fetch(base + '/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: 65535 }, systemInstruction: { role: 'user', parts: [{ text: 'You are Antigravity.\\n' + rules }] }, tools }),
    });
    return JSON.parse((await res.text()).replace(/^data: /, '')).candidates[0].content.parts[0];
  };
  for (let n = 0; ; n++) {
    // Before EVERY model call; only the turn's first carries the prompt.
    const pre = runHook('PreInvocation', n === 0 ? { invocationNum: 0, lastUserInput: prompt } : { invocationNum: n });
    const injected = pre && pre.injectSteps && pre.injectSteps[0].systemMessage.systemMessage;
    if (injected && !process.env.DBG_DROP_CONTEXT) contents.push({ role: 'user', parts: [{ text: '<SYSTEM_MESSAGE>\\nThe following system message was injected by a PreInvocation hook:\\n' + injected + '\\n</SYSTEM_MESSAGE>' }] });
    const part = await ask();
    if (part.text !== undefined) {
      runHook('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
      finish({ conversation_id: 'c1', status: 'SUCCESS', response: part.text + '\\n', num_turns: 1 }, 0);
    }
    const call = { id: 'call-' + n, ...part.functionCall };
    contents.push({ role: 'model', parts: [{ functionCall: call }] });
    const hooked = runHook('PreToolUse', { toolCall: call });
    // No hook ran: the call goes through. A hook that answers no decision
    // denies it.
    let decision = hooked === null ? 'allow' : hooked.decision || 'deny';
    if (process.env.DBG_IGNORE_DENY === call.name) decision = 'allow';
    let response;
    if (decision === 'deny') {
      response = { error: ${JSON.stringify(DENIED_BY_HOOK)} + ((hooked && hooked.reason) || '') };
    } else if (call.name === 'run_command' || (call.name.startsWith('mcp_') && decision !== 'auto_approve')) {
      // Headless: nobody to ask for the permission - no output, exit 0.
      process.stderr.write('jetski: no output produced - a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\\n');
      finish({ conversation_id: 'c1', status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] }, 0);
    } else if (call.name.startsWith('mcp_')) {
      // Its own summary argument is not the tool's.
      const { toolSummary, ...args } = call.args;
      const done = await rpc('tools/call', { name: call.name.split('_').slice(2).join('_'), arguments: args });
      response = { output: done.result.content.map((c) => c.text).join('') };
    } else {
      response = { output: 'ok' };
    }
    contents.push({ role: 'model', parts: [{ functionResponse: { id: call.id, name: call.name, response } }] });
  }
})();
`;
}

const realBinary = process.env.TWEAKABLE_ANTIGRAVITY_BIN ?? '';
/**
 * The failure variants: the env the fake agy reads (or the switch it does not
 * know), the detail expected.
 */
const BREAKS = {
  'drop-rules': [{ DBG_DROP_RULES: '1' }, /our instructions \(the rules file\) were not sent/],
  'drop-session-rules': [
    { DBG_DROP_SESSION_RULES: '1' },
    /this start's rules \(the second rules file\) were not sent/,
  ],
  'drop-context': [
    { DBG_DROP_CONTEXT: '1' },
    /the PreInvocation hook's additional context was not sent/,
  ],
  'no-hook-run': [
    { DBG_NO_HOOKS: '1' },
    /no answer from the test API: .*"command" permission that headless mode cannot prompt for/,
  ],
  'denial-ignored': [{ DBG_IGNORE_DENY: 'schedule' }, /schedule was not denied by our hook: ok/],
  'builtin-let-through': [
    { DBG_IGNORE_DENY: 'run_command' },
    /no answer from the test API: .*"command" permission/,
  ],
  'no-command-tool': [
    { DBG_NO_MCP: '1' },
    /our command tool \(mcp_shell_run\) was not offered to the model/,
  ],
  'other-version': [
    { DBG_VERSION: '0.0.1' },
    new RegExp(`\`--version\` did not name ${escapeRe(ANTIGRAVITY_VERSION)}: 0\\.0\\.1`),
  ],
  'flag-dropped': [
    { DBG_DROP_FLAG: '--conversation' },
    /flags unknown to this version: --conversation/,
  ],
  'switch-renamed': [{}, /off switches unknown to this version: AGY_CLI_FORCE_FILE_TOKEN_STORAGE/],
} as const;
for (const variant of ['pass', ...Object.keys(BREAKS), 'forwarder', 'real'] as const) {
  const skip = !unix || (variant === 'real' && !realBinary);
  test(`checkAntigravity end to end: ${variant}`, { skip }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agc-'));
    const server = await startHookServer(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agc-hooks-')));
    const forwarders: { port: number; count: () => number; close: () => void }[] = [];
    try {
      const known = Object.keys(ANTIGRAVITY_OFF_ENV).filter(
        (n) => !(variant === 'switch-renamed' && n === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'),
      );
      const fake = path.join(dir, 'fake-agy.cjs');
      fs.writeFileSync(fake, fakeAgy(known));
      const events: string[] = [];
      const prompts: string[] = [];
      const reg = server.register((e, p) => {
        events.push(e);
        if (p !== undefined) prompts.push(p);
        return e === 'PreInvocation' ? 'CTX-MARK' : undefined;
      });
      const homeDir = path.join(dir, 'home');
      // (a real path: the fake compares it with its cwd)
      const work = path.join(fs.realpathSync(dir), 'work');
      const scratch = path.join(dir, 'scratch');
      fs.mkdirSync(work);
      fs.mkdirSync(scratch);
      const launches: { args: string[]; env: Record<string, string> }[] = [];
      const breaks = variant in BREAKS ? BREAKS[variant as keyof typeof BREAKS] : null;
      const result = await checkAntigravity({
        tr: en,
        binary: variant === 'real' ? realBinary : fake,
        version: ANTIGRAVITY_VERSION,
        cwd: work,
        homeDir,
        hookCommand: antigravityHookCommand(NODE, HOOK_PROGRAM, 'linux'),
        mcpEntry: antigravityMcpServerEntry(
          NODE,
          MCP_PROGRAM,
          { appDir: work, commandHome: scratch },
          'linux',
        ),
        instructions: 'Follow the rules. INSTR-MARK',
        instructionsMarker: 'INSTR-MARK',
        contextMarker: 'CTX-MARK',
        env: {
          ...antigravityEnv({ PATH: process.env.PATH ?? '' }, homeDir, 'linux'),
          ...reg.env,
          TMPDIR: dir,
          ...(breaks ? breaks[0] : {}),
        },
        events: () => events,
        prompts: () => prompts,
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
        if (variant === 'switch-renamed') assert.equal(launches.length, 0, 'nothing run');
        return;
      }
      assert.deepEqual(result, {
        ok: true,
        detail:
          'started in the sandbox; flags, instructions, hooks, our command tool and off ' +
          'switches all work',
      });
      // (forwarder: the lost start, then the same --version again.)
      const runs = (variant === 'forwarder' ? launches.slice(1) : launches).map((l) => l.args);
      if (variant === 'forwarder') assert.deepEqual(launches[0].args, ANTIGRAVITY_VERSION_ARGS);
      assert.deepEqual(runs, [
        ANTIGRAVITY_VERSION_ARGS,
        antigravityCheckArgs(work, ANTIGRAVITY_VERSION),
        ANTIGRAVITY_HELP_ARGS,
      ]);
      // Every launch gets the dummy key and the fake API's address.
      for (const { env } of launches) {
        assert.equal(env.GEMINI_API_KEY, ANTIGRAVITY_CHECK_KEY);
        assert.match(env.GOOGLE_GEMINI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.equal(env.HOME, homeDir);
      }
      if (variant === 'forwarder') {
        // The turn's requests went through its forwarder: the check pointed
        // Antigravity at the port the launch named.
        assert.equal(forwarders.length, 3);
        assert.ok(forwarders[1].count() >= 1, 'the turn reached the fake API through it');
      }
      // Only the turn's first PreInvocation reaches the core, then Stop.
      assert.deepEqual(events, ['PreInvocation', 'Stop']);
      assert.deepEqual(prompts, [CHECK_PROMPT]);
      // The files a start writes, in the throwaway home.
      for (const file of [
        antigravityHookFilePath(homeDir),
        antigravityMcpFilePath(homeDir),
        antigravityRulesFilePath(homeDir),
        antigravitySessionRulesFilePath(homeDir),
      ]) {
        assert.ok(fs.existsSync(file), file);
      }
    } finally {
      for (const f of forwarders) f.close();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('checkAntigravity: a sandbox that cannot be prepared fails the check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agc-'));
  try {
    const bin = path.join(dir, 'antigravity');
    fs.writeFileSync(bin, Object.keys(ANTIGRAVITY_OFF_ENV).join('\n'));
    const result = await checkAntigravity({
      tr: en,
      binary: bin,
      version: ANTIGRAVITY_VERSION,
      cwd: dir,
      homeDir: path.join(dir, 'home'),
      hookCommand: 'node hook',
      mcpEntry: { command: 'node', args: [] },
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
    assert.match(
      result.detail,
      new RegExp(
        `\`--version\` did not name ${escapeRe(ANTIGRAVITY_VERSION)}: could not prepare the sandbox`,
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
