// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Real-cage test: the Windows helper's agent-CLI modes, through the REAL
// prebuilt sandbox-helper.exe and the bundled node - the Windows peer of
// sandbox-netns-forwarder.test.ts:
//   - --loopback-proxy: inside the AppContainer, 127.0.0.1:<port> reaches the
//     shell's --pipe-bridge (the egress broker's channel) while a direct
//     connection to the internet is refused; the forwarder dies with the
//     program (its port is free again);
//   - --loopback-inbound + --inbound-path: a listener inside (Claude Code's
//     OAuth callback) is reached from the host through the in-cage pipe with
//     the Linux header "<port>\n";
//   - a taken port -> exit 8;
//   - open-url.exe (the helper under that name, the agent's $BROWSER): one
//     OpenUrl request on the hook pipe, exit 0 only on the core's "ok";
//   - --grant-ancestors / --revoke-ancestors: one read-attributes ACE per
//     parent folder, idempotent; and, when this machine already carries the
//     grant for the real capability (C:\Users needs an elevated run once),
//     Windows PowerShell can Set-Location into the app folder from the cage;
//   - the hook channel: the REAL hook program in its exec form, caged, reaches
//     the TCP hook server through the pipe bridge (and gets its context back);
//     npm.cmd + node.exe run from the PATH.
// Skips off Windows or without the bundled node.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ensureWinCoreGrant,
  startPipeBridge,
  winCageProfileFor,
  winConfinedArgv,
  winGrantAncestors,
  winInboundPath,
  winRunScript,
  winRunViaPowerShell,
  winShimPath,
} from '../src/sandbox.ts';
import { startCallbackRelay, type CallbackRelay } from '../src/callback-relay.ts';
import { removeDir } from './helpers.ts';
import { computeScope } from '../src/containment.ts';
import { translator } from '../src/i18n.ts';
import { nodeInvocation, resolveNodeRuntime } from '../src/node-runtime.ts';
import {
  cmdLauncherScript,
  HOOK_SOCKET_ENV,
  hookExecCommand,
  startHookServer,
} from '../src/agent-hooks.ts';

const coreRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCH_DIR: Record<string, string> = { x64: 'win-x64', arm64: 'win-arm64' };
const helper = path.join(
  coreRoot,
  'native',
  'sandbox-helper',
  'prebuilt',
  ARCH_DIR[process.arch] ?? 'none',
  'sandbox-helper.exe',
);
/**
 * The capability the core gives the Claude Code cage (C:\Users carries it only
 * after an elevated run).
 */
const AGENT_CAP = 'tweakableAgentCage';
/**
 * A capability only these tests use, so their grants never widen a real cage.
 */
const TEST_CAP = 'tweakableHelperTest';
/**
 * The hook program, run from source by the bundled node (it strips the types).
 */
const HOOK_PROGRAM = path.join(coreRoot, 'src', 'claude-hook.ts');

function skipReason(): string | null {
  if (process.platform !== 'win32') return 'the AppContainer helper is Windows-only';
  if (!fs.existsSync(helper)) return `no prebuilt helper for arch "${process.arch}"`;
  if (!resolveNodeRuntime(coreRoot)) return 'no bundled node runtime for this machine/arch';
  const g = ensureWinCoreGrant(coreRoot);
  if (!g?.ok) return `the core install grant failed: ${g?.detail}`;
  return null;
}

/**
 * A free loopback port right now (the host and every AppContainer share the
 * port space).
 */
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function collect(p: ChildProcess): { out: () => string; exit: Promise<number | null> } {
  let out = '';
  p.stdout?.on('data', (d) => (out += d));
  p.stderr?.on('data', (d) => (out += d));
  return { out: () => out, exit: new Promise((r) => p.on('exit', (c) => r(c))) };
}

/**
 * A temp work folder for one test, removed after it (with retries: the cage
 * holds it for a moment after its program exits).
 */
function tmpWork(t: { after: (fn: () => Promise<void>) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeDir(dir));
  return dir;
}

/**
 * The shell-side pipe bridge exactly as the core starts it (it waits for the
 * ready line), for the cage of the app folder `work` (the same AppContainer
 * profile as winCageProfileFor(work)).
 */
