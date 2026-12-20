// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests: who holds the summon shortcut (system-shortcut.ts) - the core's
// own grab, or the desktop - with stand-ins for both. The rule they guard: the
// desktop is asked (its dialog opens) only on a user's action, never at launch.
//==============================================================================

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  DesktopBindResult,
  DesktopShortcut,
  DesktopShortcuts,
} from '../src/desktop-shortcuts.ts';
import {
  createSystemShortcut,
  normalizeConfirmedShortcut,
  type ConfirmedShortcut,
  type DesktopHandlers,
} from '../src/system-shortcut.ts';

const KEY = 'CommandOrControl+Shift+Alt+A';
const OTHER = 'Control+Alt+K';

/**
 * Lets the answers of the stand-in desktop reach the shortcut.
 */
const settle = () => new Promise((r) => setTimeout(r, 0));

/**
 * A stand-in for the desktop: it remembers ids like KDE does, answers a bind
 * at once (or when the test says, with `hold`), and records what it was asked.
 */
function fakeDesktop(opts: { version?: number; unusable?: boolean } = {}) {
  let handlers: DesktopHandlers | null = null;
  const desk = {
    known: new Map<string, string>(),
    /**
     * Each bind: the ids, and whether it could show a dialog.
     */
    binds: [] as { ids: string[]; ask: boolean }[],
    dialogs: 0,
    releases: 0,
    configured: 0,
    closed: false,
    accept: true,
    /**
     * Leave the next dialogs open until answerDialog().
     */
    hold: false,
    unusable: opts.unusable ?? false,
    bound: [] as string[],
    answerDialog: (() => {}) as (accepted: boolean) => void,
    press: (id: string) => handlers?.onActivated(id),
    change: (triggers: Record<string, string>) => handlers?.onChanged(triggers),
    lose: () => handlers?.onLost(),
    create(h: DesktopHandlers): DesktopShortcuts {
      handlers = h;
      return {
        bind(shortcuts: DesktopShortcut[], { ask = false } = {}) {
          desk.binds.push({ ids: shortcuts.map((s) => s.id), ask });
          if (desk.unusable) {
            return Promise.resolve<DesktopBindResult>({ available: false, reason: 'no portal' });
          }
          const answer = (): DesktopBindResult => {
            const states: Record<string, 'ok' | 'unset' | 'unknown'> = {};
            const triggers: Record<string, string> = {};
            desk.bound = [];
            for (const s of shortcuts) {
              const key = desk.known.get(s.id);
              states[s.id] = key === undefined ? 'unknown' : key ? 'ok' : 'unset';
              triggers[s.id] = key ?? '';
              if (key !== undefined) desk.bound.push(s.id);
            }
            return { available: true, version: opts.version ?? 2, states, triggers };
          };
          const fresh = shortcuts.filter((s) => !desk.known.has(s.id));
          if (!ask || !fresh.length) return Promise.resolve(answer());
          desk.dialogs++;
          const decide = (accepted: boolean) => {
            if (accepted) for (const s of fresh) desk.known.set(s.id, s.trigger);
            return answer();
          };
          if (!desk.hold) return Promise.resolve(decide(desk.accept));
          return new Promise((resolve) => {
            desk.answerDialog = (accepted) => resolve(decide(accepted));
          });
        },
        release() {
          desk.releases++;
          desk.bound = [];
          return Promise.resolve();
        },
        configure() {
          desk.configured++;
          return true;
        },
        close() {
          desk.closed = true;
        },
      };
    },
  };
  return desk;
}

/**
 * The shortcut under test, with a stand-in key grab and everything it does
 * recorded. `desk` null = a platform where the core holds its key itself.
 */
function setup(
  desk: ReturnType<typeof fakeDesktop> | null,
  opts: { confirmed?: ConfirmedShortcut | null; takenKeys?: string[] } = {},
) {
  const seen = {
    grabbed: new Set<string>(),
    presses: 0,
    changes: 0,
    confirmed: opts.confirmed ?? null,
    writes: [] as (ConfirmedShortcut | null)[],
    logs: [] as string[],
  };
  let ids = 0;
  const shortcut = createSystemShortcut({
    idPrefix: 'assistant',
    description: () => 'Open the assistant',
    run: () => seen.presses++,
    keys: {
      register: (accelerator) => {
        if (accelerator === 'Bad') throw new Error('invalid accelerator');
        if (opts.takenKeys?.includes(accelerator)) return false;
        seen.grabbed.add(accelerator);
        return true;
      },
      unregister: (accelerator) => void seen.grabbed.delete(accelerator),
    },
    desktop: (handlers) => (desk ? desk.create(handlers) : null),
    readConfirmed: () => seen.confirmed,
    writeConfirmed: (confirmed) => {
      seen.confirmed = confirmed;
      seen.writes.push(confirmed);
    },
    onChange: () => seen.changes++,
    newId: () => `n${++ids}`,
    retryMs: 5,
    log: (text) => seen.logs.push(text),
    warn: (text) => seen.logs.push(text),
  });
  return { shortcut, seen };
}

