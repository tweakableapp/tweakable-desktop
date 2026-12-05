// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// ai.svelte.ts - the assistant's AI choice as the panel's components share it:
// whether a terminal agent (Claude Code / Codex / Grok Build) can run on this
// computer, each
// agent's version state, and what the current choice makes of the panel - the
// terminal replacing the chat (terminalMode), or a Pro choice locked (no Pro,
// or the Claude Code trial over). App seeds it and follows the core's pushes;
// Settings > AI and the "Connect an AI" screen read it too.
//==============================================================================

import type { AgentCliStatus, TerminalAgent } from '../../src/shell-bridge';
import { aiChoiceUsable } from '../../src/ai-pro';
import { panel } from './panel.svelte';

class AiState {
  /**
   * The embedded coding-agent terminal (TerminalPanel.svelte).
   * Chosen in Settings > AI: with the Claude provider, "Claude Code terminal"
   * REPLACES the chat with Claude Code running in the app folder; with the
   * OpenAI provider, "Codex terminal" does the same with Codex, and with the
   * xAI provider "Grok Build terminal" with Grok Build - until the user picks
   * another option there (no toolbar toggle). Offered only when the core says
   * so (a dev launch, or a packaged core where the agent runs caged:
   * terminal-preview.ts terminalOffered; Codex itself is not offered on
   * Windows - codex.ts CODEX_PLATFORMS -, Grok Build on Linux, macOS and
   * Windows - grok.ts GROK_PLATFORMS). The panel is mounted while the mode is
   * on (Settings opens over it, so the session survives) and unmounted - the
   * agent stopped - when the user leaves the mode.
   */
  terminalAvailable = $state(false);
  /**
   * Whether the core has answered that question yet (the "Connect an AI" screen
   * waits for it to know which free path this computer gets).
   */
  terminalChecked = $state(false);
  /**
   * The terminal agents' version state (Settings > AI; the "Connect an AI"
   * screen reads `supported`).
   */
  claudeStatus = $state<AgentCliStatus | null>(null);
  codexStatus = $state<AgentCliStatus | null>(null);
  grokStatus = $state<AgentCliStatus | null>(null);

  /**
   * The user picked one (Settings > AI shows its own help even where the
   * terminal is unavailable)...
   */
  claudeCodeChosen = $derived(
    panel.config?.provider === 'anthropic' && panel.config?.billing === 'claude-code',
  );
  /**
   * The user picked Codex (Settings > AI: OpenAI billed through a ChatGPT
   * plan).
   */
  codexChosen = $derived(panel.config?.provider === 'openai' && panel.config?.billing === 'codex');
  /**
   * The user picked Grok Build (Settings > AI: xAI billed through an X
   * Subscription plan).
   */
  grokChosen = $derived(panel.config?.provider === 'xai' && panel.config?.billing === 'grok-build');
  /**
   * Which agent the panel runs, and its name in the shared messages (a product
   * name: not translated).
   */
  terminalAgent = $derived<TerminalAgent>(
    this.codexChosen ? 'codex' : this.grokChosen ? 'grok-build' : 'claude-code',
  );
  terminalAgentName = $derived(
    this.codexChosen ? 'Codex' : this.grokChosen ? 'Grok Build' : 'Claude Code',
  );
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
    this.terminalAvailable &&
      ((this.claudeCodeChosen && !this.aiLocked) || this.codexChosen || this.grokChosen),
  );
}

export const ai = new AiState();

/**
 * The terminal agents' version state (Claude Code: Anthropic's stable channel;
 * Codex: the newest release out for a week; Grok Build: xAI's `stable` pointer
 * once it held a week - each version tested in the sandbox before use,
 * agent-updates.ts): what is in use, the channel's version at the last check,
 * the last test, a rollback.
 */
export const agentBridge = (agent: TerminalAgent) =>
  agent === 'codex'
    ? window.shell.codex
    : agent === 'grok-build'
      ? window.shell.grokBuild
      : window.shell.claudeCode;

export function setAgentStatus(agent: TerminalAgent, st: AgentCliStatus): void {
  if (agent === 'codex') ai.codexStatus = st;
  else if (agent === 'grok-build') ai.grokStatus = st;
  else ai.claudeStatus = st;
}

export async function refreshAgentStatus(agent: TerminalAgent): Promise<void> {
  setAgentStatus(agent, await agentBridge(agent).status());
}
