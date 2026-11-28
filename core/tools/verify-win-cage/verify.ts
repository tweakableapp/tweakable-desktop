// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// verify.ts - an on-Windows check of the agent cage with the real payload: run
// the BUNDLED node.exe INSIDE the AppContainer cage and do an `npm install`
// whose ONLY route to the registry is the named-pipe egress bridge
// (native/node/BUILD.md "Verify it runs confined").
// The helper's own probes check the file cage and the pipe bridge in isolation
// (--try-write / --try-bridge); this proves node + npm run confined and reach
// registry.npmjs.org only through broker -> pipe.
//
// What the real payload needs is in sandbox.ts / sandbox-helper-win.c /
// agent-run.ts / node-proxy-preload.cjs: --no-lpac, the DELETE right in rw
// grants, the win32 child env, the loader's --preserve-symlinks* flags + the
// preload's fs shims. Keep this harness runnable for re-verification (arm64
// hardware, helper rebuilds, node bumps).
//
// It drives the SAME code the shipping core runs: computeScope
// (containment.ts), egress-broker.start (egress-broker.ts), startPipeBridge +
// spawnConfined (sandbox.ts), resolveNodeRuntime + nodeInvocation
// (node-runtime.ts). The only thing it re-creates is the confined child's ENV,
// mirrored from agent-run.ts (childEnv / nodeProxyEnv) so a Windows env gap
// shows up here as it would in the agent's `run` tool.
//
// This runs OUTSIDE the cage (it IS the shell, standing up the broker +
// bridge), launched by the bundled node.exe via run.bat - so the machine needs
// no separately-installed node.
//
// Layout it expects (its own folder = the bundle assembled by build.mjs):
//   <thisDir>/verify.cjs
//   <thisDir>/native/sandbox-helper/prebuilt/win-x64/sandbox-helper.exe
//   <thisDir>/native/node/win-x64/bin/node.exe (+ npm under lib/node_modules)
//   <thisDir>/native/node-proxy-preload.cjs
//   <thisDir>/node_modules/undici
// By default it STAGES that folder to a LOCAL path (os.tmpdir(), or
// TWEAKABLE_VERIFY_ROOT) before caging, because a VM shared folder often cannot
// hold the per-path ACL grants the cage applies. Set TWEAKABLE_VERIFY_INPLACE=1
// to skip staging and cage in place.
//==============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type SpawnOptions } from 'node:child_process';

import { computeScope, type ContainmentScope } from '../../src/containment';
import {
  spawnConfined,
  startPipeBridge,
  probe,
  selfTestWrite,
  type PipeBridge,
} from '../../src/sandbox';
import { start as startBroker, type EgressBroker } from '../../src/egress-broker';
import { resolveNodeRuntime, nodeInvocation } from '../../src/node-runtime';

/**
 * The tiny, dependency-free package the caged npm fetches from
 * registry.npmjs.org.
 */
const TEST_PKG = 'left-pad';
const NPM_TIMEOUT_MS = 180_000;

/**
 * ---- small console helpers ------------------------------------------------
 */
const line = (s = ''): void => process.stdout.write(s + '\n');
const step = (s: string): void => line(`\n=== ${s} ===`);
const ok = (s: string): void => line(`  [ok]   ${s}`);
const bad = (s: string): void => line(`  [FAIL] ${s}`);
const info = (s: string): void => line(`  ${s}`);

// ---- env, mirrored from agent-run.ts (the real confined child env) --------
/**
 * Keep these in sync with agent-run.ts childEnv/nodeProxyEnv (the return type
 * differs: all-defined strings). agent-run.ts has the win passthrough + profile
 * redirect and the --preserve-symlinks* flags, so attempt A tests the real
 * shipping env; attempt B's extra winNpmEnv delta stays as a diagnostic
 * fallback in case the envs drift.
 */
const WIN_PASSTHROUGH_KEYS = [
  'SystemRoot',
  'windir',
  'SystemDrive',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
] as const;

function childEnv(
  appDir: string,
  scratchDir: string,
  proxyEnv: Record<string, string>,
): Record<string, string> {
  const home = scratchDir || appDir;
  const env: Record<string, string> = {
    ...proxyEnv,
    HOME: home,
    PWD: appDir,
    TMPDIR: home,
    LANG: 'C',
    LC_ALL: 'C',
    // As the core: npm lifecycle scripts never run under the cage
    // (src/agent-run.ts childEnv).
    npm_config_ignore_scripts: 'true',
  };
  if (process.platform === 'win32') {
    for (const k of WIN_PASSTHROUGH_KEYS) if (process.env[k]) env[k] = process.env[k] as string;
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    env.TEMP = home;
    env.TMP = home;
    env.npm_config_cache = path.join(home, 'npm-cache');
  }
  return env;
}

