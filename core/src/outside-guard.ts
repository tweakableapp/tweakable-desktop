// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// outside-guard.ts - what an agent has read that it must not act on alone.
// Outside text (outside-text.ts) can be written to steer the AI, and no wording
// in a prompt stops that for sure. So the core remembers, per agent, what it
// handed over (an OutsideRead), and while the agent holds it:
//
//   - `text` (a stranger may have written it: rows with text in them, a copy
//     of the app run on the user's data, a web page, a screenshot of the app):
//     nothing runs with no one looking - a change request asks the user even
//     when they let changes run without asking (data-request-flow.ts), and the
//     apply mode "hot" waits for Apply (main.ts);
//   - `data` (the user's own data: any rows, a copy run on the data, a
//     screenshot): it must not leave - "Allow all network requests" is
//     suspended, the list of allowed hosts still works (egress-broker.ts).
//
// With the default settings (changes reviewed, every data request asked, the
// network on its list) none of it changes anything: it bites only where the
// user chose a mode that runs unattended.
//
// How long: as long as the text is in the agent's context. The built-in
// Assistant: its conversation - the tool results are stored with it and sent
// again each turn, so what it holds is read back from the messages
// (outsideReadInMessages) at every turn, also after a restart; a new
// conversation holds nothing. A terminal agent: until it is stopped (the core
// cannot see its /clear); one RESUMED from its own history inherits what the
// terminal agents of this app have read (shell-config.ts).
//
// What it does not see: what an agent reads with its own tools (a file of a
// shared folder, a package's README, a page a terminal agent fetched itself).
//
// Electron-free and pure, so it unit-tests under node --test.
//==============================================================================

import { isScreenshotName } from './app-capture';
import { NOTHING_READ, outsideReadIn, TEXT_AND_DATA, type OutsideRead } from './outside-text';

/**
 * `a` and `b` together.
 */
export function mergeRead(a: OutsideRead, b: Partial<OutsideRead> | null | undefined): OutsideRead {
  return { text: a.text || b?.text === true, data: a.data || b?.data === true };
}

/**
 * A stored or received value as an OutsideRead: anything unknown is nothing.
 */
export function normalizeRead(value: unknown): OutsideRead {
  const v = (value ?? {}) as { text?: unknown; data?: unknown };
  return { text: v.text === true, data: v.data === true };
}

/**
 * Is this a file part naming a screenshot of the app (app-capture.ts)?
 */
function isAppScreenshot(part: Record<string, unknown>): boolean {
  return (
    part.type === 'file' && typeof part.filename === 'string' && isScreenshotName(part.filename)
  );
}

/**
 * What a conversation's messages say its agent holds: the guard marks of the
 * outside-text blocks in any text of them (the tool results, as the panel
 * stored them), and a screenshot of the app among the attachments. The
 * messages come from the core's own panel; a shape it does not know holds
 * nothing.
 */
export function outsideReadInMessages(messages: unknown): OutsideRead {
  let read = { ...NOTHING_READ };
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): void => {
    if (read.text && read.data) return;
    if (typeof value === 'string') {
      read = mergeRead(read, outsideReadIn(value));
      return;
    }
    if (!value || typeof value !== 'object' || depth > 40 || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
      return;
    }
    const o = value as Record<string, unknown>;
    if (isAppScreenshot(o)) read = mergeRead(read, TEXT_AND_DATA);
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(messages, 0);
  return read;
}

/**
 * What ONE agent holds: the built-in Assistant during a turn, or a terminal
 * agent during its session.
 */
export interface OutsideGuard {
  readonly read: OutsideRead;
  /**
   * The agent was handed this text (a tool's or a command's answer): keep what
   * its blocks say it holds.
   */
  noteText(text: string): void;
  /**
   * The agent was handed something that holds `more` (a screenshot).
   */
  note(more: Partial<OutsideRead>): void;
}

/**
 * `onChange` is called each time the agent holds more than before.
 */
export function createOutsideGuard(
  initial: OutsideRead = NOTHING_READ,
  onChange?: (read: OutsideRead) => void,
): OutsideGuard {
  let read = { ...initial };
  const note = (more: Partial<OutsideRead>): void => {
    const next = mergeRead(read, more);
    if (next.text === read.text && next.data === read.data) return;
    read = next;
    onChange?.({ ...read });
  };
  return {
    get read() {
      return { ...read };
    },
    noteText: (text) => note(outsideReadIn(text)),
    note,
  };
}

/**
 * The data requests' advice that keeps the guard out of the way (the
 * built-in agent's tool, agent-tools.ts, and the terminal agents' command,
 * data-request.ts).
 */
export const NUMBERS_NOT_TEXT =
  'When a number tells you what you need - a count, an id, a length, whether a value is empty - ' +
  'ask for that and not for the text itself: rows without text are safer for the user, and keep ' +
  'you free to work without extra questions to them.';

/**
 * The user's "without asking" setting and the guard's exception to it, in the
 * same two places. `within` = "this conversation" / "this session"; `sources`
 * = the outside text that agent can be handed.
 */
export function unattendedRequestsNote(within: string, sources: string): string {
  return (
    'The user can choose, in their settings, to let your read requests - or your read and your ' +
    'change requests - pass without being asked: the answer then says so and comes at once. That ' +
    'choice is theirs alone: never ask them to make it, and write the same title and explanation ' +
    'either way (a change is shown to them afterwards, with its Undo). Even then a change request ' +
    `can wait for the user: once you have read text from outside in ${within} (${sources}), ` +
    'Tweakable asks them first. That is expected - wait for their answer like for any request.'
  );
}
