// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// End-to-end flow (Linux): the summon shortcut in a Wayland session, where the
// core is an X11 window served by Xwayland and the DESKTOP can hold the key
// through its GlobalShortcuts portal (system-shortcut.ts,
// desktop-shortcuts.ts). The rule under test: the desktop's dialog never comes
// out of the blue.
//   - at launch nothing is asked: the core grabs the key itself, the portal is
//     only probed, and Settings > Assistant offers "Confirm with the system";
//   - that button asks the desktop; while its dialog is open nothing else (a
//     signal from another core) closes it; once accepted the desktop holds the
//     key, its presses summon the assistant, and the key is remembered;
//   - a new key is asked at once (the user is acting on the shortcut);
//   - after a restart the confirmed key is bound again with no dialog;
//   - a request made in ANOTHER core's settings reaches this holder through the
//     signal file; and when another core holds the shortcut, this core's
//     settings show that core's state and pass the user's requests on to it.
// The desktop is a stand-in portal (../portal-stand-in.ts) on a private
// dbus-daemon; a process named Xwayland with this X display in its arguments
// makes the core's Xwayland check pass under xvfb; the Kit's hidden menu entry
// for the core's windows is written into the throwaway HOME. The plain X11
// case (no Xwayland: the grab, nothing offered) is summon-shortcut.spec.ts.
//
// Second test: a Wayland session whose desktop has NO such portal (GNOME 46).
// The core keeps its own grab, offers nothing to confirm, and Settings >
// Assistant says the shortcut may not work while another program is in front -
// in the holder's settings and, through the status file, in another core's.
//==============================================================================

import { test, expect, type ElectronApplication, type Browser } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  CORE_DIR,
  launchCore,
  collectOutput,
  assistantPage,
  killStrays,
  freePort,
  connectAppPage,
  visibleWindowCount,
  poll,
  closeCore,
} from './core-harness';
import { startTestBus, until, type TestBus } from '../dbus-test-bus';
import { startPortal, type PortalStandIn } from '../portal-stand-in';

const DEFAULT = 'CommandOrControl+Shift+Alt+A';
const CORE_ENTRY = 'tweakable-desktop-1-core-window';

/**
 * A process named Xwayland that "serves" this X display: what the core looks
 * for to know it runs inside a Wayland session (displayIsXwayland).
 */
function fakeXwayland(): ChildProcess {
  const display = /^(?:unix)?:(\d+)/.exec(process.env.DISPLAY || '');
  if (!display) throw new Error(`no local X display to stand in for (${process.env.DISPLAY})`);
  return spawn(
    'bash',
    [
      '-c',
      'exec -a Xwayland "$0" -e "setInterval(() => {}, 1e6)" "$1"',
      process.execPath,
      `:${display[1]}`,
    ],
    { stdio: 'ignore' },
  );
}

/**
 * The summon shortcut the desktop confirmed, as the core stored it.
 */
function storedConfirmation(userData: string): { accelerator: string; systemId: string } | null {
  const db = new DatabaseSync(path.join(userData, 'core.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM core_config WHERE id = 1').get() as
      { data: string } | undefined;
    const config = row ? (JSON.parse(row.data) as { assistantShortcutSystem?: unknown }) : {};
    return (config.assistantShortcutSystem as { accelerator: string; systemId: string }) ?? null;
  } finally {
    db.close();
  }
}

/**
 * A launched core and what goes with it, filled in as the launch goes on, so
 * that a failed test still closes what it started.
 */
interface Run {
  core: ElectronApplication | null;
  browser: Browser | null;
  userData: string;
  dump: () => string;
}

const newRun = (): Run => ({ core: null, browser: null, userData: '', dump: () => '' });

/**
 * Launch the core on `home` and open its assistant on Settings > Assistant.
 */
async function openAssistantSettings(run: Run, home: string, env: Record<string, string>) {
  const debugPort = await freePort();
  const core = (run.core = await launchCore(home, { debugPort, env }));
  const out = collectOutput(core);
  run.dump = out.dump;
  expect(await out.sawMarker('[app] window shown', 90_000), run.dump()).toBe(true);
  run.userData = await core.evaluate(({ app: a }) => a.getPath('userData'));
  const conn = await connectAppPage(debugPort);
  run.browser = conn.browser;
  await conn.page.locator('.tb-assistant').click({ timeout: 15_000 });
  expect(await poll(async () => (await visibleWindowCount(core)) >= 1, 15_000), run.dump()).toBe(
    true,
  );
  const a = await assistantPage(core);
  await a.locator('button.a-icon[aria-label="Settings"]').click();
  await a.locator('.a-set-nav-item', { hasText: /^Assistant$/ }).click();
  return { core, a };
}

