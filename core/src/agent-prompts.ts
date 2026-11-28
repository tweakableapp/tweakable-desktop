// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-prompts.ts - change-history titles from the terminal agent's prompts.
// Our own Assistant names each applied change with a model call (assistant.ts
// summarizeChange); with a coding-agent CLI in the terminal (Claude Code,
// Codex) the core makes no model call, so a milestone would only get "Update 3
// files". But the core does see what the user ASKED: the agent's
// UserPromptSubmit hook carries the prompt (claude-hook.ts forwards it). This
// log keeps the prompts whose turn changed the app since the last Apply, and
// the Apply titles its milestone from them ("Make the Add button green", "+N
// more" for several).
//
// A prompt counts only when its turn changed the app (HEAD moved between the
// prompt and the turn's end), so a question that edits nothing never names a
// change. In the hot apply mode an Apply can land mid-turn: the running prompt
// then names it too, and only edits made AFTER that Apply let it name the next
// one.
//
// Memory only: after a core restart the next title falls back to the file
// count. Not security: the agent can fake its hook input - all it can change is
// a title.
//
// Electron-free and pure (main.ts reads the oids on its snapshot chain; the one
// log is terminal-agents.ts terminalPrompts), so it unit-tests.
//==============================================================================

/**
 * The most of a prompt the hook program forwards (UTF-16 units). A title needs
 * its first line, a hand-off match its first ~100 chars; the bound keeps the
 * hook message under the socket's line cap.
 */
export const MAX_FORWARDED_PROMPT = 1000;
/**
 * The longest title (same cap as the Assistant's AI titles, change-title.ts).
 */
export const MAX_TITLE = 80;
/**
 * How many characters of a hand-off identify it in a later prompt.
 */
const HANDOFF_KEY_CHARS = 100;
/**
 * A hand-off nobody submitted is forgotten after this long / beyond this many.
 */
const HANDOFF_TTL_MS = 60 * 60 * 1000;
const MAX_HANDOFFS = 8;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Terminal output without its escape sequences (CSI / OSC / two-byte ESC), for
 * matching its text.
 */
export function stripTerminalEscapes(text: string): string {
  return text.replace(ANSI, '');
}

/**
 * Escape sequences and control characters out, whitespace collapsed (newlines
 * kept when `lines`).
 */
function plain(text: string, lines: boolean): string {
  const s = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(ANSI, '')
    .replace(/\t/g, ' ')
    .replace(CONTROL, '');
  return lines ? s : s.replace(/\s+/g, ' ').trim();
}

function capTitle(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 3).trimEnd() + '...';
}

/**
 * The title a prompt gives a change: its first non-empty line, cleaned, capped.
 * Null for nothing to show - an empty prompt or a slash command (/model,
 * /clear: not a request to change the app).
 */
export function promptTitle(prompt: string): string | null {
  const text = plain(prompt, true).trim();
  if (!text || text.startsWith('/')) return null;
  const first = text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find((l) => l.length > 0);
  return first ? capTitle(first, MAX_TITLE) : null;
}

/**
 * One title for several prompts: the first one, plus how many followed.
 */
export function composeTitle(titles: string[]): string | null {
  if (titles.length === 0) return null;
  if (titles.length === 1) return titles[0];
  const more = ` (+${titles.length - 1} more)`;
  return capTitle(titles[0], MAX_TITLE - more.length) + more;
}

export interface PromptLog {
  /**
   * The user submitted `prompt` (UserPromptSubmit); `baseOid` = HEAD when it
   * started.
   */
  submitted(prompt: string, baseOid: string | null, now?: number): void;
  /**
   * The turn ended (hook, interrupt or exit); `headOid` = HEAD after its edits
   * were snapshotted.
   */
  turnEnded(headOid: string | null): void;
  /**
   * An Apply of `headOid`: the title for its milestone (null = none, use the
   * fallback).
   */
  title(headOid: string | null): string | null;
  /**
   * The Apply committed `milestoneOid` (HEAD now): its prompts are used up, and
   * a running turn's prompt names a later Apply only if the turn edits again
   * after this one.
   */
  applied(milestoneOid: string): void;
  /**
   * Pending changes were discarded (HEAD = `headOid`): their prompts stop
   * naming anything.
   */
  discarded(headOid: string | null): void;
  /**
   * The core pasted a hand-off (fix the build, failing tests...) into the
   * agent's prompt: when the user submits it, the change is titled `title`
   * instead of the long pasted text.
   */
  handoff(text: string, title: string, now?: number): void;
}

export function createPromptLog(): PromptLog {
  // Titles of finished turns that changed the app since the last Apply.
  let done: string[] = [];
  // The running turn: its title (null = a slash command / empty) and the HEAD
  // its edits count from.
  let current: { title: string | null; baseOid: string | null } | null = null;
  let handoffs: { key: string; title: string; at: number }[] = [];

  function titleFor(prompt: string, now: number): string | null {
    handoffs = handoffs.filter((h) => now - h.at < HANDOFF_TTL_MS);
    const text = plain(prompt, false);
    const i = handoffs.findIndex((h) => text.includes(h.key));
    if (i >= 0) {
      const [h] = handoffs.splice(i, 1);
      return h.title;
    }
    return promptTitle(prompt);
  }

  return {
    submitted(prompt, baseOid, now = Date.now()) {
      // A turn whose end we never heard of (no hook): it may have changed the
      // app - keep it.
      if (current?.title) done.push(current.title);
      current = { title: titleFor(prompt, now), baseOid };
    },
    turnEnded(headOid) {
      if (!current) return;
      if (current.title && headOid !== current.baseOid) done.push(current.title);
      current = null;
    },
    title(headOid) {
      const titles = [...done];
      if (current?.title && headOid !== current.baseOid) titles.push(current.title);
      return composeTitle(titles);
    },
    applied(milestoneOid) {
      done = [];
      if (current) current.baseOid = milestoneOid;
    },
    discarded(headOid) {
      done = [];
      if (current) current.baseOid = headOid;
    },
    handoff(text, title, now = Date.now()) {
      const key = plain(text, false).slice(0, HANDOFF_KEY_CHARS);
      const t = plain(title, false);
      if (!key || !t) return;
      handoffs = [
        ...handoffs.filter((h) => h.key !== key),
        { key, title: capTitle(t, MAX_TITLE), at: now },
      ];
      if (handoffs.length > MAX_HANDOFFS) handoffs = handoffs.slice(-MAX_HANDOFFS);
    },
  };
}
