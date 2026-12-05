// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-turn.ts - is the terminal's coding agent mid-turn?
//
// Our own Assistant knows when its turn runs (the core drives it), so Review /
// Apply are inert while it edits. A coding-agent CLI in the terminal panel
// (Claude Code, Codex) runs on its own; the core learns about its turns from
// the agent's HOOKS (agent-hooks.ts): a turn starts (UserPromptSubmit) and ends
// (Stop; Claude Code's StopFailure on an API error, Codex's Interrupt). This
// tracker turns those signals into one `busy` flag plus a "turn ended" callback
// (the core snapshots the work tree + refreshes the pending set there, which
// also catches edits outside the watched src/).
//
// The hole hooks leave: in Claude Code a user INTERRUPT (Esc / Ctrl+C while the
// agent works) fires NO hook at all (measured: neither Stop nor StopFailure).
// Without a fallback the panel would stay "busy" until the next prompt. The
// fallback uses what the core does see: the keystrokes it relays and the
// agent's output. While a turn runs the TUI animates its spinner (output at
// least every ~0.35 s, measured); after an interrupt it redraws once and goes
// quiet. So an interrupt key typed while busy, followed by `quietMs` of silence
// within `interruptWindowMs`, ends the turn. A stray Esc that does not
// interrupt (the spinner keeps going) changes nothing.
//
// None of this is security: the agent (or the user) can disable or fake the
// hooks. A wrong `busy` only makes Review clickable mid-turn - which the gate
// already survives (serial-chain.ts + the post-Apply snapshot keep an edit
// racing an Apply from being lost).
//==============================================================================

export type TurnSignal = 'turn-start' | 'turn-end';

export interface TurnTracker {
  readonly busy: boolean;
  /**
   * A hook said the turn started / ended.
   */
  signal(s: TurnSignal): void;
  /**
   * Bytes the user typed (relayed to the agent's pty).
   */
  input(data: string): void;
  /**
   * The agent wrote to its pty.
   */
  output(): void;
  /**
   * The agent process ended: the turn (if any) is over.
   */
  exit(): void;
}

export interface TurnTrackerOptions {
  onBusy: (busy: boolean) => void;
  /**
   * A turn ended (hook, interrupt or exit): snapshot + refresh pending.
   */
  onTurnEnd: () => void;
  quietMs?: number;
  interruptWindowMs?: number;
}

/**
 * Esc and Ctrl+C, as raw bytes or in the kitty keyboard protocol's CSI-u form
 * (Claude Code's TUI may switch the terminal to it).
 */
export function isInterruptKey(data: string): boolean {
  return data === '\x1b' || data === '\x03' || data === '\x1b[27u' || data === '\x1b[99;5u';
}

export function createTurnTracker(opts: TurnTrackerOptions): TurnTracker {
  const quietMs = opts.quietMs ?? 1200;
  const windowMs = opts.interruptWindowMs ?? 5000;
  let busy = false;
  let ended = false;
  // Set while an interrupt key waits to be confirmed by silence.
  let armedUntil = 0;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;

  function disarm(): void {
    armedUntil = 0;
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = null;
  }

  function setBusy(b: boolean): void {
    if (b === busy) return;
    busy = b;
    opts.onBusy(b);
  }

  function endTurn(): void {
    disarm();
    setBusy(false);
    opts.onTurnEnd();
  }

  function restartQuietTimer(): void {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = null;
      if (busy && armedUntil) endTurn();
    }, quietMs);
  }

  return {
    get busy() {
      return busy;
    },
    signal(s) {
      if (ended) return;
      if (s === 'turn-start') {
        disarm();
        setBusy(true);
      } else {
        endTurn();
      }
    },
    input(data) {
      if (ended || !busy || !isInterruptKey(data)) return;
      armedUntil = Date.now() + windowMs;
      restartQuietTimer();
    },
    output() {
      if (!armedUntil) return;
      // Still drawing long after the key: the turn goes on (the key did not
      // interrupt it).
      if (Date.now() > armedUntil) disarm();
      else restartQuietTimer();
    },
    exit() {
      if (ended) return;
      ended = true;
      endTurn();
    },
  };
}

/**
 * Grok Build drops a UserPromptSubmit hook's context; a PreToolUse hook's
 * reaches the model (grok.ts GROK_CONTEXT_HOOK). So its turn context is held
 * from the prompt and handed out on the turn's FIRST tool call (before any
 * edit), once. `build` runs only then: a note it marks as told (the apply mode
 * when it changed) stays untold when the turn ends without a tool call, and is
 * built again for the next prompt. A turn end drops what was not handed out.
 */
export interface DeferredTurnContext {
  prompt(build: () => string | void): void;
  toolUse(): string | undefined;
  turnEnd(): void;
}

export function createDeferredTurnContext(): DeferredTurnContext {
  let pending: (() => string | void) | null = null;
  return {
    prompt(build) {
      pending = build;
    },
    toolUse() {
      const build = pending;
      pending = null;
      return (build && build()) || undefined;
    },
    turnEnd() {
      pending = null;
    },
  };
}
