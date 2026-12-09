// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// How the terminal agent's hooks reach the core (agent-hooks.ts + the hook
// program claude-hook.ts). A real socket server and the REAL hook program (run
// on this node, fed a Claude Code hook JSON on stdin, like Claude Code does):
// the event reaches the registered session; a wrong token, a closed session or
// no core never reaches it - and the hook program always exits 0 and prints
// nothing (exit 2 would block the user's prompt; stdout would be injected into
// the chat).
// Plus the POSIX command quoting and the Claude Code --settings shape; on
// Windows the loopback TCP mode, the exec-form hook and the npm.cmd / npx.cmd
// launchers.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import {
  asarUnpackedPath,
  HOOK_SOCKET_ENV,
  HOOK_TOKEN_ENV,
  cmdLauncherScript,
  hookCommand,
  hookExecCommand,
  launcherScript,
  openUrlLauncherScript,
  OPEN_URL_EVENT,
  parseHookMessage,
  posixQuote,
  startHookServer,
} from '../src/agent-hooks.ts';
import {
  CLAUDE_HOOK_SIGNALS,
  CLAUDE_OFF_SETTINGS,
  CLAUDE_READY_HOOK,
  claudeHookSettings,
} from '../src/claude-code.ts';
import { CAGED_REALPATH_FLAGS } from '../src/node-runtime.ts';
import { plainProgram } from './helpers.ts';

const HOOK_PROGRAM = plainProgram('claude-hook');
const unix = process.platform !== 'win32';

/**
 * Run the hook program the way Claude Code does: hook JSON on stdin, our env.
 */