function bridgeFor(work: string, port: number) {
  return startPipeBridge(
    coreRoot,
    computeScope('confined', { installDir: coreRoot, appLocationDir: work, scratchDir: work }),
    port,
  );
}

function nodeArgs(script: string): string[] {
  const rt = resolveNodeRuntime(coreRoot)!;
  // In the AppContainer node cannot stat the drive root: keep its realpath off
  // (agent-run.ts).
  return [rt.node, '--preserve-symlinks', '--preserve-symlinks-main', script];
}

test('e2e (Windows): --loopback-proxy reaches the pipe bridge, --loopback-inbound relays the callback in', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wfwd-');
  const profile = winCageProfileFor(work);
  const inbound = `tw-test-in-${process.pid}`;
  const portFile = path.join(work, 'port.txt');

  // The "broker": echoes what arrives, behind the shell-side --pipe-bridge.
  const broker = net.createServer((c) => c.once('data', (b) => c.end(`BROKER:${b}`)));
  await new Promise<void>((r) => broker.listen(0, '127.0.0.1', () => r()));
  const bridge = await bridgeFor(work, (broker.address() as net.AddressInfo).port);
  t.after(() => {
    bridge.close();
    broker.close();
  });
  const proxyPort = await freePort();

  const script = path.join(work, 'probe.cjs');
  fs.writeFileSync(
    script,
    `
const net = require('net'), fs = require('fs');
const log = (s) => console.log(s);
const d = net.connect(443, '1.1.1.1');
d.on('connect', () => log('DIRECT-OPEN')); d.on('error', (e) => log('DIRECT-' + e.code));
const p = net.connect(${proxyPort}, '127.0.0.1');
p.on('connect', () => p.write('hello')); p.on('data', (b) => log('PROXY ' + b));
p.on('error', (e) => log('PROXY-' + e.code));
const srv = net.createServer((c) => c.once('data', (b) => { log('INBOUND ' + String(b).trim()); c.end('CALLBACK-OK'); srv.close(); }));
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(portFile)}, String(srv.address().port)));
setTimeout(() => process.exit(0), 6000);
`,
  );
  const run = spawn(
    helper,
    [
      '--profile',
      profile,
      '--no-lpac',
      '--deny-tcp',
      '--rw',
      work,
      '--loopback-proxy',
      `${proxyPort}:${bridge.pipeName}`,
      '--loopback-inbound',
      inbound,
      '--',
      ...nodeArgs(script),
    ],
    { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const r = collect(run);

  // The callback, from the host: open the in-cage pipe, name the port, talk.
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++)
    await new Promise((res) => setTimeout(res, 50));
  assert.ok(fs.existsSync(portFile), `the caged program never listened: ${r.out()}`);
  const inPath = spawnSync(helper, ['--profile', profile, '--inbound-path', inbound], {
    encoding: 'utf8',
  }).stdout.trim();
  assert.match(inPath, /^\\\\\.\\pipe\\Sessions\\\d+\\AppContainerNamedObjects\\S-1-15-2-[\d-]+\\/);
  const answer = await new Promise<string>((res) => {
    const c = net.connect(inPath);
    let got = '';
    c.on('connect', () => c.write(`${fs.readFileSync(portFile, 'utf8')}\nping`));
    c.on('data', (b) => (got += b));
    c.on('close', () => res(got));
    c.on('error', (e) => res(`ERR ${e.message}`));
  });
  assert.equal(answer, 'CALLBACK-OK');

  assert.equal(await r.exit, 0, r.out());
  const out = r.out();
  assert.match(out, /PROXY BROKER:hello/, 'the proxy port must reach the bridge');
  assert.doesNotMatch(out, /DIRECT-OPEN/, 'a direct connection must stay refused');
  assert.match(out, /INBOUND ping/);
  // The forwarder ended with the program: its port can be taken again. Windows
  // may free it a moment after the helper exits (under a full parallel unit
  // run), so retry briefly - a forwarder that really outlives the program still
  // fails here.
  let lastError: unknown = null;
  for (let i = 0; i < 30; i++) {
    const again = net.createServer();
    lastError = await new Promise<unknown>((res) =>
      again.once('error', res).listen(proxyPort, '127.0.0.1', () => again.close(() => res(null))),
    );
    if (!lastError) break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(
    lastError,
    null,
    `the forwarder's port ${proxyPort} stayed taken after the program ended`,
  );
});

test('e2e (Windows): --loopback-proxy on a taken port fails with exit 8 and runs nothing', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wfwd8-');
  const hold = net.createServer();
  await new Promise<void>((r) => hold.listen(0, '127.0.0.1', () => r()));
  t.after(() => hold.close());
  const port = (hold.address() as net.AddressInfo).port;
  const marker = path.join(work, 'ran.txt');
  const script = path.join(work, 'mark.cjs');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
  const r = spawnSync(
    helper,
    [
      '--profile',
      winCageProfileFor(work),
      '--no-lpac',
      '--deny-tcp',
      '--rw',
      work,
      '--loopback-proxy',
      `${port}:tw-unused`,
      '--',
      ...nodeArgs(script),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 8, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /loopback forwarder: error listen/);
  assert.ok(!fs.existsSync(marker), 'the program must not run without its forwarder');
});

test('e2e (Windows): open-url.exe sends one OpenUrl on the hook pipe and exits 0 only on "ok"', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wurl-');
  const hookDir = path.join(work, 'hook');
  fs.mkdirSync(hookDir);
  const opener = path.join(hookDir, 'open-url.exe');
  fs.copyFileSync(helper, opener);
  const profile = winCageProfileFor(work);
  const seen: Array<Record<string, string>> = [];
  const hook = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      const msg = JSON.parse(buf.split('\n')[0]) as Record<string, string>;
      seen.push(msg);
      c.end(msg.token === 'good' && msg.event === 'OpenUrl' ? 'ok\n' : 'denied\n');
    });
  });
  await new Promise<void>((r) => hook.listen(0, '127.0.0.1', () => r()));
  const bridge = await bridgeFor(work, (hook.address() as net.AddressInfo).port);
  t.after(() => {
    bridge.close();
    hook.close();
  });
  const url =
    'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A5%2Fcallback&state=a"b\\c\u00e9';
  // Async: the stand-in hook server lives in THIS process and must keep
  // answering meanwhile.
  const open = (token: string) =>
    collect(
      spawn(
        helper,
        ['--profile', profile, '--no-lpac', '--deny-tcp', '--ro', hookDir, '--', opener, url],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TWEAKABLE_HOOK_SOCKET: bridge.pipePath,
            TWEAKABLE_HOOK_TOKEN: token,
          },
        },
      ),
    ).exit;
  assert.equal(await open('good'), 0);
  assert.equal(await open('bad'), 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, url, 'the URL must arrive byte-exact (quotes, backslash, non-ASCII)');
  assert.equal(seen[0].event, 'OpenUrl');
});

