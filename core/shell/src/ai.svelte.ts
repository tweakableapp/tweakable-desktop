// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai.svelte.ts - the assistant's AI choice as the panel's components share it:
// whether a terminal agent (Claude Code / Codex / Grok Build / Antigravity /
// Mistral Vibe) can run on this computer, each agent's version state, and what
// the current choice makes of the panel - the terminal replacing the chat
// (terminalMode), or a Pro choice locked (no Pro, or the Claude Code trial
// over). App seeds it and follows the core's pushes; Settings > AI and the
// "Connect an AI" screen read it too.
//==============================================================================

import type { AgentCliBridge, AgentCliStatus, TerminalAgent } from '../../src/shell-bridge';
import { aiChoiceUsable } from '../../src/ai-pro';
import { agentLabel, agentOfChoice } from './ai-text';
import { panel } from './panel.svelte';

class AiState {
  /**
   * The embedded coding-agent terminal (TerminalPanel.svelte).
   * Chosen in Settings > AI: with the Claude provider, "Claude Code terminal"
   * REPLACES the chat with Claude Code running in the app folder; with the
   * OpenAI provider, "Codex terminal" does the same with Codex, with the xAI
   * provider "Grok Build terminal" with Grok Build, with the Google provider
   * "Antigravity terminal" with Antigravity, and with the Mistral provider
   * "Mistral Vibe terminal" with Mistral Vibe - until the user picks
   * another option there (no toolbar toggle). Offered only when the core says
   * so (a dev launch, or a packaged core where the agent runs caged:
   * terminal-preview.ts terminalOffered), and each agent only on the
   * platforms its core module supports (codex.ts CODEX_PLATFORMS - not
   * Windows -, grok.ts GROK_PLATFORMS, antigravity.ts ANTIGRAVITY_PLATFORMS,
   * vibe.ts VIBE_PLATFORMS).
   * The panel is mounted while the mode is on (Settings opens over it, so the
   * session survives) and unmounted - the agent stopped - when the user leaves
   * the mode.
   */
  terminalAvailable = $state(false);
  /**
   * Whether the core has answered that question yet (the "Connect an AI" screen
   * waits for it to know which free path this computer gets).
   */
  terminalChecked = $state(false);
  /**
   * Each terminal agent's version state (Settings > AI; the "Connect an AI"
   * screen reads `supported`); null until the core has answered.
   */
  statuses = $state<Record<TerminalAgent, AgentCliStatus | null>>({
    'claude-code': null,
    codex: null,
    'grok-build': null,
    antigravity: null,
    vibe: null,
  });

  /**
   * The terminal agent the user picked (Settings > AI: a provider billed
   * through its terminal - Claude Code, Codex through a ChatGPT plan, Grok
   * Build through an X Subscription plan, Antigravity through a Google
   * account, Mistral Vibe through a Mistral account), whether it can run here
   * or not; null for an API key.
   */
  chosenAgent = $derived(agentOfChoice(panel.config?.provider, panel.config?.billing));
  /**
   * The user picked that agent (Settings > AI shows its own help even where
   * the terminal is unavailable).
   */
  claudeCodeChosen = $derived(this.chosenAgent === 'claude-code');
  codexChosen = $derived(this.chosenAgent === 'codex');
  grokChosen = $derived(this.chosenAgent === 'grok-build');
  antigravityChosen = $derived(this.chosenAgent === 'antigravity');
  vibeChosen = $derived(this.chosenAgent === 'vibe');
  /**
   * The user picked one of the terminal agents (Settings > AI then offers no
   * connection test: the agent signs in on its own).
   */
  terminalAgentChosen = $derived(this.chosenAgent !== null);
  /**
   * Which agent the panel runs, and its name in the shared messages (a product
   * name: not translated).
   */
  terminalAgent = $derived<TerminalAgent>(this.chosenAgent ?? 'claude-code');
  terminalAgentName = $derived(agentLabel(this.terminalAgent));
  /**
   * A Claude Code session is running in the panel (TerminalPanel.svelte). It
   * keeps running when the Claude Code trial ends meanwhile: only the next
   * start is refused.
   */
  terminalSessionLive = $state(false);
  /**
   * The current AI choice needs Tweakable Pro and none is registered - or, for
   * the Claude Code terminal, its free trial is over (ai-pro.ts): the core
   * refuses it, so the panel shows the readiness banner instead (never the
   * Claude Code terminal), unless a session already runs.
   */
  aiLocked = $derived(
    !!panel.config &&
      !aiChoiceUsable(panel.config.provider, panel.config.billing, {
        ai: panel.config.aiPro,
        claudeCode: panel.config.claudeCode,
      }) &&
      !(this.claudeCodeChosen && this.terminalSessionLive),
  );
  /**
   * ...because the Claude Code terminal's trial is over (the copy says "your
   * trial ended", not "needs Pro").
   */
  claudeTrialEnded = $derived(this.aiLocked && this.claudeCodeChosen);
  /**
   * ...and it is live: the terminal replaces the chat.
   */
  terminalMode = $derived(
    this.terminalAvailable && this.terminalAgentChosen && !(this.claudeCodeChosen && this.aiLocked),
  );
}