function runHook(
  env: Record<string, string>,
  stdin: string,
  args: string[] = [],
): Promise<{ code: number | null; stdout: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', HOOK_PROGRAM, ...args],
      {
        env: { PATH: process.env.PATH ?? '', ...env },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    let stdout = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    child.on('close', (code) => resolve({ code, stdout, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

const hookInput = (event: string) =>
  JSON.stringify({ session_id: 's1', cwd: '/x', hook_event_name: event, prompt: 'make it green' });

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tw-hooks-'));
}

test('parseHookMessage accepts only {token, event} with a plain event name', () => {
  assert.deepEqual(parseHookMessage('{"token":"t","event":"Stop"}'), { token: 't', event: 'Stop' });
  assert.equal(parseHookMessage('not json'), null);
  assert.equal(parseHookMessage('null'), null);
  assert.equal(parseHookMessage('{"token":"t"}'), null);
  assert.equal(parseHookMessage('{"token":1,"event":"Stop"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"Stop; rm -rf"}'), null);
  assert.equal(parseHookMessage(`{"token":"t","event":"${'A'.repeat(65)}"}`), null);
});

test('parseHookMessage: an OpenUrl request must carry a bounded url', () => {
  assert.equal(OPEN_URL_EVENT, 'OpenUrl');
  assert.deepEqual(parseHookMessage('{"token":"t","event":"OpenUrl","url":"https://x.example"}'), {
    token: 't',
    event: 'OpenUrl',
    url: 'https://x.example',
  });
  assert.equal(parseHookMessage('{"token":"t","event":"OpenUrl"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"OpenUrl","url":""}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"OpenUrl","url":7}'), null);
  const long = 'https://x.example/' + 'a'.repeat(4100);
  assert.equal(parseHookMessage(JSON.stringify({ token: 't', event: 'OpenUrl', url: long })), null);
  // A url on another event is ignored, not passed on.
  assert.deepEqual(parseHookMessage('{"token":"t","event":"Stop","url":"https://x.example"}'), {
    token: 't',
    event: 'Stop',
  });
});

test('parseHookMessage: a prompt must be a bounded string', () => {
  assert.deepEqual(parseHookMessage('{"token":"t","event":"UserPromptSubmit","prompt":"go"}'), {
    token: 't',
    event: 'UserPromptSubmit',
    prompt: 'go',
  });
  assert.equal(parseHookMessage('{"token":"t","event":"UserPromptSubmit","prompt":7}'), null);
  const long = 'a'.repeat(1001);
  assert.equal(
    parseHookMessage(JSON.stringify({ token: 't', event: 'UserPromptSubmit', prompt: long })),
    null,
  );
});

test(
  'the hook forwards the start of the prompt on UserPromptSubmit only',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const got: [string, string | undefined][] = [];
      const reg = server.register((e, p) => {
        got.push([e, p]);
      });
      const input = (event: string, prompt: string) =>
        JSON.stringify({ session_id: 's1', hook_event_name: event, prompt });
      let r = await runHook(reg.env, input('UserPromptSubmit', 'Make the Add button green'));
      assert.deepEqual([r.code, r.stdout], [0, '']);
      // A long prompt (with control characters JSON-escaped 6x) is cut to 1000
      // characters and still fits the socket's line cap.
      const long = '\x01'.repeat(1500);
      r = await runHook(reg.env, input('UserPromptSubmit', long));
      assert.equal(r.code, 0);
      r = await runHook(reg.env, input('Stop', 'not forwarded'));
      assert.equal(r.code, 0);
      assert.deepEqual(got, [
        ['UserPromptSubmit', 'Make the Add button green'],
        ['UserPromptSubmit', '\x01'.repeat(1000)],
        ['Stop', undefined],
      ]);
    } finally {
      server.close();
    }
  },
);

test('posixQuote + hookCommand survive spaces and quotes', { skip: !unix }, () => {
  assert.equal(posixQuote("it's"), `'it'\\''s'`);
  const dir = tmpDir();
  try {
    const out = path.join(dir, "out file's.txt");
    const cmd = hookCommand(
      {
        file: '/bin/sh',
        prefixArgs: ['-c', 'printf "%s|%s" "$MY_VAR" "$0" > "$OUT"'],
        env: { MY_VAR: "a 'b' $c" },
      },
      "arg with 'quote'",
    );
    const r = spawnSync('/bin/sh', ['-c', cmd], { env: { OUT: out, PATH: process.env.PATH } });
    assert.equal(r.status, 0);
    assert.equal(fs.readFileSync(out, 'utf8'), "a 'b' $c|arg with 'quote'");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claudeHookSettings installs the command on exactly the turn events + the ready event', () => {
  const s = claudeHookSettings("'node' 'hook.js'");
  assert.deepEqual(Object.keys(s.hooks).sort(), [
    'SessionStart',
    'Stop',
    'StopFailure',
    'UserPromptSubmit',
  ]);
  assert.deepEqual(
    [...Object.keys(CLAUDE_HOOK_SIGNALS), CLAUDE_READY_HOOK].sort(),
    Object.keys(s.hooks).sort(),
  );
  // The ready event is no turn signal (it must not make the panel busy).
  assert.equal(CLAUDE_HOOK_SIGNALS[CLAUDE_READY_HOOK], undefined);
  for (const entries of Object.values(s.hooks)) {
    assert.deepEqual(entries, [
      { hooks: [{ type: 'command', command: "'node' 'hook.js'", timeout: 10 }] },
    ]);
  }
  assert.equal(CLAUDE_HOOK_SIGNALS.UserPromptSubmit, 'turn-start');
  assert.equal(CLAUDE_HOOK_SIGNALS.Stop, 'turn-end');
  assert.equal(CLAUDE_HOOK_SIGNALS.StopFailure, 'turn-end');
});

test(
  'a hook reaches its session; wrong tokens and closed sessions do not',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const a: string[] = [];
      const b: string[] = [];
      const regA = server.register((e) => a.push(e));
      const regB = server.register((e) => b.push(e));
      assert.equal(regA.env[HOOK_SOCKET_ENV], server.socketPath);
      assert.notEqual(regA.env[HOOK_TOKEN_ENV], regB.env[HOOK_TOKEN_ENV]);

      let r = await runHook(regA.env, hookInput('UserPromptSubmit'));
      assert.deepEqual(r, { code: 0, stdout: '', ms: r.ms });
      r = await runHook(regB.env, hookInput('Stop'));
      assert.equal(r.code, 0);
      assert.deepEqual(a, ['UserPromptSubmit']);
      assert.deepEqual(b, ['Stop']);

      // A forged token, then a closed session: answered, never delivered, still
      // exit 0.
      r = await runHook({ ...regA.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) }, hookInput('Stop'));
      assert.deepEqual([r.code, r.stdout], [0, '']);
      regA.unregister();
      r = await runHook(regA.env, hookInput('Stop'));
      assert.equal(r.code, 0);
      assert.deepEqual(a, ['UserPromptSubmit']);

      // Junk on stdin: nothing sent, exit 0.
      r = await runHook(regB.env, 'not json');
      assert.deepEqual([r.code, r.stdout], [0, '']);
      assert.deepEqual(b, ['Stop']);
    } finally {
      server.close();
    }
  },
);