test('e2e (Windows): --grant-ancestors / --revoke-ancestors put one ACE per parent folder, idempotently', (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wanc-');
  const app = path.join(work, 'a', 'b');
  fs.mkdirSync(app, { recursive: true });
  const edit = (mode: string) =>
    spawnSync(helper, [mode, app, '--cap-name', TEST_CAP], { encoding: 'utf8' });
  t.after(() => void edit('--revoke-ancestors'));
  const g1 = edit('--grant-ancestors');
  // 0, or 7 when a folder above (C:\Users) needs admin; the folders we own are
  // done either way.
  assert.ok(g1.status === 0 || g1.status === 7, `${g1.stdout}${g1.stderr}`);
  assert.match(
    g1.stdout,
    new RegExp(`grant ok: ${path.join(work, 'a').replace(/\\/g, '\\\\')}\\r?\\n`),
  );
  assert.doesNotMatch(
    g1.stdout,
    new RegExp(`: ${app.replace(/\\/g, '\\\\')}\\r?\\n`),
    'the folder itself is not an ancestor',
  );
  const g2 = edit('--grant-ancestors');
  assert.match(
    g2.stdout,
    new RegExp(`grant ok \\(nothing to do\\): ${path.join(work, 'a').replace(/\\/g, '\\\\')}`),
  );
  const rv = edit('--revoke-ancestors');
  assert.match(rv.stdout, new RegExp(`revoke ok: ${path.join(work, 'a').replace(/\\/g, '\\\\')}`));
  assert.equal(
    spawnSync(helper, ['--grant-ancestors', app], { encoding: 'utf8' }).status,
    2,
    '--cap-name is required',
  );
});

