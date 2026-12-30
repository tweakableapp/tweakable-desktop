// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-code-check.ts - the test a Claude Code version must pass before the
// core uses it.
// The shared verdict (agent-check.ts judgeCheck) case by case, then the whole
// run (checkClaudeCode) end to end with a FAKE claude: a node program that
// behaves like Claude Code's `-p` mode on our flags - it runs the hook command
// from --settings (the REAL hook program + hook server), sends the prompt with
// the appended instructions and the hook's context to ANTHROPIC_BASE_URL (the
// fake Messages API), prints the answer, then runs the Stop hook; `--bg` is
// refused while CLAUDE_CODE_DISABLE_AGENT_VIEW=1. Variants that drop the
// instructions, offer a tool we turned off (in the tool list or the deferred
// list) or run `--bg` must fail.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHECK_PROMPT, CHECK_REPLY, judgeCheck } from '../src/agent-check.ts';
import {
  checkClaudeCode,
  judgeAgentViewProbe,
  judgeOffTools,
  offeredOffTools,
} from '../src/claude-code-check.ts';
import {
  CLAUDE_AGENT_VIEW_PROBE,
  claudeHookSettings,
  WIN_FORWARDER_FAILURE,
} from '../src/claude-code.ts';
import { hookCommand, startHookServer } from '../src/agent-hooks.ts';
import { translator } from '../src/i18n.ts';

const en = translator('en');

const unix = process.platform !== 'win32';
const HOOK_PROGRAM = path.join(import.meta.dirname, '..', 'src', 'claude-hook.ts');

test('judgeCheck: passes only with a clean exit, the answer, our instructions, the context, both hooks and the prompt', () => {
  const good = {
    code: 0,
    output: `${CHECK_REPLY}\n`,
    bodies: [`{"system":"... INSTR ...","messages":["${CHECK_PROMPT}","... CTX ..."]}`],
    events: ['UserPromptSubmit', 'Stop'],
    prompts: [CHECK_PROMPT],
    instructionsMarker: 'INSTR',
    instructionsVia: '--append-system-prompt-file',
    contextMarker: 'CTX',
  };
  assert.equal(judgeCheck(good, en).ok, true);
  const fail = (patch: Partial<typeof good>, why: RegExp) => {
    const r = judgeCheck({ ...good, ...patch }, en);
    assert.equal(r.ok, false);
    assert.match(r.detail, why);
  };
  fail(
    { code: 1, output: 'error: unknown option --permission-mode' },
    /exited with code 1: error: unknown option/,
  );
  fail({ output: 'something else' }, /no answer/);
  fail({ bodies: [] }, /never reached/);
  fail({ bodies: [`${CHECK_PROMPT} CTX`] }, /instructions \(--append-system-prompt-file\)/);
  fail({ bodies: [`${CHECK_PROMPT} INSTR`] }, /additional context/);
  fail({ events: ['UserPromptSubmit'] }, /Stop hook/);
  fail({ events: [] }, /UserPromptSubmit hook/);
  fail({ prompts: [] }, /did not carry the user's prompt/);
  fail({ prompts: ['something else'] }, /did not carry the user's prompt/);
});

test('offeredOffTools: tool list entries + whole deferred-list lines, never a name inside a sentence', () => {
  const body = (o: object) => JSON.stringify(o);
  // As 2.1.311 sends them: the tools array, then the deferred tools one per
  // line in a message.
  const offered = body({
    tools: [{ name: 'Read' }, { name: 'Workflow' }, { name: 'ScheduleWakeup' }],
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Use ToolSearch ... to load tool schemas before calling them:\nCronCreate\nCronDelete\nCronList\nEnterWorktree\nExitWorktree\nMonitor\n',
          },
        ],
      },
    ],
  });
  assert.deepEqual(offeredOffTools([offered]), [
    'CronCreate',
    'CronDelete',
    'CronList',
    'EnterWorktree',
    'ExitWorktree',
    'Workflow',
  ]);
  // Switched off: gone from both lists; prose mentioning them is no offer.
  const off = body({
    tools: [{ name: 'Read' }, { name: 'ScheduleWakeup', description: 'not the CronCreate mode' }],
    system: 'All tools except Agent, Artifact, ArtifactComments',
    messages: [{ role: 'user', content: 'before calling them:\nMonitor\nNotebookEdit\n' }],
  });
  assert.deepEqual(offeredOffTools([off, 'not json']), []);
  assert.deepEqual(judgeOffTools([off], en), {
    ok: true,
    detail: 'no tool we turned off is offered',
  });
  const r = judgeOffTools([body({ tools: [{ name: 'Artifact' }, { name: 'CronList' }] })], en);
  assert.equal(r.ok, false);
  assert.match(r.detail, /Artifact, CronList/);
  assert.match(r.detail, /CLAUDE_CODE_DISABLE_ARTIFACT, CLAUDE_CODE_DISABLE_CRON no longer works/);
});