test(
  'the hook never blocks the agent: no core, no env, a silent server',
  { skip: !unix },
  async () => {
    const dir = tmpDir();
    try {
      // No env at all (a hook from a session without our channel).
      let r = await runHook({}, hookInput('Stop'));
      assert.deepEqual([r.code, r.stdout], [0, '']);
      // A socket path nobody listens on.
      r = await runHook(
        { [HOOK_SOCKET_ENV]: path.join(dir, 'gone.sock'), [HOOK_TOKEN_ENV]: 't' },
        hookInput('Stop'),
      );
      assert.deepEqual([r.code, r.stdout], [0, '']);
      // A server that accepts but never answers: the hook gives up after its
      // timeout.
      const silent = net.createServer(() => {});
      const sock = path.join(dir, 'silent.sock');
      await new Promise<void>((res) => silent.listen(sock, res));
      try {
        r = await runHook({ [HOOK_SOCKET_ENV]: sock, [HOOK_TOKEN_ENV]: 't' }, hookInput('Stop'));
        assert.deepEqual([r.code, r.stdout], [0, '']);
        assert.ok(r.ms < 6000, `took ${r.ms} ms`);
      } finally {
        silent.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'the server ignores oversized / junk lines and close() removes its folder',
  { skip: !unix },
  async () => {
    const dir = tmpDir();
    const server = await startHookServer(dir);
    const got: string[] = [];
    const reg = server.register((e) => got.push(e));
    const send = (payload: string) =>
      new Promise<string>((resolve) => {
        const c = net.connect(server.socketPath);
        let answer = '';
        c.on('data', (d) => (answer += d.toString()));
        c.on('close', () => resolve(answer));
        c.on('error', () => resolve(answer));
        c.write(payload);
      });
    assert.equal(await send('x'.repeat(10_000)), ''); // no newline, too long: dropped
    assert.equal(await send('garbage\n'), 'denied\n');
    assert.equal(
      await send(JSON.stringify({ token: reg.env[HOOK_TOKEN_ENV], event: 'Stop' }) + '\n'),
      'ok\n{}\n',
    );
    assert.deepEqual(got, ['Stop']);
    server.close();
    assert.equal(fs.existsSync(dir), false);
  },
);

test(
  'launcherScript: exports the env, execs the program, passes the arguments through',
  { skip: !unix },
  () => {
    const dir = tmpDir();
    try {
      const launcher = path.join(dir, 'tool');
      fs.writeFileSync(
        launcher,
        launcherScript({
          file: '/bin/sh',
          prefixArgs: ['-c', 'printf "%s|" "$MY_VAR" "$0" "$@"', "with 'quote'"],
          env: { MY_VAR: "a 'b' $c" },
        }),
        { mode: 0o755 },
      );
      const r = spawnSync(launcher, ['x y', '$HOME', ''], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "a 'b' $c|with 'quote'|x y|$HOME||");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "the agent's $BROWSER launcher: exit 0 only when the session's onOpenUrl opened the URL",
  { skip: !unix },
  async () => {
    const dir = tmpDir();
    const server = await startHookServer(dir);
    const launcher = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-open-')), 'open-url');
    try {
      fs.writeFileSync(
        launcher,
        openUrlLauncherScript(
          {
            file: process.execPath,
            prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'],
            env: { DBG_LAUNCHER: 'yes' },
          },
          HOOK_PROGRAM,
        ),
        { mode: 0o755 },
      );
      const events: string[] = [];
      const asked: string[] = [];
      const reg = server.register(
        (e) => events.push(e),
        (url) => {
          asked.push(url);
          return url.startsWith('https://ok.example/');
        },
      );
      const noOpener = server.register(() => {});
      const open = (env: Record<string, string>, url: string) =>
        new Promise<number | null>((resolve) => {
          const child = spawn(launcher, [url, 'ignored-extra'], {
            env: { PATH: process.env.PATH ?? '', ...env },
            stdio: 'ignore',
          });
          child.on('close', resolve);
        });

      assert.equal(await open(reg.env, 'https://ok.example/a b'), 0);
      assert.equal(await open(reg.env, 'https://no.example/'), 1);
      assert.deepEqual(asked, ['https://ok.example/a b', 'https://no.example/']);
      assert.deepEqual(events, [], 'an OpenUrl request is never a turn event');
      // No opener on the session, a forged token, no core env: refused.
      assert.equal(await open(noOpener.env, 'https://ok.example/'), 1);
      assert.equal(
        await open({ ...reg.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) }, 'https://ok.example/'),
        1,
      );
      assert.equal(await open({}, 'https://ok.example/'), 1);
      assert.equal(asked.length, 2);
    } finally {
      server.close();
      fs.rmSync(path.dirname(launcher), { recursive: true, force: true });
    }
  },
);

test(
  'a context the core returns for UserPromptSubmit is printed as Claude Code hook JSON; never otherwise',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const ctx = 'Current apply mode: hot';
      const reg = server.register(() => ctx);
      const r = await runHook(reg.env, hookInput('UserPromptSubmit'));
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.stdout), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx },
      });
      // Any other event stays silent even with a context (stdout would reach
      // the chat).
      const stop = await runHook(reg.env, hookInput('Stop'));
      assert.deepEqual([stop.code, stop.stdout], [0, '']);
      // No context: silent, as before.
      const quiet = server.register(() => undefined);
      const q = await runHook(quiet.env, hookInput('UserPromptSubmit'));
      assert.deepEqual([q.code, q.stdout], [0, '']);
      // A forged token never gets the context.
      const f = await runHook(
        { ...reg.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) },
        hookInput('UserPromptSubmit'),
      );
      assert.deepEqual([f.code, f.stdout], [0, '']);
    } finally {
      server.close();
    }
  },
);