test('e2e (Windows): with the capability + parent grants, PowerShell can Set-Location into the app folder', (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wloc-');
  // Not revoked afterwards on purpose: these are the grants the terminal itself
  // makes for any app under the temp folder, and revoking would also take them
  // off the user's own profile folders.
  const g = spawnSync(helper, ['--grant-ancestors', work, '--cap-name', AGENT_CAP], {
    encoding: 'utf8',
  });
  if (g.status === 7) return t.skip('C:\\Users lacks the one-time elevated grant on this machine');
  assert.equal(g.status, 0, `${g.stdout}${g.stderr}`);
  const ps = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const cmd = `try { Set-Location -LiteralPath '${work}' -ErrorAction Stop; 'LOC ' + (Get-Location).Path } catch { 'LOC-DENIED' }`;
  const run = (withCap: boolean) =>
    spawnSync(
      helper,
      [
        '--profile',
        winCageProfileFor(work),
        '--no-lpac',
        '--deny-tcp',
        '--rw',
        work,
        ...(withCap ? ['--cap-name', AGENT_CAP] : []),
        '--',
        ps,
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        cmd,
      ],
      { encoding: 'utf8', cwd: work },
    ).stdout;
  assert.match(run(true), new RegExp(`LOC ${work.replace(/\\/g, '\\\\')}`, 'i'));
  assert.match(run(false), /LOC-DENIED/, 'without the capability the parent grants do not apply');
});

test('e2e (Windows): the caged hook program (exec form) reaches the TCP hook server through the bridge; npm.cmd runs', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-whook-');
  const rt = resolveNodeRuntime(coreRoot)!;
  fs.mkdirSync(path.join(work, 'hooks'));
  const server = await startHookServer(path.join(work, 'hooks'), { tcp: true });
  const bridge = await bridgeFor(work, server.port!);
  t.after(() => {
    bridge.close();
    server.close();
  });
  const got: Array<[string, string | undefined]> = [];
  const reg = server.register((e, p) => {
    got.push([e, p]);
    return e === 'UserPromptSubmit' ? 'mode: hot' : undefined;
  });
  // Exactly what the --settings file makes Claude Code spawn (no shell), from
  // inside the cage.
  const exec = hookExecCommand(nodeInvocation(rt, 'node')!, HOOK_PROGRAM);
  const env = {
    ...process.env,
    ...reg.env,
    [HOOK_SOCKET_ENV]: bridge.pipePath,
  };
  const hook = (event: string) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(
        helper,
        [
          '--profile',
          winCageProfileFor(work),
          '--no-lpac',
          '--deny-tcp',
          '--rw',
          work,
          '--',
          exec.command,
          ...exec.args,
        ],
        { env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end(JSON.stringify({ hook_event_name: event, prompt: 'make it green' }));
    });
  const submit = await hook('UserPromptSubmit');
  assert.equal(submit.code, 0);
  assert.deepEqual(JSON.parse(submit.out), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'mode: hot' },
  });
  assert.deepEqual(await hook('Stop'), { code: 0, out: '' });
  assert.deepEqual(got, [
    ['UserPromptSubmit', 'make it green'],
    ['Stop', undefined],
  ]);

  // The agent's PATH: npm.cmd from the hook folder (through cmd.exe, in the
  // cage), node.exe itself.
  const bin = path.join(work, 'hooks', 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm.cmd'), cmdLauncherScript(nodeInvocation(rt, 'npm')!));
  const sys = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const r = spawnSync(
    helper,
    [
      '--profile',
      winCageProfileFor(work),
      '--no-lpac',
      '--deny-tcp',
      '--rw',
      work,
      '--',
      path.join(sys, 'cmd.exe'),
      '/d',
      '/c',
      'npm -v && node -p process.version',
    ],
    {
      encoding: 'utf8',
      cwd: work,
      env: {
        ...process.env,
        PATH: [bin, rt.binDir, sys].join(';'),
        USERPROFILE: work,
        APPDATA: work,
        LOCALAPPDATA: work,
        TEMP: work,
        TMP: work,
      },
    },
  );
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^\d+\.\d+\.\d+\r?\nv\d+\.\d+\.\d+/);
});

