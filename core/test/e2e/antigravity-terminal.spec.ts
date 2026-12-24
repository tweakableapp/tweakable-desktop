// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow: the Antigravity terminal (Google's own coding agent,
// antigravity.ts). Settings > AI > Google Gemini offers it beside the API
// key, both free; choosing it replaces the chat with the terminal panel.
//
// The first test, from Settings > AI, checks:
//   - choosing it saves an EMPTY model (the Gemini API's default model is not
//     one Antigravity knows) and keeps the effort;
//   - the consent card, with nothing downloaded before the click;
//   - Antigravity started by absolute path in the app folder, in the cage:
//     its HOME is its own home, TMP is in the run scratch, a write outside is
//     refused. Linux: its own empty network namespace, only ephemeral ports
//     to listen on. macOS: Seatbelt, where it may listen (the warning the
//     user gets on the consent card and in Settings is checked too), and an
//     `open` of ours first on its PATH. Windows: the AppContainer, USERPROFILE
//     + APPDATA as its home, its hooks through cmd.exe on a bare `node` (the
//     bundled one, first on its PATH), our command tool on Windows
//     PowerShell 5.1;
//   - its env: both off switches, no inherited GEMINI_ / GOOGLE_ / AGY_
//     override;
//   - its flags: the folder trusted for the launch, the effort, no model;
//   - the three files the core writes into its home before the start: our
//     named hook and our command tool's server beside the user's own, and
//     our rules;
//   - its hooks reaching the core: a turn's first PreInvocation starts the
//     turn and carries its context, Stop ends it, an Esc ends it through the
//     panel's fallback. PreToolUse answers for every tool: its own command
//     tool and its schedulers denied, ours run with no prompt, in the app
//     folder, with the run scratch as HOME; a cancelled call stops the
//     command and what it started;
//   - the sign-in link it prints, opened by the core for Google's own pages
//     only;
//   - a request from the app held while it is signed out, pasted once it
//     shows its prompt; a Start that puts our hook back; History resuming
//     the folder's last conversation.
//
// The second test: the "Connect an AI" screen's Google path picking the same
// choice, a signed-in start ready at once, the model dropdown filled by a
// CAGED `agy models` (one entry per model, its levels in Effort), and what
// the next start gets: the model without its level + the effort, and no
// effort beside a model that names its own level.
//
// The real Antigravity (a download of 100 - 270 MB) is not used: a tiny FAKE
// `antigravity` is placed at the exact path the core resolves for the
// installed copy, so the core's real "installed" path runs it. It answers
// `models` itself (a shell script: that run has no bundled node on its
// PATH); a session run hands over to a node fake beside it, which records
// its argv and reads commands typed in the panel. Windows: antigravity.exe
// is a tiny C# launcher compiled by the test, which runs the bundled node on
// the same fake (with a prelude doing the shell script's part). Everything
// it records goes to <its home>/fake/, outside the app folder, so nothing
// there becomes a pending change.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  CORE_DIR,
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
} from './core-harness';
import { GEMINI_DEFAULT_MODEL } from '../../src/model-factory';
import {
  ANTIGRAVITY_COMMAND_TOOL,
  ANTIGRAVITY_HOOK_EVENTS,
  ANTIGRAVITY_HOOK_FLAG,
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_HOOK_TIMEOUT_S,
  ANTIGRAVITY_MCP_CWD_ENV,
  ANTIGRAVITY_MCP_HOME_ENV,
  ANTIGRAVITY_MCP_SERVER,
  ANTIGRAVITY_MCP_TOOL,
  ANTIGRAVITY_OFF_ENV,
  ANTIGRAVITY_READY_POLL_MS,
  ANTIGRAVITY_SESSION_LOCK_FILE,
  ANTIGRAVITY_SESSION_REQUEST_FILE,
  ANTIGRAVITY_VERSION,
  ANTIGRAVITY_WIN_NO_BROWSER_ENV,
  antigravityHookFilePath,
  antigravityLaunchSettings,
  antigravityMcpFilePath,
  antigravityOnboardingFilePath,
  antigravityPaths,
  antigravityRulesFilePath,
  antigravitySessionRulesFilePath,
  antigravityTokenFilePath,
  currentAntigravityPlatform,
} from '../../src/antigravity';
import { SIGN_IN_OPEN_INTERVAL_MS } from '../../src/agent-cli';
import { currentVibePlatform } from '../../src/vibe';
import {
  mac,
  win,
  linux,
  MAC_WARNING,
  MAC_FIREWALL,
  ESCAPE_FILE,
  SIGN_IN_URL,
  VERIFY_URL,
  LogEntry,
  Bridge,
  installFakeAntigravity,
  signInFakeHome,
} from './fakes/antigravity-fake';

const ANTIGRAVITY_RADIO = 'Antigravity terminal (allow Google account)';

