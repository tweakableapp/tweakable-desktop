// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Codex terminal. With the OpenAI provider, Settings > AI
// offers "Codex terminal (allow ChatGPT plan)"; it replaces the chat with the
// terminal panel running OpenAI's Codex in the app's work tree - and it is the
// free path of a fresh install's "Connect an AI" screen where the core offers
// Codex. Proven end to end: that path (the consent card on first open, the
// choice shown in Settings), the consent card (nothing downloaded before the
// click), Codex launched by absolute path in the app folder inside the cage
// (its own empty network namespace, HOME / TMP in the run scratch, a write
// outside the app refused) with its own CODEX_HOME and no inherited OpenAI
// override, the measured flags (no daemon, our cage instead of its own sandbox,
// settings as -c overrides, our instructions ADDED as developer instructions),
// its turn hooks reaching the core (UserPromptSubmit / Stop, and Interrupt
// ending a turn), its $BROWSER opening only OpenAI's sign-in page, its sign-in
// callback port (1455) the only fixed port it may listen on, and a clean exit.
//
// The real Codex (a 330-450 MB download) is not used: a tiny FAKE `codex`
// script is placed at the exact path the core resolves for the installed copy
// (codex.ts), so the core's real "installed" path runs it. It records its env +
// argv, runs the hook commands from its `-c hooks.<Event>=...` arguments the
// way Codex does (hook JSON on stdin, through a shell), then exits with the
// code the test types. Codex is offered on Linux + macOS (not Windows yet). On
// macOS it signs in OUTSIDE the cage: the fake also answers `login status`
// (signed in = an auth.json in its CODEX_HOME) and plays `codex login`, so the
// spec proves the core's sign-in run (uncaged, a fresh CODEX_HOME, the login
// moved into codex-home, asked first - Enter runs it, Ctrl+C cancels - then the
// caged session), that a logout just ends the session, and that Start then
// signs in again.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  assistantPage,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  stagedAppDir,
  applyState,
  typeInTerminal,
  terminalReady,
  stubOpenExternal,
} from './core-harness';
import { tweakableDataRoot } from '../../src/app-location';
import {
  CODEX_READY_AFTER_ENTER_MS,
  CODEX_VERSION,
  codexBinaryPath,
  codexPaths,
  currentCodexPlatform,
} from '../../src/codex';

/**
 * The fake agent: records its env + argv in the app folder (its cwd), shows a
 * line, then reads commands: `turn [prompt]` / `stop` / `interrupt` run the
 * core's hook command for UserPromptSubmit (with the prompt) / Stop /
 * Interrupt, taken from its own `-c hooks.<Event>=[...]` argument; `browse` /
 * `browsebad` hand its $BROWSER OpenAI's sign-in page / another vendor's;
 * `bind` tries to listen on the sign-in port and on another fixed port;
 * `escape` tries to write OUTSIDE the cage (in /tmp); `kill` starts a command
 * and stops it; `signin` writes its login file, as Codex's own sign-in screen
 * does (the real one then shows "Signed in" until Enter); an empty line does
 * nothing; anything else exits with that code.
 */
