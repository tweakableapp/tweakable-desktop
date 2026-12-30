// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Mistral Vibe terminal (Mistral's own coding agent,
// vibe.ts). Settings > AI > Mistral is free where the terminal is offered (no
// Pro pill; its API key stays Pro) and picks "Mistral Vibe terminal" at once;
// that choice replaces the chat with the terminal panel.
//
// The first test, from Settings > AI, checks:
//   - the choice saves an EMPTY model (a Mistral API model id is not a Vibe
//     alias) and keeps the effort; its help, version note and free-text
//     Model;
//   - the consent card, with nothing downloaded before the click;
//   - Vibe started by absolute path in the app folder, in the cage (Linux:
//     its own empty network namespace, no port to listen on, a write outside
//     refused); its env: VIBE_HOME = its home, its back end beside the
//     terminal UI, the login as a file, every off switch, no inherited
//     VIBE_ / MISTRAL_ / UV_ override, HOME + TMP in the run scratch, the
//     broker as its only network path;
//   - its flags: the folder trusted, accept-edits, this app's agent, the
//     effort as --thinking, no model;
//   - the two files the core writes into its home before the start: our five
//     hooks in hooks.toml beside the user's own (a stale one of ours
//     replaced), and this app's agent file with our instructions;
//   - its hooks reaching the core: session_start = ready, a user pre_agent
//     starts the turn and carries its context (an apply-mode change once, at
//     the next turn), post_agent and a turn_failed notification end it, a
//     subagent's never count; an Esc ends a turn through the panel's
//     fallback; pre_tool answers with no core in between (task + wait
//     denied with our reason, bash + run_typescript + search_tool_functions
//     allowed); its shell tool runs in the app folder with the run scratch as
//     HOME;
//   - signed out: not ready, a request from the app held; the device page it
//     prints opened by the core for Mistral's page only, once per code; the
//     sign-in done in the panel (session_start) makes it ready;
//   - History = --continue (no --model / --thinking), started only once the
//     previous Vibe has exited;
//   - Windows: the AppContainer, its hooks and commands in Windows PowerShell
//     (a bash.exe hidden from it), its sign-in by device code, its
//     taskkill /F /T ending a command's whole tree (the cage shim's command
//     jobs, held by its back end).
//
// The second test: the "Connect an AI" screen's Mistral path picking the same
// choice (empty model, High), a signed-in start ready at once, then what the
// next starts get from Settings: a typed model, another effort, a saved Ultra
// as Max, each level brought to one the model offers (its catalog).
//
// The real Vibe (two downloads of about 300 MB) is not used: a tiny FAKE
// `vibe-rs` + back end are placed at the exact paths the core resolves for
// the installed copy (fakes/vibe-fake.ts), so the core's real "installed"
// path runs it. Everything it records goes to $VIBE_HOME/fake/, outside the
// app folder, so nothing there becomes a pending change.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  launchCore,
  collectOutput,
  freePort,
  poll,
  closeCore,
  chooseAiProvider,
  aiProviderOption,
  stagedAppDir,
  removeHome,
  applyState,
  terminalReady,
  stubOpenExternal,
  typeInTerminal,
  coreDataRoot,
  openAssistant,
  showAiSettings,
  expectAgentNetns,
  optionValues,
  CORE_DIR,
} from './core-harness';
import {
  VIBE_APPROVAL_POLICY,
  VIBE_HOOK_EVENTS,
  VIBE_HOOK_FLAG,
  VIBE_HOOK_NAME_PREFIX,
  VIBE_HOOK_TIMEOUT_S,
  VIBE_OFF_ENV,
  VIBE_VERSION,
  VIBE_WIN_CAGE_ENV,
  VIBE_WIN_ENV,
  currentVibePlatform,
  vibeAgentFilePath,
  vibeAgentName,
  vibeAppServerPath,
  vibeHookFilePath,
  vibePaths,
  vibeUiPath,
} from '../../src/vibe';
import { SIGN_IN_OPEN_INTERVAL_MS, macAgentDeveloperBin } from '../../src/agent-cli';
import { macDeveloperDir } from '../../src/linked-git';
import { vibeDownloadSize } from '../../shell/src/ai-text';
import { translator } from '../../src/i18n';
import {
  BAD_DEVICE_URLS,
  DEVICE_CODE,
  DEVICE_CODE_2,
  ESCAPE_FILE,
  HIDDEN_PROBES,
  win,
  deviceUrl,
  installFakeVibe,
  signInFakeHome,
  writeFakeCatalog,
  type Bridge,
  type LogEntry,
} from './fakes/vibe-fake';

