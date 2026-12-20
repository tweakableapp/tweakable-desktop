// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// portal-stand-in.ts - a stand-in for the desktop's GlobalShortcuts portal, on
// its own bus connection, for the tests of desktop-shortcuts.ts. It answers
// like KDE's (version 2: a dialog for the shortcuts it does not know, which it
// then remembers), with switches for the other behaviours. Beside it, a
// stand-in for KDE's own shortcut service, which drops the rows no session
// holds when asked to (startKdeShortcuts).
//==============================================================================

import {
  BUS_NAME,
  BUS_PATH,
  MESSAGE,
  connectSessionBus,
  variant,
  type DBusValue,
} from '../src/dbus.ts';
import {
  KDE_COMPONENT_INTERFACE,
  KDE_SHORTCUTS_INTERFACE,
  KDE_SHORTCUTS_NAME,
  KDE_SHORTCUTS_PATH,
  PORTAL_NAME,
  PORTAL_PATH,
  REGISTRY_INTERFACE,
  REQUEST_INTERFACE,
  SESSION_INTERFACE,
  SHORTCUTS_INTERFACE,
} from '../src/desktop-shortcuts.ts';

/**
 * How the stand-in portal answers a dialog: accept the new shortcuts, refuse
 * them, or leave the dialog open ('wait').
 */
export type PortalAnswer = 'accept' | 'reject' | 'wait';

/**
 * What kind of portal to stand in for.
 */
export interface PortalOptions {
  version?: number;
  /**
   * A portal without the GlobalShortcuts interface.
   */
  noShortcuts?: boolean;
  /**
   * A recent portal: no session for a program that did not register its id.
   */
  requireAppId?: boolean;
  /**
   * An old portal: it has no registry.
   */
  noRegistry?: boolean;
  /**
   * KDE's way: a bind does not make the desktop forget the ids it is no longer
   * given (they stay listed until its shortcut service is asked to tidy).
   */
  remembersAll?: boolean;
}

/**
 * The stand-in portal: what it remembers, what it was asked, and how to make
 * it act.
 */
export type PortalStandIn = Awaited<ReturnType<typeof startPortal>>;

/**
 * Starts the stand-in portal on the bus at `address`.
 */