const FAKE_CODEX = `#!/bin/sh
if [ "$1 $2 $3 $4" = '-c cli_auth_credentials_store="file" login status' ]; then
  [ -f "$CODEX_HOME/auth.json" ] && exit 0
  exit 1
fi
if [ "\${#}" -gt 0 ] && eval "last=\\\${$#}" && [ "$last" = login ]; then
  n=$(ls "$CODEX_HOME/../" | grep -c '^fake-login-env')
  env > "$CODEX_HOME/../fake-login-env-$n.txt"
  pwd -P > "$CODEX_HOME/../fake-login-cwd-$n.txt"
  printf '%s\\n' "$@" > "$CODEX_HOME/../fake-login-args-$n.txt"
  printf 'fake codex login\\n'
  read answer
  [ "$answer" = ok ] || exit 1
  printf 'token' > "$CODEX_HOME/auth.json"
  exit 0
fi
env > fake-agent-env.txt
readlink /proc/self/ns/net > fake-agent-netns.txt 2>/dev/null
printf '%s\\n' "$@" > fake-agent-args.txt
hook() {
  cmd=$(grep "^hooks\\.$1=" fake-agent-args.txt | sed 's/.*command="\\(.*\\)",timeout=.*/\\1/')
  printf '{"hook_event_name":"%s","turn_id":"t1","prompt":"%s"}' "$1" "$2" | sh -c "$cmd" > "fake-hook-out-$1.txt"
}
printf 'fake codex ready\\n'
while read line; do
  case "$line" in
    turn*) hook UserPromptSubmit "$(printf '%s' "\${line#turn}" | sed 's/^ *//')" ;;
    stop) hook Stop ;;
    interrupt) hook Interrupt ;;
    browse) "$BROWSER" 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=fake'
      printf '%s\\n' "$?" > fake-browse-ok.txt ;;
    browsebad) "$BROWSER" 'https://claude.com/cai/oauth/authorize?code=true'
      printf '%s\\n' "$?" > fake-browse-bad.txt ;;
    bind) for port in 1455 8099; do
        node -e 'const s=require("net").createServer().on("error",(e)=>console.log("BIND-"+e.code));s.listen(Number(process.argv[1]),"127.0.0.1",()=>{console.log("BIND-OK");s.close();});' "$port"
      done > fake-agent-bind.txt 2>&1 ;;
    escape) if printf x > /tmp/fake-tw-codex-escape.txt 2>/dev/null; then r=ALLOWED; else r=DENIED; fi
      printf '%s\\n' "$r" > fake-agent-escape.txt ;;
    kill) sleep 30 > /dev/null 2>&1 &
      k=$!
      if kill "$k" 2> /dev/null; then r=KILLED; wait "$k" 2> /dev/null; else r=REFUSED; fi
      printf '%s\\n' "$r" > fake-agent-kill.txt ;;
    signin) printf 'token' > "$CODEX_HOME/auth.json" ;;
    '') ;;
    *) exit "$line" ;;
  esac
done
`;