const VIBE_RADIO = 'Mistral Vibe terminal (allow Mistral account)';
const mac = process.platform === 'darwin';

/**
 * The panel's texts in English (shell/src/ai-text.ts takes a translator).
 */
const EN = translator('en');

/**
 * A hooks.toml table as the user (or a stale start of ours) left it.
 */
const tomlHook = (name: string, type: string, command: string) =>
  `[[hooks]]\nname = "${name}"\ntype = "${type}"\ncommand = "${command}"\n`;

/**
 * The fake's records in its home, and the typed commands awaited through its
 * log.
 */
function fakeRecords(homeDir: string) {
  const rec = (name: string) => path.join(homeDir, 'fake', name);
  const entries = (): LogEntry[] =>
    fs.existsSync(rec('log.jsonl'))
      ? fs
          .readFileSync(rec('log.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as LogEntry)
      : [];
  const argv = () => JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
  return { rec, entries, argv };
}

test('Mistral Vibe terminal: Settings > AI > Mistral runs Vibe caged in the app folder', async () => {
  test.skip(!currentVibePlatform(), 'Mistral Vibe is not offered on this system');
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vibe-e2e-'));
  let launched: ElectronApplication | null = null;
  let appBrowser: Browser | null = null;
  try {
    // Where the core (HOME=home) installs Vibe + keeps its home.
    const vx = vibePaths(coreDataRoot(home));
    const { rec, entries, argv } = fakeRecords(vx.homeDir);
    const debugPort = await freePort();
    // Overrides a user may have in their shell: none may reach Vibe (vibe.ts
    // isVibeOverrideEnv - an API key would bill it instead of the plan, a
    // policy would loosen its approvals, uv would look for its own updater).
    const app = (launched = await launchCore(home, {
      debugPort,
      env: {
        MISTRAL_API_KEY: 'mistral-from-the-shell',
        VIBE_DEFAULT_APPROVAL_POLICY: 'auto-approve',
        VIBE_HOME: '/nonexistent/vibe-home',
        UV_INDEX_URL: 'http://127.0.0.1:9',
      },
    }));
    const { sawMarker, dump } = collectOutput(app);

    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const ui = await openAssistant(app, debugPort);
    appBrowser = ui.browser;
    const { assistant, appPage } = ui;
    await assistant.locator('section.cx').getByRole('button', { name: 'Not now' }).click({
      timeout: 15_000,
    });
    const settings = await showAiSettings(assistant);
    const getConfig = () =>
      assistant.evaluate(() => (window as unknown as Bridge).assistant.getConfig());

    // Max chosen for the AI before: one of the standard levels, kept.
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    await effort.selectOption('max');
    expect(await poll(async () => (await getConfig()).effort === 'max', 10_000)).toBe(true);

    // No Pro here: Mistral carries no Pro pill (its free way in is the
    // terminal); picking it selects the Mistral Vibe terminal at once, and
    // the API key option carries the pill.
    await settings.locator('.a-rsel-btn').click();
    await expect(aiProviderOption(settings, 'Mistral').locator('.a-pro-pill')).toHaveCount(0);
    await settings.locator('.a-rsel-btn').click();
    await chooseAiProvider(settings, 'Mistral');
    await expect(settings.locator('.a-rsel-btn')).toContainText('Mistral');
    await expect(settings.getByLabel(VIBE_RADIO)).toBeChecked();
    await expect(
      settings.locator('label').filter({ hasText: 'Use my own API key' }).locator('.a-pro-pill'),
    ).toHaveText('Pro');
    // An EMPTY model (the plan's own): a Mistral API model id is not a Vibe
    // alias, and Vibe refuses to start on an alias it does not know.
    expect(await getConfig()).toMatchObject({
      provider: 'mistral',
      billing: 'vibe',
      model: '',
      effort: 'max',
    });
    await expect(settings.getByText("runs Mistral Vibe, Mistral's own program")).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Save key' })).toHaveCount(0);
    // A free-text Model (no list: Vibe has no command for one), the standard
    // five levels.
    await expect(settings.getByText("Leave it empty to use your plan's model")).toBeVisible();
    const modelField = settings.getByRole('textbox', { name: 'Model name' });
    await expect(modelField).toHaveValue('');
    await expect(modelField).toHaveAttribute('placeholder', 'mistral-large-4');
    await expect(effort).toHaveValue('max');
    expect(await optionValues(effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    await expect(settings.getByText('(--thinking)')).toBeVisible();
    // Its version note: nothing installed yet (the pinned version first), its
    // channel not checked (automatic checks are off in the e2e suite).
    const versionNote = settings.locator('.a-cc-version');
    await expect(versionNote).toContainText('Mistral Vibe version');
    await expect(versionNote).toContainText(`Not installed yet: ${VIBE_VERSION}`);
    await expect(versionNote).toContainText(
      "Mistral's newest release out for a week: not checked yet",
    );
    await expect(versionNote).toContainText('Automatic checks are off');
    // The guided setup counts its card too (Linux + macOS: Grok's, Google's
    // and this one beside the three fixed ones; Windows: Google's account is
    // the free start there, not a card of its own).
    await expect(settings.locator('.a-guided')).toContainText(
      `${win ? 'five' : 'six'} simple ways`,
    );
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();

    // Not installed on this fresh machine: the consent card, nothing
    // downloaded.
    const card = assistant.locator('.a-term-card');
    await expect(card).toContainText('Use your Mistral account', { timeout: 15_000 });
    await expect(card).toContainText(
      `download Mistral Vibe ${VIBE_VERSION} from Mistral's releases on GitHub (${vibeDownloadSize(EN, process.platform, process.arch)})`,
    );
    await expect(card).toContainText('where you confirm the code it shows');
    await expect(assistant.locator('.a-body')).toBeHidden();
    await assistant
      .getByRole('button', { name: 'Download and install Mistral Vibe' })
      .click({ trial: true, timeout: 10_000 });
    expect(fs.existsSync(vx.toolsDir)).toBe(false);

    // "Install" the fake at the paths the core resolves. Its home already
    // holds a hook of the user's own, and a stale one of ours (a start of an
    // older core): the first survives, the second is replaced.
    const bin = installFakeVibe(vx.installDir);
    const appDir = stagedAppDir(home);
    const realApp = fs.realpathSync(appDir);
    const ownHook = tomlHook('my-own-hook', 'post_agent', 'true');
    fs.mkdirSync(vx.homeDir, { recursive: true });
    for (const n of HIDDEN_PROBES) fs.writeFileSync(path.join(vx.homeDir, n), 'x');
    fs.writeFileSync(
      vibeHookFilePath(vx.homeDir),
      `# my hooks\n${ownHook}\n${tomlHook(`${VIBE_HOOK_NAME_PREFIX}stale`, 'pre_tool', 'false')}`,
    );
    // The core opens the device page itself: the real shell.openExternal is
    // stubbed so the test opens no browser.
    const opened = await stubOpenExternal(app);
    // Start it (New chat: the consent card has no Start button).
    await assistant.getByRole('button', { name: 'New conversation' }).click();
    await expect(card).toHaveCount(0);
    await expect(assistant.locator('.a-term[data-running="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    await expect(assistant.locator('.a-term-warn')).toHaveCount(0);

    // Signed out: on its sign-in screens, no session_start - not ready for a
    // pasted request.
    const ready = (r: boolean) => terminalReady(assistant, r);
    await expect(ready(false)).toHaveCount(1);
    expect(entries().map((e) => e.cmd)).toEqual(['start']);

    // Run by absolute path in the app folder.
    const sameDir = (a: string, b: string) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
    expect(sameDir(fs.readFileSync(rec('cwd.txt'), 'utf8').trim(), realApp)).toBe(true);
    expect(fs.realpathSync(bin)).toBe(
      fs.realpathSync(vibeUiPath(vx.installDir, currentVibePlatform()!)),
    );

    // Its env: its own home, its back end beside the terminal UI, the login
    // as a file in its home (never the system keyring), every off switch, no
    // override inherited (the shell's VIBE_HOME neither); HOME + TMPDIR in the
    // run scratch, the broker as its only network path, the hook channel.
    // Linux: in its OWN empty network namespace; macOS: the developer tools
    // first on its PATH (the /usr/bin stubs fail in the cage).
    const env = fs.readFileSync(rec('env.txt'), 'utf8');
    if (!win) expect(env).toContain(`\nPWD=${realApp}\n`);
    expect(env).toContain(`\nVIBE_HOME=${vx.homeDir}\n`);
    expect(env).toContain(
      `\nVIBE_APP_SERVER_BIN=${vibeAppServerPath(vx.installDir, currentVibePlatform()!)}\n`,
    );
    expect(env).toContain('\nVIBE_TOKEN_STORE=file\n');
    for (const [k, v] of Object.entries(VIBE_OFF_ENV)) expect(env).toContain(`\n${k}=${v}\n`);
    // Windows: its sign-in by device code, no keyring (vibe.ts VIBE_WIN_ENV).
    const ourVibeVars = [
      'VIBE_HOME',
      'VIBE_APP_SERVER_BIN',
      'VIBE_TOKEN_STORE',
      ...(win ? Object.keys(VIBE_WIN_ENV).filter((k) => k.startsWith('VIBE_')) : []),
    ];
    if (win)
      for (const [k, v] of Object.entries(VIBE_WIN_ENV)) expect(env).toContain(`\n${k}=${v}\n`);
    const vibeVars = [...env.matchAll(/^(VIBE_[A-Z_]+)=/gm)].map((m) => m[1]);
    expect(vibeVars.sort()).toEqual([...ourVibeVars, ...Object.keys(VIBE_OFF_ENV)].sort());
    expect(env).not.toMatch(/^(MISTRAL_|UV_)/m);
    expect(env).toMatch(/^HOME=.*run-scratch$/m);
    expect(env).toMatch(/^TMPDIR=.*run-scratch$/m);
    expect(env).toMatch(/^TWEAKABLE_HOOK_TOKEN=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
    expect(env).toContain('npm_config_ignore_scripts=true\n');
    if (mac) {
      const developerBin = macAgentDeveloperBin(macDeveloperDir());
      if (developerBin) expect(env).toContain(`\nPATH=${developerBin}:`);
    } else if (win) {
      // The cage shim's switches (vibe.ts VIBE_WIN_CAGE_ENV); the run scratch
      // as its profile; in an AppContainer, Windows points LOCALAPPDATA at
      // the container's own folder; the hooks' bare `node` is the bundled
      // one (first on PATH).
      for (const [k, v] of Object.entries(VIBE_WIN_CAGE_ENV)) {
        expect(env).toContain(`\n${k}=${v}\n`);
      }
      expect(env).toMatch(/^USERPROFILE=.*run-scratch$/m);
      expect(/^LOCALAPPDATA=(.*)$/m.exec(env)?.[1] ?? '').toMatch(/\\Packages\\[^\\]+\\AC$/i);
      const pathVar = /^PATH=(.*)$/im.exec(env)?.[1] ?? '';
      const first = pathVar.split(';').find((d) => fs.existsSync(path.join(d, 'node.exe'))) ?? '';
      expect(fs.realpathSync(first).toLowerCase()).toBe(
        fs
          .realpathSync(path.join(CORE_DIR, 'native', 'node', `win-${process.arch}`, 'bin'))
          .toLowerCase(),
      );
    } else {
      expectAgentNetns(fs.readFileSync(rec('netns.txt'), 'utf8').trim());
    }

    // Its argv: the app folder trusted for this start, its own approval
    // policy, this app's agent, the effort as its thinking level, NO model
    // (empty = the plan's own) and no session flag (History is --continue).
    const agent = vibeAgentName(realApp);
    expect(argv()).toEqual([
      '--trust',
      '--approval-policy',
      VIBE_APPROVAL_POLICY,
      '--agent',
      agent,
      '--thinking',
      'max',
    ]);

    // The two files the core wrote into its home before the start. Our five
    // hooks (the bundled node on the hook program, `--vibe`), the user's own
    // kept with its comment, the stale one of ours gone.
    const hookToml = fs.readFileSync(vibeHookFilePath(vx.homeDir), 'utf8');
    expect(hookToml.startsWith(`# my hooks\n${ownHook}`)).toBe(true);
    expect(hookToml).not.toContain(`${VIBE_HOOK_NAME_PREFIX}stale`);
    const tables = hookToml.split('[[hooks]]').slice(1);
    const ours = tables.filter((t) => t.includes(`name = "${VIBE_HOOK_NAME_PREFIX}`));
    expect(ours.map((t) => JSON.parse(/^type = (".*")$/m.exec(t)![1]) as string)).toEqual([
      ...VIBE_HOOK_EVENTS,
    ]);
    for (const t of ours) {
      const command = JSON.parse(/^command = (".*")$/m.exec(t)![1]) as string;
      expect(command).toMatch(/claude-hook\.js/);
      // Windows: a bare `node` (a line PowerShell, Git Bash and cmd read
      // alike).
      if (win) expect(command.startsWith('node ')).toBe(true);
      expect(command.endsWith(` ${VIBE_HOOK_FLAG}`)).toBe(true);
      expect(t).toContain(`\ntimeout = ${VIBE_HOOK_TIMEOUT_S}.0\n`);
      expect(t).not.toMatch(/^match/m);
    }
    // This app's agent file: our instructions (the contract naming this
    // terminal + Vibe's own part, the apply mode of this start).
    const agentFile = fs.readFileSync(vibeAgentFilePath(vx.homeDir, agent), 'utf8');
    expect(agentFile).toContain('display_name = "Tweakable"');
    const instructions = JSON.parse(/^instructions = (".*")$/m.exec(agentFile)![1]) as string;
    expect(instructions).toContain('You are running inside Tweakable');
    expect(instructions).toContain('("Mistral Vibe terminal")');
    expect(instructions).toContain('Run shell commands with your `bash` tool');
    expect(instructions).toMatch(/Subagents and background processes are\s+turned off/);
    expect(instructions).toContain('wait for me to apply (manual)');
    expect(instructions).not.toContain('{{');

    // Typed commands for the fake, each awaited through its log line.
    const send = async (line: string): Promise<LogEntry> => {
      const word = line.split(' ')[0];
      const before = entries().filter((e) => e.cmd === word).length;
      await typeInTerminal(assistant, line);
      expect(
        await poll(async () => entries().filter((e) => e.cmd === word).length > before, 15_000),
        `the fake ran "${line}"` + dump(),
      ).toBe(true);
      return entries().filter((e) => e.cmd === word)[before];
    };
    const state = () => applyState(assistant);
    const busy = async (want: boolean, why: string) =>
      expect(
        await poll(async () => (await state()).terminalBusy === want, 15_000),
        why + dump(),
      ).toBe(true);
    const context = (entry: LogEntry): string => {
      const parsed = JSON.parse(entry.out || '{}') as {
        hook_specific_output?: { additional_context?: string };
      };
      return parsed.hook_specific_output?.additional_context ?? '';
    };

    // The cage holds: a write outside the app folder is refused; it listens
    // on no port (its halves talk over pipes, its sign-in shows a code):
    // Landlock refuses with EACCES, Seatbelt with EPERM. (An AppContainer
    // lets a program listen on loopback - nothing outside reaches it.)
    fs.rmSync(ESCAPE_FILE, { force: true });
    expect((await send('escape')).result).toBe('DENIED');
    expect(fs.existsSync(ESCAPE_FILE)).toBe(false);
    const refused = win ? 'BIND-OK' : mac ? 'BIND-EPERM' : 'BIND-EACCES';
    expect((await send(`bind ${await freePort()}`)).results).toEqual([refused, refused]);
    if (win) {
      // A bash.exe is invisible to it (so it takes Windows PowerShell), a
      // neighbour is not; its taskkill /F /T ends a command's whole tree, a
      // detached grandchild included (the shim's command jobs).
      expect((await send('hidden')).results).toEqual(['HIDDEN', 'SEEN']);
      expect((await send('cancel')).result).toMatch(/^GONE taskkill=0$/);
    }

    // A request from the app while it is signed out is HELD (its sign-in
    // screens would swallow a paste).
    const held = assistant.locator('.a-term-held');
    const ideas = appPage.locator('button.idea');
    await appPage.locator('#tab-ideas').click();
    await expect(ideas.first()).toBeVisible({ timeout: 15_000 });
    const idea0 = (await ideas.nth(0).innerText()).trim();
    await ideas.nth(0).click();
    await expect(held, 'held on its sign-in screens').toContainText(idea0, { timeout: 15_000 });
    await expect(held).toContainText('to paste once Mistral Vibe shows its prompt');

    // Its device screen (it never opens a browser nor asks $BROWSER): the
    // core opens Mistral's page with the code, read through the screen's
    // cursor moves; another host or another query is never opened, the same
    // code not twice, a new code (a new sign-in) again.
    await send('signinbad');
    await send(`signin ${DEVICE_CODE}`);
    expect(await poll(async () => (await opened()).length === 1, 10_000), dump()).toBe(true);
    expect(await opened()).toEqual([deviceUrl(DEVICE_CODE)]);
    for (const bad of BAD_DEVICE_URLS) expect(await opened()).not.toContain(bad);
    // (The core opens at most one sign-in page per SIGN_IN_OPEN_INTERVAL_MS.)
    await new Promise((r) => setTimeout(r, SIGN_IN_OPEN_INTERVAL_MS + 200));
    await send(`signin ${DEVICE_CODE}`);
    await send(`signin ${DEVICE_CODE_2}`);
    expect(await poll(async () => (await opened()).length === 2, 10_000), dump()).toBe(true);
    expect(await opened()).toEqual([deviceUrl(DEVICE_CODE), deviceUrl(DEVICE_CODE_2)]);

    // The sign-in finished in the panel: its prompt shows, session_start
    // reaches the core - ready. (The request held meanwhile stays the user's
    // to paste, as with the other terminals.)
    expect((await send('login')).cmd).toBe('login');
    expect(
      await poll(async () => entries().some((e) => e.cmd === 'session_start'), 15_000),
      dump(),
    ).toBe(true);
    expect(entries().find((e) => e.cmd === 'session_start')).toMatchObject({
      hooks: 1,
      status: 0,
      out: '',
    });
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });
    await expect(held).toContainText(idea0);
    await held.getByRole('button', { name: 'Forget this request' }).click();
    await expect(held).toHaveCount(0);
    expect((await state()).terminalBusy).toBe(false);

    // A user's pre_agent starts the turn and carries the core's context (no
    // apply-mode news yet); a subagent's turn never counts: its end leaves the
    // turn running; post_agent ends it.
    const first = await send('turn Make the list green');
    expect(first).toMatchObject({ hooks: 1, status: 0 });
    expect(context(first)).not.toContain('apply mode');
    await busy(true, 'pre_agent starts a turn');
    expect(await send('subturn')).toMatchObject({ status: 0, out: '' });
    expect(await send('substop')).toMatchObject({ status: 0, out: '' });
    await new Promise((r) => setTimeout(r, 1000));
    expect((await state()).terminalBusy, "a subagent's end is not the turn's").toBe(true);

    // pre_tool answers for every tool, with no core in between: subagents and
    // their wait denied (the reason goes to the model word for word), its
    // shell, scripts and tool search allowed (an allowed tool: nothing
    // printed - its own approval policy then applies).
    const decision = async (tool: string) => {
      const entry = await send(`tool ${tool}`);
      expect(entry.status).toBe(0);
      return entry.out ? (JSON.parse(entry.out) as object) : null;
    };
    for (const tool of ['task', 'wait']) {
      expect(await decision(tool)).toEqual({
        decision: 'deny',
        reason: `${tool} is turned off in this app.`,
      });
    }
    for (const tool of [
      'file_system.bash',
      'run_typescript',
      'search_tool_functions',
      'read_file',
      'web_fetch',
    ]) {
      expect(await decision(tool), tool).toBeNull();
    }
    // Its shell tool (on pipes, inside its own process): in the app folder,
    // with the run scratch as HOME, still in the cage.
    const where = await send(
      win
        ? 'bash (Get-Location).Path; "home=$env:USERPROFILE"; "major=$($PSVersionTable.PSVersion.Major)"'
        : 'bash pwd -P; echo "home=$HOME"',
    );
    expect(where.status).toBe(0);
    expect(win ? where.out!.toLowerCase() : where.out).toContain(
      `${win ? realApp.toLowerCase() : realApp}\n`,
    );
    expect(where.out).toMatch(/home=.*run-scratch\n/);
    if (win) expect(where.out).toContain('major=5\n');
    const outside = await send(
      win
        ? `bash 'x' | Out-File -LiteralPath '${ESCAPE_FILE}'; exit 1 - [int](Test-Path -LiteralPath '${ESCAPE_FILE}')`
        : `bash echo x > ${ESCAPE_FILE}`,
    );
    expect(outside.status).not.toBe(0);
    expect(fs.existsSync(ESCAPE_FILE)).toBe(false);
    expect((await state()).terminalBusy, 'tool calls do not end the turn').toBe(true);
    await send('stop');
    await busy(false, 'post_agent ends the turn');

    // An apply-mode change during the session reaches the next turn, once, in
    // its context; a turn_failed notification ends a turn too.
    const setMode = (mode: 'hot' | 'manual') =>
      assistant.evaluate(
        (m) =>
          (
            window as unknown as { shell: { setApplyMode: (x: string) => Promise<unknown> } }
          ).shell.setApplyMode(m),
        mode,
      );
    await setMode('hot');
    const told = await send('turn now in hot mode');
    expect(context(told)).toContain("The user changed the app's apply mode");
    expect(context(told)).toContain('auto-apply (hot)');
    await busy(true, 'a second turn');
    await send('fail');
    await busy(false, 'a failed turn ends it');
    expect(context(await send('turn once more'))).not.toContain('apply mode');
    await busy(true, 'a third turn');
    // Esc fires no hook in Vibe: the turn ends through the panel's own
    // fallback (the key, then silence).
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Escape');
    await busy(false, 'an interrupted turn ends without a hook');
    await setMode('manual');

    // A request from the app now goes straight into its prompt (no bar).
    const idea1 = (await ideas.nth(1).innerText()).trim();
    await ideas.nth(1).click();
    await new Promise((r) => setTimeout(r, 2000));
    await expect(held).toHaveCount(0);
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Enter');
    expect(await poll(async () => entries().some((e) => e.cmd === 'line'), 15_000), dump()).toBe(
      true,
    );
    expect(entries().filter((e) => e.cmd === 'line')).toEqual([{ cmd: 'line', text: idea1 }]);

    // A clean exit keeps the panel, with a Start button; Start runs it again
    // with our hooks put back (an edit by the agent does not survive) -
    // signed in now: ready at once.
    fs.rmSync(rec('args.json'));
    await typeInTerminal(assistant, '0');
    await expect(assistant.locator('.a-term-start')).toHaveText('Start Mistral Vibe', {
      timeout: 15_000,
    });
    fs.writeFileSync(vibeHookFilePath(vx.homeDir), ownHook);
    await assistant.locator('.a-term-start').click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    const restored = fs.readFileSync(vibeHookFilePath(vx.homeDir), 'utf8');
    expect(restored.startsWith(ownHook)).toBe(true);
    for (const event of VIBE_HOOK_EVENTS) expect(restored).toContain(`type = "${event}"`);
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });

    // History reopens the folder's last session: Vibe's own --continue, with
    // no model or thinking level (it refuses either beside it). It starts
    // only once the Vibe it replaces has exited: one still ending would hold
    // that session, and Vibe would open a NEW empty one instead.
    fs.rmSync(rec('args.json'));
    await assistant.getByRole('button', { name: 'Conversation history' }).click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    expect(argv()).toEqual([
      '--trust',
      '--approval-policy',
      VIBE_APPROVAL_POLICY,
      '--agent',
      agent,
      '--continue',
    ]);
    // (Windows: the panel's Stop ends the process at once - no signal, so no
    // slow end of the fake to record, nothing left to wait for.)
    if (!win) {
      const log = entries();
      const lastStart = log.findLastIndex((e) => e.cmd === 'start');
      const previousExit = log.slice(0, lastStart).findLastIndex((e) => e.cmd === 'exit');
      const previousStart = log.slice(0, lastStart).findLastIndex((e) => e.cmd === 'start');
      expect(previousExit, 'the previous Vibe recorded its end' + dump()).toBeGreaterThan(
        previousStart,
      );
      expect(log[lastStart].at!).toBeGreaterThanOrEqual(log[previousExit].at!);
    }
  } finally {
    await appBrowser?.close().catch(() => {});
    if (launched) await closeCore(launched);
    fs.rmSync(ESCAPE_FILE, { force: true });
    await removeHome(home);
  }
});

test('Mistral Vibe terminal: the Mistral account card, then the model and effort of the next starts', async () => {
  test.skip(!currentVibePlatform(), 'Mistral Vibe is not offered on this system');
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-vibe-models-e2e-'));
  let launched: ElectronApplication | null = null;
  let appBrowser: Browser | null = null;
  try {
    const vx = vibePaths(coreDataRoot(home));
    const { rec, argv } = fakeRecords(vx.homeDir);
    // Installed and signed in before the start, with its catalog (each model's
    // thinking levels) and what its terminal UI last ran on, as Vibe keeps
    // them in its home.
    installFakeVibe(vx.installDir);
    signInFakeHome(vx.homeDir);
    writeFakeCatalog(vx.homeDir);
    const debugPort = await freePort();
    const app = (launched = await launchCore(home, { debugPort }));
    const { sawMarker, dump } = collectOutput(app);

    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const ui = await openAssistant(app, debugPort);
    appBrowser = ui.browser;
    const { assistant } = ui;
    const getConfig = () =>
      assistant.evaluate(() => (window as unknown as Bridge).assistant.getConfig());
    const newChat = async () => {
      fs.rmSync(rec('args.json'), { force: true });
      await assistant.getByRole('button', { name: 'New conversation' }).click();
      expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
      return argv();
    };
    const agent = vibeAgentName(fs.realpathSync(stagedAppDir(home)));
    const base = ['--trust', '--approval-policy', VIBE_APPROVAL_POLICY, '--agent', agent];

    // The "Connect an AI" screen's Mistral path (no Pro here): its steps,
    // then "Use my Mistral account" picks the Mistral Vibe terminal - the
    // same choice as Settings > AI (the plan's own model) - and the panel
    // shows the terminal, not the chat. Signed in: ready for a request at
    // once (its session_start).
    const screen = assistant.locator('section.cx');
    await screen.getByRole('button', { name: /A Mistral account/ }).click({ timeout: 15_000 });
    await expect(screen).toContainText('by confirming a code in your browser');
    await screen.getByRole('button', { name: 'Use my Mistral account' }).click();
    await expect(screen).toBeHidden();
    expect(await getConfig()).toMatchObject({
      provider: 'mistral',
      billing: 'vibe',
      model: '',
      effort: 'high',
    });
    await expect(assistant.locator('.a-term')).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-body')).toBeHidden();
    await expect(terminalReady(assistant, true)).toHaveCount(1, { timeout: 15_000 });
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    expect(argv()).toEqual([...base, '--thinking', 'high']);

    // Settings: the same choice; a model typed in its free-text field and
    // another effort reach the next start.
    const settings = await showAiSettings(assistant);
    await expect(settings.locator('.a-rsel-btn')).toContainText('Mistral');
    await expect(settings.getByLabel(VIBE_RADIO)).toBeChecked();
    await expect(settings.locator('.a-current-model')).toContainText('Mistral Vibe');
    const field = settings.getByRole('textbox', { name: 'Model name' });
    await field.fill('mistral-large-4');
    await settings.getByRole('button', { name: 'Save model' }).click();
    expect(await poll(async () => (await getConfig()).model === 'mistral-large-4', 10_000)).toBe(
      true,
    );
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    await effort.selectOption('low');
    expect(await poll(async () => (await getConfig()).effort === 'low', 10_000)).toBe(true);
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    expect(await newChat()).toEqual([...base, '--model', 'mistral-large-4', '--thinking', 'low']);

    // An Ultra saved under another choice (Codex's level above Max) runs as
    // Max: Vibe has no such level - and Large 4 has no Max either (its
    // catalog: low / medium / high), so it starts on High: a level the model
    // lacks would fail every turn.
    await assistant.evaluate(() =>
      (
        window as unknown as {
          assistant: { setConfig: (p: object) => Promise<unknown> };
        }
      ).assistant.setConfig({ effort: 'ultra' }),
    );
    expect(await poll(async () => (await getConfig()).effort === 'ultra', 10_000)).toBe(true);
    expect(await newChat()).toEqual([...base, '--model', 'mistral-large-4', '--thinking', 'high']);
    expect(
      await sawMarker(
        'Mistral Vibe: its model has no "max" thinking level - starting with "high"',
        10_000,
      ),
      dump(),
    ).toBe(true);

    // History keeps the session's own model and level: neither goes beside
    // --continue.
    fs.rmSync(rec('args.json'));
    await assistant.getByRole('button', { name: 'Conversation history' }).click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    expect(argv()).toEqual([...base, '--continue']);

    // The model field emptied: back to the plan's own model - the one its
    // terminal UI last ran on, Nano (low / high / max): Max as asked, Medium
    // down to Low.
    const again = await showAiSettings(assistant);
    await again.getByRole('textbox', { name: 'Model name' }).fill('');
    await again.getByRole('button', { name: 'Save model' }).click();
    expect(await poll(async () => (await getConfig()).model === '', 10_000)).toBe(true);
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    expect(await newChat()).toEqual([...base, '--thinking', 'max']);
    await assistant.evaluate(() =>
      (
        window as unknown as {
          assistant: { setConfig: (p: object) => Promise<unknown> };
        }
      ).assistant.setConfig({ effort: 'medium' }),
    );
    expect(await poll(async () => (await getConfig()).effort === 'medium', 10_000)).toBe(true);
    expect(await newChat()).toEqual([...base, '--thinking', 'low']);
  } finally {
    await appBrowser?.close().catch(() => {});
    if (launched) await closeCore(launched);
    await removeHome(home);
  }
});