test('asarUnpackedPath: a packaged core runs the hook program from app.asar.unpacked', () => {
  assert.equal(
    asarUnpackedPath('/opt/core/resources/app.asar/dist/claude-hook.js', '/'),
    '/opt/core/resources/app.asar.unpacked/dist/claude-hook.js',
  );
  // A dev checkout path is left alone (no app.asar segment; a look-alike name
  // is not one).
  assert.equal(
    asarUnpackedPath('/src/core/dist/claude-hook.js', '/'),
    '/src/core/dist/claude-hook.js',
  );
  assert.equal(asarUnpackedPath('/x/my-app.asar.d/dist/h.js', '/'), '/x/my-app.asar.d/dist/h.js');
  assert.equal(
    asarUnpackedPath('C:\\Core\\resources\\app.asar\\dist\\claude-hook.js', '\\'),
    'C:\\Core\\resources\\app.asar.unpacked\\dist\\claude-hook.js',
  );
});

test('claudeHookSettings: `!` commands go to PowerShell on Windows only (Git Bash cannot start in the cage)', () => {
  assert.equal(
    claudeHookSettings({ command: 'node.exe', args: [] }, 'win32').defaultShell,
    'powershell',
  );
  for (const platform of ['linux', 'darwin'] as const)
    assert.equal('defaultShell' in claudeHookSettings("'node' 'hook.js'", platform), false);
});

test('claudeHookSettings: the off switches are in the layer on every platform, with their schema types', () => {
  // Exact values: one key of the wrong type makes Claude Code drop the whole
  // --settings file.
  const expected = {
    disableAgentView: true,
    disableRemoteControl: true,
    enableArtifact: false,
    disableWorkflows: true,
    disableDeepLinkRegistration: 'disable',
    voiceEnabled: false,
    channelsEnabled: false,
  };
  assert.deepEqual({ ...CLAUDE_OFF_SETTINGS }, expected);
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const command =
      platform === 'win32' ? { command: 'node.exe', args: ['hook.js'] } : "'node' 'hook.js'";
    const s = claudeHookSettings(command, platform) as Record<string, unknown>;
    for (const [k, v] of Object.entries(expected)) assert.equal(s[k], v, `${platform} ${k}`);
    // Still our hooks (the switches never replace them).
    assert.ok((s.hooks as Record<string, unknown>).UserPromptSubmit, platform);
  }
});