test('Codex terminal: Settings > AI "Codex terminal" runs Codex caged in the app folder', async () => {
  test.skip(process.platform === 'win32', 'Codex is not offered on Windows yet');
  const mac = process.platform === 'darwin';
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-codex-e2e-'));
  // Where the core (HOME=home, the runner's other env) installs Codex + keeps
  // its CODEX_HOME.
  const cx = codexPaths(tweakableDataRoot(process.platform, process.env, home));
  const plat = currentCodexPlatform();
  expect(plat).not.toBeNull();
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, { debugPort });
  const { sawMarker, dump } = collectOutput(app);
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);

    // A fresh install opens on the "Connect an AI" screen, whose free path here
    // is a ChatGPT account: picking it opens the Codex terminal's consent card,
    // not the chat.
    const screen = assistant.locator('section.cx');
    await screen.getByRole('button', { name: /A free ChatGPT account/ }).click({ timeout: 15_000 });
    await screen.getByRole('button', { name: 'Use my ChatGPT account' }).click();
    await expect(screen).toBeHidden();
    await expect(assistant.locator('.a-term-card')).toContainText(`Codex ${CODEX_VERSION}`, {
      timeout: 15_000,
    });
    await expect(assistant.locator('.a-body')).toBeHidden();

    // Settings > AI shows it as the choice: the OpenAI provider, billing "Codex
    // terminal" - which turns the built-in assistant's API helpers off.
    const settings = assistant.locator('.a-settings');
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(settings).toBeVisible();
    await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
    await expect(settings.locator('.a-rsel-btn')).toContainText('OpenAI');
    await expect(settings.getByLabel('Codex terminal (allow ChatGPT plan)')).toBeChecked();
    await settings.locator('select:has(option[value="xhigh"])').selectOption('xhigh');
    await expect(settings.getByText('runs in the assistant panel')).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    // Its version note (the same block as Claude Code's): nothing installed yet
    // (the pinned version comes first), its channel - the newest release out
    // for a week - not checked (automatic checks are off in the e2e suite - no
    // real download).
    const versionNote = settings.locator('.a-cc-version');
    await expect(versionNote).toContainText('Codex version');
    await expect(versionNote).toContainText(`Not installed yet: ${CODEX_VERSION}`);
    await expect(versionNote).toContainText('Newest release out for a week: not checked yet');
    await expect(versionNote).toContainText('Automatic checks are off');
    await expect(versionNote.getByRole('button', { name: 'Check for updates now' })).toBeEnabled();
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();

    // Not installed on this fresh machine: the consent card, nothing
    // downloaded.
    await expect(assistant.locator('.a-body')).toBeHidden();
    await expect(assistant.locator('.a-term-card')).toContainText(`Codex ${CODEX_VERSION}`);
    await assistant
      .getByRole('button', { name: 'Download and install Codex' })
      .click({ trial: true, timeout: 10_000 });
    expect(fs.existsSync(cx.toolsDir)).toBe(false);

    // "Install" the fake at the path the core resolves, then start it (New
    // chat: the consent card has no Start button).
    const bin = codexBinaryPath(cx.installDir, plat!);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, FAKE_CODEX, { mode: 0o755 });
    const appDir = stagedAppDir(home);
    const envFile = path.join(appDir, 'fake-agent-env.txt');
    const dataRoot = path.dirname(cx.configDir);
    const loginRecord = (kind: string, n: number) =>
      path.join(dataRoot, `fake-login-${kind}-${n}.txt`);
    const typeLine = (line: string) => typeInTerminal(assistant, line);
    await assistant.getByRole('button', { name: 'New conversation' }).click();
    await expect(assistant.locator('.a-term-card')).toHaveCount(0);
    await expect(assistant.locator('.a-term[data-running="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    if (mac) {
      // macOS: signed out (no auth.json) -> the panel ASKS first (the sign-in
      // opens the browser at once): nothing runs until Enter.
      await new Promise((r) => setTimeout(r, 1500));
      expect(fs.existsSync(loginRecord('args', 0))).toBe(false);
      await typeLine('');
      // Then Codex's own `codex login` runs, OUTSIDE the cage: a fresh
      // CODEX_HOME beside codex-home (also its working folder), the fixed
      // sign-in argv, none of the session's hooks / proxy / $BROWSER.
      expect(await poll(async () => fs.existsSync(loginRecord('args', 0)), 15_000), dump()).toBe(
        true,
      );
      const loginEnv = fs.readFileSync(loginRecord('env', 0), 'utf8');
      const loginHome = /^CODEX_HOME=(.*)$/m.exec(loginEnv)?.[1] ?? '';
      expect(path.dirname(loginHome)).toBe(dataRoot);
      expect(path.basename(loginHome)).toMatch(/^codex-login-/);
      expect(fs.readFileSync(loginRecord('cwd', 0), 'utf8').trim()).toBe(
        fs.realpathSync(loginHome),
      );
      expect(fs.readFileSync(loginRecord('args', 0), 'utf8').trim().split('\n')).toEqual([
        '-c',
        'cli_auth_credentials_store="file"',
        '-c',
        'check_for_update_on_startup=false',
        '-c',
        'features.plugins=false',
        '-c',
        'analytics.enabled=false',
        '-c',
        'feedback.enabled=false',
        'login',
      ]);
      expect(loginEnv).not.toMatch(/^(TWEAKABLE_HOOK_TOKEN|HTTPS_PROXY|BROWSER|OPENAI_[A-Z_]*)=/m);
      expect(loginEnv).toContain('SSL_CERT_FILE=/etc/ssl/cert.pem\n');
      expect(fs.existsSync(envFile)).toBe(false);
      // Signed in: the login is MOVED into codex-home (its folder gone), the
      // session starts caged.
      await typeLine('ok');
      expect(await poll(async () => fs.existsSync(envFile), 15_000), dump()).toBe(true);
      expect(fs.readFileSync(path.join(cx.configDir, 'auth.json'), 'utf8')).toBe('token');
      expect(fs.statSync(path.join(cx.configDir, 'auth.json')).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(loginHome)).toBe(false);
    }
    expect(await poll(async () => fs.existsSync(envFile), 15_000), dump()).toBe(true);
    // Whether a request may be pasted straight in (TerminalPanel `ready`):
    // Codex has no "prompt is up" event, but signed in it opens on its prompt -
    // ready at once; signed out (Linux: no auth.json) it shows its own sign-in
    // screen first - not ready, requests are held.
    const ready = (r: boolean) => terminalReady(assistant, r);
    await expect(ready(mac), mac ? 'signed in: ready' : 'signed out: not ready').toHaveCount(1, {
      timeout: 15_000,
    });
    if (!mac) {
      // Linux: it signs in on its own screen in the panel - its login file
      // comes first, then "Signed in" waits for an Enter (a paste there is
      // dropped): still not ready; the Enter that leaves it makes it ready
      // (codex.ts watchCodexSignInEnd).
      const authFile = path.join(cx.configDir, 'auth.json');
      await typeLine('signin');
      expect(await poll(async () => fs.existsSync(authFile), 10_000), dump()).toBe(true);
      await assistant.waitForTimeout(CODEX_READY_AFTER_ENTER_MS * 2);
      await expect(ready(false), 'signed in, on "Signed in": not ready').toHaveCount(1);
      await typeLine('');
      await expect(ready(true), 'past "Signed in": ready').toHaveCount(1, { timeout: 10_000 });
    }

    // Its env: its own CODEX_HOME, no OpenAI override, the hook channel, the
    // broker as its only network path, HOME / TMP in the run scratch, in its
    // OWN empty network namespace.
    const env = fs.readFileSync(envFile, 'utf8');
    expect(env).toContain(`CODEX_HOME=${cx.configDir}\n`);
    expect(env).not.toMatch(/^OPENAI_/m);
    expect(env).toMatch(/^TWEAKABLE_HOOK_TOKEN=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
    expect(env).toMatch(/^HOME=.*run-scratch$/m);
    expect(env).toContain('npm_config_ignore_scripts=true\n');
    expect(env).toMatch(/^BROWSER=.*tweakable-hooks-[^/\n]+\/open-url$/m);
    await expect(assistant.locator('.a-term-warn')).toHaveCount(0);
    if (mac) {
      // macOS: the system's root certificates (the Keychain is out of the
      // cage's reach).
      expect(env).toContain('SSL_CERT_FILE=/etc/ssl/cert.pem\n');
    } else {
      const netns = fs.readFileSync(path.join(appDir, 'fake-agent-netns.txt'), 'utf8').trim();
      expect(netns).toMatch(/^net:\[\d+\]$/);
      expect(netns).not.toBe(fs.readlinkSync('/proc/self/ns/net'));
    }

    // Its own config file trusts the app folder (no "Trust this folder?"
    // screen; the staged app has no git repo above it, so the folder itself is
    // the root).
    expect(fs.readFileSync(path.join(cx.configDir, 'config.toml'), 'utf8')).toContain(
      `[projects."${fs.realpathSync(appDir)}"]\ntrust_level = "trusted"\n`,
    );

    // Its argv: the measured flags, our instructions ADDED (filled in for
    // Codex), the effort, no model (empty = Codex's default).
    const argv = fs.readFileSync(path.join(appDir, 'fake-agent-args.txt'), 'utf8');
    for (const want of [
      '--no-daemon',
      '--dangerously-bypass-approvals-and-sandbox',
      '--dangerously-bypass-hook-trust',
      'check_for_update_on_startup=false',
      'cli_auth_credentials_store="file"',
      'features.plugins=false',
      'features.apps=false',
      'features.daemon_auto_start=false',
      'allow_login_shell=false',
      'mcp_servers.codex_worktrees={command="false",enabled=false}',
      'mcp_servers.codex_tui={command="false",enabled=false}',
      'project_root_markers=[]',
      'model_reasoning_effort="xhigh"',
    ]) {
      expect(argv.split('\n'), want).toContain(want);
    }
    expect(argv).toContain('developer_instructions="You are running inside Tweakable');
    expect(argv).toContain('(\\"Codex terminal\\")');
    expect(argv).toContain('limited to OpenAI');
    expect(argv).not.toContain('{{');
    expect(argv).not.toContain('model_instructions_file');
    expect(argv.split('\n')).not.toContain('-m');

    // The cage holds: a write outside the app folder is refused.
    const state = () => applyState(assistant);
    fs.rmSync('/tmp/fake-tw-codex-escape.txt', { force: true });
    await typeLine('escape');
    const escapeFile = path.join(appDir, 'fake-agent-escape.txt');
    expect(await poll(async () => fs.existsSync(escapeFile), 10_000), dump()).toBe(true);
    expect(fs.readFileSync(escapeFile, 'utf8').trim()).toBe('DENIED');
    expect(fs.existsSync('/tmp/fake-tw-codex-escape.txt')).toBe(false);

    // It can stop a command it started (macOS: its cage's signal rule,
    // agent-cli.ts macAgentProfileOpts).
    const killFile = path.join(appDir, 'fake-agent-kill.txt');
    await typeLine('kill');
    expect(await poll(async () => fs.existsSync(killFile), 10_000), dump()).toBe(true);
    expect(fs.readFileSync(killFile, 'utf8').trim()).toBe('KILLED');

    // Linux: its sign-in callback port is the one fixed port it may listen on.
    // macOS: it never listens (it signs in outside the cage).
    const bindFile = path.join(appDir, 'fake-agent-bind.txt');
    await typeLine('bind');
    expect(
      await poll(
        async () =>
          fs.existsSync(bindFile) && /BIND-.*\n.*BIND-/s.test(fs.readFileSync(bindFile, 'utf8')),
        15_000,
      ),
      dump(),
    ).toBe(true);
    expect(fs.readFileSync(bindFile, 'utf8').trim().split('\n')).toEqual(
      mac ? ['BIND-EPERM', 'BIND-EPERM'] : ['BIND-OK', 'BIND-EACCES'],
    );

    // Its turn hooks reach the core: a prompt makes it busy (with the prompt),
    // Stop ends the turn, and so does Interrupt (Codex's Esc).
    expect((await state()).terminalBusy).toBe(false);
    await typeLine('turn Make the list green');
    expect(await poll(async () => (await state()).terminalBusy, 15_000), dump()).toBe(true);
    // (A prompt it took: ready either way.)
    await expect(ready(true)).toHaveCount(1);
    await typeLine('stop');
    expect(await poll(async () => !(await state()).terminalBusy, 15_000), dump()).toBe(true);
    await typeLine('turn again');
    expect(await poll(async () => (await state()).terminalBusy, 15_000), dump()).toBe(true);
    await typeLine('interrupt');
    expect(await poll(async () => !(await state()).terminalBusy, 15_000), dump()).toBe(true);

    // Its $BROWSER: only OpenAI's sign-in page is opened (exit 0), another
    // vendor's is refused (exit 1). The real shell.openExternal is stubbed so
    // the test opens no browser.
    const opened = await stubOpenExternal(app);
    const browseOk = path.join(appDir, 'fake-browse-ok.txt');
    const browseBad = path.join(appDir, 'fake-browse-bad.txt');
    await typeLine('browse');
    await typeLine('browsebad');
    expect(await poll(async () => fs.existsSync(browseBad), 15_000), dump()).toBe(true);
    expect(fs.readFileSync(browseOk, 'utf8').trim()).toBe('0');
    expect(fs.readFileSync(browseBad, 'utf8').trim()).toBe('1');
    expect(await poll(async () => (await opened()).length === 1, 10_000)).toBe(true);
    expect((await opened())[0]).toMatch(/^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);

    if (mac) {
      // macOS: signed out (its /logout removes auth.json, then quits) - the
      // session just ends (no browser opening by itself); Start runs the
      // sign-in again, and a cancelled one ends it.
      fs.rmSync(path.join(cx.configDir, 'auth.json'));
      await typeLine('0');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Codex', {
        timeout: 15_000,
      });
      expect(fs.existsSync(loginRecord('args', 1))).toBe(false);
      // Start asks again; Ctrl+C there ends the session without running
      // anything.
      await assistant.locator('.a-term-start').click();
      await expect(assistant.locator('.a-term-start')).toHaveCount(0);
      await assistant.locator('.a-term .xterm').click();
      await assistant.keyboard.press('Control+C');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Codex', {
        timeout: 15_000,
      });
      expect(fs.existsSync(loginRecord('args', 1))).toBe(false);
      // Start + Enter: the sign-in runs again.
      await assistant.locator('.a-term-start').click();
      await expect(assistant.locator('.a-term-start')).toHaveCount(0);
      await typeLine('');
      expect(await poll(async () => fs.existsSync(loginRecord('args', 1)), 15_000), dump()).toBe(
        true,
      );
      await typeLine('fail');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Codex', {
        timeout: 15_000,
      });
      expect(fs.existsSync(path.join(cx.configDir, 'auth.json'))).toBe(false);
      expect(fs.readdirSync(dataRoot).filter((n) => n.startsWith('codex-login-'))).toEqual([]);
    } else {
      // A clean exit keeps the panel, with a Start button.
      await typeLine('0');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Codex', {
        timeout: 15_000,
      });
      // Signed in (an auth.json) at the next Start: ready at once, before any
      // prompt.
      fs.writeFileSync(path.join(cx.configDir, 'auth.json'), 'token');
      fs.rmSync(envFile, { force: true });
      await assistant.locator('.a-term-start').click();
      expect(await poll(async () => fs.existsSync(envFile), 15_000), dump()).toBe(true);
      await expect(ready(true), 'signed in: ready at once').toHaveCount(1, { timeout: 15_000 });
      await typeLine('0');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Codex', {
        timeout: 15_000,
      });
    }
  } finally {
    await appBrowser?.close().catch(() => {});
    await closeCore(app);
    fs.rmSync('/tmp/fake-tw-codex-escape.txt', { force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
