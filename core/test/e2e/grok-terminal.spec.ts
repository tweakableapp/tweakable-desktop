// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Grok Build terminal (xAI's own coding agent, grok.ts).
// Settings > AI > xAI Grok is free where the terminal is offered (no Pro pill;
// its API key stays Pro) and picks "Grok Build terminal" at once; that choice
// replaces the chat with the terminal panel. Proven end to end: the consent
// card (nothing downloaded before the click), Grok launched by absolute path
// in the app folder inside the cage (its own empty network namespace, HOME /
// TMP in the run scratch, a write outside refused, only ephemeral ports to
// listen on) with its own GROK_HOME, every off switch, no inherited GROK_ /
// XAI_ / CURSOR_ override, the measured flags (our rules ADDED with --rules,
// the removed tools, the effort), the hook file the core writes before the
// start (Grok loads hooks only from files) and its hooks reaching the core:
// UserPromptSubmit starts a turn, Stop / StopCancelled / StopFailure end it,
// the session-end Stop (no promptId) does not; the turn's context goes out on
// its FIRST tool call (PreToolUse), once - an apply-mode change made during
// the session reaches the next turn that calls a tool. Its $BROWSER opens only
// xAI's sign-in pages, and (Linux) the browser sign-in's callback (a random
// port in the cage) is relayed in from the host. On macOS it signs in OUTSIDE
// the cage (opening the browser crashes it there): signed out - a caged `grok
// models` says so -, the panel asks first, then `grok login --device-auth`
// runs uncaged in a fresh folder and its auth.json is moved into grok-home;
// the caged session runs zsh with the run scratch's .zshrc (the developer tools
// first). On Windows it runs in the AppContainer (its temp folder created in
// the run scratch first, the broker through the in-cage forwarder, the hooks +
// $BROWSER through pipes) and signs in inside it; the browser's callback comes
// in on [::1] (callback-relay.ts). A second test: the "Connect an AI" screen's
// Grok path picking the same choice as Settings, then the model dropdown
// filled by a CAGED `grok models` (the signed-in account's list), the picked
// model + effort reaching the next start.
//
// The real Grok (a 60 MB download) is not used: a tiny FAKE `grok` is placed
// at the exact path the core resolves for the installed copy (grok.ts), so the
// core's real "installed" path runs it. It answers `grok models` itself (a
// shell script: that run has no bundled node on its PATH); a session run
// hands over to a node fake beside it, which records its argv and reads
// commands typed in the panel. On Windows the fake is a grok.exe compiled here
// with the system's C# compiler (.NET Framework, part of Windows): it runs the
// bundled node on a Windows prelude (the shell script's part) + the same node
// fake. Everything it records goes to $GROK_HOME/fake/, outside the app folder
// - nothing there becomes a pending change (a Stop in hot mode would apply it).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import {
  launchCore,
  collectOutput,
  assistantPage,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  chooseAiProvider,
  aiProviderOption,
  stagedAppDir,
  removeHome,
  CORE_DIR,
} from './core-harness';
import { tweakableDataRoot } from '../../src/app-location';
import {
  GROK_DISALLOWED_TOOLS,
  GROK_HOOK_EVENTS,
  GROK_HOOK_FLAG,
  GROK_HOOK_TIMEOUT_S,
  GROK_MAC_SSH_HINT,
  GROK_OFF_ENV,
  GROK_TRUST_FILE,
  GROK_VERSION,
  grokBinaryPath,
  grokHookFilePath,
  grokPaths,
  grokTrustedFoldersWithTrust,
  currentGrokPlatform,
  tomlBasicString,
} from '../../src/grok';

const win = process.platform === 'win32';

/**
 * The data root of a core launched with HOME = `home` (app-location.ts
 * tweakableDataRoot): Windows' follows LOCALAPPDATA, which the harness points
 * into the test's home too (core-harness.ts coreLaunchEnv) - never the
 * machine's real one.
 */
function coreDataRoot(home: string): string {
  const env = win
    ? { ...process.env, LOCALAPPDATA: path.join(home, 'AppData', 'Local') }
    : process.env;
  return tweakableDataRoot(process.platform, env, home);
}

/**
 * Where the fake's `escape` command tries to write: outside the cage (Windows:
 * the user's real profile folder - the cage's HOME is the run scratch).
 */
const ESCAPE_FILE = win
  ? path.join(os.homedir(), 'fake-tw-grok-escape.txt')
  : '/tmp/fake-tw-grok-escape.txt';

/**
 * The fake `grok`: `grok models` prints the account's list (the shape of the
 * real one, grok.ts parseGrokModels - "not authenticated" without a token in
 * its auth.json) and records how it ran; `grok login --device-auth` (macOS:
 * the core's sign-in run outside the cage) records how it ran beside
 * GROK_HOME, prints a line, then waits for a typed answer: `ok` writes a token
 * into its auth.json and exits 0, anything else leaves an empty one (as an
 * interrupted real sign-in does) and exits 1; any other run records its env,
 * network namespace and working folder, then becomes the node fake
 * (FAKE_GROK_JS) beside it.
 */
const FAKE_GROK = `#!/bin/sh
out="$GROK_HOME/fake"
mkdir -p "$out"
if [ "$1" = models ]; then
  env > "$out/models-env.txt"
  readlink /proc/self/ns/net > "$out/models-netns.txt" 2>/dev/null
  printf '%s\\n' "$@" > "$out/models-args.txt"
  if grep -q token "$GROK_HOME/auth.json" 2>/dev/null; then
    printf 'You are logged in with grok.com.\\n\\n'
  else
    printf 'You are not authenticated.\\n\\n'
  fi
  printf 'Default model: grok-4.7\\n\\nAvailable models:\\n'
  printf '  * grok-4.7 (default)\\n  - grok-4.6\\n  - grok-code-2\\n'
  exit 0
fi
if [ "$1 $2" = 'login --device-auth' ]; then
  n=$(ls "$GROK_HOME/../" | grep -c '^fake-login-env')
  env > "$GROK_HOME/../fake-login-env-$n.txt"
  pwd -P > "$GROK_HOME/../fake-login-cwd-$n.txt"
  printf '%s\\n' "$@" > "$GROK_HOME/../fake-login-args-$n.txt"
  printf 'fake grok login\\n'
  read answer
  if [ "$answer" = ok ]; then
    printf '{"token":"t"}' > "$GROK_HOME/auth.json"
    exit 0
  fi
  printf '{}' > "$GROK_HOME/auth.json"
  exit 1
fi
env > "$out/env.txt"
readlink /proc/self/ns/net > "$out/netns.txt" 2>/dev/null
pwd -P > "$out/cwd.txt"
exec node "$(dirname "$0")/fake-grok.cjs" "$@"
`;