export async function startPortal(address: string, opts: PortalOptions = {}) {
  const bus = await connectSessionBus({ address });
  const version = opts.version ?? 2;
  // What the "desktop" remembers for the program: id -> its key ('' = none).
  const known = new Map<string, string>();
  const sessions = new Set<string>();
  // The ids each open session bound, and those of the sessions closed since
  // the last clean-up of the KDE stand-in.
  const held = new Map<string, string[]>();
  const released: string[] = [];
  // Per connection: the app id it registered, and whether it already asked
  // the portal something (a registration must come first).
  const registered = new Map<string, string>();
  const spoke = new Set<string>();
  const state = {
    registered,
    bus,
    known,
    sessions,
    held,
    released,
    /**
     * How the next dialogs are answered.
     */
    answer: 'accept' as PortalAnswer,
    /**
     * A refused dialog cancels the whole bind even when known shortcuts came
     * with it (GNOME's way); KDE answers "done" then.
     */
    strictCancel: false,
    /**
     * The response ListShortcuts gives (not 0: the portal could not tell).
     */
    listResponse: 0,
    /**
     * The ids each dialog asked about.
     */
    dialogs: [] as string[][],
    binds: 0,
    closedRequests: [] as string[],
    configured: [] as string[],
    emit(
      member: string,
      signature: string,
      body: unknown[],
      iface = SHORTCUTS_INTERFACE,
      at = PORTAL_PATH,
    ) {
      bus.send({ type: MESSAGE.SIGNAL, path: at, interface: iface, member, signature, body });
    },
    activate(session: string, id: string) {
      state.emit('Activated', 'osta{sv}', [session, id, 0, {}]);
    },
    /**
     * Answer the dialog left open by a 'wait' (the latest one).
     */
    answerDialog: (() => {}) as (accepted: boolean) => void,
    stop: () => bus.close(),
  };
  const described = () =>
    variant(
      'a(sa{sv})',
      [...known].map(([id, key]) => [
        id,
        { description: variant('s', id), trigger_description: variant('s', key) },
      ]),
    );
  const respond = (request: string, response: number, results: Record<string, unknown> = {}) =>
    state.emit('Response', 'ua{sv}', [response, results], REQUEST_INTERFACE, request);

  bus.onCall((m) => {
    const reply = (signature = '', body: unknown[] = []) =>
      bus.send({
        type: MESSAGE.RETURN,
        replySerial: m.serial,
        destination: m.sender,
        signature,
        body,
      });
    const fail = (name: string) =>
      bus.send({
        type: MESSAGE.ERROR,
        errorName: name,
        replySerial: m.serial,
        destination: m.sender,
      });
    const from = m.sender ?? '';
    const sender = from.slice(1).replace(/\./g, '_');
    const requestPath = (options: DBusValue) =>
      `${PORTAL_PATH}/request/${sender}/${options.handle_token}`;

    if (m.interface === REGISTRY_INTERFACE) {
      if (opts.noRegistry) return false;
      if (spoke.has(from) || registered.has(from)) {
        return (fail('org.freedesktop.portal.Error.Failed'), true);
      }
      registered.set(from, m.body[0]);
      return (reply(), true);
    }
    spoke.add(from);
    if (m.interface === 'org.freedesktop.DBus.Properties' && m.member === 'Get') {
      if (opts.noShortcuts || m.body[0] !== SHORTCUTS_INTERFACE) {
        return (fail('org.freedesktop.DBus.Error.InvalidArgs'), true);
      }
      return (reply('v', [variant('u', version)]), true);
    }
    if (m.interface === SESSION_INTERFACE && m.member === 'Close') {
      sessions.delete(m.path ?? '');
      released.push(...(held.get(m.path ?? '') ?? []));
      held.delete(m.path ?? '');
      return (reply(), true);
    }
    if (m.interface === REQUEST_INTERFACE && m.member === 'Close') {
      state.closedRequests.push(m.path ?? '');
      return (reply(), true);
    }
    if (m.interface !== SHORTCUTS_INTERFACE) return false;
    if (m.member === 'CreateSession') {
      if (opts.requireAppId && !registered.has(from)) {
        return (fail('org.freedesktop.portal.Error.NotAllowed'), true);
      }
      const [options] = m.body;
      const session = `${PORTAL_PATH}/session/${sender}/${options.session_handle_token}`;
      const request = requestPath(options);
      reply('o', [request]);
      if (sessions.has(session)) return (respond(request, 2), true);
      sessions.add(session);
      return (respond(request, 0, { session_handle: variant('s', session) }), true);
    }
    if (m.member === 'ListShortcuts') {
      const request = requestPath(m.body[1]);
      reply('o', [request]);
      if (state.listResponse !== 0) return (respond(request, state.listResponse), true);
      return (respond(request, 0, { shortcuts: described() }), true);
    }
    if (m.member === 'ConfigureShortcuts') {
      state.configured.push(m.body[0]);
      return (reply(), true);
    }
    if (m.member === 'BindShortcuts') {
      const [session, shortcuts, , options] = m.body as [
        string,
        [string, DBusValue][],
        string,
        DBusValue,
      ];
      const request = requestPath(options);
      reply('o', [request]);
      state.binds++;
      const ids = shortcuts.map(([id]) => id);
      const fresh = shortcuts.filter(([id]) => !known.has(id));
      const returning = ids.filter((id) => known.has(id));
      // The bind replaces what is remembered: the rest is forgotten (unless
      // the desktop remembers everything).
      const finish = (accepted: boolean) => {
        if (!opts.remembersAll) {
          for (const id of [...known.keys()]) if (!ids.includes(id)) known.delete(id);
        }
        if (!accepted && state.strictCancel) return respond(request, 1);
        for (const [id, props] of fresh)
          known.set(id, accepted ? props.preferred_trigger || '' : '');
        if (!accepted && !returning.length) return respond(request, 1);
        return respond(request, 0, { shortcuts: described() });
      };
      // The session holds what it asks about from now on, refused or not.
      held.set(session, ids);
      if (!fresh.length) return (finish(true), true);
      state.dialogs.push(fresh.map(([id]) => id));
      if (state.answer !== 'wait') finish(state.answer === 'accept');
      else state.answerDialog = finish;
      return true;
    }
    return false;
  });
  await bus.call({
    destination: BUS_NAME,
    path: BUS_PATH,
    interface: BUS_NAME,
    member: 'RequestName',
    signature: 'su',
    body: [PORTAL_NAME, 0],
  });
  return state;
}