test('a stored confirmed key is checked before it is used', () => {
  const good = { accelerator: KEY, systemId: 'assistant-1a2b3c4d' };
  assert.deepEqual(normalizeConfirmedShortcut(good), good);
  assert.deepEqual(normalizeConfirmedShortcut({ ...good, more: 1 }), good);
  assert.equal(normalizeConfirmedShortcut(undefined), null);
  assert.equal(normalizeConfirmedShortcut('x'), null);
  assert.equal(normalizeConfirmedShortcut({ accelerator: KEY }), null);
  assert.equal(normalizeConfirmedShortcut({ accelerator: '', systemId: 'a' }), null);
  assert.equal(normalizeConfirmedShortcut({ accelerator: KEY, systemId: 'a b' }), null);
  assert.equal(normalizeConfirmedShortcut({ accelerator: KEY, systemId: 'x'.repeat(65) }), null);
});

test('without a desktop the core grabs the key itself', async () => {
  const { shortcut, seen } = setup(null);
  assert.equal(shortcut.take(KEY), 'grab');
  assert.deepEqual([...seen.grabbed], [KEY]);
  assert.deepEqual(shortcut.state(), {
    holding: 'grab',
    systemKey: '',
    desktop: false,
    canConfigure: false,
    waylandFallback: false,
  });
  // Another key replaces it; a key another program has is 'taken'.
  assert.equal(shortcut.take(OTHER), 'grab');
  assert.deepEqual([...seen.grabbed], [OTHER]);
  shortcut.drop();
  assert.deepEqual([...seen.grabbed], []);
  assert.equal(shortcut.state().holding, 'none');
  assert.equal(shortcut.configure(), false);
  await settle();
  assert.equal(seen.changes, 0);
});

test('a key another program has, or that is not one, is "taken"', () => {
  const { shortcut, seen } = setup(null, { takenKeys: [KEY] });
  assert.equal(shortcut.take(KEY), 'taken');
  assert.equal(shortcut.take('Bad'), 'taken');
  assert.deepEqual([...seen.grabbed], []);
  assert.equal(shortcut.take(OTHER), 'grab');
});

test('at launch nothing is asked: the grab, and the desktop only probed', async () => {
  const desk = fakeDesktop();
  const { shortcut, seen } = setup(desk);
  assert.equal(shortcut.take(KEY), 'shared');
  assert.deepEqual([...seen.grabbed], [KEY]);
  // Not known yet whether the desktop can hold keys: nothing to offer.
  assert.equal(shortcut.state().desktop, false);
  await settle();
  assert.deepEqual(desk.binds, [{ ids: [], ask: false }]);
  assert.equal(desk.dialogs, 0);
  assert.deepEqual(shortcut.state(), {
    holding: 'shared',
    systemKey: '',
    desktop: true,
    canConfigure: false,
    waylandFallback: false,
  });
  assert.equal(seen.changes, 1);
  assert.deepEqual(seen.writes, []);

  // Taken again (a signal from another core): the desktop is not contacted a
  // second time.
  assert.equal(shortcut.take(KEY), 'shared');
  await settle();
  assert.equal(desk.binds.length, 1);
  assert.equal(seen.changes, 1);
});