test('claudeHookSettings: the Windows exec form keeps command + args, no shell string', () => {
  const s = claudeHookSettings({
    command: 'C:\\core\\node.exe',
    args: ['--x', 'C:\\h dir\\hook.js'],
  });
  for (const entries of Object.values(s.hooks)) {
    assert.deepEqual(entries, [
      {
        hooks: [
          {
            type: 'command',
            command: 'C:\\core\\node.exe',
            args: ['--x', 'C:\\h dir\\hook.js'],
            timeout: 10,
          },
        ],
      },
    ]);
  }
});

test('hookExecCommand: the bundled node with the cage realpath flags, then its flags, then the hook', () => {
  assert.deepEqual(
    hookExecCommand(
      { file: 'C:\\n\\node.exe', prefixArgs: ['--disable-warning=X'], env: { OPENSSL_CONF: 'c' } },
      'C:\\d\\claude-hook.js',
    ),
    {
      command: 'C:\\n\\node.exe',
      args: [...CAGED_REALPATH_FLAGS, '--disable-warning=X', 'C:\\d\\claude-hook.js'],
    },
  );
});

test('the loopback TCP mode (Windows): a port, no socket in the env, the token still gates', async () => {
  const dir = tmpDir();
  const server = await startHookServer(dir, { tcp: true });
  const got: string[] = [];
  const reg = server.register((e) => got.push(e));
  assert.equal(server.socketPath, null);
  assert.equal(server.dir, dir);
  assert.ok(server.port && server.port > 0);
  assert.equal(reg.env[HOOK_SOCKET_ENV], undefined, 'the caller adds its pipe bridge path');
  const send = (payload: string) =>
    new Promise<string>((resolve) => {
      const c = net.connect(server.port!, '127.0.0.1');
      let answer = '';
      c.on('data', (d) => (answer += d.toString()));
      c.on('close', () => resolve(answer));
      c.on('error', () => resolve(answer));
      c.write(payload);
    });
  assert.equal(
    await send(JSON.stringify({ token: 'f'.repeat(64), event: 'Stop' }) + '\n'),
    'denied\n',
  );
  assert.equal(
    await send(JSON.stringify({ token: reg.env[HOOK_TOKEN_ENV], event: 'Stop' }) + '\n'),
    'ok\n{}\n',
  );
  assert.deepEqual(got, ['Stop']);
  server.close();
  assert.equal(fs.existsSync(dir), false);
});