/**
 * The node fake: records its argv (JSON: --rules is multi-line), prints a
 * line, then runs the commands typed in the panel one at a time, appending
 * one JSON line per command to $GROK_HOME/fake/log.jsonl:
 *   start / turn <prompt> / tool / stop / stopend / cancel / fail - run our
 *     hook from $GROK_HOME/hooks/tweakable.json the way Grok does (exec form,
 *     the handler's env added, hook JSON on stdin) for SessionStart (its
 *     prompt is up: past the sign-in + trust screens) / UserPromptSubmit (a
 *     new promptId) / PreToolUse / Stop / Stop without a promptId (the
 *     session-end one) / StopCancelled / StopFailure, recording what it
 *     printed;
 *   browsebad / device - hand its $BROWSER another vendor's page / xAI's
 *     device-code page, recording the exit code;
 *   callback - listen on a random port, hand $BROWSER xAI's browser sign-in
 *     page with that port as its redirect, and answer whatever reaches it;
 *   bind - try to listen on an ephemeral port, then on a fixed one;
 *   escape - try to write OUTSIDE the cage (ESCAPE_FILE);
 *   a number - exit with that code.
 */
const FAKE_GROK_JS = `
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const http = require('http');
const readline = require('readline');
const out = path.join(process.env.GROK_HOME, 'fake');
fs.writeFileSync(path.join(out, 'args.json'), JSON.stringify(process.argv.slice(2)));
const log = (o) => fs.appendFileSync(path.join(out, 'log.jsonl'), JSON.stringify(o) + '\\n');
const hookFile = path.join(process.env.GROK_HOME, 'hooks', 'tweakable.json');
let promptId = null;
let seq = 0;
function hook(cmd, event, extra) {
  const entry = JSON.parse(fs.readFileSync(hookFile, 'utf8')).hooks[event][0].hooks[0];
  const input = JSON.stringify(Object.assign({ hook_event_name: event, sessionId: 's1' }, extra));
  const r = cp.spawnSync(entry.command, entry.args, {
    input,
    encoding: 'utf8',
    env: Object.assign({}, process.env, entry.env || {}),
    timeout: entry.timeout * 1000,
  });
  log({ cmd, event, status: r.status, out: (r.stdout || '').trim() });
}
function browse(url) {
  return cp.spawnSync(process.env.BROWSER, [url], { timeout: 10000 }).status;
}
function tryBind(port) {
  return new Promise((done) => {
    const s = net.createServer();
    s.on('error', (e) => done('BIND-' + e.code));
    s.listen(port, '127.0.0.1', () => s.close(() => done('BIND-OK')));
  });
}
async function run(line) {
  const word = line.split(' ')[0];
  const rest = line.slice(word.length).trim();
  if (word === 'start') {
    hook(word, 'SessionStart', {});
  } else if (word === 'turn') {
    promptId = 'p' + ++seq;
    hook(word, 'UserPromptSubmit', { prompt: rest, promptId });
  } else if (word === 'tool') {
    hook(word, 'PreToolUse', { promptId, toolName: 'read_file' });
  } else if (word === 'stop') {
    hook(word, 'Stop', { promptId });
  } else if (word === 'stopend') {
    hook(word, 'Stop', {});
  } else if (word === 'cancel') {
    hook(word, 'StopCancelled', { promptId });
  } else if (word === 'fail') {
    hook(word, 'StopFailure', { promptId });
  } else if (word === 'browsebad') {
    log({ cmd: word, status: browse('https://claude.com/cai/oauth/authorize?code=true') });
  } else if (word === 'signinscreen') {
    process.stdout.write(
      '\\x1b[5;10HApprove in your browser to finish signing in.\\x1b[7;30H\\x1b[1mWXYZ-2345\\x1b[0m\\r\\n',
    );
    log({ cmd: word });
  } else if (word === 'device') {
    log({ cmd: word, status: browse('https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH') });
  } else if (word === 'callback') {
    const server = http.createServer((req, res) => {
      log({ cmd: 'callback-hit', url: req.url });
      res.end('fake grok callback ' + req.url);
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const port = server.address().port;
    const redirect = encodeURIComponent('http://127.0.0.1:' + port + '/callback');
    const url =
      'https://auth.x.ai/oauth2/authorize?response_type=code&client_id=fake&redirect_uri=' +
      redirect + '&state=fake&referrer=grok-build';
    log({ cmd: word, port, status: browse(url) });
  } else if (word === 'bind') {
    log({ cmd: word, results: [await tryBind(0), await tryBind(8099)] });
  } else if (word === 'escape') {
    let r = 'DENIED';
    try {
      fs.writeFileSync(${JSON.stringify(ESCAPE_FILE)}, 'x');
      r = 'ALLOWED';
    } catch {}
    log({ cmd: word, result: r });
  } else if (/^[0-9]+$/.test(word)) {
    process.exit(Number(word));
  }
}
process.stdout.write('fake grok ready\\n');
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  queue = queue.then(() => run(line.trim()));
});
`;

/**
 * Windows: the shell script's part in node, run first (the same records; env
 * as `env` prints it, the working folder as the process sees it - the cage
 * cannot resolve the folders above it), then the node fake.
 */