test('"Confirm with the system": the desktop is asked, then holds the key', async () => {
  const desk = fakeDesktop();
  const { shortcut, seen } = setup(desk);
  shortcut.take(KEY);
  await settle();
  desk.hold = true;
  assert.equal(shortcut.take(KEY, { ask: true }), 'pending');
  // The core's grab is released while the desktop's dialog is open.
  assert.deepEqual([...seen.grabbed], []);
  await settle();
  assert.equal(desk.dialogs, 1);
  assert.deepEqual(desk.binds[1], { ids: ['assistant-n1'], ask: true });

  // Whatever takes the key again meanwhile (a signal, a second click) leaves
  // the dialog alone.
  assert.equal(shortcut.take(KEY), 'pending');
  assert.equal(shortcut.take(KEY, { ask: true }), 'pending');
  assert.equal(desk.binds.length, 2);
  assert.equal(desk.releases, 0);

  desk.answerDialog(true);
  await settle();
  assert.deepEqual(shortcut.state(), {
    holding: 'system',
    systemKey: 'CTRL+SHIFT+ALT+a',
    desktop: true,
    canConfigure: true,
    waylandFallback: false,
  });
  assert.deepEqual(seen.confirmed, { accelerator: KEY, systemId: 'assistant-n1' });
  assert.deepEqual([...seen.grabbed], []);

  // Its presses come from the desktop; another id's do not count.
  desk.press('assistant-n1');
  desk.press('assistant-old');
  assert.equal(seen.presses, 1);

  // Held: taking it again changes nothing.
  assert.equal(shortcut.take(KEY), 'system');
  assert.equal(shortcut.take(KEY, { ask: true }), 'system');
  assert.equal(desk.binds.length, 2);
  assert.equal(shortcut.configure(), true);
  assert.equal(desk.configured, 1);
});

test('a confirmed key is bound silently at the next launch', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', 'Ctrl+Alt+Shift+A');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  assert.equal(shortcut.take(KEY), 'pending');
  await settle();
  assert.deepEqual(desk.binds, [{ ids: ['assistant-abc'], ask: false }]);
  assert.equal(desk.dialogs, 0);
  assert.equal(shortcut.state().holding, 'system');
  assert.equal(shortcut.state().systemKey, 'Ctrl+Alt+Shift+A');
  assert.deepEqual(seen.writes, [], 'nothing new to remember');
  assert.deepEqual([...seen.grabbed], []);
});

test('a refused key stays with the grab, and its id is never asked again', async () => {
  const desk = fakeDesktop();
  desk.accept = false;
  const { shortcut, seen } = setup(desk);
  shortcut.take(KEY);
  await settle();
  shortcut.take(KEY, { ask: true });
  await settle();
  assert.equal(shortcut.state().holding, 'shared');
  assert.deepEqual([...seen.grabbed], [KEY]);
  assert.equal(seen.confirmed, null);

  desk.accept = true;
  shortcut.take(KEY, { ask: true });
  await settle();
  assert.deepEqual(
    desk.binds.filter((b) => b.ask).map((b) => b.ids),
    [['assistant-n1'], ['assistant-n2']],
  );
  assert.equal(shortcut.state().holding, 'system');
  assert.deepEqual(seen.confirmed, { accelerator: KEY, systemId: 'assistant-n2' });
});

test('a new key once the system holds one is asked under a new id', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', 'CTRL+SHIFT+ALT+a');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  shortcut.take(KEY);
  await settle();
  // Recording the new key: everything is released meanwhile.
  shortcut.drop();
  assert.equal(desk.releases, 1);
  assert.equal(shortcut.state().holding, 'none');
  shortcut.take(OTHER, { ask: true });
  await settle();
  assert.deepEqual(desk.binds.at(-1), { ids: ['assistant-n1'], ask: true });
  assert.equal(shortcut.state().holding, 'system');
  assert.deepEqual(seen.confirmed, { accelerator: OTHER, systemId: 'assistant-n1' });
});

test('a new key nobody asked about takes the grab and forgets the old one', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', 'CTRL+SHIFT+ALT+a');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  shortcut.take(KEY);
  await settle();
  assert.equal(shortcut.take(OTHER), 'shared');
  await settle();
  assert.deepEqual([...seen.grabbed], [OTHER]);
  assert.equal(seen.confirmed, null);
  assert.equal(desk.releases, 1, "the desktop's session for the old key is closed");
  assert.equal(desk.dialogs, 0);
});

test('a confirmed key the desktop forgot goes back to the grab', async () => {
  const desk = fakeDesktop();
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-gone' },
  });
  assert.equal(shortcut.take(KEY), 'pending');
  await settle();
  assert.equal(shortcut.state().holding, 'shared');
  assert.equal(shortcut.state().desktop, true);
  assert.deepEqual([...seen.grabbed], [KEY]);
  assert.equal(seen.confirmed, null);
  assert.equal(desk.dialogs, 0);
});

