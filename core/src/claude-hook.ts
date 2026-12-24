// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// claude-hook.ts - the hook COMMAND Claude Code runs (via the --settings file
// the core passes - see claude-code.ts claudeHookSettings), on the core's
// bundled node: dist/claude-hook.js. It reads the hook's JSON from stdin and
// forwards the event name to the core's hook server (agent-hooks.ts) over the
// socket + token in its env, then exits. For a UserPromptSubmit it also
// forwards the start of the user's `prompt` (agent-prompts.ts: the applied
// change is titled from it).
//
// It must never get in the agent's way: it ALWAYS exits 0 (exit 2 would block
// the user's prompt) and prints nothing (a UserPromptSubmit hook's stdout is
// added to the conversation), whatever happens - no core, a wrong token, a
// timeout - EXCEPT the context the core may send back for a UserPromptSubmit
// (the apply mode when it changed): printed as Claude Code's hook JSON
// {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
// "additionalContext": ...}}, which it adds to that turn ("UserPromptSubmit
// hook additional context: ..."). Standalone on purpose (node built-ins only):
// it is a separate program, not part of the core's process.
//
// For Grok Build (its hook file passes `--grok`, grok.ts grokHookHandler):
// Grok fires a second Stop at session end, without a promptId - dropped, it is
// not a turn; and a UserPromptSubmit hook's output is discarded there, so the
// context comes back on PreToolUse instead (the turn's first tool call: the
// core hands it out once) - printed in the same hook JSON with hookEventName
// "PreToolUse" and no decision (= the tool call goes ahead).
//
// For Antigravity (its hooks.json passes `--antigravity`, antigravity.ts
// antigravityHookCommand): other event names and field names, and EVERY run
// prints one JSON object - Antigravity reads a hook's stdout as its answer:
//   PreToolUse: a decision for the tool, always, and with no core needed
//     (antigravityDecision; a hook that answers none DENIES the tool);
//   PreInvocation: the first one of a turn (`invocationNum` 0) is forwarded,
//     with the user's prompt (`lastUserInput`), and the core's context comes
//     back as an injected system message; the later ones are not forwarded;
//   Stop: forwarded (the turn ended).
//
// For Vibe (its hooks.toml passes `--vibe`, vibe.ts vibeHookCommand): Vibe's
// own event and field names, forwarded under Claude Code's (vibeEvent):
//   pre_tool: our decision, with no core needed (vibeDecision): a denial is
//     printed as {"decision": "deny", "reason": ...}, an allowed tool prints
//     nothing (Vibe's pass-through);
//   pre_agent (a user message): forwarded as UserPromptSubmit with its
//     `prompt`; the core's context comes back as
//     {"hook_specific_output": {"additional_context": ...}}, which Vibe adds
//     after that message;
//   session_start, post_agent, a turn_failed notification: forwarded
//     (SessionStart, Stop, StopFailure), nothing printed.
//
// Second mode, `claude-hook.js --open-url URL`: the agent's $BROWSER
// (agent-hooks.ts openUrlLauncherScript). It asks the core to open URL in the
// user's browser and exits 0 only when the core did (sign-in pages only), else
// 1 - the agent then prints the URL for the user instead.
//==============================================================================

import net from 'node:net';

const SOCKET_ENV = 'TWEAKABLE_HOOK_SOCKET';
const TOKEN_ENV = 'TWEAKABLE_HOOK_TOKEN';
/**
 * The Stop event carries the last assistant message; anything this big is not
 * worth parsing.
 */
const MAX_INPUT = 16 * 1024 * 1024;
const TIMEOUT_MS = 3000;
/**
 * Same bound as agent-prompts.ts MAX_FORWARDED_PROMPT (this program is
 * standalone: no imports).
 */
const MAX_PROMPT = 1000;

function done(): never {
  process.exit(0);
}

/**
 * --open-url: one request, the exit code is the core's answer (its first line:
 * "ok" / "denied").
 */
function openUrl(url: string): void {
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  const fail = (): never => process.exit(1);
  if (!socketPath || !token || !url) fail();
  setTimeout(fail, TIMEOUT_MS);
  const sock = net.connect(socketPath as string);
  sock.setEncoding('utf8');
  let answer = '';
  const decide = () => process.exit(answer.startsWith('ok') ? 0 : 1);
  sock.on('connect', () => sock.write(JSON.stringify({ token, event: 'OpenUrl', url }) + '\n'));
  sock.on('data', (chunk: string) => {
    answer += chunk;
    if (answer.includes('\n')) decide();
  });
  sock.on('end', decide);
  sock.on('error', fail);
}

/**
 * The events whose context the program prints: UserPromptSubmit (Claude Code,
 * Codex), PreToolUse (Grok - only its hook file registers that event),
 * PreInvocation (Antigravity - only its mode forwards that event).
 */
const CONTEXT_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PreInvocation']);
const GROK_FLAG = '--grok';
const ANTIGRAVITY_FLAG = '--antigravity';
const VIBE_FLAG = '--vibe';