/**
 * The stand-in for KDE's shortcut service: what it was asked, and how to stop
 * it.
 */
export type KdeShortcutsStandIn = Awaited<ReturnType<typeof startKdeShortcuts>>;

/**
 * Starts a stand-in for KDE's own shortcut service (KGlobalAccel) on the bus at
 * `address`, over what the stand-in `portal` remembers: it knows a program by
 * the id it registered at the portal (and those of `others`), and its clean-up
 * makes the portal forget the ids no open session holds.
 */
export async function startKdeShortcuts(
  address: string,
  portal: PortalStandIn,
  others: string[] = [],
) {
  const bus = await connectSessionBus({ address });
  const componentPath = (id: string) => `/component/${id.replace(/[^A-Za-z0-9]/g, '_')}`;
  const state = {
    /**
     * The object of each clean-up asked for, in order.
     */
    cleanUps: [] as string[],
    /**
     * How many open sessions there were at each clean-up.
     */
    sessionsAtCleanUp: [] as number[],
    /**
     * For how many more clean-ups the ids of the sessions just closed still
     * count as held (KDE lets go of a session a moment after its end).
     */
    lag: 0,
    stop: () => bus.close(),
  };
  bus.onCall((m) => {
    const reply = (signature: string, body: unknown[]) =>
      bus.send({
        type: MESSAGE.RETURN,
        replySerial: m.serial,
        destination: m.sender,
        signature,
        body,
      });
    const components = [...portal.registered.values(), ...others];
    if (m.interface === KDE_SHORTCUTS_INTERFACE && m.member === 'getComponent') {
      // A program it holds nothing for is not known to it.
      const unknown = !components.includes(m.body[0]) || !portal.known.size;
      if (m.path !== KDE_SHORTCUTS_PATH || unknown) {
        bus.send({
          type: MESSAGE.ERROR,
          errorName: 'org.kde.kglobalaccel.NoSuchComponent',
          replySerial: m.serial,
          destination: m.sender,
        });
        return true;
      }
      return (reply('o', [componentPath(m.body[0])]), true);
    }
    if (m.interface === KDE_COMPONENT_INTERFACE && m.member === 'cleanUp') {
      if (!components.some((id) => componentPath(id) === m.path)) return false;
      state.cleanUps.push(m.path ?? '');
      state.sessionsAtCleanUp.push(portal.sessions.size);
      const inUse = new Set([...portal.held.values()].flat());
      if (state.lag > 0) {
        state.lag--;
        for (const id of portal.released) inUse.add(id);
      } else {
        portal.released.length = 0;
      }
      let changed = false;
      for (const id of [...portal.known.keys()]) {
        if (!inUse.has(id)) changed = portal.known.delete(id) || changed;
      }
      return (reply('b', [changed]), true);
    }
    return false;
  });
  await bus.call({
    destination: BUS_NAME,
    path: BUS_PATH,
    interface: BUS_NAME,
    member: 'RequestName',
    signature: 'su',
    body: [KDE_SHORTCUTS_NAME, 0],
  });
  return state;
}
