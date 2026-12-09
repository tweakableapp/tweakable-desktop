// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: the terminal agents' way to the throwaway app copy - the REAL
// `tweakable-repro` program (repro-cli.ts, run through the same POSIX launcher
// the core writes on the agent's PATH) against a real hook server
// (agent-hooks.ts, event "Repro"): the request reaches the session's onRepro
// with its fields, the answer is printed, the exit code says whether the action
// succeeded; a session without onRepro, a forged token or no core env is
// refused. Plus the built-in agent's app_repro tool (agent-tools.ts): offered
// only when injected, a screenshot reaches the model as an IMAGE
// (toModelOutput) while the stored result stays text, and a model that cannot
// see images gets the page text instead.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  cmdLauncherScript,
  HOOK_SOCKET_ENV,
  HOOK_TOKEN_ENV,
  launcherScript,
  parseHookMessage,
  REPRO_EVENT,
  startHookServer,
} from '../src/agent-hooks.ts';
import { parseArgs } from '../src/repro-cli.ts';
import { agentToolSpecs, reproShotModelOutput } from '../src/agent-tools.ts';
import { toolResultImages } from '../src/model-factory.ts';
import { startPipeBridgeForProfile, winGuiCageUsable } from '../src/sandbox.ts';
import { plainProgram } from './helpers.ts';

const CLI = plainProgram('repro-cli');
const coreRoot = path.join(import.meta.dirname, '..');
const WIN = process.platform === 'win32';
const lf = (s: string): string => s.replace(/\r\n/g, '\n');

test('parseArgs: the action + --name value / --name=value pairs; usage on a bad line', () => {
  assert.deepEqual(parseArgs(['click', '--text', 'Save all', '--nth=1']), {
    action: 'click',
    text: 'Save all',
    nth: '1',
  });
  assert.deepEqual(parseArgs(['start']), { action: 'start' });
  for (const bad of [[], ['--help'], ['click', 'Save'], ['click', '--text']]) {
    const r = parseArgs(bad);
    assert.ok('error' in r, JSON.stringify(bad));
  }
  assert.match((parseArgs([]) as { error: string }).error, /Usage: tweakable-repro/);
});

test('parseHookMessage accepts a Repro request object only', () => {
  assert.deepEqual(
    parseHookMessage('{"token":"t","event":"Repro","request":{"action":"status"}}'),
    { token: 't', event: REPRO_EVENT, request: { action: 'status' } },
  );
  assert.equal(parseHookMessage('{"token":"t","event":"Repro"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"Repro","request":"status"}'), null);
  assert.equal(parseHookMessage('{"token":"t","event":"Repro","request":[1]}'), null);
});

// Windows: the hook server listens on loopback TCP and the core fronts it with
// the helper's pipe bridge (TWEAKABLE_HOOK_SOCKET = that pipe), and the
// launcher is a .cmd - as terminal-agents.ts getAgentHooks sets it up for the
// caged agent.
test(
  'tweakable-repro: one request over the hook channel, the answer printed, exit = ok',
  { skip: WIN && !winGuiCageUsable(coreRoot) ? 'no prebuilt helper for this arch' : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-repro-'));
    const server = await startHookServer(dir, { tcp: WIN });
    const bridge = WIN
      ? await startPipeBridgeForProfile(coreRoot, 'Tweakable.Test.ReproCli', server.port as number)
      : null;
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-repro-bin-'));
    const launcher = path.join(binDir, WIN ? 'tweakable-repro.cmd' : 'tweakable-repro');
    try {
      const inv = {
        file: process.execPath,
        prefixArgs: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', CLI],
        env: {},
      };
      if (WIN) fs.writeFileSync(launcher, cmdLauncherScript(inv));
      else fs.writeFileSync(launcher, launcherScript(inv), { mode: 0o755 });
      const requests: unknown[] = [];
      const events: string[] = [];
      const reg = server.register(
        (e) => {
          events.push(e);
        },
        undefined,
        async (request) => {
          requests.push(request);
          const action = (request as { action?: string }).action;
          return action === 'fail'
            ? { ok: false, text: 'it did not work' }
            : { ok: true, text: `done: ${action}\nline two` };
        },
      );
      const noRepro = server.register(() => {});
      // Windows: the pipe in front of the TCP server, where the core points the
      // caged agent.
      const channel = (env: Record<string, string>): Record<string, string> =>
        bridge ? { ...env, [HOOK_SOCKET_ENV]: bridge.pipePath } : env;
      const run = (env: Record<string, string>, args: string[]) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const child = spawn(launcher, args, {
            env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env },
            // A .cmd only starts through the shell (node refuses it otherwise).
            shell: WIN,
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (b: Buffer) => (out += b.toString()));
          child.stderr.on('data', (b: Buffer) => (err += b.toString()));
          child.on('close', (code) => resolve({ code, out, err }));
        });

      const ok = await run(channel(reg.env), ['click', '--text', 'Save', '--count', '2']);
      assert.equal(ok.code, 0, ok.err);
      assert.equal(lf(ok.out), 'done: click\nline two\n');
      assert.deepEqual(requests[0], { action: 'click', text: 'Save', count: '2' });
      const failed = await run(channel(reg.env), ['fail']);
      assert.equal(failed.code, 1);
      assert.equal(lf(failed.out), 'it did not work\n');
      assert.deepEqual(events, [], 'a Repro request is never a turn event');
      // Refused: a session without onRepro, a forged token, no core env, a bad
      // command line.
      assert.equal((await run(channel(noRepro.env), ['status'])).code, 1);
      assert.equal(
        (await run(channel({ ...reg.env, [HOOK_TOKEN_ENV]: 'f'.repeat(64) }), ['status'])).code,
        1,
      );
      assert.equal((await run({}, ['status'])).code, 1);
      assert.equal((await run(channel(reg.env), ['click', 'Save'])).code, 2);
      assert.equal(requests.length, 2);
    } finally {
      bridge?.close();
      server.close();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  },
);