/**
 * Vibe's tools our hook denies - the same list as vibe.ts VIBE_DENIED_TOOLS
 * (standalone: no imports - a unit test keeps the two in step), matched on the
 * name after its group (`file_system.bash` -> `bash`).
 */
const VIBE_DENIED_TOOLS = new Set(['task', 'wait']);

/**
 * The pre_tool answer for a Vibe tool (vibe.ts vibeToolDecision), or null for
 * an allowed one (printed as nothing).
 */
function vibeDecision(tool: unknown): { decision: string; reason: string } | null {
  if (typeof tool !== 'string') return null;
  const name = tool.split('.').pop() ?? '';
  return VIBE_DENIED_TOOLS.has(name)
    ? { decision: 'deny', reason: `${name} is turned off in this app.` }
    : null;
}

/**
 * The name a Vibe event is forwarded under, or null (vibe.ts
 * vibeForwardedEvent - kept in step by a unit test).
 */
function vibeEvent(hook: Record<string, unknown>): string | null {
  if (hook.parent_session_id !== null && hook.parent_session_id !== undefined) return null;
  const event = hook.hook_event_name;
  if (event === 'session_start') return 'SessionStart';
  if (event === 'pre_agent') {
    return hook.input_kind === undefined || hook.input_kind === 'user' ? 'UserPromptSubmit' : null;
  }
  if (event === 'post_agent') return 'Stop';
  if (event === 'notification' && hook.notification_type === 'turn_failed') return 'StopFailure';
  return null;
}

/**
 * Antigravity's tools our hook answers for - the same values as antigravity.ts
 * (ANTIGRAVITY_BUILTIN_COMMAND_TOOL, ANTIGRAVITY_COMMAND_TOOL,
 * ANTIGRAVITY_DENIED_TOOLS; this program is standalone: no imports - a unit
 * test keeps the two in step).
 */
const AGY_BUILTIN_COMMAND_TOOL = 'run_command';
const AGY_COMMAND_TOOL = 'mcp_shell_run';
const AGY_DENIED_TOOLS = new Set([
  'schedule',
  'swarm',
  'run_workflow',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
]);

/**
 * The PreToolUse answer for an Antigravity tool (antigravity.ts
 * antigravityToolDecision): its built-in command tool denied with ours named,
 * ours run without a prompt, the tools we turn off denied, the rest allowed.
 */
function antigravityDecision(tool: unknown): { decision: string; reason?: string } {
  if (tool === AGY_BUILTIN_COMMAND_TOOL) {
    return {
      decision: 'deny',
      reason:
        `${AGY_BUILTIN_COMMAND_TOOL} is not available in this app. ` +
        `Use the ${AGY_COMMAND_TOOL} tool to run shell commands.`,
    };
  }
  if (tool === AGY_COMMAND_TOOL) return { decision: 'auto_approve' };
  if (typeof tool === 'string' && AGY_DENIED_TOOLS.has(tool)) {
    return { decision: 'deny', reason: `${tool} is turned off in this app.` };
  }
  return { decision: 'allow' };
}

/**
 * The core's answer: "ok" / "denied", then for an event it has context for, a
 * JSON line {"additionalContext": "..."}. Returns that context (only for a
 * CONTEXT_EVENTS event), else null.
 */
function contextFromAnswer(event: string, answer: string): string | null {
  if (!CONTEXT_EVENTS.has(event)) return null;
  const [status, line] = answer.split('\n');
  if (status !== 'ok' || !line) return null;
  try {
    const ctx = (JSON.parse(line) as { additionalContext?: unknown }).additionalContext;
    return typeof ctx === 'string' && ctx ? ctx : null;
  } catch {
    return null;
  }
}

/**
 * Whether `answer` is the core's whole answer: "denied\n", or "ok\n" + its JSON
 * line. Decided on the lines, not on the connection's end - through the Windows
 * pipe bridge no end comes until we close.
 */
function answerComplete(answer: string): boolean {
  const lines = answer.split('\n');
  return lines.length >= 3 || (lines.length === 2 && lines[0] !== 'ok');
}

/**
 * Send one event to the core and hand its context (or null: none, no core, an
 * error) to `then`, once.
 */
function forward(
  socketPath: string,
  token: string,
  event: string,
  prompt: string | null,
  then: (context: string | null) => void,
): void {
  const sock = net.connect(socketPath);
  sock.setEncoding('utf8');
  let answer = '';
  const message = prompt === null ? { token, event } : { token, event, prompt };
  sock.on('connect', () => sock.write(JSON.stringify(message) + '\n'));
  let finished = false;
  const finish = (context: string | null) => {
    if (finished) return;
    finished = true;
    sock.destroy();
    then(context);
  };
  // The core answers once the event is handled.
  sock.on('data', (chunk: string) => {
    answer += chunk;
    if (answer.length > 64 * 1024) finish(null);
    else if (answerComplete(answer)) finish(contextFromAnswer(event, answer));
  });
  sock.on('end', () => finish(contextFromAnswer(event, answer)));
  sock.on('error', () => finish(null));
}