function nodeProxyEnv(installDir: string): Record<string, string> {
  const preload = path.join(installDir, 'native', 'node-proxy-preload.cjs');
  if (!fs.existsSync(preload)) return {};
  // win32: the loader's realpath lstats every ancestor incl. C:\, which the
  // AppContainer cannot stat, and internal modules capture fs.realpathSync at
  // bootstrap (before the preload can patch it) - so loader realpath must be
  // DISABLED via flags. The preload shims the runtime fs.realpath/lstat side.
  const flags = process.platform === 'win32' ? ' --preserve-symlinks --preserve-symlinks-main' : '';
  return { NODE_OPTIONS: `--require ${JSON.stringify(preload)}${flags}` };
}

/**
 * Attempt B's extra delta on top of the (win32-aware) faithful env. Redundant
 * while the two match - kept as the diagnostic fallback: if attempt A fails
 * while B passes, agent-run.ts childEnv has drifted from this set.
 */
function winNpmEnv(scratchDir: string): Record<string, string> {
  return {
    USERPROFILE: scratchDir,
    APPDATA: path.join(scratchDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(scratchDir, 'AppData', 'Local'),
    TEMP: scratchDir,
    TMP: scratchDir,
    npm_config_cache: path.join(scratchDir, 'npm-cache'),
  };
}

/**
 * ---- run a child to completion (streaming its output, own timeout) --------
 */
function runToEnd(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    const add = (b: Buffer): void => {
      const s = b.toString('utf8');
      out += s;
      process.stdout.write(s.replace(/^/gm, '    | '));
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, out: out + `\n[spawn error: ${e.message}]`, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, timedOut });
    });
  });
}

// ---- staging ---------------------------------------------------------------
/**
 * Copy the bundle's native/ + node_modules/undici + preload to a LOCAL root so
 * the cage's ACL grants apply (shared folders often can't hold them). Returns
 * the local installDir.
 */
function stage(srcDir: string): string {
  const inPlace = process.env.TWEAKABLE_VERIFY_INPLACE === '1';
  if (inPlace) {
    info(`in-place (TWEAKABLE_VERIFY_INPLACE=1): caging from ${srcDir}`);
    return srcDir;
  }
  const localRoot =
    process.env.TWEAKABLE_VERIFY_ROOT || path.join(os.tmpdir(), 'tweakable-cage-verify');
  info(`staging bundle -> ${localRoot} (set TWEAKABLE_VERIFY_INPLACE=1 to skip)`);
  const copyDir = (rel: string): void => {
    const from = path.join(srcDir, rel);
    const to = path.join(localRoot, rel);
    if (!fs.existsSync(from)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true, force: true });
    info(`  copied ${rel}`);
  };
  fs.mkdirSync(localRoot, { recursive: true });
  copyDir(path.join('native', 'node', 'win-x64'));
  copyDir(path.join('native', 'node', 'win-arm64'));
  copyDir(path.join('native', 'sandbox-helper'));
  copyDir(path.join('native', 'node-proxy-preload.cjs'));
  copyDir(path.join('node_modules', 'undici'));
  return localRoot;
}

function freshDir(p: string): string {
  fs.rmSync(p, { recursive: true, force: true });
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/**
 * ---- the npm-install-in-cage attempt --------------------------------------
 */
async function cagedNpmInstall(opts: {
  installDir: string;
  scope: ContainmentScope;
  broker: EgressBroker;
  bridge: PipeBridge;
  appDir: string;
  scratchDir: string;
  extraEnv: Record<string, string>;
  label: string;
}): Promise<boolean> {
  const { installDir, scope, broker, bridge, appDir, scratchDir, extraEnv, label } = opts;
  const rt = resolveNodeRuntime(installDir);
  if (!rt) {
    bad('resolveNodeRuntime returned null - the bundled win node is missing/incomplete.');
    return false;
  }
  const inv = nodeInvocation(rt, 'npm');
  if (!inv) {
    bad('nodeInvocation(npm) returned null.');
    return false;
  }
  const env: Record<string, string> = {
    ...childEnv(appDir, scratchDir, broker.proxyEnv() as unknown as Record<string, string>),
    ...inv.env, // OPENSSL_CONF
    TWEAKABLE_BROKER_PIPE: bridge.pipePath, // win: redial broker host:port over the pipe
    ...nodeProxyEnv(installDir), // NODE_OPTIONS=--require preload (+ win realpath flags)
    ...extraEnv,
  };
  const args = [
    ...inv.prefixArgs,
    'install',
    TEST_PKG,
    '--no-audit',
    '--no-fund',
    '--loglevel',
    'http',
  ];
  const spawnOpts: SpawnOptions = { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] };
  info(`(${label}) caged: node.exe npm install ${TEST_PKG}`);
  const child = spawnConfined(installDir, scope, inv.file, args, spawnOpts, {
    denyTcp: true,
    allowTcpPorts: [broker.address.port],
  });
  const r = await runToEnd(child, NPM_TIMEOUT_MS);
  const installed = fs.existsSync(path.join(appDir, 'node_modules', TEST_PKG, 'package.json'));
  if (r.timedOut) bad(`(${label}) npm install timed out after ${NPM_TIMEOUT_MS / 1000}s.`);
  info(`(${label}) exit=${r.code} signal=${r.signal ?? '-'} node_modules/${TEST_PKG}=${installed}`);
  return r.code === 0 && installed;
}