test('e2e (Windows): sign-in - the [::1] relay reaches the caged 127.0.0.1 callback through the in-cage pipe', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wsign-');
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: work,
    scratchDir: work,
  });
  const name = `tw-test-cb-${process.pid}`;
  const inbound = winInboundPath(coreRoot, scope, name);
  assert.ok(inbound, 'the in-cage pipe path');
  const portFile = path.join(work, 'port.txt');
  const script = path.join(work, 'cb.cjs');
  // Claude Code's sign-in listener: 127.0.0.1:<ephemeral>, answers the
  // browser's callback with a redirect and closes (Connection: close).
  fs.writeFileSync(
    script,
    `
const http = require('http'), fs = require('fs');
const srv = http.createServer((req, res) => {
  res.writeHead(302, { Location: 'https://example.com/ok?u=' + encodeURIComponent(req.url), Connection: 'close' });
  res.end(() => setTimeout(() => process.exit(0), 200));
});
srv.listen(0, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(portFile)}, String(srv.address().port)));
setTimeout(() => process.exit(0), 8000);
`,
  );
  const rt = resolveNodeRuntime(coreRoot)!;
  const argv = winConfinedArgv(
    coreRoot,
    scope,
    rt.node,
    ['--preserve-symlinks', '--preserve-symlinks-main', script],
    { loopbackInbound: name },
  );
  const child = spawn(argv.file, argv.args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = collect(child);
  // The cage holds the folder: the program must be gone before tmpWork removes
  // it. The relay is closed here too, not in an after-hook: a hook that throws
  // skips the later ones, and a relay left open keeps this file's process
  // alive (the test runner then waits for it forever).
  let relay: CallbackRelay | undefined;
  try {
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++)
      await new Promise((res) => setTimeout(res, 50));
    assert.ok(fs.existsSync(portFile), `the caged listener never started: ${run.out()}`);
    const port = Number(fs.readFileSync(portFile, 'utf8'));
    // The host cannot reach the caged listener directly (an AppContainer
    // refuses loopback from outside), and 127.0.0.1:<port> is taken in the
    // shared port space - hence the relay on [::1].
    const direct = await new Promise<string>((res) => {
      const c = net.connect(port, '127.0.0.1');
      c.setTimeout(2000, () => (c.destroy(), res('timeout')));
      c.on('connect', () => {
        c.write('GET /x HTTP/1.1\r\nHost: localhost\r\n\r\n');
        c.once('data', () => res('answered'));
      });
      c.on('close', () => res('closed'));
      c.on('error', (e) => res((e as NodeJS.ErrnoException).code ?? 'error'));
    });
    assert.notEqual(direct, 'answered', 'the host must not reach the caged listener directly');
    relay = await startCallbackRelay(port, inbound!, undefined, { ipv6Only: true });
    const reply = await new Promise<string>((res, rej) => {
      const c = net.connect(port, '::1');
      let got = '';
      c.on('connect', () =>
        c.write('GET /callback?code=abc HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'),
      );
      c.on('data', (b) => (got += b));
      c.on('end', () => res(got)); // a clean end, not a hang: the in-cage relay closes the pipe
      c.on('error', rej);
    });
    assert.match(reply, /^HTTP\/1\.1 302 Found/);
    assert.match(reply, /Location: https:\/\/example\.com\/ok\?u=%2Fcallback%3Fcode%3Dabc/);
    assert.equal(await run.exit, 0, run.out());
  } finally {
    relay?.close();
    child.kill();
    await run.exit;
  }
});

test('winRunScript: runas only when elevating, arguments pre-quoted, a declined prompt = 1223', () => {
  const s = winRunScript('C:\\h\\sandbox-helper.exe', ['--grant-ancestors', "C:\\a b\\it's"], true);
  assert.match(s, /\$si\.FileName = 'C:\\h\\sandbox-helper\.exe'/);
  assert.match(s, /\$si\.Arguments = '--grant-ancestors "C:\\a b\\it''s"'/);
  assert.match(s, /\$si\.Verb = 'runas'/);
  // Process.Start, not Start-Process (which drops the Win32 error code of a
  // declined prompt).
  assert.match(s, /\[System\.Diagnostics\.Process\]::Start\(\$si\)/);
  assert.doesNotMatch(s, /Start-Process/);
  assert.match(s, /NativeErrorCode -eq 1223\) \{ exit 1223 \}/);
  assert.doesNotMatch(winRunScript('x.exe', [], false), /runas/i);
});