test(
  'cmdLauncherScript (Windows): sets the env, runs node with the flags, passes the arguments',
  { skip: unix },
  () => {
    const dir = tmpDir();
    try {
      const script = path.join(dir, 'echo 100%.cjs');
      fs.writeFileSync(
        script,
        'console.log(JSON.stringify([process.env.MY_VAR, process.execArgv, process.argv.slice(2)]))',
      );
      const launcher = path.join(dir, 'tool.cmd');
      fs.writeFileSync(
        launcher,
        cmdLauncherScript({
          file: process.execPath,
          prefixArgs: ['--disable-warning=ExperimentalWarning', script],
          env: { MY_VAR: 'a b %PATH%' },
        }),
      );
      // As PowerShell runs a batch file: cmd.exe /c with the line as typed
      // (verbatim - node's own quoting is not cmd.exe's).
      const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" "x y" z"`], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), [
        'a b %PATH%',
        [...CAGED_REALPATH_FLAGS, '--disable-warning=ExperimentalWarning'],
        ['x y', 'z'],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('the hook program finishes on the answer lines, without waiting for the connection end', async () => {
  // As through the Windows pipe bridge: the core's answer arrives, the end does
  // not.
  const dir = tmpDir();
  const sock = unix
    ? path.join(dir, 'held.sock')
    : `\\\\.\\pipe\\tw-held-${process.pid}-${Date.now()}`;
  const held: net.Socket[] = [];
  const server = net.createServer((c) => {
    held.push(c);
    c.once('data', (d) => {
      const msg = JSON.parse(String(d).split('\n')[0]) as { event: string };
      c.write(
        msg.event === 'OpenUrl'
          ? 'ok\n'
          : `ok\n${JSON.stringify(msg.event === 'UserPromptSubmit' ? { additionalContext: 'ctx' } : {})}\n`,
      );
    });
  });
  await new Promise<void>((res) => server.listen(sock, res));
  try {
    const env = { [HOOK_SOCKET_ENV]: sock, [HOOK_TOKEN_ENV]: 't' };
    const r = await runHook(env, hookInput('UserPromptSubmit'));
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, 'ctx');
    assert.ok(r.ms < 2500, `waited for the end: ${r.ms} ms`);
    const stop = await runHook(env, hookInput('Stop'));
    assert.deepEqual([stop.code, stop.stdout], [0, '']);
    assert.ok(stop.ms < 2500, `waited for the end: ${stop.ms} ms`);
    // Async: the stand-in server lives in THIS process.
    const started = Date.now();
    const code = await new Promise<number | null>((resolve) =>
      spawn(
        process.execPath,
        [
          '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
          HOOK_PROGRAM,
          '--open-url',
          'https://x/',
        ],
        { env: { PATH: process.env.PATH ?? '', ...env }, stdio: 'ignore' },
      ).on('close', resolve),
    );
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 2500, 'open-url waited for the end');
  } finally {
    for (const c of held) c.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Grok Build's hook JSON (measured 1.0.97): Claude's PascalCase name under
 * hook_event_name, Grok's own snake_case one under hookEventName, a promptId
 * on the turn's events - and none on the second, session-end Stop.
 */
const grokInput = (event: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    hookEventName: event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(),
    hook_event_name: event,
    sessionId: 's1',
    cwd: '/x',
    workspaceRoot: '/x',
    permissionMode: 'bypassPermissions',
    ...extra,
  });

test(
  'Grok mode: the session-end Stop (no promptId) is dropped, a turn Stop is not',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      const got: string[] = [];
      const reg = server.register((e) => {
        got.push(e);
      });
      let r = await runHook(reg.env, grokInput('Stop', { promptId: 'p1' }), ['--grok']);
      assert.deepEqual([r.code, r.stdout], [0, '']);
      r = await runHook(reg.env, grokInput('Stop'), ['--grok']);
      assert.deepEqual([r.code, r.stdout], [0, '']);
      r = await runHook(reg.env, grokInput('StopCancelled'), ['--grok']);
      assert.equal(r.code, 0);
      assert.deepEqual(got, ['Stop', 'StopCancelled']);
      // Claude Code's Stop has no promptId at all: without --grok it still
      // counts.
      r = await runHook(reg.env, hookInput('Stop'));
      assert.equal(r.code, 0);
      assert.deepEqual(got, ['Stop', 'StopCancelled', 'Stop']);
    } finally {
      server.close();
    }
  },
);

test(
  'Grok mode: the context comes back on PreToolUse as hook JSON, without a decision',
  { skip: !unix },
  async () => {
    const server = await startHookServer(tmpDir());
    try {
      let context: string | undefined = 'Apply mode: wait for me.';
      const got: [string, string | undefined][] = [];
      const reg = server.register((e, p) => {
        got.push([e, p]);
        if (e !== 'PreToolUse') return;
        const c = context;
        context = undefined;
        return c;
      });
      let r = await runHook(
        reg.env,
        grokInput('UserPromptSubmit', { promptId: 'p1', prompt: 'make it green' }),
        ['--grok'],
      );
      assert.deepEqual([r.code, r.stdout], [0, '']);
      const tool = grokInput('PreToolUse', {
        toolName: 'read_file',
        toolInput: { target_file: 'a' },
      });
      r = await runHook(reg.env, tool, ['--grok']);
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.stdout), {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: 'Apply mode: wait for me.',
        },
      });
      // Handed out once: the next tool call of the turn prints nothing.
      r = await runHook(reg.env, tool, ['--grok']);
      assert.deepEqual([r.code, r.stdout], [0, '']);
      assert.deepEqual(got, [
        ['UserPromptSubmit', 'make it green'],
        ['PreToolUse', undefined],
        ['PreToolUse', undefined],
      ]);
    } finally {
      server.close();
    }
  },
);