test('a key removed in the system settings is "unset", then follows a change', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', '');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  shortcut.take(KEY);
  await settle();
  assert.equal(shortcut.state().holding, 'unset');
  assert.equal(shortcut.state().canConfigure, true);
  assert.deepEqual(seen.confirmed, { accelerator: KEY, systemId: 'assistant-abc' });
  assert.deepEqual([...seen.grabbed], []);
  desk.press('assistant-abc');
  assert.equal(seen.presses, 0);

  const before = seen.changes;
  desk.change({ 'assistant-abc': 'Meta+A', 'not-ours': 'X' });
  assert.equal(shortcut.state().holding, 'system');
  assert.equal(shortcut.state().systemKey, 'Meta+A');
  assert.equal(seen.changes, before + 1);
  desk.change({ 'not-ours': 'Y' });
  assert.equal(seen.changes, before + 1);
  desk.change({ 'assistant-abc': '' });
  assert.equal(shortcut.state().holding, 'unset');
});

test('a portal that cannot be used: the plain grab, nothing offered', async () => {
  const desk = fakeDesktop({ unusable: true });
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  assert.equal(shortcut.take(KEY), 'pending');
  await settle();
  assert.deepEqual(shortcut.state(), {
    holding: 'grab',
    systemKey: '',
    desktop: false,
    canConfigure: false,
    // Said in the settings: the key may not come while another program is in
    // front.
    waylandFallback: true,
  });
  assert.deepEqual([...seen.grabbed], [KEY]);
  // What was confirmed is kept for a launch where the portal answers.
  assert.deepEqual(seen.confirmed, { accelerator: KEY, systemId: 'assistant-abc' });
  // From now on the desktop is left alone, even when asked.
  assert.equal(shortcut.take(KEY, { ask: true }), 'grab');
  await settle();
  assert.equal(desk.binds.length, 1);
});

test('a version 1 portal cannot open the system settings', async () => {
  const desk = fakeDesktop({ version: 1 });
  desk.known.set('assistant-abc', 'CTRL+SHIFT+ALT+a');
  const { shortcut } = setup(desk, { confirmed: { accelerator: KEY, systemId: 'assistant-abc' } });
  shortcut.take(KEY);
  await settle();
  assert.equal(shortcut.state().holding, 'system');
  assert.equal(shortcut.state().canConfigure, false);
  assert.equal(shortcut.configure(), false);
  assert.equal(desk.configured, 0);
});

test('the portal goes away: the key is taken again, then left to the grab', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', 'CTRL+SHIFT+ALT+a');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  shortcut.take(KEY);
  await settle();
  desk.lose();
  assert.equal(shortcut.state().holding, 'pending');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(shortcut.state().holding, 'system');
  assert.equal(desk.binds.length, 2);

  // Gone for good (it no longer answers): the core's own grab.
  desk.unusable = true;
  desk.lose();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(shortcut.state().holding, 'grab');
  assert.deepEqual([...seen.grabbed], [KEY]);
});

test('a portal that keeps restarting is given up on', async () => {
  const desk = fakeDesktop();
  desk.known.set('assistant-abc', 'CTRL+SHIFT+ALT+a');
  const { shortcut, seen } = setup(desk, {
    confirmed: { accelerator: KEY, systemId: 'assistant-abc' },
  });
  shortcut.take(KEY);
  await settle();
  // Lost again and again before it could be bound once.
  for (let i = 0; i < 4; i++) desk.lose();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(shortcut.state().holding, 'grab');
  assert.equal(shortcut.state().desktop, false);
  assert.equal(shortcut.state().waylandFallback, true);
  assert.deepEqual([...seen.grabbed], [KEY]);
  assert.equal(desk.binds.length, 1, 'the desktop is not asked again');
  // The confirmation is kept for the next launch.
  assert.deepEqual(seen.confirmed, { accelerator: KEY, systemId: 'assistant-abc' });
});

test('an answer that comes after the key was dropped changes nothing', async () => {
  const desk = fakeDesktop();
  desk.hold = true;
  const { shortcut, seen } = setup(desk);
  shortcut.take(KEY, { ask: true });
  await settle();
  shortcut.drop();
  assert.equal(desk.releases, 1);
  const changes = seen.changes;
  desk.answerDialog(true);
  await settle();
  assert.equal(shortcut.state().holding, 'none');
  assert.equal(seen.confirmed, null);
  assert.equal(seen.changes, changes);
});

test('close frees everything at once and nothing is taken afterwards', async () => {
  const desk = fakeDesktop();
  const { shortcut, seen } = setup(desk);
  shortcut.take(KEY);
  shortcut.close();
  assert.equal(desk.closed, true);
  assert.deepEqual([...seen.grabbed], []);
  assert.equal(shortcut.take(KEY), 'none');
  await settle();
  assert.equal(seen.changes, 0);
});
