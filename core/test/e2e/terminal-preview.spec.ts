// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the embedded agent terminal. With the Claude provider,
// Settings > AI offers "Claude Code terminal (allow subscription)" (a dev core
// wherever node-pty loads, terminal-preview.ts terminalOffered); choosing it
// replaces the chat with an xterm.js panel wired to a real pty in the core
// (terminal-preview.ts) that runs the coding-agent CLI
// - Claude Code - in the app's work tree, never a plain shell. Proven end to
//   end: the panel renders
// (WebGL canvas, no render error), a fresh machine gets the consent card
// (clickable, nothing downloaded), an installed Claude Code is launched by
// absolute path in the app folder with its own config dir + updates off + the
// Model / Effort from Settings, its turn hooks reach the core, a non-zero AND a
// clean exit keep the panel, Settings opens over it without ending the session,
// a crash of the pty host stops only the terminal (the core survives, a
// minidump is written), and picking another billing option brings the chat
// back.
//
// The real Claude Code (~240 MB download) is not used: a tiny FAKE `claude`
// script is placed at the exact path the core resolves for the installed copy
// (claude-code.ts), so the core's real "installed" path runs it. It records its
// env + cwd, then exits with the code the test types. Unix only (a script
// cannot stand in for claude.exe on Windows).
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  chooseAiProvider,
  devProSerial,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
  stagedAppDir,
  applyState,
  typeInTerminal,
  stubOpenExternal,
  expectAgentNetns,
  devNetnsGatedByAppArmor,
} from './core-harness';
import { tweakableDataRoot } from '../../src/app-location';
import {
  CLAUDE_CODE_VERSION,
  claudeBinaryPath,
  claudeCodePaths,
  currentClaudePlatform,
} from '../../src/claude-code';
import { nodeRuntimeDir } from '../../src/node-runtime';

/**
 * The dev crash reporter's minidumps (the harness points them at
 * <home>/crash-dumps; Crashpad's own subfolders below it).
 */
function listDumps(home: string): string[] {
  const root = path.join(home, 'crash-dumps');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.dmp')) out.push(path.join(d, e.name));
    }
  };
  walk(root);
  return out;
}

/**
 * The fake agent: records its env + argv in the app folder (its cwd), shows a
 * line, then reads commands (`auth ...` - the macOS core's `claude auth status`
 * check - answers nothing and records nothing): `turn [prompt]` / `stop` run
 * the core's hook command from the --settings file the way Claude Code does
 * (hook JSON on stdin) for UserPromptSubmit (with the prompt) / Stop, `edit`
 * writes a file OUTSIDE the watched src/, `npm` records what `npm --version` on
 * its PATH answers, `repro` what the throwaway app copy's command
 * (`tweakable-repro status`) answers + its exit code, `data` the same for
 * `tweakable-data schema` (what it may ask about the app's data), `datachange`
 * for a change request to that data (which waits for the user), `dataread` for
 * a read request (the user sees the rows, then shares them), `escape` tries
 * to write
 * OUTSIDE the cage (in /tmp) and records ALLOWED / DENIED, `kill` starts a
 * command, stops it and records KILLED / REFUSED, `readable <path>`
 * records whether it can read / write that file, a number exits with that code,
 * and any other line (a pasted request) is recorded in fake-agent-line.txt.
 * Like Claude Code, it runs its SessionStart hook once its prompt is up (the
 * panel then pastes requests straight in) - at once, or, with a fake-first-run
 * file in the app folder (a first-run screen, e.g. "Trust this folder?"), only
 * on a `trust` line. With a fake-raw-mode file it instead turns on bracketed
 * paste (as Claude Code does) and records every raw byte it receives (no line
 * editing).
 */