test('judgeAgentViewProbe: passes only on a non-zero exit naming our switch', () => {
  const refused = "'--bg' is disabled by CLAUDE_CODE_DISABLE_AGENT_VIEW.\n";
  assert.equal(judgeAgentViewProbe({ code: 1, output: refused }, en).ok, true);
  for (const run of [
    { code: 0, output: 'Started in the background: x' },
    { code: 0, output: refused },
    { code: 1, output: 'Workspace not trusted' },
    { code: null, output: 'something\n(timed out)' },
  ]) {
    const r = judgeAgentViewProbe(run, en);
    assert.equal(r.ok, false, run.output);
    assert.match(r.detail, /background sessions are not refused by CLAUDE_CODE_DISABLE_AGENT_VIEW/);
  }
});

/**
 * A stand-in for Claude Code's `-p` mode on our flags (see the header).
 */
const FAKE_CLAUDE = `
const fs = require('fs'), { execSync } = require('child_process');
const argv = process.argv.slice(2);
if (argv.includes('--bg')) {
  if (process.env.CLAUDE_CODE_DISABLE_AGENT_VIEW === '1') {
    process.stderr.write("'--bg' is disabled by CLAUDE_CODE_DISABLE_AGENT_VIEW.\\n");
    process.exit(1);
  }
  console.log('Started in the background');
  process.exit(0);
}
const val = (flag) => argv[argv.indexOf(flag) + 1];
const settings = JSON.parse(fs.readFileSync(val('--settings'), 'utf8'));
const hookCmd = settings.hooks.UserPromptSubmit[0].hooks[0].command;
const runHook = (event, extra) => execSync(hookCmd, { input: JSON.stringify({ hook_event_name: event, ...extra }), shell: '/bin/sh' }).toString();
const prompt = val('-p');
let context = '';
const out = runHook('UserPromptSubmit', { prompt }).trim();
if (out) context = JSON.parse(out).hookSpecificOutput.additionalContext;
const system = process.env.DBG_DROP_INSTRUCTIONS ? '' : fs.readFileSync(val('--append-system-prompt-file'), 'utf8');
fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  body: JSON.stringify({
    system: system + ' A CronCreate-based loop is mentioned in prose only.',
    tools: [{ name: 'Read' }, ...(process.env.DBG_OFFER_WORKFLOW ? [{ name: 'Workflow' }] : [])],
    messages: [
      { role: 'user', content: prompt },
      { role: 'system', content: context },
      { role: 'user', content: 'before calling them:\\nMonitor\\n' + (process.env.DBG_OFFER_CRON ? 'CronCreate\\n' : '') },
    ],
  }),
}).then((r) => r.json()).then((j) => {
  console.log(j.content[0].text);
  runHook('Stop');
});
`;