/**
 * Claude Code, Codex, Grok: print the context as their hook JSON, or nothing.
 */
function printContext(event: string, context: string | null): void {
  if (!context) done();
  const out = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
  process.stdout.write(JSON.stringify(out) + '\n', () => done());
}

/**
 * Read the hook's JSON from stdin, then `then(parsed)`; `fail` on anything
 * that is not a JSON object within MAX_INPUT.
 */
function readInput(then: (parsed: Record<string, unknown>) => void, fail: () => void): void {
  let input = '';
  // Failed once (too long, a read error): the rest is read and dropped, and
  // nothing follows the failure's answer.
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    input = '';
    fail();
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    if (stopped) return;
    input += chunk;
    if (input.length > MAX_INPUT) stop();
  });
  process.stdin.on('error', stop);
  process.stdin.on('end', () => {
    if (stopped) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      fail();
      return;
    }
    if (!parsed || typeof parsed !== 'object') fail();
    else then(parsed as Record<string, unknown>);
  });
}

/**
 * The Antigravity mode: always one JSON object on stdout, then exit 0.
 */
function antigravityMain(): void {
  let replied = false;
  const reply = (out: object): void => {
    if (replied) return;
    replied = true;
    process.stdout.write(JSON.stringify(out) + '\n', () => done());
  };
  // No answer for the event (no core, a timeout, an unreadable input): an
  // empty object - which also DENIES a tool call, the safe side.
  const none = () => reply({});
  setTimeout(none, TIMEOUT_MS);
  readInput((parsed) => {
    const event = parsed.hookEventName;
    if (event === 'PreToolUse') {
      const call = parsed.toolCall;
      const tool = call && typeof call === 'object' ? (call as { name?: unknown }).name : null;
      reply(antigravityDecision(tool));
      return;
    }
    const socketPath = process.env[SOCKET_ENV];
    const token = process.env[TOKEN_ENV];
    if (!socketPath || !token) return none();
    if (event === 'Stop') return forward(socketPath, token, event, null, none);
    // A turn's first model call (0, or left out); the later ones follow its
    // tool calls.
    if (event !== 'PreInvocation' || (parsed.invocationNum ?? 0) !== 0) return none();
    const typed = parsed.lastUserInput;
    const prompt = typeof typed === 'string' ? typed.slice(0, MAX_PROMPT) : null;
    forward(socketPath, token, event, prompt, (context) => {
      if (!context) return none();
      reply({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
    });
  }, none);
}

/**
 * The Vibe mode: an answer only for a denied tool or the core's context, else
 * nothing; always exit 0 (a failing hook would be a warning in its screen).
 */
function vibeMain(): void {
  let replied = false;
  const reply = (out: object | null): void => {
    if (replied) return;
    replied = true;
    if (!out) done();
    process.stdout.write(JSON.stringify(out) + '\n', () => done());
  };
  setTimeout(() => reply(null), TIMEOUT_MS);
  readInput(
    (parsed) => {
      if (parsed.hook_event_name === 'pre_tool') return reply(vibeDecision(parsed.tool_name));
      const event = vibeEvent(parsed);
      const socketPath = process.env[SOCKET_ENV];
      const token = process.env[TOKEN_ENV];
      if (!event || !socketPath || !token) return reply(null);
      const prompt =
        event === 'UserPromptSubmit' && typeof parsed.prompt === 'string'
          ? parsed.prompt.slice(0, MAX_PROMPT)
          : null;
      forward(socketPath, token, event, prompt, (context) =>
        reply(context ? { hook_specific_output: { additional_context: context } } : null),
      );
    },
    () => reply(null),
  );
}

function main(grok: boolean): void {
  const socketPath = process.env[SOCKET_ENV];
  const token = process.env[TOKEN_ENV];
  if (!socketPath || !token) done();
  setTimeout(done, TIMEOUT_MS);
  readInput(
    (parsed) => {
      const event = parsed.hook_event_name;
      if (typeof event !== 'string') done();
      // Grok's session-end Stop (no promptId): not the end of a turn.
      if (grok && event === 'Stop' && typeof parsed.promptId !== 'string') done();
      const prompt =
        event === 'UserPromptSubmit' && typeof parsed.prompt === 'string'
          ? parsed.prompt.slice(0, MAX_PROMPT)
          : null;
      forward(socketPath, token, event, prompt, (context) => printContext(event, context));
    },
    () => done(),
  );
}

if (process.argv[2] === '--open-url') openUrl(process.argv[3] ?? '');
else if (process.argv.slice(2).includes(ANTIGRAVITY_FLAG)) antigravityMain();
else if (process.argv.slice(2).includes(VIBE_FLAG)) vibeMain();
else main(process.argv.slice(2).includes(GROK_FLAG));