const FAKE_GROK_WIN_PRELUDE = `
{
  const fs = require('fs');
  const path = require('path');
  const out = path.join(process.env.GROK_HOME, 'fake');
  fs.mkdirSync(out, { recursive: true });
  const env = '\\n' + Object.entries(process.env).map(([k, v]) => k + '=' + v).join('\\n') + '\\n';
  const argv = process.argv.slice(2);
  if (argv[0] === 'models') {
    fs.writeFileSync(path.join(out, 'models-env.txt'), env);
    fs.writeFileSync(path.join(out, 'models-args.txt'), argv.join('\\n') + '\\n');
    let signedIn = false;
    try {
      signedIn = fs.readFileSync(path.join(process.env.GROK_HOME, 'auth.json'), 'utf8').includes('token');
    } catch {}
    process.stdout.write(
      (signedIn ? 'You are logged in with grok.com.\\n\\n' : 'You are not authenticated.\\n\\n') +
        'Default model: grok-4.7\\n\\nAvailable models:\\n' +
        '  * grok-4.7 (default)\\n  - grok-4.6\\n  - grok-code-2\\n',
    );
    process.exit(0);
  }
  fs.writeFileSync(path.join(out, 'env.txt'), env);
  fs.writeFileSync(path.join(out, 'cwd.txt'), process.cwd() + '\\n');
}
`;

/**
 * Windows: grok.exe = this C# program (compiled by installFakeGrok): it runs
 * the bundled node on the fake beside it with its own command line's arguments
 * passed on verbatim (node then splits them as Grok's own runtime would),
 * stdio inherited, its exit code returned.
 */
function fakeGrokLauncherCs(node: string, script: string): string {
  const cs = (s: string) => `@"${s.replace(/"/g, '""')}"`;
  return `using System;
using System.Diagnostics;
class FakeGrok {
  static int Main() {
    string cl = Environment.CommandLine;
    int i = cl.StartsWith("\\"") ? cl.IndexOf('"', 1) + 1 : cl.IndexOf(' ');
    if (i < 0) i = cl.Length;
    var psi = new ProcessStartInfo(${cs(node)}, "\\"" + ${cs(script)} + "\\"" + cl.Substring(i));
    psi.UseShellExecute = false;
    var p = Process.Start(psi);
    p.WaitForExit();
    return p.ExitCode;
  }
}
`;
}

/**
 * One line of the node fake's log.
 */
type LogEntry = {
  cmd: string;
  event?: string;
  status?: number | null;
  out?: string;
  port?: number;
  url?: string;
  results?: string[];
  result?: string;
};

type ApplyState = { pending: boolean; count: number; applying: boolean; terminalBusy: boolean };

type Bridge = {
  assistant: { getConfig(): Promise<{ model: string; effort: string; provider: string }> };
};

/**
 * Put the fake at the installed copy's path (grok.ts grokBinaryPath).
 */
function installFakeGrok(installDir: string): string {
  const bin = grokBinaryPath(installDir, currentGrokPlatform()!);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const script = path.join(path.dirname(bin), 'fake-grok.cjs');
  if (!win) {
    fs.writeFileSync(script, FAKE_GROK_JS);
    fs.writeFileSync(bin, FAKE_GROK, { mode: 0o755 });
    return bin;
  }
  // Windows: the prelude + the node fake, started by a compiled grok.exe on
  // the bundled node (readable in the cage: the hooks run it there too).
  fs.writeFileSync(script, FAKE_GROK_WIN_PRELUDE + FAKE_GROK_JS);
  const node = path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin', 'node.exe');
  const source = path.join(path.dirname(bin), 'fake-grok.cs');
  fs.writeFileSync(source, fakeGrokLauncherCs(node, script));
  const netfx = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework']
    .map((d) => path.join(netfx, d, 'v4.0.30319', 'csc.exe'))
    .find((f) => fs.existsSync(f));
  if (!csc) throw new Error('no C# compiler (.NET Framework 4) on this Windows');
  const r = cp.spawnSync(csc, ['-nologo', `-out:${bin}`, source], { encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`could not compile the fake grok.exe: ${r.stdout}${r.stderr}`);
  return bin;
}

/**
 * Past the app's welcome dialog into the assistant, which a fresh install
 * opens on the "Connect an AI" screen.
 */
async function openAssistant(app: ElectronApplication, debugPort: number) {
  const conn = await connectAppPage(debugPort);
  const welcome = conn.page.getByRole('dialog');
  await expect(welcome).toBeVisible({ timeout: 15_000 });
  await welcome.locator('.ui-btn:not(.assistant)').click(); // "Explore first"
  await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
  expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000)).toBe(true);
  const assistant: Page = await assistantPage(app);
  return { browser: conn.browser, assistant };
}

/**
 * The assistant's Settings > AI.
 */
async function showAiSettings(assistant: Page) {
  await assistant.locator('button.a-icon[aria-label="Settings"]').click();
  await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
  const settings = assistant.locator('.a-settings').first();
  await expect(settings).toBeVisible();
  return settings;
}

/**
 * Past the app's welcome dialog and the assistant's "Connect an AI" screen
 * ("Not now"), into Settings > AI.
 */
async function openAiSettings(app: ElectronApplication, debugPort: number) {
  const { browser, assistant } = await openAssistant(app, debugPort);
  await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click({
    timeout: 15_000,
  });
  return { browser, assistant, settings: await showAiSettings(assistant) };
}