const FAKE_CLAUDE = `#!/bin/sh
[ "$1" = auth ] && exit 0
env > fake-agent-env.txt
readlink /proc/self/ns/net > fake-agent-netns.txt 2>/dev/null
printf '%s\\n' "$@" > fake-agent-args.txt
settings=""
if [ "$1" = "--settings" ]; then settings="$2"; fi
hook() {
  cmd=$(sed -n 's/.*"command": "\\([^"]*\\)".*/\\1/p' "$settings" | head -n 1)
  printf '{"hook_event_name":"%s","prompt":"%s"}' "$1" "$2" | sh -c "$cmd" > "fake-hook-out-$1.txt"
}
if [ -e fake-raw-mode ]; then
  hook SessionStart
  printf '\\033[?2004hfake claude raw\\n'
  stty raw -echo
  exec cat > fake-agent-raw.txt
fi
if [ -e fake-first-run ]; then printf 'fake first-run screen\\n'; else hook SessionStart; fi
printf 'fake claude ready\\n'
while read line; do
  case "$line" in
    trust) hook SessionStart ;;
    turn*) hook UserPromptSubmit "$(printf '%s' "\${line#turn}" | sed 's/^ *//')" ;;
    edit) printf 'edited outside src\\n' > fake-outside-src.txt ;;
    npm) npm --version > fake-agent-npm.txt 2>&1 ;;
    repro) tweakable-repro status > fake-agent-repro.tmp 2>&1; printf 'exit %s\\n' "$?" >> fake-agent-repro.tmp
      mv fake-agent-repro.tmp fake-agent-repro.txt ;;
    data) tweakable-data schema > fake-agent-data.tmp 2>&1; printf 'exit %s\\n' "$?" >> fake-agent-data.tmp
      mv fake-agent-data.tmp fake-agent-data.txt ;;
    datachange) printf 'DELETE FROM notes WHERE id < 0;\\n' > fake-request.sql
      tweakable-data change --title 'Remove nothing at all' --explanation 'A request from the terminal.' --file fake-request.sql > fake-agent-change.tmp 2>&1
      printf 'exit %s\\n' "$?" >> fake-agent-change.tmp
      mv fake-agent-change.tmp fake-agent-change.txt ;;
    dataread) tweakable-data read --title 'How many notes' --explanation 'A read from the terminal.' --sql 'SELECT count(*) AS n FROM notes' > fake-agent-read.tmp 2>&1
      printf 'exit %s\\n' "$?" >> fake-agent-read.tmp
      mv fake-agent-read.tmp fake-agent-read.txt ;;
    browse) "$BROWSER" 'https://claude.com/cai/oauth/authorize?code=true&state=fake'
      printf '%s\\n' "$?" > fake-browse-ok.txt ;;
    browsebad) "$BROWSER" 'https://example.com/cai/oauth/authorize?code=true'
      printf '%s\\n' "$?" > fake-browse-bad.txt ;;
    bind) for port in 0 8099; do
        node -e 'const s=require("net").createServer().on("error",(e)=>console.log("BIND-"+e.code));s.listen(Number(process.argv[1]),"127.0.0.1",()=>{console.log("BIND-OK");s.close();});' "$port"
      done > fake-agent-bind.txt 2>&1 ;;
    escape) if printf x > /tmp/fake-tw-cage-escape.txt 2>/dev/null; then r=ALLOWED; else r=DENIED; fi
      printf '%s\\n' "$r" > fake-agent-escape.txt ;;
    kill) sleep 30 > /dev/null 2>&1 &
      k=$!
      if kill "$k" 2> /dev/null; then r=KILLED; wait "$k" 2> /dev/null; else r=REFUSED; fi
      printf '%s\\n' "$r" > fake-agent-kill.txt ;;
    readable*) f=$(printf '%s' "\${line#readable}" | sed 's/^ *//;s/ *$//')
      if head -c 1 "$f" > /dev/null 2>&1; then r=READABLE; else r=UNREADABLE; fi
      if printf x >> "$f" 2>/dev/null; then w=WRITABLE; else w=READONLY; fi
      printf '%s %s %s\\n' "$r" "$w" "$f" > fake-agent-readable.txt ;;
    stop) hook Stop ;;
    ''|*[!0-9]*) printf '%s\\n' "$line" > fake-agent-line.txt ;;
    *) exit "$line" ;;
  esac
done
`;

/**
 * An 8x8 red PNG (base64), for the pasted-image check.
 */
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR42mP4z8CAFTEMLQkAKP8/wc53yE8AAAAASUVORK5CYII=';