test('app_repro: offered only when injected; a screenshot reaches the model as an image', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-repro-tool-'));
  try {
    assert.equal(
      agentToolSpecs({ appDir: dir }).some((s) => s.name === 'app_repro'),
      false,
    );
    const calls: Record<string, unknown>[] = [];
    const spec = agentToolSpecs({
      appDir: dir,
      repro: {
        images: true,
        run: async (input) => {
          calls.push(input);
          if (input.action === 'click') return { ok: false, text: 'no visible element matches' };
          return input.action === 'screenshot'
            ? { ok: true, text: 'Screenshot of window 1', png: Buffer.from('PNGBYTES') }
            : { ok: true, text: `did ${String(input.action)}` };
        },
      },
    }).find((s) => s.name === 'app_repro');
    assert.ok(spec);
    assert.match(spec.description, /THROWAWAY COPY/);
    // Its limits are named concretely, and a limit is never reported as a repro
    // or a check.
    assert.match(
      spec.description,
      /NO service on the user's computer or local network \(a local database/,
    );
    assert.match(spec.description, /that is the copy's limit, NOT the bug/);
    assert.match(spec.description, /never call it reproduced or checked/);
    const out = await spec.execute({ action: 'screenshot' });
    // The stored result is text with a marker - never the image bytes.
    assert.match(out, /^Screenshot of window 1\n\[screenshot:[0-9a-f]{12}\]$/);
    assert.ok(!out.includes(Buffer.from('PNGBYTES').toString('base64')));
    const model = spec.toModelOutput?.(out);
    assert.deepEqual(model, {
      type: 'content',
      value: [
        { type: 'text', text: 'Screenshot of window 1' },
        {
          type: 'file',
          mediaType: 'image/png',
          data: { type: 'data', data: Buffer.from('PNGBYTES').toString('base64') },
        },
      ],
    });
    // A failed action is a tool ERROR (the model sees the reason and retries).
    await assert.rejects(spec.execute({ action: 'click', text: 'x' }), /no visible element/);
    // An unknown marker (an old conversation) becomes a note, never a broken
    // image.
    assert.deepEqual(reproShotModelOutput('Screenshot\n[screenshot:000000000000]'), {
      type: 'text',
      value:
        'Screenshot\n(This earlier screenshot is no longer available - take a new one to see the page.)',
    });
    assert.deepEqual(reproShotModelOutput('plain'), { type: 'text', value: 'plain' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app_repro for a model that cannot see images: the screenshot answers with the page text', async () => {
  const calls: string[] = [];
  const spec = agentToolSpecs({
    appDir: os.tmpdir(),
    repro: {
      images: false,
      run: async (input) => {
        calls.push(String(input.action));
        return { ok: true, text: 'Visible text: Hello' };
      },
    },
  }).find((s) => s.name === 'app_repro');
  assert.ok(spec);
  assert.match(spec.description, /cannot see images/);
  const out = await spec.execute({ action: 'screenshot' });
  assert.deepEqual(calls, ['text']);
  assert.match(out, /cannot see images/);
  assert.match(out, /Visible text: Hello/);
  assert.equal(toolResultImages('anthropic'), true);
  assert.equal(toolResultImages('openai'), true);
  assert.equal(toolResultImages('google'), true);
  assert.equal(toolResultImages('mistral'), false);
  assert.equal(toolResultImages('openai-compatible'), false);
});