test('Grok Build terminal: Settings > AI > xAI runs Grok caged in the app folder', async () => {
  test.skip(!currentGrokPlatform(), 'Grok Build is not offered on this system');
  test.setTimeout(180_000);
  const mac = process.platform === 'darwin';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-grok-e2e-'));
  // Where the core (HOME=home) installs Grok + keeps its GROK_HOME.
  const gx = grokPaths(coreDataRoot(home));
  const rec = (name: string) => path.join(gx.configDir, 'fake', name);
  const debugPort = await freePort();
  // Overrides a user may have in their shell: none may reach Grok (grok.ts
  // isGrokOverrideEnv - an API key would bill it instead of the plan).
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: {
      XAI_API_KEY: 'xai-from-the-shell',
      GROK_CONFIG: '/nonexistent/overlay.toml',
      CURSOR_API_KEY: 'cursor-from-the-shell',
    },
  });
  const { sawMarker, dump } = collectOutput(app);
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const ui = await openAiSettings(app, debugPort);
    appBrowser = ui.browser;
    const { assistant, settings } = ui;
    const getConfig = () =>
      assistant.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    // Max chosen for the AI before (a level no Grok plan model has).
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    await effort.selectOption('max');
    expect(await poll(async () => (await getConfig()).effort === 'max', 10_000)).toBe(true);

    // No Pro here: xAI carries no Pro pill (its free way in is the terminal);
    // picking it selects the Grok Build terminal at once, and the API key
    // option carries the pill.
    await settings.locator('.a-rsel-btn').click();
    await expect(aiProviderOption(settings, 'xAI Grok').locator('.a-pro-pill')).toHaveCount(0);
    await settings.locator('.a-rsel-btn').click();
    await chooseAiProvider(settings, 'xAI Grok');
    await expect(settings.locator('.a-rsel-btn')).toContainText('xAI Grok');
    await expect(
      settings.getByLabel('Grok Build terminal (allow X Subscription plan)'),
    ).toBeChecked();
    await expect(
      settings.locator('label').filter({ hasText: 'Use my own API key' }).locator('.a-pro-pill'),
    ).toHaveCount(1);
    // Grok's own default model; Max moved down to the plan's top level, and
    // Effort offers the plan models' levels only.
    expect(await getConfig()).toMatchObject({ provider: 'xai', model: '', effort: 'xhigh' });
    await expect(settings.getByText('runs Grok Build')).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await expect(effort).toHaveValue('xhigh');
    expect(
      await effort
        .locator('option')
        .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);
    // Its version note: nothing installed yet (the pinned version first), its
    // channel not checked (automatic checks are off in the e2e suite).
    const versionNote = settings.locator('.a-cc-version');
    await expect(versionNote).toContainText('Grok Build version');
    await expect(versionNote).toContainText(`Not installed yet: ${GROK_VERSION}`);
    await expect(versionNote).toContainText("xAI's stable version for a week: not checked yet");
    await expect(versionNote).toContainText('Automatic checks are off');
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();

    // Not installed on this fresh machine: the consent card, nothing
    // downloaded.
    const card = assistant.locator('.a-term-card');
    await expect(card).toContainText('Use your X Subscription', { timeout: 15_000 });
    await expect(card).toContainText(`Grok Build ${GROK_VERSION}`);
    await expect(card).toContainText('/privacy');
    await expect(assistant.locator('.a-body')).toBeHidden();
    await assistant
      .getByRole('button', { name: 'Download and install Grok Build' })
      .click({ trial: true, timeout: 10_000 });
    expect(fs.existsSync(gx.toolsDir)).toBe(false);

    // "Install" the fake at the path the core resolves, then start it (New
    // chat: the consent card has no Start button).
    const bin = installFakeGrok(gx.installDir);
    const appDir = stagedAppDir(home);
    // Grok's trust store, as a user who once answered "No, quit" here (and
    // trusted another folder) leaves it.
    const trustFile = path.join(gx.configDir, GROK_TRUST_FILE);
    const otherTrust = '[folders."/elsewhere"]\ntrusted = true\ndecided_at = 1\n';
    fs.mkdirSync(gx.configDir, { recursive: true });
    fs.writeFileSync(
      trustFile,
      `${otherTrust}\n[folders.${tomlBasicString(fs.realpathSync(appDir))}]\ntrusted = false\ndecided_at = 2\n`,
    );
    const dataRoot = path.dirname(gx.configDir);
    const loginRecord = (kind: string, n: number) =>
      path.join(dataRoot, `fake-login-${kind}-${n}.txt`);
    const typeLine = async (line: string) => {
      await assistant.locator('.a-term .xterm').click();
      await assistant.keyboard.type(line);
      await assistant.keyboard.press('Enter');
    };
    await assistant.getByRole('button', { name: 'New conversation' }).click();
    await expect(card).toHaveCount(0);
    await expect(assistant.locator('.a-term[data-running="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    if (mac) {
      // macOS: signed out (a caged `grok models` says so) -> the panel ASKS
      // first (the sign-in opens the browser at once): nothing runs until
      // Enter.
      expect(await poll(async () => fs.existsSync(rec('models-args.txt')), 15_000), dump()).toBe(
        true,
      );
      await new Promise((r) => setTimeout(r, 1500));
      expect(fs.readFileSync(rec('models-args.txt'), 'utf8').trim()).toBe('models');
      expect(fs.readFileSync(rec('models-env.txt'), 'utf8')).toMatch(/^HOME=.*run-scratch$/m);
      expect(fs.existsSync(loginRecord('args', 0))).toBe(false);
      await typeLine('');
      // Then Grok's own device-code sign-in runs, OUTSIDE the cage: a fresh
      // GROK_HOME beside grok-home (also its working folder), a HOME of its
      // own in it, the fixed argv, every off switch, none of the session's
      // hooks / proxy / $BROWSER, no override from the shell.
      expect(await poll(async () => fs.existsSync(loginRecord('args', 0)), 15_000), dump()).toBe(
        true,
      );
      const loginEnv = fs.readFileSync(loginRecord('env', 0), 'utf8');
      const loginHome = /^GROK_HOME=(.*)$/m.exec(loginEnv)?.[1] ?? '';
      expect(path.dirname(loginHome)).toBe(dataRoot);
      expect(path.basename(loginHome)).toMatch(/^grok-login-/);
      expect(loginEnv).toContain(`\nHOME=${path.join(loginHome, 'home')}\n`);
      expect(fs.readFileSync(loginRecord('cwd', 0), 'utf8').trim()).toBe(
        fs.realpathSync(loginHome),
      );
      expect(fs.readFileSync(loginRecord('args', 0), 'utf8').trim().split('\n')).toEqual([
        'login',
        '--device-auth',
      ]);
      const loginLines = loginEnv.split('\n');
      for (const [k, v] of Object.entries(GROK_OFF_ENV)) expect(loginLines).toContain(`${k}=${v}`);
      expect(loginEnv).not.toMatch(
        /^(TWEAKABLE_HOOK_TOKEN|HTTPS_PROXY|BROWSER|XAI_[A-Z_]*|CURSOR_[A-Z_]*|GROK_CONFIG)=/m,
      );
      expect(fs.existsSync(rec('args.json'))).toBe(false);
      // Signed in: the login is MOVED into grok-home (its folder gone), the
      // session starts caged.
      await typeLine('ok');
      expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
      expect(fs.readFileSync(path.join(gx.configDir, 'auth.json'), 'utf8')).toBe('{"token":"t"}');
      expect(fs.statSync(path.join(gx.configDir, 'auth.json')).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(loginHome)).toBe(false);
    }
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    await expect(assistant.locator('.a-term-warn')).toHaveCount(0);

    // Not ready for a pasted request until its prompt is up (SessionStart).
    const ready = (r: boolean) => assistant.locator(`.a-term[data-ready="${r}"]`);
    await expect(ready(false)).toHaveCount(1);

    // The app folder trusted in its store before the start (no "Do you trust
    // the contents of this directory?" screen): the "No" answer turned into a
    // trusted entry, keyed on the real path; the other folder kept; 0600.
    const trust = fs.readFileSync(trustFile, 'utf8');
    expect(trust.startsWith(otherTrust)).toBe(true);
    const realApp = fs.realpathSync(appDir);
    expect(trust).toContain(`[folders.${tomlBasicString(realApp)}]\ntrusted = true\ndecided_at = `);
    expect(trust).not.toContain('decided_at = 2\n');
    expect(grokTrustedFoldersWithTrust(trust, realApp, 0), 'trusted: nothing left to write').toBe(
      null,
    );
    if (!win) expect(fs.statSync(trustFile).mode & 0o777).toBe(0o600);

    // Run by absolute path in the app folder.
    expect(fs.readFileSync(rec('cwd.txt'), 'utf8').trim()).toBe(fs.realpathSync(appDir));
    expect(fs.realpathSync(bin)).toBe(
      fs.realpathSync(path.join(gx.installDir, win ? 'grok.exe' : 'grok')),
    );

    // Its env: its own GROK_HOME, every off switch, no override inherited,
    // the hook channel, the broker as its only network path, HOME / TMP in
    // the run scratch, in its OWN empty network namespace.
    const env = fs.readFileSync(rec('env.txt'), 'utf8');
    expect(env).toContain(`GROK_HOME=${gx.configDir}\n`);
    for (const [k, v] of Object.entries(GROK_OFF_ENV)) expect(env).toContain(`\n${k}=${v}\n`);
    expect(env).not.toMatch(/^(XAI_|CURSOR_|GROK_CONFIG=)/m);
    expect(env).toMatch(/^TWEAKABLE_HOOK_TOKEN=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
    expect(env).toMatch(/^HOME=.*run-scratch$/m);
    expect(env).toContain('npm_config_ignore_scripts=true\n');
    // (Windows: the AppContainer helper copied as open-url.exe.)
    expect(env).toMatch(
      win
        ? /^BROWSER=.*tweakable-hooks-[^\\\n]+\\open-url\.exe$/m
        : /^BROWSER=.*tweakable-hooks-[^/\n]+\/open-url$/m,
    );
    if (mac) {
      // macOS: its shell tool on the system zsh, whose login run reads the
      // run scratch's .zshrc - the developer tools first; no SSL_CERT_FILE
      // (its TLS works caged as is).
      expect(env).toContain('\nSHELL=/bin/zsh\n');
      // A local SSH hint: its copies also go out as OSC 52 (grok.ts
      // GROK_MAC_SSH_HINT).
      expect(env).toContain(`\nSSH_CONNECTION=${GROK_MAC_SSH_HINT}\n`);
      expect(env).not.toMatch(/^SSL_CERT_FILE=/m);
      const scratch = /^HOME=(.*)$/m.exec(env)?.[1] ?? '';
      const developerDir = cp
        .spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8' })
        .stdout.trim();
      if (developerDir) {
        expect(fs.readFileSync(path.join(scratch, '.zshrc'), 'utf8')).toContain(
          `export PATH='${path.join(developerDir, 'usr', 'bin')}':"$PATH"\n`,
        );
      }
    } else if (win) {
      // Windows: the hook channel through a pipe (into the AppContainer), the
      // profile folders in the run scratch, and the AppContainer's own temp
      // folder there created before the start (grok.ts grokWinTempDir - else
      // every tool call fails).
      expect(env).toMatch(/^TWEAKABLE_HOOK_SOCKET=\\\\\.\\pipe\\.+$/m);
      const scratch = /^HOME=(.*)$/m.exec(env)?.[1] ?? '';
      expect(env).toContain(`\nUSERPROFILE=${scratch}\n`);
      // In an AppContainer, Windows points LOCALAPPDATA at the container's own
      // folder under the one given (<scratch>\AppData\Local\Packages\
      // <profile>\AC); its Temp, where Grok's sessions go, exists.
      const local = /^LOCALAPPDATA=(.*)$/m.exec(env)?.[1] ?? '';
      const packages = path.join(scratch, 'AppData', 'Local', 'Packages');
      expect(path.basename(local)).toBe('AC');
      expect(path.dirname(path.dirname(local)).toLowerCase()).toBe(packages.toLowerCase());
      expect(path.basename(path.dirname(local))).toMatch(/^tweakable\.cage\.[0-9a-f]{16}$/i);
      expect(fs.statSync(path.join(local, 'Temp')).isDirectory()).toBe(true);
    } else {
      const netns = fs.readFileSync(rec('netns.txt'), 'utf8').trim();
      expect(netns).toMatch(/^net:\[\d+\]$/);
      expect(netns).not.toBe(fs.readlinkSync('/proc/self/ns/net'));
    }

    // Its argv: the measured flags, the removed tools, our rules ADDED
    // (filled in for Grok, starting in manual mode), the effort, no model
    // (empty = Grok's default for the plan).
    const argv = JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    expect(argv.slice(0, 6)).toEqual([
      '--permission-mode',
      'bypassPermissions',
      '--sandbox',
      'off',
      '--no-memory',
      '--no-leader',
    ]);
    expect(flag('--disallowed-tools')).toBe(GROK_DISALLOWED_TOOLS.join(','));
    expect(flag('--reasoning-effort')).toBe('xhigh');
    expect(argv).not.toContain('-m');
    expect(argv).not.toContain('--continue');
    const rules = flag('--rules');
    expect(rules).toContain('You are running inside Tweakable');
    expect(rules).toContain('("Grok Build terminal")');
    expect(rules).toContain('limited to xAI');
    expect(rules).toContain('wait for me to apply (manual)');
    expect(rules).not.toContain('{{');

    // The hook file the core wrote before the start: our hook program (the
    // bundled node, exec form, `--grok`) on every event we listen to.
    const hookFile = JSON.parse(fs.readFileSync(grokHookFilePath(gx.configDir), 'utf8')) as {
      hooks: Record<
        string,
        Array<{ hooks: Array<{ type: string; command: string; args: string[]; timeout: number }> }>
      >;
    };
    expect(Object.keys(hookFile.hooks).sort()).toEqual([...GROK_HOOK_EVENTS].sort());
    for (const event of GROK_HOOK_EVENTS) {
      const [entry] = hookFile.hooks[event][0].hooks;
      expect(entry.type).toBe('command');
      expect(path.isAbsolute(entry.command)).toBe(true);
      expect(entry.args.at(-1)).toBe(GROK_HOOK_FLAG);
      expect(entry.args.at(-2)).toMatch(/claude-hook\.js$/);
      expect(entry.timeout).toBe(GROK_HOOK_TIMEOUT_S);
    }

    // Typed commands for the fake, each awaited through its log line.
    const entries = (): LogEntry[] =>
      fs.existsSync(rec('log.jsonl'))
        ? fs
            .readFileSync(rec('log.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as LogEntry)
        : [];
    const send = async (line: string): Promise<LogEntry> => {
      const word = line.split(' ')[0];
      const before = entries().filter((e) => e.cmd === word).length;
      await assistant.locator('.a-term .xterm').click();
      await assistant.keyboard.type(line);
      await assistant.keyboard.press('Enter');
      expect(
        await poll(async () => entries().filter((e) => e.cmd === word).length > before, 15_000),
        `the fake ran "${line}"` + dump(),
      ).toBe(true);
      return entries().filter((e) => e.cmd === word)[before];
    };
    const state = () =>
      assistant.evaluate(
        () =>
          (
            window as unknown as { shell: { getApplyState: () => Promise<ApplyState> } }
          ).shell.getApplyState() as Promise<ApplyState>,
      );
    const busy = async (want: boolean, why: string) =>
      expect(
        await poll(async () => (await state()).terminalBusy === want, 15_000),
        why + dump(),
      ).toBe(true);
    const setMode = (mode: 'hot' | 'manual') =>
      assistant.evaluate(
        (m) =>
          (
            window as unknown as { shell: { setApplyMode: (x: string) => Promise<unknown> } }
          ).shell.setApplyMode(m),
        mode,
      );

    // The cage holds: a write outside the app folder is refused, and (Linux)
    // it may listen on an ephemeral port (its browser sign-in's callback),
    // never a fixed one; macOS: it never listens (it signs in outside the
    // cage); Windows: it listens inside its AppContainer, which the host's
    // loopback cannot reach (only through the callback relay's pipe).
    fs.rmSync(ESCAPE_FILE, { force: true });
    expect((await send('escape')).result).toBe('DENIED');
    expect(fs.existsSync(ESCAPE_FILE)).toBe(false);
    expect((await send('bind')).results).toEqual(
      mac
        ? ['BIND-EPERM', 'BIND-EPERM']
        : win
          ? ['BIND-OK', 'BIND-OK']
          : ['BIND-OK', 'BIND-EACCES'],
    );

    // Its SessionStart (its prompt is up) makes the panel ready - no turn.
    expect(await send('start')).toMatchObject({ event: 'SessionStart', status: 0, out: '' });
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });
    expect((await state()).terminalBusy).toBe(false);

    // Its turn hooks reach the core: a prompt starts a turn; its hook prints
    // nothing (Grok drops a prompt hook's context). Stop ends the turn.
    const prompt = await send('turn Make the list green');
    expect(prompt).toMatchObject({ event: 'UserPromptSubmit', status: 0, out: '' });
    await busy(true, 'UserPromptSubmit starts a turn');
    // The turn's context (no apply-mode news yet) goes out on its first tool
    // call, if any; the second tool call of the turn gets nothing.
    const firstTool = await send('tool');
    expect(firstTool.status).toBe(0);
    expect(firstTool.out).not.toContain('apply mode');
    expect((await send('tool')).out).toBe('');
    // The session-end Stop (no promptId) is not the end of a turn: dropped.
    expect((await send('stopend')).status).toBe(0);
    await new Promise((r) => setTimeout(r, 1000));
    expect((await state()).terminalBusy, 'the session-end Stop must not end a turn').toBe(true);
    await send('stop');
    await busy(false, 'Stop ends the turn');

    // An apply-mode change during the session: a turn with no tool call
    // leaves it untold; the next turn's first tool call carries it, once.
    await setMode('hot');
    await send('turn no tools this time');
    await busy(true, 'a second turn');
    await send('stop');
    await busy(false, 'its Stop');
    await send('turn now read a file');
    await busy(true, 'a third turn');
    const told = await send('tool');
    const context = (
      JSON.parse(told.out ?? '') as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      }
    ).hookSpecificOutput;
    expect(context.hookEventName).toBe('PreToolUse');
    expect(context.additionalContext).toContain("The user changed the app's apply mode");
    expect(context.additionalContext).toContain('auto-apply (hot)');
    expect((await send('tool')).out).toBe('');
    // StopCancelled (Esc / Ctrl+C) and StopFailure (an API error) end a turn
    // too.
    await send('cancel');
    await busy(false, 'StopCancelled ends the turn');
    await setMode('manual');
    await send('turn once more');
    await busy(true, 'a fourth turn');
    expect((await send('tool')).out).toContain('wait for me to apply (manual)');
    await send('fail');
    await busy(false, 'StopFailure ends the turn');

    // Its $BROWSER: only xAI's sign-in pages are opened (exit 0), another
    // vendor's is refused (exit 1). Linux: the browser sign-in's callback port
    // (a random one, in the cage's own network namespace) is relayed in from
    // the host: what the browser sends there reaches Grok; Windows: the same
    // through the AppContainer's inbound pipe, on [::1] (callback-relay.ts).
    // (macOS: Grok opens the browser itself, outside the cage - the launcher is
    // still guarded.) The real shell.openExternal is stubbed so the test opens
    // no browser.
    await app.evaluate(({ shell }) => {
      const g = globalThis as unknown as { fakeOpened: string[] };
      g.fakeOpened = [];
      shell.openExternal = async (url: string) => {
        g.fakeOpened.push(url);
      };
    });
    const opened = () =>
      app.evaluate(() => (globalThis as unknown as { fakeOpened: string[] }).fakeOpened);
    expect((await send('browsebad')).status).toBe(1);
    if (!mac) {
      const signIn = await send('callback');
      expect(signIn.status).toBe(0);
      expect(await poll(async () => (await opened()).length === 1, 10_000), dump()).toBe(true);
      expect((await opened())[0]).toMatch(/^https:\/\/auth\.x\.ai\/oauth2\/authorize\?/);
      const host = win ? '[::1]' : '127.0.0.1';
      const callback = await fetch(`http://${host}:${signIn.port}/callback?code=c1&state=fake`);
      expect(await callback.text()).toBe('fake grok callback /callback?code=c1&state=fake');
      // (The core opens at most one sign-in page every 3 s.)
      await new Promise((r) => setTimeout(r, 3200));
    }
    const before = (await opened()).length;
    expect((await send('device')).status).toBe(0);
    expect(await poll(async () => (await opened()).length === before + 1, 10_000), dump()).toBe(
      true,
    );
    expect((await opened())[before]).toBe(
      'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH',
    );
    // Windows: Grok ignores $BROWSER there and shows only its code - the core
    // reads it off the screen and opens xAI's device page itself, once
    // (grok.ts grokDeviceCodeWatcher). Elsewhere its $BROWSER does that.
    await new Promise((r) => setTimeout(r, 3200));
    await send('signinscreen');
    await send('signinscreen');
    if (win) {
      expect(await poll(async () => (await opened()).length === before + 2, 10_000), dump()).toBe(
        true,
      );
      expect((await opened())[before + 1]).toBe(
        'https://accounts.x.ai/oauth2/device?user_code=WXYZ-2345',
      );
    }
    await new Promise((r) => setTimeout(r, 1000));
    expect((await opened()).length, 'one page per code, Windows only').toBe(before + (win ? 2 : 1));

    // A clean exit keeps the panel, with a Start button; Start runs it again
    // with the hook file rewritten (an edit by the agent does not survive).
    fs.writeFileSync(grokHookFilePath(gx.configDir), '{"hooks": {}}\n');
    fs.rmSync(rec('args.json'));
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.type('0');
    await assistant.keyboard.press('Enter');
    await expect(assistant.locator('.a-term-start')).toHaveText('Start Grok Build', {
      timeout: 15_000,
    });
    await assistant.locator('.a-term-start').click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    expect(
      Object.keys(
        (JSON.parse(fs.readFileSync(grokHookFilePath(gx.configDir), 'utf8')) as { hooks: object })
          .hooks,
      ).sort(),
    ).toEqual([...GROK_HOOK_EVENTS].sort());

    // History reopens the folder's LAST CONVERSATION by id (Grok records each
    // prompt with its session in sessions/<folder>/prompt_history.jsonl), not
    // the most recent session - which may be an empty one (--continue).
    const chatId = '01a23452-d2c9-7c30-b8bc-79e4adb3eed0';
    const sessions = path.join(gx.configDir, 'sessions', encodeURIComponent(realApp));
    fs.mkdirSync(path.join(sessions, chatId), { recursive: true });
    fs.mkdirSync(path.join(sessions, '01a23459-0ccf-7c42-8e2b-478bfc020f17'));
    fs.writeFileSync(
      path.join(sessions, 'prompt_history.jsonl'),
      JSON.stringify({ timestamp: '2026-12-02T01:17:05Z', session_id: chatId, prompt: 'p' }) + '\n',
    );
    fs.rmSync(rec('args.json'));
    await assistant.getByRole('button', { name: 'Conversation history' }).click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    const resumed = JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
    expect(resumed.slice(-2)).toEqual(['--resume', chatId]);
    expect(resumed).not.toContain('--continue');
    // Its prompt is up (SessionStart - else an exit now reads as History's
    // picker closed, and a fresh session starts); then a clean exit.
    expect((await send('start')).status).toBe(0);
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.type('0');
    await assistant.keyboard.press('Enter');
    await expect(assistant.locator('.a-term-start')).toHaveText('Start Grok Build', {
      timeout: 15_000,
    });

    if (mac) {
      // macOS, signed out (a /logout): Start asks again; Ctrl+C there ends the
      // session without running anything.
      fs.rmSync(path.join(gx.configDir, 'auth.json'));
      await assistant.locator('.a-term-start').click();
      await expect(assistant.locator('.a-term-start')).toHaveCount(0);
      await new Promise((r) => setTimeout(r, 1500));
      await assistant.locator('.a-term .xterm').click();
      await assistant.keyboard.press('Control+C');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Grok Build', {
        timeout: 15_000,
      });
      expect(fs.existsSync(loginRecord('args', 1))).toBe(false);
      // Start + Enter: the sign-in runs again; an interrupted one (its empty
      // auth.json, exit 1) is NOT moved in - the session just ends.
      await assistant.locator('.a-term-start').click();
      await expect(assistant.locator('.a-term-start')).toHaveCount(0);
      await new Promise((r) => setTimeout(r, 1500));
      await typeLine('');
      expect(await poll(async () => fs.existsSync(loginRecord('args', 1)), 15_000), dump()).toBe(
        true,
      );
      await typeLine('fail');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Grok Build', {
        timeout: 15_000,
      });
      expect(fs.existsSync(path.join(gx.configDir, 'auth.json'))).toBe(false);
      expect(fs.readdirSync(dataRoot).filter((n) => n.startsWith('grok-login-'))).toEqual([]);
    }
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    fs.rmSync(ESCAPE_FILE, { force: true });
    await removeHome(home);
  }
});