const VARIANTS = {
  pass: { env: {}, fails: null },
  'drop-instructions': { env: { DBG_DROP_INSTRUCTIONS: '1' }, fails: /instructions/ },
  'offers-workflow': {
    env: { DBG_OFFER_WORKFLOW: '1' },
    fails: /offers a tool we turned off: Workflow \(CLAUDE_CODE_DISABLE_WORKFLOWS/,
  },
  'offers-deferred-cron': {
    env: { DBG_OFFER_CRON: '1' },
    fails: /offers a tool we turned off: CronCreate \(CLAUDE_CODE_DISABLE_CRON/,
  },
  'background-not-refused': {
    env: { CLAUDE_CODE_DISABLE_AGENT_VIEW: '' },
    fails: /background sessions are not refused/,
  },
} as const;

for (const [variant, { env: variantEnv, fails }] of Object.entries(VARIANTS)) {
  test(`checkClaudeCode end to end with a fake claude: ${variant}`, { skip: !unix }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-ccc-'));
    const server = await startHookServer(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-ccc-hooks-')));
    try {
      const fake = path.join(dir, 'fake-claude.cjs');
      fs.writeFileSync(fake, FAKE_CLAUDE);
      const settingsFile = path.join(dir, 'settings.json');
      const node = {
        file: process.execPath,
        prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
        env: {},
      };
      fs.writeFileSync(
        settingsFile,
        JSON.stringify(claudeHookSettings(hookCommand(node, HOOK_PROGRAM))),
      );
      const appendFile = path.join(dir, 'instructions.md');
      fs.writeFileSync(appendFile, 'INSTR-MARK\n');
      const events: string[] = [];
      const prompts: string[] = [];
      const reg = server.register((e, p) => {
        events.push(e);
        if (p !== undefined) prompts.push(p);
        return e === 'UserPromptSubmit' ? 'CTX-MARK' : undefined;
      });
      const launches: string[][] = [];
      const result = await checkClaudeCode({
        tr: en,
        binary: fake,
        cwd: dir,
        settingsFile,
        appendFile,
        appendMarker: 'INSTR-MARK',
        contextMarker: 'CTX-MARK',
        env: {
          PATH: process.env.PATH ?? '',
          ...reg.env,
          CLAUDE_CODE_DISABLE_AGENT_VIEW: '1',
          ...variantEnv,
        },
        events: () => events,
        prompts: () => prompts,
        launch: (file, args, env) => {
          launches.push(args);
          return { file: process.execPath, args: [file, ...args], env };
        },
        timeoutMs: 30_000,
      });
      // Our real launch flags, in -p mode with the check prompt.
      const launchedWith = launches[0];
      for (const flag of [
        '--settings',
        '--setting-sources',
        '--append-system-prompt-file',
        '--permission-mode',
      ]) {
        assert.ok(launchedWith.includes(flag), flag);
      }
      assert.deepEqual(launchedWith.slice(-2), ['-p', CHECK_PROMPT]);
      if (fails === null) {
        assert.deepEqual(result, {
          ok: true,
          detail: 'started in the sandbox; flags, instructions, hooks and off switches all work',
        });
        assert.deepEqual(events, ['UserPromptSubmit', 'Stop']);
        assert.deepEqual(prompts, [CHECK_PROMPT]);
      } else {
        assert.equal(result.ok, false);
        assert.match(result.detail, fails);
      }
      // The agent view probe runs (same flags + `--bg`) only once the main run
      // passed.
      if (fails === null || variant === 'background-not-refused') {
        assert.equal(launches.length, 2);
        assert.deepEqual(launches[1], [...launchedWith.slice(0, -2), ...CLAUDE_AGENT_VIEW_PROBE]);
      } else {
        assert.equal(launches.length, 1);
      }
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('checkClaudeCode retries only a lost forwarder port (Windows exit 8), cleans up every launch', async () => {
  const base = {
    tr: en,
    binary: 'unused',
    cwd: os.tmpdir(),
    settingsFile: 'unused',
    appendFile: 'unused',
    appendMarker: 'I',
    contextMarker: 'C',
    env: { PATH: process.env.PATH ?? '' },
    events: () => [],
    prompts: () => [],
    timeoutMs: 30_000,
  };
  // A program that exits 8, with or without the helper's forwarder line.
  const exit8 = (line: string) => ({
    file: process.execPath,
    args: ['-e', `process.stderr.write(${JSON.stringify(line)}); process.exit(8)`],
    env: { PATH: process.env.PATH ?? '' },
  });
  let launches = 0;
  let cleanups = 0;
  const lost = await checkClaudeCode({
    ...base,
    launch: () => {
      launches++;
      return {
        ...exit8(`${WIN_FORWARDER_FAILURE} error listen 127.0.0.1:5 failed (10048)\n`),
        cleanup: () => cleanups++,
      };
    },
  });
  assert.deepEqual([launches, cleanups], [3, 3], 'three attempts, each cleaned up');
  assert.equal(lost.ok, false);
  assert.match(lost.detail, /exited with code 8/);
  // Any other exit 8 is the version's own result: no retry.
  launches = 0;
  const other = await checkClaudeCode({
    ...base,
    launch: async () => {
      launches++;
      return exit8('something else\n');
    },
  });
  assert.equal(launches, 1);
  assert.equal(other.ok, false);
  // A sandbox that cannot be prepared is reported as such.
  const broken = await checkClaudeCode({
    ...base,
    launch: () => {
      throw new Error('no helper');
    },
  });
  assert.deepEqual(broken, {
    ok: false,
    detail: 'could not prepare the sandbox: Error: no helper',
  });
});