test('terminal preview: Settings > AI "Claude Code terminal" runs Claude Code in the app folder', async () => {
  test.skip(process.platform === 'win32', 'the fake claude is a shell script');
  test.setTimeout(150_000);
  // The Claude Code terminal is a Pro feature (ai-pro.ts): the core runs with a
  // dev Pro serial.
  const serial = devProSerial();
  test.skip(
    !serial,
    'needs the dev serial signing key (.dev-keys/serial-signing.json or TWEAKABLE_SERIAL_SIGNING_KEY)',
  );
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-terminal-e2e-'));
  // Where the core (HOME=home, the runner's other env) installs Claude Code +
  // keeps its config.
  const cc = claudeCodePaths(tweakableDataRoot(process.platform, process.env, home));
  const plat = currentClaudePlatform();
  expect(plat).not.toBeNull();
  const debugPort = await freePort();
  const app: ElectronApplication = await launchCore(home, {
    debugPort,
    env: { TWEAKABLE_SERIAL: serial! },
  });
  const { sawMarker, dump } = collectOutput(app);
  let userData = '';
  let appBrowser: Browser | null = null;

  try {
    expect(await sawMarker('[app] backend listening on http://127.0.0.1', 90_000), dump()).toBe(
      true,
    );
    userData = await app.evaluate(({ app: a }) => a.getPath('userData'));

    const conn = await connectAppPage(debugPort);
    appBrowser = conn.browser;
    await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
    expect(await poll(async () => (await visibleWindowCount(app)) >= 1, 15_000), dump()).toBe(true);
    const assistant = await assistantPage(app);

    // Open the terminal: the chat steps aside, the xterm panel renders through
    // WebGL. Claude Code is not installed on this fresh machine: the consent
    // card shows, nothing is downloaded.
    // The mode is a billing choice of the Claude provider in Settings > AI.
    const settings = assistant.locator('.a-settings');
    const openAiSettings = async () => {
      await assistant.locator('button.a-icon[aria-label="Settings"]').click();
      await expect(settings).toBeVisible();
      await assistant.locator('.a-set-nav-item').filter({ hasText: /^AI$/ }).click();
    };
    const closeSettings = async () => {
      await assistant.getByRole('button', { name: 'Close settings' }).click();
      await expect(settings).toBeHidden();
    };
    await openAiSettings();
    await chooseAiProvider(settings, 'Claude (Anthropic)');
    await settings.locator('select:has(option[value="xhigh"])').selectOption('xhigh');
    await settings.getByText('Claude Code terminal (allow subscription)').click();
    // Its version note: nothing installed yet (the pinned version comes first),
    // the stable channel not checked (automatic checks are off in the e2e
    // suite - no real download).
    const versionNote = settings.locator('.a-cc-version');
    await expect(versionNote).toContainText(`Not installed yet: ${CLAUDE_CODE_VERSION}`);
    await expect(versionNote).toContainText('not checked yet');
    await expect(versionNote).toContainText('Automatic checks are off');
    await expect(versionNote.getByRole('button', { name: 'Check for updates now' })).toBeEnabled();
    // The built-in assistant's API-only helpers are hidden in this mode.
    await expect(settings.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await closeSettings();
    await expect(assistant.locator('.a-body')).toBeHidden();
    await expect(assistant.locator('.a-term .xterm canvas').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(assistant.locator('.a-term-error')).toHaveCount(0);
    // Clickable, not just visible: a trial click fails if xterm's own layers
    // cover the card.
    await assistant
      .getByRole('button', { name: 'Download and install Claude Code' })
      .click({ trial: true, timeout: 10_000 });
    expect(fs.existsSync(cc.toolsDir)).toBe(false);

    // "Install" the fake at the path the core resolves, then start it: the core
    // launches it. The first time through the toolbar's New chat (the consent
    // card has no Start button), then through the Start button the panel shows
    // over a stopped agent.
    const bin = claudeBinaryPath(cc.installDir, plat!);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, FAKE_CLAUDE, { mode: 0o755 });
    const envFile = path.join(stagedAppDir(home), 'fake-agent-env.txt');
    const running = assistant.locator('.a-term[data-running="true"]');
    const startBtn = assistant.locator('.a-term-start');
    const startAgent = async (button = startBtn) => {
      fs.rmSync(envFile, { force: true });
      await button.click();
      await expect(assistant.locator('.a-term-card')).toHaveCount(0);
      await expect(running).toHaveCount(1, { timeout: 15_000 });
      await expect(startBtn).toHaveCount(0);
      expect(await poll(async () => fs.existsSync(envFile), 15_000), dump()).toBe(true);
    };
    // No Start button over the consent card: nothing has run yet.
    await expect(startBtn).toHaveCount(0);
    // (Its first start shows a first-run screen - see the held requests below.)
    const firstRun = path.join(stagedAppDir(home), 'fake-first-run');
    fs.writeFileSync(firstRun, '');
    await startAgent(assistant.getByRole('button', { name: 'New conversation' }));

    // It ran in the app folder (the env file landed there) with Claude Code's
    // isolation env.
    const env = fs.readFileSync(envFile, 'utf8');
    expect(env).toContain(`CLAUDE_CONFIG_DIR=${cc.configDir}\n`);
    expect(env).toContain('DISABLE_UPDATES=1\n');
    expect(env).toContain('TERM=xterm-256color\n');
    expect(env).toMatch(/^TWEAKABLE_HOOK_SOCKET=.+$/m);
    expect(env).toMatch(/^TWEAKABLE_HOOK_TOKEN=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^PATH=[^\n]*tweakable-hooks-[^/\n]+\/bin:/m);
    // In the cage (Linux): its only network path is its egress broker, its HOME
    // / TMP the agent's run scratch (the user's home is outside the cage), and
    // the panel shows no "not sandboxed" warning.
    if (process.platform === 'linux') {
      expect(env).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
      expect(env).toMatch(/^HOME=.*run-scratch$/m);
      expect(env).toContain('npm_config_ignore_scripts=true\n');
      await expect(assistant.locator('.a-term-warn')).toHaveCount(0);
      // ... in its OWN empty network namespace (the helper's --netns: no route
      // anywhere, no UDP; HTTPS_PROXY's 127.0.0.1 port is the helper's
      // forwarder to the broker's unix socket).
      const agentNetns = fs
        .readFileSync(path.join(stagedAppDir(home), 'fake-agent-netns.txt'), 'utf8')
        .trim();
      expectAgentNetns(agentNetns);
    }
    // Launched with our hook settings + the Model / Effort from Settings > AI.
    const argv = fs
      .readFileSync(path.join(stagedAppDir(home), 'fake-agent-args.txt'), 'utf8')
      .trim()
      .split('\n');
    expect(argv[0]).toBe('--settings');
    expect(argv.slice(2)).toEqual(
      expect.arrayContaining([
        // Only our config folder's settings (no project / local .claude files)
        // ...
        '--setting-sources',
        'user',
        // ... and the app's AGENTS.md comes through our appended prompt file
        // instead of CLAUDE.md.
        '--append-system-prompt-file',
        path.join(cc.configDir, 'tweakable-app-instructions.md'),
        '--model',
        '--effort',
        'xhigh',
      ]),
    );
    // The folder of the files the user pastes / drops: Claude Code reads them
    // without asking.
    const addDir = argv[argv.indexOf('--add-dir') + 1];
    expect(addDir).toMatch(/[/\\]terminal-uploads$/);
    // Our instructions for Claude Code: its built-in contract, the apply mode,
    // the technical level, then the app's own AGENTS.md.
    const appended = fs.readFileSync(
      path.join(cc.configDir, 'tweakable-app-instructions.md'),
      'utf8',
    );
    expect(appended).toContain('You are running inside Tweakable');
    expect(appended).toContain('Current apply mode:');
    expect(appended).toContain('# Who you are talking to');
    expect(appended).toContain("# This app's instructions (AGENTS.md)");
    expect(appended).toContain('APP INSTRUCTIONS');
    expect(fs.existsSync(cc.configDir)).toBe(true);
    await assistant.screenshot({ path: path.join(__dirname, 'artifacts', 'terminal-preview.png') });

    // The agent's turn hooks (agent-hooks.ts + agent-turn.ts) reach the core: a
    // turn makes the core busy, an edit OUTSIDE src/ (no watcher) only becomes
    // pending when the turn's Stop hook arrives, and while a turn runs Review
    // is inert. An Esc with no output after it (an interrupt: no hook fires)
    // ends the turn.
    const state = () => applyState(assistant);
    const typeLine = (line: string) => typeInTerminal(assistant, line);
    expect((await state()).terminalBusy).toBe(false);

    // The app folder is pre-trusted in Claude Code's .claude.json (no "Trust
    // this folder?" screen).
    const claudeJson = JSON.parse(
      fs.readFileSync(path.join(cc.configDir, '.claude.json'), 'utf8'),
    ) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> };
    expect(claudeJson.projects[fs.realpathSync(stagedAppDir(home))]?.hasTrustDialogAccepted).toBe(
      true,
    );
    // While the agent shows a first-run screen (no SessionStart yet), whose
    // menu would swallow a paste, an app's request is HELD, with Settings open
    // or not, and the user pastes it.
    const held = assistant.locator('.a-term-held');
    const pasteBtn = held.getByRole('button', { name: 'Paste into Claude Code' });
    const ideas = conn.page.locator('button.idea');
    // (A fresh install's welcome dialog covers the app first: "Explore first".)
    const welcome = conn.page.getByRole('dialog');
    if (await welcome.count()) await welcome.locator('.ui-btn:not(.assistant)').click();
    await expect(welcome).toHaveCount(0);
    await conn.page.locator('#tab-ideas').click();
    await expect(ideas.first()).toBeVisible({ timeout: 15_000 });
    const idea0 = (await ideas.nth(0).innerText()).trim();
    await ideas.nth(0).click();
    await expect(held, 'held on a first-run screen').toContainText(idea0, { timeout: 15_000 });
    await expect(held).toContainText('to paste once Claude Code shows its prompt');
    await expect(pasteBtn).toBeEnabled();
    await held.getByRole('button', { name: 'Forget this request' }).click();
    await expect(held).toHaveCount(0);
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await expect(settings).toBeVisible();
    const idea1 = (await ideas.nth(1).innerText()).trim();
    await ideas.nth(1).click();
    await expect(settings, 'Settings closes').toBeHidden({ timeout: 15_000 });
    await expect(held, 'still held after Settings closed').toContainText(idea1);
    await pasteBtn.click();
    await expect(held, "the user's paste empties the bar").toHaveCount(0);
    // (Clear the fake's line: the paste sits in it, not submitted.)
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Control+U');
    // Past the first-run screen (its SessionStart hook): a request goes
    // straight into the prompt.
    fs.rmSync(firstRun);
    await typeLine('trust');
    await expect(assistant.locator('.a-term[data-ready="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    const lineFile = path.join(stagedAppDir(home), 'fake-agent-line.txt');
    fs.rmSync(lineFile, { force: true });
    const idea2 = (await ideas.nth(2).innerText()).trim();
    await ideas.nth(2).click();
    // (No bar comes; once the paste had time to land in the fake's line, Enter
    // submits that line to it, which records it - an Enter before the paste
    // would record an empty line and fail.)
    await new Promise((r) => setTimeout(r, 2000));
    await expect(held).toHaveCount(0);
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Enter');
    expect(await poll(async () => fs.existsSync(lineFile), 15_000), dump()).toBe(true);
    expect(fs.readFileSync(lineFile, 'utf8').trim(), 'pasted once the agent is ready').toBe(idea2);
    await expect(held).toHaveCount(0);

    // A change of apply mode during the session reaches the agent on its NEXT
    // prompt, once: the core answers the UserPromptSubmit hook with it and the
    // hook prints Claude Code's additionalContext JSON. (Switched before
    // anything is pending - hot would apply it at once.)
    const hookOut = path.join(stagedAppDir(home), 'fake-hook-out-UserPromptSubmit.txt');
    const setMode = (mode: 'hot' | 'manual') =>
      assistant.evaluate(
        (m) =>
          (
            window as unknown as { shell: { setApplyMode: (x: string) => Promise<unknown> } }
          ).shell.setApplyMode(m),
        mode,
      );
    const promptContext = async () => {
      expect(await poll(async () => fs.existsSync(hookOut), 15_000), dump()).toBe(true);
      await new Promise((r) => setTimeout(r, 300)); // the hook writes after the core answered
      const text = fs.readFileSync(hookOut, 'utf8').trim();
      if (!text) return '';
      const out = JSON.parse(text) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
      return out.hookSpecificOutput.additionalContext;
    };
    await setMode('hot');
    fs.rmSync(hookOut, { force: true });
    await typeLine('turn Make the list green');
    expect(await poll(async () => (await state()).terminalBusy, 15_000), dump()).toBe(true);
    expect(await promptContext()).toContain('auto-apply (hot)');
    await setMode('manual');
    // The cage holds: a write outside the app folder is refused.
    fs.rmSync('/tmp/fake-tw-cage-escape.txt', { force: true });
    const escapeFile = path.join(stagedAppDir(home), 'fake-agent-escape.txt');
    await typeLine('escape');
    expect(await poll(async () => fs.existsSync(escapeFile), 10_000), dump()).toBe(true);
    if (process.platform === 'linux') {
      expect(fs.readFileSync(escapeFile, 'utf8').trim()).toBe('DENIED');
      expect(fs.existsSync('/tmp/fake-tw-cage-escape.txt')).toBe(false);
    }
    // It can stop a command it started (macOS: its cage's signal rule,
    // agent-cli.ts macAgentProfileOpts).
    const killFile = path.join(stagedAppDir(home), 'fake-agent-kill.txt');
    await typeLine('kill');
    expect(await poll(async () => fs.existsSync(killFile), 10_000), dump()).toBe(true);
    expect(fs.readFileSync(killFile, 'utf8').trim()).toBe('KILLED');
    // Its shell's node / npm are OUR bundled runtime (launchers first on its
    // PATH), so `npm install` works without a system Node - in the cage too.
    const npmFile = path.join(stagedAppDir(home), 'fake-agent-npm.txt');
    await typeLine('npm');
    expect(
      await poll(async () => fs.existsSync(npmFile) && fs.statSync(npmFile).size > 0, 20_000),
    ).toBe(true);
    const bundledNpm = JSON.parse(
      fs.readFileSync(
        path.join(
          nodeRuntimeDir(path.join(__dirname, '..', '..'))!,
          'lib',
          'node_modules',
          'npm',
          'package.json',
        ),
        'utf8',
      ),
    ) as { version: string };
    expect(fs.readFileSync(npmFile, 'utf8').trim()).toBe(bundledNpm.version);
    // The throwaway app copy (Linux): its `tweakable-repro` command is on the
    // agent's PATH and reaches the core over the hook channel from inside the
    // cage; the prompt names it. Not offered where its cage cannot be built.
    if (process.platform === 'linux' && devNetnsGatedByAppArmor()) {
      expect(appended).not.toContain('# Reproducing a bug yourself');
    } else if (process.platform === 'linux') {
      expect(appended).toContain('# Reproducing a bug yourself');
      const reproFile = path.join(stagedAppDir(home), 'fake-agent-repro.txt');
      await typeLine('repro');
      expect(await poll(async () => fs.existsSync(reproFile), 20_000)).toBe(true);
      expect(fs.readFileSync(reproFile, 'utf8')).toBe('No app copy is running.\nexit 0\n');
    }
    // The app's data, which its cage cannot open: the prompt says so and names
    // `tweakable-data`, which answers the database's shape from inside the cage
    // (over the hook channel) and writes the empty database in its scratch.
    expect(appended).toContain("# The app's data");
    expect(appended).toContain('`tweakable-data schema`');
    const dataFile = path.join(stagedAppDir(home), 'fake-agent-data.txt');
    await typeLine('data');
    expect(await poll(async () => fs.existsSync(dataFile), 20_000), dump()).toBe(true);
    const dataAnswer = fs.readFileSync(dataFile, 'utf8');
    expect(dataAnswer).toContain('-- table: "notes"\nCREATE TABLE');
    expect(dataAnswer).toMatch(/\nexit 0\n$/);
    const emptyDb = /^(\/.*\/run-scratch\/empty-data\.db)$/m.exec(dataAnswer)?.[1] ?? '';
    expect(emptyDb, dataAnswer).not.toBe('');
    expect(fs.statSync(emptyDb).size).toBeGreaterThan(0);
    // A change request from the terminal, which has no chat to show it in:
    // it waits in the Assistant window under the agent's name, the command
    // waits for the user, and prints their decision.
    expect(appended).toContain('`tweakable-data change --title');
    const changeFile = path.join(stagedAppDir(home), 'fake-agent-change.txt');
    await typeLine('datachange');
    const dataBanner = assistant.locator('.a-data-request');
    await expect(dataBanner).toBeVisible({ timeout: 20_000 });
    await expect(dataBanner).toContainText('Claude Code asks to change your data');
    await expect(dataBanner).toContainText('Remove nothing at all');
    expect(fs.existsSync(changeFile), 'the command waits for the user').toBe(false);
    await dataBanner.getByRole('button', { name: 'Review the request' }).click();
    const dataDialog = assistant.getByRole('alertdialog');
    await expect(dataDialog).toContainText('A request from the terminal.');
    await dataDialog.getByRole('button', { name: "Don't run" }).click();
    await expect(dataBanner).toHaveCount(0);
    expect(await poll(async () => fs.existsSync(changeFile), 20_000), dump()).toBe(true);
    const changeAnswer = fs.readFileSync(changeFile, 'utf8');
    expect(changeAnswer).toContain('The user DECLINED the data request "Remove nothing at all"');
    expect(changeAnswer).toMatch(/\nexit 0\n$/);
    // A read request from the terminal: the rows, read by the bundled node on
    // a copy, are shown first; shared, the command prints them.
    expect(appended).toContain('`tweakable-data read --title');
    const readFile = path.join(stagedAppDir(home), 'fake-agent-read.txt');
    await typeLine('dataread');
    await expect(dataBanner).toContainText('Claude Code asks to see some of your data', {
      timeout: 20_000,
    });
    await dataBanner.getByRole('button', { name: 'Review the request' }).click();
    await expect(dataDialog).toContainText('A read from the terminal.');
    await expect(dataDialog.locator('.a-dr-read-rows th')).toHaveText(['n'], { timeout: 30_000 });
    await expect(dataDialog).toContainText('1 row found.');
    expect(fs.existsSync(readFile), 'the command waits for the user').toBe(false);
    await dataDialog.getByRole('button', { name: 'Share with the AI' }).click();
    await expect(dataBanner).toHaveCount(0);
    expect(await poll(async () => fs.existsSync(readFile), 20_000), dump()).toBe(true);
    const readAnswer = fs.readFileSync(readFile, 'utf8');
    expect(readAnswer).toContain('The user SHARED the rows of the read request "How many notes"');
    expect(readAnswer).toMatch(/Columns: \["n"\]\n.*\n\[\d+\]\n/);
    expect(readAnswer).toMatch(/\nexit 0\n$/);
    // Its $BROWSER asks the core to open a URL (the cage cannot start the
    // user's browser): only Anthropic's sign-in page is opened (exit 0),
    // anything else is refused (exit 1). The real shell.openExternal is stubbed
    // so the test opens no browser.
    expect(env).toMatch(/^BROWSER=.*tweakable-hooks-[^/\n]+\/open-url$/m);
    const opened = await stubOpenExternal(app);
    const browseOk = path.join(stagedAppDir(home), 'fake-browse-ok.txt');
    const browseBad = path.join(stagedAppDir(home), 'fake-browse-bad.txt');
    await typeLine('browse');
    await typeLine('browsebad');
    expect(await poll(async () => fs.existsSync(browseBad), 15_000), dump()).toBe(true);
    expect(fs.readFileSync(browseOk, 'utf8').trim()).toBe('0');
    expect(fs.readFileSync(browseBad, 'utf8').trim()).toBe('1');
    expect(await opened()).toEqual(['https://claude.com/cai/oauth/authorize?code=true&state=fake']);
    // In the cage it may listen on an ephemeral port (Claude Code's OAuth
    // callback), never a fixed one.
    if (process.platform === 'linux') {
      const bindFile = path.join(stagedAppDir(home), 'fake-agent-bind.txt');
      await typeLine('bind');
      expect(
        await poll(
          async () =>
            fs.existsSync(bindFile) && /BIND-.*\n.*BIND-/s.test(fs.readFileSync(bindFile, 'utf8')),
          15_000,
        ),
        dump(),
      ).toBe(true);
      expect(fs.readFileSync(bindFile, 'utf8').trim().split('\n')).toEqual([
        'BIND-OK',
        'BIND-EACCES',
      ]);
    }
    await typeLine('edit');
    expect(
      await poll(
        async () => fs.existsSync(path.join(stagedAppDir(home), 'fake-outside-src.txt')),
        10_000,
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await state()).pending, 'nothing snapshots an edit outside src/ mid-turn').toBe(false);
    await typeLine('stop');
    expect(
      await poll(async () => {
        const s = await state();
        return !s.terminalBusy && s.pending;
      }, 15_000),
      'the Stop hook must end the turn and surface the edit as pending' + dump(),
    ).toBe(true);
    const review = assistant.getByRole('button', { name: 'Review pending changes' });
    await expect(review).toBeEnabled();
    fs.rmSync(hookOut, { force: true });
    await typeLine('turn');
    await expect(review).toBeDisabled({ timeout: 15_000 });
    // Back to manual since the last prompt: told once ...
    expect(await promptContext()).toContain('wait for me to apply (manual)');
    // ... and not again while it does not change.
    await typeLine('stop');
    await expect(review).toBeEnabled({ timeout: 15_000 });
    fs.rmSync(hookOut, { force: true });
    await typeLine('turn');
    await expect(review).toBeDisabled({ timeout: 15_000 });
    expect(await promptContext()).toBe('');
    await expect(review).toHaveAttribute('title', /still working/);
    // New chat / History restart Claude Code here, so they are inert mid-turn
    // too.
    const newChat = assistant.getByRole('button', { name: 'New conversation' });
    const history = assistant.getByRole('button', { name: 'Conversation history' });
    await expect(newChat).toBeDisabled();
    await expect(history).toBeDisabled();
    await assistant.keyboard.press('Escape');
    await expect(review).toBeEnabled({ timeout: 15_000 });
    expect((await state()).terminalBusy).toBe(false);

    // The core makes no model call in this mode, so the applied change is
    // titled from the user's prompt (agent-prompts.ts): the prompt whose turn
    // made the edit, not the later ones that edited nothing.
    const applied = await assistant.evaluate(() =>
      (
        window as unknown as { shell: { restartApp: () => Promise<{ ok: boolean }> } }
      ).shell.restartApp(),
    );
    expect(applied.ok, 'apply the terminal edit' + dump()).toBe(true);
    const { entries } = await assistant.evaluate(() =>
      (
        window as unknown as {
          shell: {
            getHistory: (o: number, l: number) => Promise<{ entries: { title: string }[] }>;
          };
        }
      ).shell.getHistory(0, 5),
    );
    expect(entries[0]?.title, JSON.stringify(entries)).toBe('Make the list green');

    // A pasted image (Ctrl+V) reaches the agent as the path of a copy in its
    // uploads folder: the core reads the clipboard, never the agent. In the
    // cage that copy is readable, not writable.
    await app.evaluate(async ({ clipboard, ClipboardItem }, b64) => {
      const png = new Blob([Buffer.from(b64, 'base64')], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': png })]);
    }, TINY_PNG);
    const readableFile = path.join(stagedAppDir(home), 'fake-agent-readable.txt');
    await assistant.locator('.a-term .xterm').click();
    // Ctrl+U first: the interrupt check above left an Esc in the fake's line
    // buffer.
    await assistant.keyboard.press('Control+U');
    await assistant.keyboard.type('readable ');
    await assistant.keyboard.press('Control+V');
    await new Promise((r) => setTimeout(r, 1500)); // the core copies it, then the panel pastes
    await assistant.keyboard.press('Enter');
    expect(await poll(async () => fs.existsSync(readableFile), 15_000), dump()).toBe(true);
    const [readable, writable, pasted] = fs.readFileSync(readableFile, 'utf8').trim().split(' ');
    expect(pasted).toMatch(/[/\\]terminal-uploads[/\\]pasted-image-\d{8}-\d{6}\.png$/);
    expect(fs.readFileSync(pasted).subarray(1, 4).toString()).toBe('PNG');
    expect(readable).toBe('READABLE');
    if (process.platform === 'linux') expect(writable).toBe('READONLY');

    // History = Claude Code restarted with --resume (its own session picker);
    // New chat = a fresh session (no --resume). Neither opens the chat's own
    // history dialog.
    const argsFile = path.join(stagedAppDir(home), 'fake-agent-args.txt');
    const restartedWith = async (button: typeof newChat) => {
      fs.rmSync(argsFile, { force: true });
      await button.click();
      expect(await poll(async () => fs.existsSync(argsFile), 15_000), dump()).toBe(true);
      await expect(running).toHaveCount(1, { timeout: 15_000 });
      return fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    };
    expect(await restartedWith(history)).toContain('--resume');
    await expect(assistant.locator('.a-settings[aria-label="Conversation history"]')).toHaveCount(
      0,
    );
    expect(await restartedWith(newChat)).not.toContain('--resume');

    // The pty runs in its own PTY HOST utility process, so its death stops only
    // the terminal: the core lives on, the panel offers Start, and a fresh host
    // takes the next session. Two signals, because Crashpad (the dev crash
    // reporter) handles a signal SENT by another process by writing a minidump
    // and letting the process continue (a real fault would kill it): SIGSEGV
    // proves a dump is written, then SIGKILL makes the host actually die (on
    // macOS the SIGSEGV already ends it).
    const hostPid = await app.evaluate(
      ({ app: a }) =>
        a.getAppMetrics().find((m) => m.type === 'Utility' && m.name === 'Tweakable terminal')?.pid,
    );
    expect(
      hostPid,
      'the terminal must run in the "Tweakable terminal" utility process',
    ).toBeTruthy();
    const dumpsBefore = listDumps(home);
    process.kill(hostPid!, 'SIGSEGV');
    expect(
      await poll(async () => listDumps(home).length > dumpsBefore.length, 15_000),
      'the dev crash reporter must write a minidump for the pty host',
    ).toBe(true);
    try {
      process.kill(hostPid!, 'SIGKILL');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
    }
    await expect(startBtn).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-term')).toBeVisible();
    expect(await app.evaluate(() => 'alive'), 'the core must survive a pty-host crash').toBe(
      'alive',
    );
    await startAgent();

    // A NON-zero exit keeps the panel (the output stays readable) and offers
    // Start again.
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.type('3');
    await assistant.keyboard.press('Enter');
    await expect(startBtn).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-term')).toBeVisible();

    // Start again; Settings opens over the panel and keeps the session.
    await startAgent();
    await openAiSettings();
    await closeSettings();
    await expect(running).toHaveCount(1);
    await expect(startBtn).toHaveCount(0);

    // A partial sandbox for Claude Code is noted in Settings > Containment
    // only, never in the panel.
    // The notes follow the core's real answer (this machine: full sandbox, so
    // none) ...
    const ccUdpNote = settings.locator('.a-cc-udp-note');
    const socketsNote = settings.locator('.a-sockets-note');
    const runUdpNote = settings.getByText('Outbound UDP is not blocked on this machine');
    const openContainment = async () => {
      await assistant.locator('button.a-icon[aria-label="Settings"]').click();
      await expect(settings).toBeVisible();
      await assistant
        .locator('.a-set-nav-item')
        .filter({ hasText: /^Containment$/ })
        .click();
      await expect(settings.getByText('Unconfined').first()).toBeVisible();
    };
    const net = await assistant.evaluate(() =>
      (
        window as unknown as {
          shell: {
            getContainment: () => Promise<{
              net: { agentCliUdpContained: boolean; localSocketsContained: boolean };
            }>;
          };
        }
      ).shell.getContainment(),
    );
    await openContainment();
    await expect(ccUdpNote).toHaveCount(net.net.agentCliUdpContained ? 0 : 1);
    await expect(socketsNote).toHaveCount(net.net.localSocketsContained ? 0 : 1);
    await closeSettings();
    // ... and on a machine without user namespaces / Landlock ABI 9 (the core's
    // answer wrapped here, in the test - no switch in the core weakens the
    // sandbox): Claude Code's notes, not the Run tool's (there is no Run tool
    // in this mode), and nothing in the panel.
    await app.evaluate(({ ipcMain }) => {
      type Handler = (...a: unknown[]) => Promise<{ net: Record<string, unknown> }>;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
        ._invokeHandlers;
      const orig = handlers.get('containment:get')!;
      (globalThis as unknown as { fakeContainmentGet: Handler }).fakeContainmentGet = orig;
      ipcMain.removeHandler('containment:get');
      ipcMain.handle('containment:get', async (e, ...a) => {
        const r = await orig(e, ...a);
        return {
          ...r,
          net: {
            ...r.net,
            udpContained: false,
            agentCliUdpContained: false,
            localSocketsContained: false,
          },
        };
      });
    });
    await openContainment();
    await expect(ccUdpNote).toContainText('Claude Code’s network is only partly sandboxed');
    await expect(socketsNote).toContainText('Claude Code');
    await expect(runUdpNote).toHaveCount(0);
    await closeSettings();
    await expect(assistant.locator('.a-term-warn')).toHaveCount(0);
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('containment:get');
      ipcMain.handle(
        'containment:get',
        (globalThis as unknown as { fakeContainmentGet: (...a: unknown[]) => unknown })
          .fakeContainmentGet,
      );
    });

    // A CLEAN exit keeps the panel too (the mode is left in Settings, not by
    // quitting the agent).
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.type('0');
    await assistant.keyboard.press('Enter');
    await expect(startBtn).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-term')).toBeVisible();
    await expect(assistant.locator('.a-body')).toBeHidden();

    // A request meant for the assistant ("Clean up the code") is PASTED into
    // the agent's prompt - one bracketed paste, never submitted (no Enter after
    // it): the user presses Enter.
    fs.writeFileSync(path.join(stagedAppDir(home), 'fake-raw-mode'), '');
    const rawReady = path.join(stagedAppDir(home), 'fake-hook-out-SessionStart.txt');
    fs.rmSync(rawReady, { force: true });
    await startAgent();
    // (Its SessionStart hook ran: the panel pastes straight in from here.)
    expect(await poll(async () => fs.existsSync(rawReady), 15_000), dump()).toBe(true);
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await assistant
      .locator('.a-set-nav-item')
      .filter({ hasText: /^Malleability$/ })
      .click();
    await settings.getByRole('button', { name: 'Clean up the code' }).click();
    await expect(settings).toBeHidden({ timeout: 60_000 });
    const rawFile = path.join(stagedAppDir(home), 'fake-agent-raw.txt');
    const raw = () => (fs.existsSync(rawFile) ? fs.readFileSync(rawFile, 'utf8') : '');
    expect(await poll(async () => raw().includes('\x1b[201~'), 30_000), dump()).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    const got = raw();
    expect(got.startsWith('\x1b[200~')).toBe(true);
    expect(got).toContain("tidy up this app's code");
    expect(got.endsWith('\x1b[201~'), 'the paste must not be followed by an Enter').toBe(true);

    // Changes history's "Undo just this" (it prefills the chat composer, hidden
    // here) is pasted the same way.
    const beforeUndo = raw().length;
    await assistant.locator('button.a-icon[aria-label="Settings"]').click();
    await assistant
      .locator('.a-set-nav-item')
      .filter({ hasText: /^Changes history$/ })
      .click();
    await settings.getByRole('button', { name: 'Undo just this' }).first().click();
    await expect(settings).toBeHidden({ timeout: 15_000 });
    expect(
      await poll(async () => raw().slice(beforeUndo).includes('\x1b[201~'), 15_000),
      dump(),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    const undo = raw().slice(beforeUndo);
    expect(undo).toBe(
      '\x1b[200~Please undo just this one change - "Make the list green" - and keep every change ' +
        "I've made since then.\x1b[201~",
    );
    // So is a draft the app sends (a suggested request clicked in the app).
    const beforeDraft = raw().length;
    await app.evaluate(({ webContents }) => {
      for (const wc of webContents.getAllWebContents()) wc.send('shell:draft', 'Add a dark mode');
    });
    expect(
      await poll(async () => raw().slice(beforeDraft).includes('\x1b[201~'), 15_000),
      dump(),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(raw().slice(beforeDraft)).toBe('\x1b[200~Add a dark mode\x1b[201~');

    // Paste keys go through the core: text is pasted as text (one bracketed
    // paste) ... (What the fake received SINCE the key: its `cat` keeps writing
    // at its own offset, so the file is never truncated under it.)
    const pasteKey = async (key: string) => {
      const before = raw().length;
      await assistant.locator('.a-term .xterm').click();
      await assistant.keyboard.press(key);
      expect(
        await poll(async () => raw().slice(before).includes('\x1b[201~'), 15_000),
        dump(),
      ).toBe(true);
      return raw().slice(before);
    };
    await app.evaluate(async ({ clipboard }) => clipboard.writeText('hello from the clipboard'));
    expect(await pasteKey('Control+V')).toBe('\x1b[200~hello from the clipboard\x1b[201~');
    if (process.platform === 'linux') {
      // ... files copied in a file manager are copied for the agent and their
      // paths pasted ...
      const doc = path.join(home, 'My Doc.pdf');
      fs.writeFileSync(doc, '%PDF-1.4 test');
      await app.evaluate(
        // Electron 44+: 'text/uri-list' IS the OS's copied-files format (what a
        // file manager writes).
        async ({ clipboard, ClipboardItem }, url) =>
          clipboard.write([new ClipboardItem({ 'text/uri-list': `${url}\r\n` })]),
        `file://${encodeURI(doc)}`,
      );
      const filesPaste = await pasteKey('Control+Shift+V');
      expect(filesPaste.startsWith('\x1b[200~') && filesPaste.endsWith(' \x1b[201~')).toBe(true);
      const staged = filesPaste.slice('\x1b[200~'.length, -' \x1b[201~'.length);
      expect(staged).toMatch(/[/\\]terminal-uploads[/\\]My-Doc\.pdf$/);
      expect(fs.readFileSync(staged, 'utf8')).toBe('%PDF-1.4 test');
      // ... and what it cannot take (a folder) is named in a note under the
      // terminal.
      await app.evaluate(
        // Electron 44+: 'text/uri-list' IS the OS's copied-files format (what a
        // file manager writes).
        async ({ clipboard, ClipboardItem }, url) =>
          clipboard.write([new ClipboardItem({ 'text/uri-list': `${url}\r\n` })]),
        `file://${encodeURI(home)}`,
      );
      const before = raw().length;
      await assistant.keyboard.press('Control+V');
      await expect(assistant.locator('.a-term-notice')).toContainText('Not attached', {
        timeout: 15_000,
      });
      expect(raw().length, 'nothing is pasted for a folder').toBe(before);
    }
    fs.rmSync(path.join(stagedAppDir(home), 'fake-raw-mode'));

    // Picking another option brings the chat back (and unmounts the terminal).
    await openAiSettings();
    await settings.getByText('Use my own API key').click();
    await closeSettings();
    await expect(assistant.locator('.a-term')).toHaveCount(0);
    await expect(assistant.locator('.a-body')).toBeVisible();
  } finally {
    if (appBrowser) await appBrowser.close().catch(() => {});
    await closeCore(app);
    if (userData) killStrays(userData);
    // (Where the cage let the escape probe through, its file is ours to
    // remove.)
    fs.rmSync('/tmp/fake-tw-cage-escape.txt', { force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