export const ai = new AiState();

/**
 * The free start of the "Connect an AI" screen on this computer.
 */
export type FreeStartKind = 'codex' | 'google' | 'gemini';

/**
 * Which free start this computer gets (ConnectAi.svelte's last card; Settings
 * > AI counts the guided setup's ways with it): a ChatGPT account through the
 * Codex terminal where the core offers Codex (Linux, macOS); else a Google
 * account through the Antigravity terminal where the core offers that one
 * (Windows: Codex cannot start in its cage yet) - then the Google account
 * card IS the free start, not a card of its own; else a free Gemini key.
 * null = not known yet (the core has not said which terminals it offers).
 */
export function freeStartKind(): FreeStartKind | null {
  if (!ai.terminalChecked) return null;
  if (!ai.terminalAvailable) return 'gemini';
  const codex = ai.statuses.codex;
  if (codex === null) return null;
  if (codex.supported) return 'codex';
  const antigravity = ai.statuses.antigravity;
  if (antigravity === null) return null;
  return antigravity.supported ? 'google' : 'gemini';
}

/**
 * A terminal agent's bridge to the core: its install and its version state
 * (Claude Code: Anthropic's stable channel; Codex: the newest release out for
 * a week; Grok Build: xAI's `stable` pointer once it held a week; Antigravity:
 * the release Google's manifest named for a week; Mistral Vibe: the newest
 * release out for a week - each version tested in the sandbox before use,
 * agent-updates.ts): what is in use, the channel's version at the last check,
 * the last test, a rollback. The agents' bridges answer alike (shell-bridge.ts
 * AgentCliBridge).
 */
export const agentBridge = (agent: TerminalAgent) => AGENT_BRIDGES[agent]();

/**
 * Each agent's bridge, looked up when used (window.shell is the preload's).
 */
const AGENT_BRIDGES = {
  'claude-code': () => window.shell.claudeCode,
  codex: () => window.shell.codex,
  'grok-build': () => window.shell.grokBuild,
  antigravity: () => window.shell.antigravity,
  vibe: () => window.shell.vibe,
} satisfies Record<TerminalAgent, () => AgentCliBridge>;

/**
 * An agent's version state as the panel last read it.
 */
export function agentStatusOf(agent: TerminalAgent): AgentCliStatus | null {
  return ai.statuses[agent];
}

export function setAgentStatus(agent: TerminalAgent, st: AgentCliStatus): void {
  ai.statuses[agent] = st;
}

export async function refreshAgentStatus(agent: TerminalAgent): Promise<void> {
  setAgentStatus(agent, await agentBridge(agent).status());
}