test('e2e (Windows): winRunViaPowerShell passes the arguments intact and returns the exit code', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const work = tmpWork(t, 'tw-wps-');
  const out = path.join(work, 'argv.json');
  const script = path.join(work, "echo it's.cjs");
  fs.writeFileSync(
    script,
    `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2))); process.exit(7);`,
  );
  const args = [script, 'a b', "it's", 'plain', path.join(work, 'x y', 'z')];
  // Not elevated (no UAC in a test): the same script, without -Verb RunAs.
  const r = await winRunViaPowerShell(process.execPath, args, false);
  assert.equal(r.code, 7, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), args.slice(1));
});

test('e2e (Windows): winGrantAncestors reports the folders that need admin (C:\\Users) and grants the rest', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wga-');
  const app = path.join(work, 'app');
  fs.mkdirSync(app);
  t.after(() => void spawnSync(helper, ['--revoke-ancestors', app, '--cap-name', TEST_CAP]));
  // The test-only capability has never been granted on C:\Users (that takes an
  // elevated run).
  const g = await winGrantAncestors(coreRoot, [app], TEST_CAP, translator('en'));
  assert.equal(g.status, 'needs-admin', g.detail);
  assert.deepEqual(g.needsAdmin, [path.join(process.env.SystemDrive ?? 'C:', '\\', 'Users')]);
  assert.match(g.detail, new RegExp(`grant ok: ${work.replace(/\\/g, '\\\\')}`));
});

test('e2e (Windows): winConfinedArgv runs the program caged, its proxy port through the bridge', async (t) => {
  const why = skipReason();
  if (why) return t.skip(why);
  const work = tmpWork(t, 'tw-wcarg-');
  const scope = computeScope('confined', {
    installDir: coreRoot,
    appLocationDir: work,
    scratchDir: work,
  });
  const broker = net.createServer((c) => c.once('data', (b) => c.end(`BROKER:${b}`)));
  await new Promise<void>((r) => broker.listen(0, '127.0.0.1', () => r()));
  const bridge = await bridgeFor(work, (broker.address() as net.AddressInfo).port);
  t.after(() => {
    bridge.close();
    broker.close();
  });
  const port = await freePort();
  const script = path.join(work, 'p.cjs');
  const outside = path.join(os.homedir(), `tw-wcarg-${process.pid}.txt`);
  fs.writeFileSync(
    script,
    `
const net = require('net'), fs = require('fs');
try { fs.writeFileSync(${JSON.stringify(outside)}, 'x'); console.log('OUTSIDE-WRITTEN'); } catch { console.log('OUTSIDE-DENIED'); }
const p = net.connect(${port}, '127.0.0.1');
p.on('connect', () => p.write('hi')); p.on('data', (b) => { console.log('PROXY ' + b); process.exit(0); });
p.on('error', (e) => { console.log('PROXY-' + e.code); process.exit(1); });
`,
  );
  const rt = resolveNodeRuntime(coreRoot)!;
  const argv = winConfinedArgv(
    coreRoot,
    scope,
    rt.node,
    ['--preserve-symlinks', '--preserve-symlinks-main', script],
    { capName: TEST_CAP, loopbackProxy: { port, pipeName: bridge.pipeName } },
  );
  assert.ok(argv.args.includes('--deny-tcp'));
  // Then the cage-pipe-shim beside the helper, when shipped (sandbox.ts
  // winShimPath).
  const shim = winShimPath(coreRoot);
  assert.deepEqual(argv.args.slice(argv.args.indexOf('--cap-name'), argv.args.indexOf('--')), [
    '--cap-name',
    TEST_CAP,
    '--loopback-proxy',
    `${port}:${bridge.pipeName}`,
    ...(shim ? ['--shim', shim] : []),
  ]);
  const r = collect(spawn(argv.file, argv.args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(await r.exit, 0, r.out());
  assert.match(r.out(), /OUTSIDE-DENIED/);
  assert.match(r.out(), /PROXY BROKER:hi/);
  assert.equal(fs.existsSync(outside), false);
  assert.throws(
    () => winConfinedArgv(coreRoot, { ...scope, unconfined: true }, rt.node, []),
    /unconfined/,
  );
});
