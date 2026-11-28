// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-request-probe.mjs - how reliably, and at what cost, an agent makes ONE
// request to an app.
//
// Each run: a fresh copy of the app (its git-tracked + new files, as on disk;
// node_modules linked, not copied), the agent started on it the way the core
// starts it (the same instructions, built by the BUILT core: dist/assistant.js
// buildClaudeCodePrompt / buildCodexPrompt - the default apply mode and
// technical level, the app's AGENTS.md - and, for Codex, the core's own launch
// overrides: dist/codex.js codexLaunchArgs), the request sent once,
// non-interactively. Then: what it cost (tokens, the agent's own cost figure,
// turns, time), which files it changed (a patch per run), and an optional check
// command run in the copy (exit 0 = success). Written to --out (default: a new
// folder in the system temp), with a summary at the end.
//
// Agents: `claude-code` (the `claude` on PATH - its login, so a subscription
// when signed in with one). It runs with project settings only (no user hooks /
// CLAUDE.md), no MCP servers, no skills and no saved session, so the
// developer's own Claude Code setup does not leak into the measure. Not in the
// cage, and the core's PINNED version is not used: the summary names the
// version that ran. `codex` (OpenAI's Codex CLI, `codex exec`): the binary from
// --codex-bin (default: `codex` on PATH) with its sign-in in CODEX_HOME (a
// ChatGPT plan, or an API key). Install the core's pinned version for a
// faithful measure (`npm install --prefix <dir> @openai/codex@<CODEX_VERSION in
// src/codex.ts>`, then `codex login --device-auth` with that CODEX_HOME). It
// reads the app's AGENTS.md itself, as in the core. It reports tokens, not a
// cost. `assistant` (Tweakable's OWN chat assistant, as the panel runs it -
// dist/assistant.js startChat, its own prompt and tools, no `run` tool):
// tools/chat-turn-runner.mjs in the core's Electron, headless, against the REAL
// provider --provider (default google) and --model (default: the core's default
// for that provider), with the API key from TWEAKABLE_PROBE_AI_KEY (never
// written anywhere but a throwaway key store, removed after the run). It
// reports tokens (read from the provider's responses), not a cost.
//
// Usage (from core/, after `npm run build`):
//   node tools/app-request-probe.mjs --app <app folder> --runs 3 \
//     --request 'In the room "The stone guardian", remove the stone statue that blocks the door.' \
//     --check 'npm run check && ROOM_DONE=stone-guardian npm run test:room-done && npm test'
// Options: --agent claude-code (default) | codex | assistant
//   | --model <name> (default: the agent's own)
//   | --out <dir> | --max-budget-usd <n> (Claude Code: per run)
//   | --codex-bin <path> | --provider <id>
//   | --forbid <path,path> (a run that changes a file under one of them fails,
//     e.g. tests/rooms/)
//   | --then <request> (a SECOND message in the same conversation, once the
//     first is done - a follow-up such as "make it slower", or "undo just this
//     one change": the first change stays in the copy, as if applied;
//     change-1.patch = the first change, change.patch = both; costs and tokens
//     are the two summed. Claude Code resumes its session (`--resume`), Codex
//     its thread (`codex exec resume`), our assistant gets the first request
//     and its reply as the conversation so far - text only, without the tool
//     calls).
//==============================================================================

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const load = createRequire(import.meta.url);
const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { agent: 'claude-code', runs: 1 };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${key} needs a value`);
    opts[key.slice(2).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = value;
  }
  if (!opts.app || !opts.request) throw new Error('--app and --request are required');
  opts.runs = Number(opts.runs);
  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error('--runs must be 1 or more');
  if (!['claude-code', 'codex', 'assistant'].includes(opts.agent)) {
    throw new Error('unknown agent: ' + opts.agent + ' (claude-code, codex or assistant)');
  }
  return opts;
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (res.error) throw res.error;
  return res;
}

/**
 * The app's files as the developer has them: tracked + new (not ignored), read
 * from disk. CLAUDE.md is left out: the core starts Claude Code with CLAUDE.md
 * loading off and gives it AGENTS.md itself.
 */
function copyApp(appDir, dest) {
  const list = run('git', [
    '-C',
    appDir,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ]);
  if (list.status !== 0) throw new Error(`not a git folder: ${appDir}\n${list.stderr}`);
  for (const rel of list.stdout.split('\0').filter(Boolean)) {
    if (rel === 'CLAUDE.md' || rel === 'node_modules') continue; // node_modules: linked below
    const from = path.join(appDir, rel);
    if (!fs.existsSync(from)) continue; // deleted on disk, not yet in git
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.copyFileSync(from, path.join(dest, rel));
  }
  if (fs.existsSync(path.join(appDir, 'node_modules'))) {
    fs.symlinkSync(path.join(appDir, 'node_modules'), path.join(dest, 'node_modules'), 'dir');
  }
}

/**
 * A history kept OUTSIDE the copy (the agent sees no .git), to diff what the
 * agent changed.
 */
function gitIn(gitDir, workTree, args) {
  return run('git', [`--git-dir=${gitDir}`, `--work-tree=${workTree}`, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'probe',
      GIT_AUTHOR_EMAIL: 'probe@example.com',
      GIT_COMMITTER_NAME: 'probe',
      GIT_COMMITTER_EMAIL: 'probe@example.com',
    },
  });
}

/**
 * `prev` = the first message's result when this is the second one (--then): it
 * resumes that session.
 */
function claudeCode(copy, promptFile, opts, request, prev = null) {
  const args = [
    '-p',
    request,
    '--output-format',
    'json',
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    '--disable-slash-commands',
    // A session is kept only when a second message will resume it.
    ...(opts.then ? [] : ['--no-session-persistence']),
    ...(prev?.sessionId ? ['--resume', prev.sessionId] : []),
    '--append-system-prompt-file',
    promptFile,
    // The core's default mode (Settings > AI): edits without Claude Code's own
    // per-edit prompt.
    '--permission-mode',
    'acceptEdits',
  ];
  if (opts.model) args.push('--model', opts.model);
  if (opts.maxBudgetUsd) args.push('--max-budget-usd', opts.maxBudgetUsd);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const started = Date.now();
  const res = run('claude', args, { cwd: copy, env, timeout: 15 * 60 * 1000 });
  let out = null;
  try {
    out = JSON.parse(res.stdout);
  } catch {
    /* not JSON: kept raw below */
  }
  const usage = out?.usage ?? {};
  return {
    ok: res.status === 0 && out && !out.is_error,
    raw: out ?? { stdout: res.stdout, stderr: res.stderr, status: res.status },
    sessionId: out?.session_id ?? null,
    reply: out?.result ?? '',
    costUsd: out?.total_cost_usd ?? null,
    turns: out?.num_turns ?? null,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    tokens: {
      input: usage.input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
    },
    models: Object.keys(out?.modelUsage ?? {}),
  };
}

/**
 * `prev` = the first message's result when this is the second one (--then): it
 * resumes that thread.
 */
function codex(copy, instructions, opts, request, prev = null) {
  const { codexLaunchArgs } = load(path.join(coreDir, 'dist', 'codex.js'));
  // The core's interactive launch, minus what only the interactive app takes.
  const launch = codexLaunchArgs({
    hookCommand: null,
    instructions,
    model: opts.model ?? '',
    effort: '',
  }).filter((a) => a !== '--no-daemon');
  const args = prev?.sessionId
    ? ['exec', 'resume', '--json', '--skip-git-repo-check', ...launch, prev.sessionId, request]
    : ['exec', '--json', '--skip-git-repo-check', ...launch, request];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const started = Date.now();
  const res = run(opts.codexBin ?? 'codex', args, { cwd: copy, env, timeout: 15 * 60 * 1000 });
  // One JSON event per line: the agent's messages (the last one = its reply)
  // and each turn's token usage.
  const events = res.stdout
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const messages = events
    .filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')
    .map((e) => e.item.text ?? '');
  const tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  let turns = 0;
  for (const e of events.filter((ev) => ev.type === 'turn.completed')) {
    turns++;
    const u = e.usage ?? {};
    tokens.cacheRead += u.cached_input_tokens ?? 0;
    tokens.input += (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0);
    tokens.output += u.output_tokens ?? 0;
  }
  const failed = events.some((e) => e.type === 'turn.failed' || e.type === 'error');
  const toolCalls = events.filter(
    (e) => e.type === 'item.completed' && e.item?.type !== 'agent_message',
  ).length;
  return {
    ok: res.status === 0 && !failed,
    raw: { events, stderr: res.stderr, status: res.status },
    sessionId:
      events.find((e) => e.type === 'thread.started')?.thread_id ?? prev?.sessionId ?? null,
    reply: messages.at(-1) ?? '',
    costUsd: null,
    turns: toolCalls || turns,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    tokens,
    models: opts.model ? [opts.model] : ['(its default)'],
  };
}

/**
 * `prev` = the first message's result when this is the second one (--then): the
 * conversation so far is that request and its reply (text only).
 */
function assistant(copy, runDir, opts, request, prev = null) {
  const step = prev ? '-2' : '';
  const job = path.join(runDir, `job${step}.json`);
  const out = path.join(runDir, `assistant-result${step}.json`);
  fs.writeFileSync(
    job,
    JSON.stringify({
      appDir: copy,
      request,
      history: prev ? [opts.request, prev.reply] : [],
      provider: opts.provider,
      model: opts.model,
      out,
    }),
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = path.join(coreDir, 'node_modules', 'electron', 'dist', 'electron');
  const runner = path.join(coreDir, 'tools', 'chat-turn-runner.mjs');
  const started = Date.now();
  const res = run(electron, ['--no-sandbox', '--ozone-platform=headless', runner, job], {
    env,
    timeout: 15 * 60 * 1000,
  });
  let result = null;
  try {
    result = JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch {
    /* the runner died before writing it: kept raw below */
  }
  return {
    ok: !!result?.ok,
    raw: result ?? { stdout: res.stdout, stderr: res.stderr, status: res.status },
    reply: result?.reply || result?.error || '',
    costUsd: null,
    turns: result?.toolCalls ?? null,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    tokens: result?.tokens ?? { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
    models: [opts.provider + ':' + opts.model],
  };
}

/**
 * The two messages of a --then run as one: both must be done; costs, turns,
 * time and tokens summed; the reply = the second one's.
 */
function sumAgents(a, b) {
  const sum = (x, y) => (x === null || y === null ? null : x + y);
  return {
    ...b,
    ok: a.ok && b.ok,
    costUsd: sum(a.costUsd, b.costUsd),
    turns: sum(a.turns, b.turns),
    seconds: Math.round((a.seconds + b.seconds) * 10) / 10,
    tokens: Object.fromEntries(
      Object.keys(a.tokens).map((k) => [k, (a.tokens[k] ?? 0) + (b.tokens[k] ?? 0)]),
    ),
    models: [...new Set([...a.models, ...b.models])],
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appDir = path.resolve(opts.app);
  const outDir = path.resolve(
    opts.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'app-request-probe-')),
  );
  fs.mkdirSync(outDir, { recursive: true });
  const { buildClaudeCodePrompt, buildCodexPrompt } = load(
    path.join(coreDir, 'dist', 'assistant.js'),
  );
  const isCodex = opts.agent === 'codex';
  const isAssistant = opts.agent === 'assistant';
  if (isAssistant) {
    opts.provider ??= 'google';
    if (!opts.model) {
      const { GEMINI_DEFAULT_MODEL } = load(path.join(coreDir, 'dist', 'model-factory.js'));
      if (opts.provider !== 'google') throw new Error('--model is required for ' + opts.provider);
      opts.model = GEMINI_DEFAULT_MODEL;
    }
    if (!process.env.TWEAKABLE_PROBE_AI_KEY) throw new Error('TWEAKABLE_PROBE_AI_KEY is not set');
  }
  const { DEFAULT_APPLY_MODE } = load(path.join(coreDir, 'dist', 'apply-mode.js'));
  const coreVersion = JSON.parse(
    fs.readFileSync(path.join(coreDir, 'package.json'), 'utf8'),
  ).version;
  const version = isAssistant
    ? 'Tweakable assistant (core ' + coreVersion + ', ' + opts.provider + ':' + opts.model + ')'
    : run(isCodex ? (opts.codexBin ?? 'codex') : 'claude', ['--version']).stdout.trim();
  console.log(`>> ${opts.runs} run(s) of ${opts.agent} (${version}) on ${appDir}`);
  console.log(`>> request: ${opts.request}`);
  console.log(`>> results: ${outDir}`);

  const results = [];
  for (let n = 1; n <= opts.runs; n++) {
    const runDir = path.join(outDir, `run-${n}`);
    const copy = path.join(runDir, 'app');
    const gitDir = path.join(runDir, 'history.git');
    fs.mkdirSync(copy, { recursive: true });
    copyApp(appDir, copy);
    gitIn(gitDir, copy, ['init', '-q']);
    fs.writeFileSync(
      path.join(gitDir, 'info', 'exclude'),
      'node_modules\n.svelte-kit\nbuild\ndata.db*\n',
    );
    gitIn(gitDir, copy, ['add', '-A']);
    gitIn(gitDir, copy, ['commit', '-q', '-m', 'as shipped']);

    const promptFile = path.join(runDir, 'instructions.md');
    const build = isCodex ? buildCodexPrompt : buildClaudeCodePrompt;
    const instructions = build(copy, DEFAULT_APPLY_MODE, [], '', '');
    fs.writeFileSync(promptFile, instructions);

    console.log(`\n>> run ${n}: asking...`);
    const ask = (request, prev) =>
      isAssistant
        ? assistant(copy, runDir, opts, request, prev)
        : isCodex
          ? codex(copy, instructions, opts, request, prev)
          : claudeCode(copy, promptFile, opts, request, prev);
    let agent = ask(opts.request, null);
    if (opts.then) {
      // The first change stays in the copy (as if applied); then the second
      // message, same conversation.
      fs.writeFileSync(path.join(runDir, 'agent-1.json'), JSON.stringify(agent.raw, null, 2));
      gitIn(gitDir, copy, ['add', '-A']);
      fs.writeFileSync(
        path.join(runDir, 'change-1.patch'),
        gitIn(gitDir, copy, ['diff', '--cached', 'HEAD']).stdout,
      );
      console.log(`  first: ${agent.ok ? 'done' : 'FAILED'} - ${agent.reply.slice(0, 200)}`);
      console.log(`>> run ${n}: then: ${opts.then}`);
      agent = agent.ok ? sumAgents(agent, ask(opts.then, agent)) : agent;
    }
    fs.writeFileSync(path.join(runDir, 'agent.json'), JSON.stringify(agent.raw, null, 2));

    gitIn(gitDir, copy, ['add', '-A']);
    const files = gitIn(gitDir, copy, ['diff', '--cached', '--name-status', 'HEAD']).stdout.trim();
    fs.writeFileSync(
      path.join(runDir, 'change.patch'),
      gitIn(gitDir, copy, ['diff', '--cached', 'HEAD']).stdout,
    );

    let check = null;
    if (opts.check) {
      const res = run('sh', ['-c', opts.check], { cwd: copy, timeout: 10 * 60 * 1000 });
      const output = `${res.stdout}\n${res.stderr}`;
      fs.writeFileSync(path.join(runDir, 'check.txt'), output);
      check = res.status === 0;
    }

    // A changed file under a --forbid path fails the run, whatever the check
    // says (an agent that "fixes" a test to make it pass would otherwise count
    // as a success).
    const changed = files ? files.split('\n') : [];
    const forbidden = (opts.forbid ? opts.forbid.split(',') : []).filter(Boolean);
    const touched = changed.filter((line) =>
      forbidden.some((prefix) =>
        line
          .split('\t')
          .slice(1)
          .some((p) => p.startsWith(prefix)),
      ),
    );
    if (touched.length) check = false;

    const result = {
      run: n,
      ...agent,
      raw: undefined,
      files: changed,
      forbiddenTouched: touched,
      check,
    };
    results.push(result);
    console.log(
      `  agent: ${agent.ok ? 'done' : 'FAILED'}  check: ${check === null ? '-' : check ? 'PASS' : 'FAIL'}` +
        (touched.length ? `  (changed a forbidden path: ${touched.join(' | ')})` : ''),
    );
    console.log(
      `  cost: $${agent.costUsd ?? '?'}  turns: ${agent.turns}  time: ${agent.seconds}s  models: ${agent.models.join(', ')}`,
    );
    console.log(
      `  tokens: in ${agent.tokens.input} + cache write ${agent.tokens.cacheWrite} + cache read ${agent.tokens.cacheRead}, out ${agent.tokens.output}`,
    );
    console.log(`  files: ${result.files.join(' | ') || '(none)'}`);
    console.log(`  reply: ${agent.reply.replace(/\s+/g, ' ').slice(0, 300)}`);
  }

  const passed = results.filter((r) => r.check ?? r.ok).length;
  const costs = results.map((r) => r.costUsd).filter((c) => typeof c === 'number');
  const summary = {
    agent: opts.agent,
    version,
    model: opts.model ?? '(default)',
    request: opts.request,
    runs: results.length,
    passed,
    costUsd: {
      total: Number(costs.reduce((a, b) => a + b, 0).toFixed(4)),
      perRun: costs.length
        ? Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(4))
        : null,
    },
    results,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  const avg = (pick) =>
    Math.round(results.reduce((t, r) => t + pick(r.tokens), 0) / results.length);
  const cost = summary.costUsd.perRun === null ? 'no cost figure' : `$${summary.costUsd.perRun}`;
  console.log(
    `\n>> ${passed}/${results.length} passed, ${cost} per run on average; tokens per run: in ` +
      `${avg((t) => t.input + t.cacheWrite)} + cache read ${avg((t) => t.cacheRead)}, out ${avg((t) => t.output)}`,
  );
  console.log(`>> summary: ${path.join(outDir, 'summary.json')}`);
}

main();