test('Grok Build terminal: the model dropdown lists the account’s models (caged `grok models`)', async () => {
  test.skip(!currentGrokPlatform(), 'Grok Build is not offered on this system');
  test.setTimeout(150_000);
  const mac = process.platform === 'darwin';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-grok-models-e2e-'));
  const gx = grokPaths(coreDataRoot(home));
  const rec = (name: string) => path.join(gx.configDir, 'fake', name);
  // Installed and signed in before the start: Settings reads its model list.
  installFakeGrok(gx.installDir);
  fs.mkdirSync(gx.configDir, { recursive: true });
  fs.writeFileSync(path.join(gx.configDir, 'auth.json'), '{"token":"t"}', { mode: 0o600 });
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const ui = await openAssistant(app, debugPort);
    appBrowser = ui.browser;
    const { assistant } = ui;
    const getConfig = () =>
      assistant.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    // The "Connect an AI" screen's Grok path (no Pro here): its steps, then
    // "Use my Grok subscription" picks the Grok Build terminal - the same
    // choice as Settings > AI (Grok's own default model, a plan effort) - and
    // the panel shows the terminal, not the chat.
    const screen = assistant.locator('section.cx');
    await screen.getByRole('button', { name: /A Grok subscription/ }).click({ timeout: 15_000 });
    await expect(screen).toContainText('confirming a code in your browser');
    await screen.getByRole('button', { name: 'Use my Grok subscription' }).click();
    await expect(screen).toBeHidden();
    expect(await getConfig()).toMatchObject({
      provider: 'xai',
      billing: 'grok-build',
      model: '',
      effort: 'high',
    });
    await expect(assistant.locator('.a-term')).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-body')).toBeHidden();

    const settings = await showAiSettings(assistant);
    await expect(settings.locator('.a-rsel-btn')).toContainText('xAI Grok');
    await expect(
      settings.getByLabel('Grok Build terminal (allow X Subscription plan)'),
    ).toBeChecked();

    // The list comes from `grok models` with the user's grok-home, run IN THE
    // CAGE (its own network namespace, fixed argv): the plan's models, plus
    // "Grok default" (naming Grok's own default) and "Other".
    const modelSelect = settings.getByRole('combobox', { name: 'Grok Build model' });
    await expect(modelSelect).toBeVisible({ timeout: 20_000 });
    const optionTexts = await modelSelect
      .locator('option')
      .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).text.trim()));
    expect(optionTexts).toEqual([
      'Grok default (recommended) - grok-4.7',
      'grok-4.7',
      'grok-4.6',
      'grok-code-2',
      'Other model name...',
    ]);
    expect(fs.readFileSync(rec('models-args.txt'), 'utf8').trim()).toBe('models');
    const modelsEnv = fs.readFileSync(rec('models-env.txt'), 'utf8');
    expect(modelsEnv).toContain(`GROK_HOME=${gx.configDir}\n`);
    expect(modelsEnv).toMatch(/^HOME=.*run-scratch$/m);
    if (!mac && !win) {
      const netns = fs.readFileSync(rec('models-netns.txt'), 'utf8').trim();
      expect(netns).toMatch(/^net:\[\d+\]$/);
      expect(netns).not.toBe(fs.readlinkSync('/proc/self/ns/net'));
    }
    // "Grok default" = no model saved.
    await expect(modelSelect).toHaveValue('');

    // A picked model + effort reach the next start (-m, --reasoning-effort).
    await modelSelect.selectOption('grok-4.6');
    expect(await poll(async () => (await getConfig()).model === 'grok-4.6', 10_000)).toBe(true);
    await settings.getByRole('combobox', { name: 'Effort' }).selectOption('xhigh');
    expect(await poll(async () => (await getConfig()).effort === 'xhigh', 10_000)).toBe(true);
    // "Other model name..." opens the free-text field.
    await expect(settings.getByRole('textbox', { name: 'Model name' })).toHaveCount(0);
    await modelSelect.selectOption({ label: 'Other model name...' });
    await expect(settings.getByRole('textbox', { name: 'Model name' })).toBeVisible();
    await assistant.getByRole('button', { name: 'Close settings' }).click();

    const argsFile = rec('args.json');
    const started = async () => {
      if (!fs.existsSync(argsFile)) return false;
      const argv = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
      return argv.includes('-m');
    };
    if (fs.existsSync(argsFile)) fs.rmSync(argsFile);
    await assistant.getByRole('button', { name: 'New conversation' }).click();
    expect(await poll(started, 15_000), dump()).toBe(true);
    const argv = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as string[];
    expect(argv[argv.indexOf('-m') + 1]).toBe('grok-4.6');
    expect(argv[argv.indexOf('--reasoning-effort') + 1]).toBe('xhigh');
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    await removeHome(home);
  }
});