/**
 * Close what a run started: the page connection, the core, its strays.
 */
async function closeRun(run: Run): Promise<void> {
  if (run.browser) await run.browser.close().catch(() => {});
  if (run.core) await closeCore(run.core).catch(() => {});
  if (run.userData) killStrays(run.userData);
}

/**
 * Whether the core itself grabbed `accelerator` (Electron's globalShortcut).
 */
const held = (core: ElectronApplication, accelerator: string) =>
  core.evaluate(({ globalShortcut }, x) => globalShortcut.isRegistered(x), accelerator);

/**
 * What the holder published for the other cores' settings.
 */
function publishedStatus(userData: string) {
  return JSON.parse(fs.readFileSync(path.join(userData, 'assistant-shortcut.status'), 'utf8')) as {
    pid: number;
    system: { status: string; key: string; canConfigure: boolean } | null;
    waylandFallback: boolean;
  };
}

test('summon shortcut under Wayland: the desktop holds it, asked only from the settings', async () => {
  test.skip(
    process.platform !== 'linux',
    'the GlobalShortcuts portal is a Linux desktop mechanism',
  );
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-summon-desktop-e2e-'));
  // The menu entry the Kit's install adds for the core's own windows: the core
  // registers at the portal under it.
  const coreName = (
    JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8')) as { name: string }
  ).name;
  const menu = path.join(home, '.local', 'share', 'applications');
  fs.mkdirSync(menu, { recursive: true });
  fs.writeFileSync(
    path.join(menu, `${CORE_ENTRY}.desktop`),
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Tweakable Desktop',
      'Exec=/nonexistent/core --app=starter %U',
      'NoDisplay=true',
      `StartupWMClass=${coreName}`,
      '',
    ].join('\n'),
  );

  let bus: TestBus | null = null;
  let portal: PortalStandIn | null = null;
  let xwayland: ChildProcess | null = null;
  const run = newRun();

  try {
    bus = await startTestBus();
    // A recent portal: no session for a program that did not say who it is.
    const desk = (portal = await startPortal(bus.address, { requireAppId: true }));
    xwayland = fakeXwayland();
    const env = { DBUS_SESSION_BUS_ADDRESS: bus.address };

    const start = () => openAssistantSettings(run, home, env);
    const status = () => publishedStatus(run.userData);

    // --- Launch: nothing asked. ---
    let { core, a } = await start();
    expect(await held(core, DEFAULT), run.dump()).toBe(true);
    const confirm = a.getByRole('button', { name: 'Confirm with the system', exact: true });
    await expect(confirm, run.dump()).toBeVisible({ timeout: 15_000 });
    await expect(a.getByText('Not confirmed by the system.')).toBeVisible();
    // The desktop can hold the key: no word of a shortcut that may not work.
    await expect(a.locator('.a-shortcut-fallback')).toHaveCount(0);
    expect(desk.dialogs).toEqual([]);
    expect(desk.binds).toBe(0);
    // (Chromium registers each Electron process too, on its own connection,
    // under its desktop name.)
    expect([...desk.registered.values()]).toContain(CORE_ENTRY);
    expect(desk.sessions.size).toBe(0);
    expect(status().system).toEqual({ status: 'shared', key: '', canConfigure: false });
    expect(storedConfirmation(run.userData)).toBeNull();

    // --- "Confirm with the system": the desktop's dialog, on the click. ---
    desk.answer = 'wait';
    await confirm.click();
    await until(() => desk.dialogs.length === 1);
    const firstId = desk.dialogs[0][0];
    expect(firstId).toMatch(/^assistant-[0-9a-f]{8}$/);
    await expect(a.getByText('Waiting for the system to confirm this shortcut...')).toBeVisible();
    expect(await held(core, DEFAULT), 'the grab is released while the desktop asks').toBe(false);
    // Another core's signal while the dialog is open leaves it alone.
    const signal = path.join(run.userData, 'assistant-shortcut.signal');
    fs.writeFileSync(signal, `999999:${Date.now()}\n`);
    await new Promise((r) => setTimeout(r, 800));
    expect(desk.closedRequests).toEqual([]);
    expect(desk.binds).toBe(1);

    desk.answerDialog(true);
    await expect(confirm).toHaveCount(0);
    const kbd = a.locator('.a-kbd');
    // The key cap shows the key as the desktop writes it.
    await expect(kbd).toHaveText('CTRL+SHIFT+ALT+a');
    expect(await held(core, DEFAULT), 'the desktop holds it, not the core').toBe(false);
    expect(status().system).toEqual({ status: 'ok', key: 'CTRL+SHIFT+ALT+a', canConfigure: true });
    expect(storedConfirmation(run.userData)).toEqual({ accelerator: DEFAULT, systemId: firstId });

    // --- The system's keyboard settings can be opened from here. ---
    await a.getByRole('button', { name: "Open the system's keyboard settings" }).click();
    await until(() => desk.configured.length === 1);

    // --- A press, as the desktop reports it, summons the assistant. ---
    await core.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows())
        if (w.getTitle().includes('assistant')) w.hide();
    });
    const hidden = await visibleWindowCount(core);
    desk.activate([...desk.sessions][0], firstId);
    expect(
      await poll(async () => (await visibleWindowCount(core)) === hidden + 1, 10_000),
      run.dump(),
    ).toBe(true);

    // --- A new key once the system holds one: asked at once, a new id. ---
    desk.answer = 'accept';
    await a.getByRole('button', { name: 'Change', exact: true }).click();
    const rec = a.locator('.a-shortcut-rec');
    await expect(rec).toBeFocused();
    // Recording: the desktop gives the key back meanwhile.
    await until(() => desk.sessions.size === 0);
    await rec.press('Control+Alt+K');
    await until(() => desk.dialogs.length === 2);
    const secondId = desk.dialogs[1][0];
    expect(secondId).not.toBe(firstId);
    await expect(kbd).toHaveText('CTRL+ALT+k');
    const recorded = 'CommandOrControl+Alt+K';
    expect(storedConfirmation(run.userData)).toEqual({ accelerator: recorded, systemId: secondId });
    expect(await held(core, recorded)).toBe(false);
    // The desktop forgot the old key with the new bind.
    expect([...desk.known.keys()]).toEqual([secondId]);

    // --- Restart: bound again, silently. ---
    await run.browser?.close().catch(() => {});
    run.browser = null;
    await closeCore(core);
    run.core = null;
    killStrays(run.userData);
    // The stand-in keeps no track of connections: the first core's session
    // went with it.
    desk.sessions.clear();
    const bindsBefore = desk.binds;
    ({ core, a } = await start());
    await expect(a.locator('.a-kbd')).toHaveText('CTRL+ALT+k', { timeout: 15_000 });
    expect(desk.dialogs.length, 'no dialog at launch').toBe(2);
    expect(desk.binds).toBe(bindsBefore + 1);
    expect(await held(core, recorded)).toBe(false);
    expect(status().system?.status).toBe('ok');
    await expect(
      a.getByRole('button', { name: 'Confirm with the system', exact: true }),
    ).toHaveCount(0);

    // --- The desktop forgot the key (removed in its settings): back to the
    //     grab, and the user is offered to confirm it again. A request made in
    //     ANOTHER core's settings reaches this holder through the signal. ---
    desk.known.clear();
    desk.emit('Closed', 'a{sv}', [{}], 'org.freedesktop.portal.Session', [...desk.sessions][0]);
    desk.sessions.clear();
    expect(await poll(() => held(core, recorded), 15_000), run.dump()).toBe(true);
    await expect(
      a.getByRole('button', { name: 'Confirm with the system', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    expect(storedConfirmation(run.userData)).toBeNull();
    expect(desk.dialogs.length).toBe(2);
    fs.writeFileSync(signal, `999998:${Date.now()}:ask\n`);
    await until(() => desk.dialogs.length === 3, 15_000);
    await expect(a.locator('.a-kbd')).toHaveText('CTRL+ALT+k');
    expect(await poll(async () => !(await held(core, recorded)), 5_000)).toBe(true);
    expect(storedConfirmation(run.userData)).toEqual({
      accelerator: recorded,
      systemId: desk.dialogs[2][0],
    });

    // --- Another LIVE core holds the shortcut (this test process stands in for
    //     it): this core stands aside, its settings show what THAT core
    //     published, and the user's requests are passed on to it. ---
    const corePid = await core.evaluate(() => process.pid);
    const publish = (system: { status: string; key: string; canConfigure: boolean }) => {
      fs.writeFileSync(path.join(run.userData, 'assistant-shortcut.holder'), `${process.pid}\n`);
      fs.writeFileSync(
        path.join(run.userData, 'assistant-shortcut.status'),
        `${JSON.stringify({ pid: process.pid, system })}\n`,
      );
      fs.writeFileSync(signal, `${process.pid}:${Date.now()}\n`);
    };
    const lastSignal = () => fs.readFileSync(signal, 'utf8').trim().split(':');
    publish({ status: 'shared', key: '', canConfigure: false });
    await expect(a.locator('.a-shortcut-elsewhere')).toBeVisible({ timeout: 15_000 });
    // It gave the key back to the desktop on the way.
    await until(() => desk.sessions.size === 0);
    const confirmElsewhere = a.getByRole('button', {
      name: 'Confirm with the system',
      exact: true,
    });
    await expect(confirmElsewhere).toBeVisible();
    await confirmElsewhere.click();
    await until(() => lastSignal()[2] === 'ask');
    expect(lastSignal()[0]).toBe(String(corePid));
    publish({ status: 'ok', key: 'Meta+K', canConfigure: true });
    await expect(a.locator('.a-kbd')).toHaveText('Meta+K');
    await expect(confirmElsewhere).toHaveCount(0);
    await a.getByRole('button', { name: "Open the system's keyboard settings" }).click();
    await until(() => lastSignal()[2] === 'configure');
    expect(lastSignal()[0]).toBe(String(corePid));
    // This core asked the desktop nothing itself.
    expect(desk.dialogs.length).toBe(3);
    expect(desk.configured.length).toBe(1);
  } finally {
    await closeRun(run);
    xwayland?.kill();
    portal?.stop();
    bus?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('summon shortcut under Wayland, no portal: the grab, and the settings say so', async () => {
  test.skip(
    process.platform !== 'linux',
    'the GlobalShortcuts portal is a Linux desktop mechanism',
  );
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-summon-fallback-e2e-'));
  let bus: TestBus | null = null;
  let xwayland: ChildProcess | null = null;
  const run = newRun();

  try {
    // A session bus on which nobody offers the portal.
    bus = await startTestBus();
    xwayland = fakeXwayland();
    const { core, a } = await openAssistantSettings(run, home, {
      DBUS_SESSION_BUS_ADDRESS: bus.address,
    });

    // --- The holder: its own grab, nothing to confirm, the note. ---
    const note = a.locator('.a-shortcut-fallback');
    await expect(note, run.dump()).toBeVisible({ timeout: 15_000 });
    await expect(note).toHaveText(
      'On this desktop, this shortcut may not work while another program is in front.',
    );
    expect(run.dump()).toContain('the desktop portal cannot be used');
    expect(await held(core, DEFAULT), run.dump()).toBe(true);
    await expect(
      a.getByRole('button', { name: 'Confirm with the system', exact: true }),
    ).toHaveCount(0);
    await expect(a.getByText('Not confirmed by the system.')).toHaveCount(0);
    const corePid = await core.evaluate(() => process.pid);
    expect(publishedStatus(run.userData)).toEqual({
      pid: corePid,
      system: null,
      waylandFallback: true,
    });

    // --- Another LIVE core holds the shortcut (this test process stands in
    //     for it): this core's settings say what THAT core published. ---
    const publish = (waylandFallback: boolean) => {
      fs.writeFileSync(path.join(run.userData, 'assistant-shortcut.holder'), `${process.pid}\n`);
      fs.writeFileSync(
        path.join(run.userData, 'assistant-shortcut.status'),
        `${JSON.stringify({ pid: process.pid, system: null, waylandFallback })}\n`,
      );
      fs.writeFileSync(
        path.join(run.userData, 'assistant-shortcut.signal'),
        `${process.pid}:${Date.now()}\n`,
      );
    };
    publish(false);
    await expect(a.locator('.a-shortcut-elsewhere')).toBeVisible({ timeout: 15_000 });
    await expect(note).toHaveCount(0);
    expect(await held(core, DEFAULT), 'this core stood aside').toBe(false);
    publish(true);
    await expect(note).toBeVisible({ timeout: 15_000 });
    await expect(a.locator('.a-shortcut-elsewhere')).toBeVisible();
  } finally {
    await closeRun(run);
    xwayland?.kill();
    bus?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