/**
 * ---- negative control: a direct socket from inside the cage must be refused -
 */
async function cagedDirectSocketDenied(opts: {
  installDir: string;
  scope: ContainmentScope;
  broker: EgressBroker;
  appDir: string;
  scratchDir: string;
}): Promise<boolean> {
  const { installDir, scope, broker, appDir, scratchDir } = opts;
  const rt = resolveNodeRuntime(installDir);
  const inv = rt && nodeInvocation(rt, 'node');
  if (!rt || !inv) {
    bad('cannot resolve bundled node for the negative test.');
    return false;
  }
  // Connect to a public IP:443 that is NOT the broker host:port, so the preload
  // does not redirect it to the pipe - a real direct socket the AppContainer
  // must have no capability for. CONNECTED => cage leaks; DENIED/timeout =>
  // cage holds.
  const script =
    "const net=require('node:net');" +
    "const s=net.connect(443,'1.1.1.1');" +
    's.setTimeout(4000);' +
    "s.on('connect',()=>{console.log('CONNECTED-LEAK');process.exit(3);});" +
    "s.on('timeout',()=>{console.log('DENIED timeout');process.exit(0);});" +
    "s.on('error',e=>{console.log('DENIED '+(e.code||e.message));process.exit(0);});";
  const env: Record<string, string> = {
    ...childEnv(appDir, scratchDir, broker.proxyEnv() as unknown as Record<string, string>),
    ...inv.env,
    ...nodeProxyEnv(installDir),
  };
  const child = spawnConfined(
    installDir,
    scope,
    inv.file,
    [...inv.prefixArgs, '-e', script],
    { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
    { denyTcp: true, allowTcpPorts: [broker.address.port] },
  );
  const r = await runToEnd(child, 15_000);
  const denied = r.code === 0 && /DENIED/.test(r.out) && !/CONNECTED-LEAK/.test(r.out);
  return denied;
}

async function main(): Promise<number> {
  const srcDir = __dirname;
  line('Tweakable - Windows AppContainer cage verification (node.exe + npm via pipe bridge)');
  line(`platform=${process.platform} arch=${process.arch}`);
  if (process.platform !== 'win32') {
    bad('This must run on Windows (win32). Run it on a Windows machine via run.bat.');
    return 2;
  }

  step('1. Stage bundle to a local (ACL-capable) path');
  const installDir = stage(srcDir);

  step('2. Probe the AppContainer cage (helper --check)');
  const p = probe(installDir);
  info(`mechanism=${p.mechanism.label} built=${p.built} available=${p.available}`);
  if (p.reason) info(`reason: ${p.reason}`);
  if (!p.available) {
    bad('AppContainer cage not available here - cannot run the confined install.');
    return 1;
  }
  ok('AppContainer cage is available.');

  step('3. Compute the Confined scope + start the egress broker');
  const workRoot = path.join(installDir, 'work');
  const appDir = freshDir(path.join(workRoot, 'app'));
  const scratchDir = freshDir(path.join(workRoot, 'scratch'));
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'cage-verify-app', version: '1.0.0', private: true }, null, 2) + '\n',
  );
  const scope = computeScope('confined', { installDir, appLocationDir: appDir, scratchDir });
  info(`scope.write=${JSON.stringify(scope.write)}`);
  info(`allow-list hosts=${JSON.stringify(scope.hosts)}`);
  if (!scope.hosts.includes('registry.npmjs.org')) {
    bad('registry.npmjs.org is not on the allow-list - npm install cannot reach the registry.');
    return 1;
  }
  const broker = await startBroker({ scope });
  ok(`broker listening on 127.0.0.1:${broker.address.port}`);

  step('4. Start the named-pipe egress bridge (helper --pipe-bridge)');
  let bridge: PipeBridge;
  try {
    bridge = await startPipeBridge(installDir, scope, broker.address.port);
  } catch (e) {
    bad(`startPipeBridge failed: ${e instanceof Error ? e.message : String(e)}`);
    await broker.close();
    return 1;
  }
  ok(`pipe bridge ready at ${bridge.pipePath} -> broker :${broker.address.port}`);

  let pass = false;
  let passLabel = '';
  try {
    // With LPAC off (--no-lpac, so node.exe can initialise winsock), the file
    // cage must be PROVEN under the regular AppContainer, not assumed: the
    // per-path ACL grants are then the whole file story. In-scope write must be
    // ALLOWED, %USERPROFILE% DENIED.
    step('5. File cage under the regular AppContainer (--no-lpac)');
    const inScope = await selfTestWrite(
      installDir,
      scope,
      path.join(appDir, 'cage-write-probe.txt'),
    );
    if (inScope.allowed) ok(`in-scope write ALLOWED (${inScope.detail || 'ok'})`);
    else bad(`in-scope write was DENIED - the cage over-blocks: ${inScope.detail}`);
    const profileDir = process.env.USERPROFILE || os.homedir();
    const denyTarget = path.join(profileDir, 'tweakable-cage-deny-probe.txt');
    const outScope = await selfTestWrite(installDir, scope, denyTarget);
    if (!outScope.allowed)
      ok(`out-of-scope write to %USERPROFILE% DENIED (${outScope.detail || 'denied'})`);
    else {
      bad(
        `out-of-scope write to %USERPROFILE% was ALLOWED - the file cage leaks: ${outScope.detail}`,
      );
      fs.rmSync(denyTarget, { force: true }); // remove the escaped probe file
    }
    const fileCageOk = inScope.allowed && !outScope.allowed;

    step('6. Caged `npm install` - attempt A (faithful agent-run env)');
    if (
      await cagedNpmInstall({
        installDir,
        scope,
        broker,
        bridge,
        appDir,
        scratchDir,
        extraEnv: {},
        label: 'A: faithful',
      })
    ) {
      pass = true;
      passLabel = 'A (faithful childEnv - no Windows changes needed)';
      ok('attempt A installed left-pad through the cage + pipe bridge.');
    } else {
      bad('attempt A did not install - retrying with the Windows npm cache/profile redirect.');
      freshDir(appDir);
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({ name: 'cage-verify-app', version: '1.0.0', private: true }, null, 2) +
          '\n',
      );
      step('6b. Caged `npm install` - attempt B (+ Windows USERPROFILE/APPDATA/cache -> scratch)');
      if (
        await cagedNpmInstall({
          installDir,
          scope,
          broker,
          bridge,
          appDir,
          scratchDir,
          extraEnv: winNpmEnv(scratchDir),
          label: 'B: +win npm env',
        })
      ) {
        pass = true;
        passLabel =
          'B (needs Windows npm env: USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/npm_config_cache -> scratch)';
        ok('attempt B installed left-pad through the cage + pipe bridge.');
        info('FINDING: agent-run.ts childEnv must add the winNpmEnv() vars on win32.');
      } else {
        bad('attempt B also failed - npm could not install through the pipe bridge.');
      }
    }

    step('7. Negative control - a direct socket from inside the cage must be refused');
    const denied = await cagedDirectSocketDenied({ installDir, scope, broker, appDir, scratchDir });
    if (denied)
      ok('direct socket to 1.1.1.1:443 was refused inside the cage (only the pipe works).');
    else {
      bad('a direct socket was NOT refused - the cage leaks direct egress.');
      pass = false;
    }
    if (!fileCageOk) {
      bad('file-cage assertion (step 5) failed - overall FAIL regardless of the npm result.');
      pass = false;
    }
  } finally {
    bridge.close();
    await broker.close();
  }

  step('RESULT');
  if (pass) {
    ok(
      `PASS - node.exe + npm install ran confined, reaching the registry ONLY via the pipe bridge.`,
    );
    info(`passing env: ${passLabel}`);
    return 0;
  }
  bad('FAIL - see the attempts above.');
  return 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    line(`\n[unexpected error] ${e instanceof Error ? e.stack || e.message : String(e)}`);
    process.exit(1);
  },
);