test('Antigravity terminal: Settings > AI > Google runs Antigravity caged in the app folder', async () => {
  test.skip(!currentAntigravityPlatform(), 'Antigravity is not offered on this system');
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agy-e2e-'));
  let launched: ElectronApplication | null = null;
  let appBrowser: Browser | null = null;
  try {
    // Where the core (HOME=home) installs Antigravity + keeps its home.
    const ax = antigravityPaths(coreDataRoot(home));
    const rec = (name: string) => path.join(ax.homeDir, 'fake', name);
    const debugPort = await freePort();
    // Overrides a user may have in their shell: none may reach Antigravity
    // (antigravity.ts isAntigravityOverrideEnv - an API key would bill it
    // instead of the account, a base URL would send the model traffic away).
    const app = (launched = await launchCore(home, {
      debugPort,
      env: {
        GEMINI_API_KEY: 'gemini-from-the-shell',
        GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9',
        AGY_ADC_AUTH: '1',
        ANTIGRAVITY_FAKE_OVERRIDE: 'x',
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

    // Max chosen for the AI before: one of Antigravity's five levels, kept.
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    await effort.selectOption('max');
    expect(await poll(async () => (await getConfig()).effort === 'max', 10_000)).toBe(true);

    // Google Gemini is free (no Pro pill): its API key first, on the Gemini
    // API's default model; the Antigravity terminal beside it, no pill on
    // either.
    await settings.locator('.a-rsel-btn').click();
    await expect(aiProviderOption(settings, 'Google Gemini').locator('.a-pro-pill')).toHaveCount(0);
    await settings.locator('.a-rsel-btn').click();
    await chooseAiProvider(settings, 'Google Gemini');
    await expect(settings.locator('.a-rsel-btn')).toContainText('Google Gemini');
    await expect(settings.getByLabel('Use my own API key')).toBeChecked();
    await expect(settings.getByLabel(ANTIGRAVITY_RADIO)).not.toBeChecked();
    await expect(settings.locator('label .a-pro-pill')).toHaveCount(0);
    expect(await getConfig()).toMatchObject({
      provider: 'google',
      billing: 'key',
      model: GEMINI_DEFAULT_MODEL,
    });

    // Picking the terminal saves an EMPTY model (Antigravity's own default):
    // the Gemini API's model is not one it knows.
    await settings.getByLabel(ANTIGRAVITY_RADIO).check();
    expect(await poll(async () => (await getConfig()).billing === 'antigravity', 10_000)).toBe(
      true,
    );
    expect(await getConfig()).toMatchObject({ provider: 'google', model: '', effort: 'max' });
    await expect(settings.getByText('runs Antigravity')).toBeVisible();
    await expect(settings.getByText("that check is Google's own")).toBeVisible();
    // macOS: what its cage has to let through there, for as long as it is
    // the choice.
    await expect(settings.locator('.a-warn').filter({ hasText: MAC_WARNING })).toHaveCount(
      mac ? 1 : 0,
    );
    if (mac) await expect(settings.locator('.a-warn')).toContainText(MAC_FIREWALL);
    await expect(settings.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await expect(settings.getByRole('button', { name: 'Save key' })).toHaveCount(0);
    // Not installed, not signed in: no model list (the free-text field), and
    // Antigravity's five levels.
    await expect(settings.getByRole('combobox', { name: 'Antigravity model' })).toHaveCount(0);
    await expect(
      settings.getByText("Leave it empty to use Antigravity's default model"),
    ).toBeVisible();
    await expect(settings.getByRole('textbox', { name: 'Model name' })).toHaveValue('');
    await expect(effort).toHaveValue('max');
    expect(await optionValues(effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // Its version note: nothing installed yet (the pinned version first), its
    // channel not checked (automatic checks are off in the e2e suite).
    const versionNote = settings.locator('.a-cc-version');
    await expect(versionNote).toContainText('Antigravity version');
    await expect(versionNote).toContainText(`Not installed yet: ${ANTIGRAVITY_VERSION}`);
    await expect(versionNote).toContainText(
      "Google's newest release out for a week: not checked yet",
    );
    await expect(versionNote).toContainText('Automatic checks are off');
    // The guided setup counts its card too (Windows: it is the free-start
    // card there, so one card fewer - ai.svelte.ts freeStartKind; where the
    // core offers the Mistral Vibe terminal, its card is one more).
    await expect(settings.locator('.a-guided')).toContainText(
      `${win ? (currentVibePlatform() ? 'five' : 'four') : currentVibePlatform() ? 'six' : 'five'} simple ways`,
    );
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    await expect(settings).toBeHidden();

    // Not installed on this fresh machine: the consent card, nothing
    // downloaded.
    const card = assistant.locator('.a-term-card');
    await expect(card).toContainText('Use your Google account', { timeout: 15_000 });
    await expect(card).toContainText(`Antigravity ${ANTIGRAVITY_VERSION} from Google`);
    // Its platform's download: a bare .exe on Windows, an archive elsewhere.
    await expect(card).toContainText(
      win
        ? `from Google (about ${process.arch === 'arm64' ? 250 : 270} MB) into`
        : 'from Google (about 100 MB, about 300 MB once unpacked) into',
    );
    await expect(card).toContainText('a code that you paste here');
    await expect(card).toContainText('ticked by default');
    await expect(card.locator('.a-term-card-warn')).toHaveCount(mac ? 1 : 0);
    if (mac) {
      await expect(card.locator('.a-term-card-warn')).toContainText(MAC_WARNING);
      await expect(card.locator('.a-term-card-warn')).toContainText(MAC_FIREWALL);
    }
    await expect(assistant.locator('.a-body')).toBeHidden();
    await assistant
      .getByRole('button', { name: 'Download and install Antigravity' })
      .click({ trial: true, timeout: 10_000 });
    expect(fs.existsSync(ax.toolsDir)).toBe(false);

    // "Install" the fake at the path the core resolves. Its home already
    // holds a hook and a server of the user's own: both must survive.
    const bin = installFakeAntigravity(ax.installDir);
    const appDir = stagedAppDir(home);
    const realApp = fs.realpathSync(appDir);
    const ownHook = {
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'true' }] }],
    };
    const ownServer = { command: '/usr/bin/true', args: [] };
    fs.mkdirSync(path.dirname(antigravityHookFilePath(ax.homeDir)), { recursive: true });
    fs.writeFileSync(antigravityHookFilePath(ax.homeDir), JSON.stringify({ mine: ownHook }));
    fs.writeFileSync(
      antigravityMcpFilePath(ax.homeDir),
      JSON.stringify({ mcpServers: { mine: ownServer } }),
    );
    // Start it (New chat: the consent card has no Start button).
    await assistant.getByRole('button', { name: 'New conversation' }).click();
    await expect(card).toHaveCount(0);
    await expect(assistant.locator('.a-term[data-running="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    await expect(assistant.locator('.a-term-warn')).toHaveCount(0);

    // Signed out: not ready for a pasted request (it would land in its
    // sign-in menu).
    const ready = (r: boolean) => terminalReady(assistant, r);
    await expect(ready(false)).toHaveCount(1);

    // Run by absolute path in the app folder.
    expect(fs.readFileSync(rec('cwd.txt'), 'utf8').trim()).toBe(realApp);
    expect(fs.realpathSync(bin)).toBe(
      fs.realpathSync(path.join(ax.installDir, win ? 'antigravity.exe' : 'antigravity')),
    );

    // Its env: its own home (HOME + the XDG folders; Windows: HOME,
    // USERPROFILE + APPDATA, as it has no home variable of its own), also in
    // the cage where the other agents get the run scratch; both off
    // switches, no override inherited, the hook channel, the broker as its
    // only network path, TMP in the run scratch. Linux: in its OWN empty
    // network namespace; macOS: its own `open` first on the PATH (the
    // system's one crashes in the cage); Windows: the AppContainer, the hook
    // channel through a pipe.
    const env = fs.readFileSync(rec('env.txt'), 'utf8');
    // Started under the folder's REAL path (macOS: the temp folder's /var is
    // a link): Antigravity takes its workspace from that name, and the
    // folder trusted below is the real path. (Windows has no PWD: cwd.txt.)
    if (!win) expect(env).toContain(`\nPWD=${realApp}\n`);
    expect(env).toContain(`\nHOME=${ax.homeDir}\n`);
    if (win) {
      expect(env).toContain(`\nUSERPROFILE=${ax.homeDir}\n`);
      expect(env).toContain(`\nAPPDATA=${path.join(ax.homeDir, 'AppData', 'Roaming')}\n`);
    } else {
      expect(env).toContain(`\nXDG_CONFIG_HOME=${path.join(ax.homeDir, '.config')}\n`);
      expect(env).toContain(`\nXDG_CACHE_HOME=${path.join(ax.homeDir, '.cache')}\n`);
    }
    for (const [k, v] of Object.entries(ANTIGRAVITY_OFF_ENV))
      expect(env).toContain(`\n${k}=${v}\n`);
    // Windows: no browser started from the cage (antigravity.ts
    // ANTIGRAVITY_WIN_NO_BROWSER_ENV). Not checked elsewhere: a run over SSH
    // passes its own SSH_CONNECTION through.
    if (win) {
      const ssh = ANTIGRAVITY_WIN_NO_BROWSER_ENV.SSH_CONNECTION;
      expect(env).toContain(`\nSSH_CONNECTION=${ssh}\n`);
    }
    expect(env).not.toMatch(/^(GEMINI_|GOOGLE_|ANTIGRAVITY_|CLOUD_CODE_|AGY_ADC)/m);
    expect(env).toMatch(/^TWEAKABLE_HOOK_TOKEN=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
    expect(env).toMatch(/^TMPDIR=.*run-scratch$/m);
    expect(env).toContain('npm_config_ignore_scripts=true\n');
    if (mac) {
      expect(env).toMatch(/^PATH=[^:\n]*run-scratch\/antigravity-bin:/m);
    } else if (win) {
      expect(env).toMatch(/^TWEAKABLE_HOOK_SOCKET=\\\\\.\\pipe\\.+$/m);
      // In an AppContainer, Windows points LOCALAPPDATA at the container's
      // own folder under the one given (<scratch>\AppData\Local\Packages\
      // <profile>\AC); its Temp exists (agent-cli.ts agentWinTempDir).
      const local = /^LOCALAPPDATA=(.*)$/m.exec(env)?.[1] ?? '';
      expect(path.basename(local)).toBe('AC');
      expect(path.basename(path.dirname(local))).toMatch(/^tweakable\.cage\.[0-9a-f]{16}$/i);
      expect(fs.statSync(path.join(local, 'Temp')).isDirectory()).toBe(true);
      // The hook command's bare `node` is the bundled one (first on PATH).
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

    // Its argv: accept-edits, the app folder trusted for this launch with its
    // off settings, the effort, NO model (empty = its default for the
    // account), no History.
    const argv = JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
    expect(argv).toEqual([
      '--mode',
      'accept-edits',
      '--settings',
      JSON.stringify(antigravityLaunchSettings(realApp)),
      '--effort',
      'max',
    ]);

    // The three files the core wrote into its home before the start. Our
    // named hook (the bundled node, `--antigravity`) on every event we listen
    // to, beside the user's own.
    const hookFile = JSON.parse(fs.readFileSync(antigravityHookFilePath(ax.homeDir), 'utf8')) as {
      mine: unknown;
      [name: string]: unknown;
    };
    expect(hookFile.mine).toEqual(ownHook);
    const ours = hookFile[ANTIGRAVITY_HOOK_NAME] as Record<string, unknown[]>;
    expect(Object.keys(ours).sort()).toEqual([...ANTIGRAVITY_HOOK_EVENTS].sort());
    type Handler = { type: string; command: string; timeout: number };
    for (const event of ANTIGRAVITY_HOOK_EVENTS) {
      const entry = ours[event][0] as Handler & { matcher?: string; hooks?: Handler[] };
      const handler = event === 'PreToolUse' ? entry.hooks![0] : entry;
      if (event === 'PreToolUse') expect(entry.matcher).toBe('*');
      expect(handler.type).toBe('command');
      expect(handler.command).toMatch(/claude-hook\.js/);
      expect(handler.command.endsWith(` ${ANTIGRAVITY_HOOK_FLAG}`)).toBe(true);
      // Windows: a bare `node` (cmd.exe in the cage cannot start a program
      // named by its full path - measured).
      if (win) expect(handler.command.startsWith('node ')).toBe(true);
      expect(handler.timeout).toBe(ANTIGRAVITY_HOOK_TIMEOUT_S);
    }
    // Our command tool's server (the bundled node on its program, offered
    // from the first request): commands run in the app folder with the run
    // scratch as HOME - never Antigravity's own home, where its login is.
    const mcp = JSON.parse(fs.readFileSync(antigravityMcpFilePath(ax.homeDir), 'utf8')) as {
      mcpServers: Record<
        string,
        { command: string; args: string[]; env: Record<string, string>; tools: object }
      >;
    };
    expect(mcp.mcpServers.mine).toEqual(ownServer);
    const server = mcp.mcpServers[ANTIGRAVITY_MCP_SERVER];
    expect(path.isAbsolute(server.command)).toBe(true);
    expect(server.args.at(-1)).toMatch(/antigravity-mcp\.js$/);
    expect(server.env[ANTIGRAVITY_MCP_CWD_ENV]).toBe(realApp);
    expect(server.env[ANTIGRAVITY_MCP_HOME_ENV]).toMatch(/run-scratch$/);
    expect(server.tools).toEqual({ [ANTIGRAVITY_MCP_TOOL]: { eager: true } });
    // Our rules: the contract (naming our command tool and this terminal),
    // and what belongs to this start (manual apply mode).
    const contract = fs.readFileSync(antigravityRulesFilePath(ax.homeDir), 'utf8');
    expect(contract).toContain('You are running inside Tweakable');
    expect(contract).toContain('("Antigravity terminal")');
    expect(contract).toContain(`Run shell commands with the \`${ANTIGRAVITY_COMMAND_TOOL}\` tool`);
    expect(contract).not.toContain('{{');
    const sessionRules = fs.readFileSync(antigravitySessionRulesFilePath(ax.homeDir), 'utf8');
    expect(sessionRules).toContain('wait for me to apply (manual)');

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
    const setMode = (mode: 'hot' | 'manual') =>
      assistant.evaluate(
        (m) =>
          (
            window as unknown as { shell: { setApplyMode: (x: string) => Promise<unknown> } }
          ).shell.setApplyMode(m),
        mode,
      );
    const injected = (entry: LogEntry): string => {
      const parsed = JSON.parse(entry.out ?? '{}') as {
        injectSteps?: { systemMessage: { systemMessage: string } }[];
      };
      return parsed.injectSteps?.[0].systemMessage.systemMessage ?? '';
    };

    // The cage holds: a write outside the app folder is refused. Listening:
    // Linux - an ephemeral port only; macOS - Antigravity cannot start
    // without listening and Seatbelt has no narrower rule, so any port passes
    // there (what the warning above is about); Windows - the AppContainer
    // lets any loopback port listen (as for Grok there).
    fs.rmSync(ESCAPE_FILE, { force: true });
    expect((await send('escape')).result).toBe('DENIED');
    expect(fs.existsSync(ESCAPE_FILE)).toBe(false);
    expect((await send(`bind ${await freePort()}`)).results).toEqual([
      'BIND-OK',
      linux ? 'BIND-EACCES' : 'BIND-OK',
    ]);
    // macOS: the `open` it runs for its sign-in page is ours, which only
    // says no.
    if (mac) {
      expect(await send('open')).toMatchObject({
        status: 1,
        out: "open: not available in the Assistant's sandbox",
      });
    }

    // A turn's first PreInvocation reaches the core: the turn starts, and the
    // panel is ready from there on (its prompt is up). No apply-mode news yet.
    const first = await send('turn Make the list green');
    expect(first.status).toBe(0);
    expect(injected(first)).not.toContain('apply mode');
    await busy(true, 'PreInvocation starts a turn');
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });
    // The turn's later model calls are not forwarded: one empty object each.
    expect(await send('again')).toMatchObject({ status: 0, out: '{}' });

    // PreToolUse answers for every tool, with no core in between: its own
    // command tool denied (the reason names ours), its schedulers and
    // subagents denied, a file tool allowed.
    const decision = async (tool: string) =>
      JSON.parse((await send(`tool ${tool}`)).out ?? '{}') as { decision: string; reason?: string };
    const builtin = await decision('run_command');
    expect(builtin.decision).toBe('deny');
    expect(builtin.reason).toContain(`Use the ${ANTIGRAVITY_COMMAND_TOOL} tool`);
    for (const tool of ['schedule', 'swarm', 'run_workflow', 'invoke_subagent']) {
      expect(await decision(tool)).toEqual({
        decision: 'deny',
        reason: `${tool} is turned off in this app.`,
      });
    }
    expect(await decision('read_file')).toEqual({ decision: 'allow' });
    expect(await decision('search_web')).toEqual({ decision: 'allow' });
    // Our tool runs at once (no prompt of its own), through a shell (bash /
    // sh; Windows: PowerShell 5.1): in the app folder, with the run scratch
    // as HOME, still in the cage.
    const lf = (s: string | null | undefined) => (s ?? '').replace(/\r\n/g, '\n');
    const sum = await send(win ? 'run echo tweakable-$(6*7)' : 'run echo tweakable-$((6*7))');
    expect(sum.decision).toBe('auto_approve');
    expect(lf(sum.output)).toBe('tweakable-42\n[exit code 0]');
    const where = await send(
      win
        ? 'run (Get-Location).Path; "home=$env:USERPROFILE"; "major=$($PSVersionTable.PSVersion.Major)"'
        : 'run pwd -P; echo "home=$HOME"',
    );
    expect(lf(where.output)).toContain(`${realApp}\n`);
    expect(lf(where.output)).toMatch(/home=.*run-scratch\n/);
    if (win) expect(lf(where.output)).toContain('major=5\n');
    const outside = await send(
      win ? `run 'x' | Out-File -LiteralPath '${ESCAPE_FILE}'` : `run echo x > ${ESCAPE_FILE}`,
    );
    expect(outside.output).toMatch(/\[exit code [1-9]/);
    expect(fs.existsSync(ESCAPE_FILE)).toBe(false);
    // A cancelled call (its Esc) stops the command, from inside the cage.
    expect((await send('cancel')).result).toBe('GONE');
    expect((await state()).terminalBusy, 'tool calls do not end the turn').toBe(true);
    await send('stop');
    await busy(false, 'Stop ends the turn');

    // An apply-mode change during the session reaches the next turn, once, as
    // an injected system message.
    await setMode('hot');
    const told = await send('turn now in hot mode');
    expect(injected(told)).toContain("The user changed the app's apply mode");
    expect(injected(told)).toContain('auto-apply (hot)');
    await busy(true, 'a second turn');
    await send('stop');
    await busy(false, 'its Stop');
    expect(injected(await send('turn once more'))).not.toContain('apply mode');
    await busy(true, 'a third turn');
    // Esc fires no hook in Antigravity: the turn ends through the panel's own
    // fallback (the key, then silence).
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Escape');
    await busy(false, 'an interrupted turn ends without a hook');
    await setMode('manual');

    // Its sign-in link (a terminal hyperlink - it never calls $BROWSER): the
    // core opens Google's sign-in page for Antigravity, and Google's "Verify
    // your info" page; the same page with another redirect is not opened. The
    // real shell.openExternal is stubbed so the test opens no browser.
    const opened = await stubOpenExternal(app);
    // (A refused link leaves the core's rate limit alone: had it been opened,
    // the good one would be held back, and the list would show the bad one.)
    await send('signinbad');
    await send('signin');
    expect(await poll(async () => (await opened()).length === 1, 10_000), dump()).toBe(true);
    expect(await opened()).toEqual([SIGN_IN_URL]);
    // (The core opens at most one sign-in page per SIGN_IN_OPEN_INTERVAL_MS.)
    await new Promise((r) => setTimeout(r, SIGN_IN_OPEN_INTERVAL_MS + 200));
    await send('verify');
    expect(await poll(async () => (await opened()).length === 2, 10_000), dump()).toBe(true);
    expect((await opened())[1]).toBe(VERIFY_URL);

    // A clean exit keeps the panel, with a Start button; Start runs it again
    // with our hook put back (an edit by the agent does not survive).
    const restart = async () => {
      fs.rmSync(rec('args.json'));
      await typeInTerminal(assistant, '0');
      await expect(assistant.locator('.a-term-start')).toHaveText('Start Antigravity', {
        timeout: 15_000,
      });
      await assistant.locator('.a-term-start').click();
      expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    };
    fs.writeFileSync(antigravityHookFilePath(ax.homeDir), JSON.stringify({ mine: ownHook }));
    await restart();
    // Our hook is back beside the user's own one.
    expect(
      Object.keys(
        JSON.parse(fs.readFileSync(antigravityHookFilePath(ax.homeDir), 'utf8')) as object,
      ).sort(),
    ).toEqual(['mine', ANTIGRAVITY_HOOK_NAME].sort());

    // Still signed out, so on its sign-in menu again: a request from the app
    // is HELD (the menu would swallow a paste). The sign-in and the first-run
    // screens made in the panel then leave its two files: ready without a
    // prompt, and the next request goes straight into its prompt.
    await expect(ready(false)).toHaveCount(1);
    const held = assistant.locator('.a-term-held');
    const ideas = appPage.locator('button.idea');
    await appPage.locator('#tab-ideas').click();
    await expect(ideas.first()).toBeVisible({ timeout: 15_000 });
    const idea0 = (await ideas.nth(0).innerText()).trim();
    await ideas.nth(0).click();
    await expect(held, 'held on its sign-in menu').toContainText(idea0, { timeout: 15_000 });
    await expect(held).toContainText('to paste once Antigravity shows its prompt');
    // Signed in, its first-run screens still to go: not yet.
    fs.mkdirSync(path.dirname(antigravityTokenFilePath(ax.homeDir)), { recursive: true });
    fs.writeFileSync(antigravityTokenFilePath(ax.homeDir), '{"token":"t"}', { mode: 0o600 });
    fs.mkdirSync(path.dirname(antigravityOnboardingFilePath(ax.homeDir)), { recursive: true });
    fs.writeFileSync(antigravityOnboardingFilePath(ax.homeDir), '{"onboardingComplete":false}');
    // (Past the core's looks at those files, two in a row.)
    await new Promise((r) => setTimeout(r, ANTIGRAVITY_READY_POLL_MS * 3));
    await expect(ready(false)).toHaveCount(1);
    // Its last screen confirmed. (The request held meanwhile stays the user's
    // to paste, as with the other terminals.)
    signInFakeHome(ax.homeDir);
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });
    expect(dump()).toContain('Antigravity reached its prompt');
    await expect(held).toContainText(idea0);
    await held.getByRole('button', { name: 'Forget this request' }).click();
    await expect(held).toHaveCount(0);
    const idea1 = (await ideas.nth(1).innerText()).trim();
    await ideas.nth(1).click();
    // (No bar comes; once the paste had time to land in the fake's line, Enter
    // submits that line to it, which records it.)
    await new Promise((r) => setTimeout(r, 2000));
    await expect(held).toHaveCount(0);
    await assistant.locator('.a-term .xterm').click();
    await assistant.keyboard.press('Enter');
    expect(await poll(async () => entries().some((e) => e.cmd === 'line'), 15_000), dump()).toBe(
      true,
    );
    expect(entries().filter((e) => e.cmd === 'line')).toEqual([{ cmd: 'line', text: idea1 }]);

    // Started again signed in and past its first-run screens: ready at once.
    await restart();
    await expect(ready(true)).toHaveCount(1, { timeout: 15_000 });

    // History reopens the folder's last conversation: Antigravity's own
    // "continue" (it keeps the folder -> conversation map itself).
    fs.rmSync(rec('args.json'));
    await assistant.getByRole('button', { name: 'Conversation history' }).click();
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    const resumed = JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
    expect(resumed.at(-1)).toBe('--continue');
    expect(resumed).not.toContain('--model');
  } finally {
    await appBrowser?.close().catch(() => {});
    if (launched) await closeCore(launched);
    fs.rmSync(ESCAPE_FILE, { force: true });
    await removeHome(home);
  }
});

test('Antigravity terminal: the Google account card, then the account’s models and their levels', async () => {
  test.skip(!currentAntigravityPlatform(), 'Antigravity is not offered on this system');
  test.setTimeout(150_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agy-models-e2e-'));
  let launched: ElectronApplication | null = null;
  let appBrowser: Browser | null = null;
  try {
    const ax = antigravityPaths(coreDataRoot(home));
    const rec = (name: string) => path.join(ax.homeDir, 'fake', name);
    // Installed and signed in before the start: Settings reads its model list.
    installFakeAntigravity(ax.installDir);
    signInFakeHome(ax.homeDir);
    const debugPort = await freePort();
    const app = (launched = await launchCore(home, { debugPort }));
    const { sawMarker, dump } = collectOutput(app);

    expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
    const ui = await openAssistant(app, debugPort);
    appBrowser = ui.browser;
    const { assistant } = ui;
    const getConfig = () =>
      assistant.evaluate(() => (window as unknown as Bridge).assistant.getConfig());
    const argv = () => JSON.parse(fs.readFileSync(rec('args.json'), 'utf8')) as string[];
    const newChat = async () => {
      fs.rmSync(rec('args.json'), { force: true });
      await assistant.getByRole('button', { name: 'New conversation' }).click();
      expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
      return argv();
    };

    // The "Connect an AI" screen's Google path (no Pro here): its steps, then
    // "Use my Google account" picks the Antigravity terminal - the same
    // choice as Settings > AI (its own default model) - and the panel shows
    // the terminal, not the chat. Signed in: ready for a request at once.
    const screen = assistant.locator('section.cx');
    await screen.getByRole('button', { name: /A Google account/ }).click({ timeout: 15_000 });
    await expect(screen).toContainText('paste a code from your browser');
    await screen.getByRole('button', { name: 'Use my Google account' }).click();
    await expect(screen).toBeHidden();
    expect(await getConfig()).toMatchObject({
      provider: 'google',
      billing: 'antigravity',
      model: '',
      effort: 'high',
    });
    await expect(assistant.locator('.a-term')).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-body')).toBeHidden();
    await expect(assistant.locator('.a-term[data-ready="true"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
    expect(argv().slice(-2)).toEqual(['--effort', 'high']);
    expect(argv()).not.toContain('--model');

    const settings = await showAiSettings(assistant);
    await expect(settings.locator('.a-rsel-btn')).toContainText('Google Gemini');
    await expect(settings.getByLabel(ANTIGRAVITY_RADIO)).toBeChecked();
    await expect(settings.locator('.a-current-model')).toContainText('Antigravity');

    // The list comes from `agy models` with Antigravity's own home, run
    // IN THE CAGE (fixed argv; Linux: its own network namespace). Google names
    // one row per model and level: the dropdown has each model once, plus
    // "Antigravity default" and "Other".
    const modelSelect = settings.getByRole('combobox', { name: 'Antigravity model' });
    await expect(modelSelect).toBeVisible({ timeout: 20_000 });
    expect(
      await modelSelect
        .locator('option')
        .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).text.trim())),
    ).toEqual([
      'Antigravity default (recommended)',
      'Gemini 4 Hydrogen',
      'Gemini 3.1 Pro',
      'Other model name...',
    ]);
    expect(await optionValues(modelSelect)).toEqual([
      '',
      'gemini-4-hydrogen',
      'gemini-3.1-pro',
      '__other',
    ]);
    expect(fs.readFileSync(rec('models-args.txt'), 'utf8').trim()).toBe('models');
    const modelsEnv = fs.readFileSync(rec('models-env.txt'), 'utf8');
    expect(modelsEnv).toContain(`\nHOME=${ax.homeDir}\n`);
    expect(modelsEnv).toMatch(/^TMPDIR=.*run-scratch$/m);
    expect(modelsEnv).toMatch(/^HTTPS_PROXY=http:\/\/proxy:[0-9a-f]+@127\.0\.0\.1:\d+$/m);
    if (win) expect(modelsEnv).toContain(`\nUSERPROFILE=${ax.homeDir}\n`);
    if (linux) {
      expectAgentNetns(fs.readFileSync(rec('models-netns.txt'), 'utf8').trim());
    }

    // Its default model: Effort offers every level one of the account's
    // models has (no Max here).
    await expect(modelSelect).toHaveValue('');
    const effort = settings.getByRole('combobox', { name: 'Effort' });
    expect(await optionValues(effort)).toEqual(['low', 'medium', 'high', 'xhigh']);
    await effort.selectOption('xhigh');
    expect(await poll(async () => (await getConfig()).effort === 'xhigh', 10_000)).toBe(true);

    // A model that lacks the saved level: saved with the nearest one it has,
    // and the message says so; Effort then offers that model's levels.
    await modelSelect.selectOption('gemini-3.1-pro');
    await expect(assistant.locator('.a-toast')).toContainText(
      'The model is now Gemini 3.1 Pro. It does not offer that effort, so Effort is now High.',
    );
    expect(await getConfig()).toMatchObject({ model: 'gemini-3.1-pro', effort: 'high' });
    await expect(modelSelect).toHaveValue('gemini-3.1-pro');
    expect(await optionValues(effort)).toEqual(['low', 'high']);
    await expect(settings.getByText('These are the levels Gemini 3.1 Pro offers.')).toBeVisible();
    // The other model keeps the level it has.
    await modelSelect.selectOption('gemini-4-hydrogen');
    expect(await poll(async () => (await getConfig()).model === 'gemini-4-hydrogen', 10_000)).toBe(
      true,
    );
    expect(await optionValues(effort)).toEqual(['low', 'medium', 'high', 'xhigh']);
    await effort.selectOption('low');
    expect(await poll(async () => (await getConfig()).effort === 'low', 10_000)).toBe(true);
    await assistant.getByRole('button', { name: 'Close settings' }).click();

    // The next start gets the model WITHOUT a level + the effort: a row of
    // Google's list beside another effort would be refused.
    expect((await newChat()).slice(-4)).toEqual([
      '--model',
      'gemini-4-hydrogen',
      '--effort',
      'low',
    ]);

    // One Antigravity session on the machine (every app's core shares its
    // home): the running session's lock, in its tools folder, is this core's.
    // Another app's live session (this test process stands in for its core)
    // refuses the next start - its end leaves that lock alone - and the panel
    // offers Start again; once that session is gone, Start runs it.
    const lockFile = path.join(ax.toolsDir, ANTIGRAVITY_SESSION_LOCK_FILE);
    const requestFile = path.join(ax.toolsDir, ANTIGRAVITY_SESSION_REQUEST_FILE);
    type Lock = { pid: number; token: string; app: string; at: number; yields?: boolean };
    const readLock = () => JSON.parse(fs.readFileSync(lockFile, 'utf8')) as Lock;
    const ours = readLock();
    expect(ours.pid).not.toBe(process.pid);
    expect(ours.yields).toBe(true);
    const startButton = assistant.getByRole('button', { name: 'Start Antigravity' });
    const takeOverButton = (from: string) =>
      assistant.getByRole('button', { name: `Stop it in ${from} and start it here` });
    // The other app's session, then a start here: refused.
    const heldBy = async (lock: Lock, start: () => Promise<void>) => {
      fs.writeFileSync(lockFile, JSON.stringify(lock));
      fs.rmSync(rec('args.json'), { force: true });
      await start();
      expect(
        await sawMarker(
          `Antigravity is already running in another app (${lock.app}): not started`,
          15_000,
        ),
        dump(),
      ).toBe(true);
      await expect(startButton).toBeVisible({ timeout: 15_000 });
      expect(fs.existsSync(rec('args.json'))).toBe(false);
      expect(readLock()).toEqual(lock);
    };
    const started = async () => {
      expect(await poll(async () => fs.existsSync(rec('args.json')), 15_000), dump()).toBe(true);
      expect(readLock()).toMatchObject({ pid: ours.pid, app: ours.app });
    };
    // A core from before the requests (its lock does not say it yields): only
    // Start is offered.
    const other: Lock = { pid: process.pid, token: 'other', app: 'Other App', at: Date.now() };
    await heldBy(other, () => assistant.getByRole('button', { name: 'New conversation' }).click());
    await expect(assistant.locator('.a-term-takeover')).toHaveCount(0);
    fs.rmSync(lockFile);
    await startButton.click();
    await started();

    // "Stop it in <app> and start it here": this core asks that app's core
    // for the session, in a request beside the lock that names the lock and
    // this app. A core that does not answer keeps its session: the wait ends,
    // the request is withdrawn, and only Start is offered again.
    const slow: Lock = { ...other, token: 'slow', app: 'Slow App', at: Date.now(), yields: true };
    await heldBy(slow, () => assistant.getByRole('button', { name: 'New conversation' }).click());
    await takeOverButton('Slow App').click();
    expect(await poll(async () => fs.existsSync(requestFile), 10_000), dump()).toBe(true);
    expect(JSON.parse(fs.readFileSync(requestFile, 'utf8'))).toMatchObject({
      token: 'slow',
      app: ours.app,
    });
    await expect(startButton).toHaveCount(0);
    expect(
      await sawMarker(
        'Antigravity is already running in another app (Slow App): it did not stop when asked',
        40_000,
      ),
      dump(),
    ).toBe(true);
    await expect(startButton).toBeVisible({ timeout: 15_000 });
    await expect(assistant.locator('.a-term-takeover')).toHaveCount(0);
    expect(fs.existsSync(requestFile)).toBe(false);
    expect(fs.existsSync(rec('args.json'))).toBe(false);
    expect(readLock()).toEqual(slow);

    // A core that answers: its session ends, its lock goes, and Antigravity
    // starts here.
    const kind: Lock = { ...slow, token: 'kind', app: 'Kind App', at: Date.now() };
    await heldBy(kind, () => startButton.click());
    await takeOverButton('Kind App').click();
    expect(await poll(async () => fs.existsSync(requestFile), 10_000), dump()).toBe(true);
    expect(JSON.parse(fs.readFileSync(requestFile, 'utf8'))).toMatchObject({ token: 'kind' });
    fs.rmSync(lockFile);
    await started();
    expect(await poll(async () => !fs.existsSync(requestFile), 10_000)).toBe(true);

    // The other way: another app's user asks for the session this core runs.
    // It stops here - the panel offers Start, and to take it back - and its
    // lock and the request go.
    fs.writeFileSync(
      requestFile,
      JSON.stringify({ token: readLock().token, id: 'test', app: 'Kind App', at: Date.now() }),
    );
    expect(
      await sawMarker(
        'Antigravity was asked for by another app (Kind App): stopping it here',
        15_000,
      ),
      dump(),
    ).toBe(true);
    await expect(startButton).toBeVisible({ timeout: 15_000 });
    await expect(takeOverButton('Kind App')).toBeVisible();
    expect(await poll(async () => !fs.existsSync(lockFile), 10_000), dump()).toBe(true);
    expect(fs.existsSync(requestFile)).toBe(false);
    fs.rmSync(rec('args.json'), { force: true });
    await startButton.click();
    await started();

    // "Other model name": a row typed whole names its own level - no effort
    // goes beside it.
    const again = await showAiSettings(assistant);
    await again.getByRole('combobox', { name: 'Antigravity model' }).selectOption('__other');
    const field = again.getByRole('textbox', { name: 'Model name' });
    await field.fill('gemini-4-hydrogen-xhigh');
    await again.getByRole('button', { name: 'Save model' }).click();
    expect(
      await poll(async () => (await getConfig()).model === 'gemini-4-hydrogen-xhigh', 10_000),
    ).toBe(true);
    await assistant.getByRole('button', { name: 'Close settings' }).click();
    const typed = await newChat();
    expect(typed.slice(-2)).toEqual(['--model', 'gemini-4-hydrogen-xhigh']);
    expect(typed).not.toContain('--effort');

    // Back to "Antigravity default", then to the API key: the empty model is
    // the Gemini API's default there, and empty again for the terminal.
    const back = await showAiSettings(assistant);
    await back.getByRole('combobox', { name: 'Antigravity model' }).selectOption('');
    expect(await poll(async () => (await getConfig()).model === '', 10_000)).toBe(true);
    await back.getByLabel('Use my own API key').check();
    expect(await poll(async () => (await getConfig()).billing === 'key', 10_000)).toBe(true);
    expect((await getConfig()).model).toBe(GEMINI_DEFAULT_MODEL);
    await expect(back.getByRole('button', { name: 'Save key' })).toBeVisible();
    await back.getByLabel(ANTIGRAVITY_RADIO).check();
    expect(await poll(async () => (await getConfig()).billing === 'antigravity', 10_000)).toBe(
      true,
    );
    expect((await getConfig()).model).toBe('');
  } finally {
    await appBrowser?.close().catch(() => {});
    if (launched) await closeCore(launched);
    await removeHome(home);
  }
});

test('Antigravity terminal: two apps on the machine - one takes the session from the other', async () => {
  test.skip(!currentAntigravityPlatform(), 'Antigravity is not offered on this system');
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agy-two-e2e-'));
  // Both cores (the same HOME) share Antigravity's install, home and lock.
  const ax = antigravityPaths(coreDataRoot(home));
  const lockFile = path.join(ax.toolsDir, ANTIGRAVITY_SESSION_LOCK_FILE);
  const requestFile = path.join(ax.toolsDir, ANTIGRAVITY_SESSION_REQUEST_FILE);
  const lock = () => JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid: number; app: string };
  installFakeAntigravity(ax.installDir);
  signInFakeHome(ax.homeDir);
  const SECOND = 'Second App';
  const browsers: Browser[] = [];
  const cores: ElectronApplication[] = [];
  let dumps = () => '';

  try {
    // An app with Antigravity chosen and its panel open.
    const open = async (second?: string) => {
      const debugPort = await freePort();
      const app = await launchCore(home, { debugPort, second });
      cores.push(app);
      const { sawMarker, dump } = collectOutput(app);
      const earlier = dumps;
      dumps = () => earlier() + dump();
      expect(await sawMarker('[app] window shown', 90_000), dump()).toBe(true);
      const ui = await openAssistant(app, debugPort);
      browsers.push(ui.browser);
      const screen = ui.assistant.locator('section.cx');
      await screen.getByRole('button', { name: /A Google account/ }).click({ timeout: 15_000 });
      await screen.getByRole('button', { name: 'Use my Google account' }).click();
      await expect(screen).toBeHidden();
      return {
        sawMarker,
        // The core's own pid (what its lock records): on Windows, Playwright
        // starts Electron through cmd.exe, whose pid app.process() gives.
        pid: await app.evaluate(() => process.pid),
        start: ui.assistant.getByRole('button', { name: 'Start Antigravity' }),
        takeOver: (from: string) =>
          ui.assistant.getByRole('button', { name: `Stop it in ${from} and start it here` }),
      };
    };
    const runsIn = async (pid: number | undefined, app: string) => {
      expect(
        await poll(async () => fs.existsSync(lockFile) && lock().pid === pid, 20_000),
        dumps(),
      ).toBe(true);
      expect(lock().app).toBe(app);
      expect(fs.existsSync(requestFile)).toBe(false);
    };

    // The first app runs it.
    const first = await open();
    const firstName = (
      JSON.parse(fs.readFileSync(path.join(home, 'app', 'tweakable.json'), 'utf8')) as {
        name: string;
      }
    ).name;
    await runsIn(first.pid, firstName);

    // The second app: refused, the first one's session untouched; its user
    // takes it - the first app's core stops its session and says where it
    // went, and it runs in the second.
    const second = await open(SECOND);
    expect(
      await second.sawMarker(
        `Antigravity is already running in another app (${firstName}): not started`,
        20_000,
      ),
      dumps(),
    ).toBe(true);
    await expect(second.start).toBeVisible({ timeout: 15_000 });
    expect(lock().pid).toBe(first.pid);
    await second.takeOver(firstName).click();
    expect(
      await first.sawMarker(
        `Antigravity was asked for by another app (${SECOND}): stopping it here`,
        15_000,
      ),
      dumps(),
    ).toBe(true);
    await runsIn(second.pid, SECOND);
    await expect(second.start).toHaveCount(0);
    await expect(first.start).toBeVisible({ timeout: 15_000 });

    // And back: the first app's panel, which knows where its session went,
    // offers to take it again without a refused Start first.
    await first.takeOver(SECOND).click();
    await runsIn(first.pid, firstName);
    await expect(first.start).toHaveCount(0);
    await expect(second.start).toBeVisible({ timeout: 15_000 });
  } finally {
    for (const browser of browsers) await browser.close().catch(() => {});
    for (const app of cores) await closeCore(app);
    await removeHome(home);
  }
});
