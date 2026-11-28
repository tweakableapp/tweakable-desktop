// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The terminal agents' Model + Effort choices in Settings > AI: pure helpers,
// in their own module so the unit tests can cover them.
//   - Claude Code: its family aliases - each always means Anthropic's newest
//     model of that family, so the list never goes stale (not a model catalog).
//   - Codex: its own model catalog (the core reads it from the Codex binary -
//     codex.ts parseCodexModels) gives each model's supported reasoning levels;
//     the Effort choice follows.
//==============================================================================

export const CLAUDE_CODE_MODEL_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'] as const;

export function isClaudeCodeModelAlias(model: string): boolean {
  return (CLAUDE_CODE_MODEL_ALIASES as readonly string[]).includes(model.trim().toLowerCase());
}

/**
 * The Effort scale, in order (model-factory.ts EFFORTS): 'ultra' is Codex's
 * level above max, offered only for a Codex model that lists it.
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
/**
 * The levels every other choice offers (Claude Code, Codex's default model, our
 * own assistant).
 */
export const STANDARD_EFFORT_LEVELS: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/**
 * The effort to keep when switching to a Codex model that supports `efforts`
 * (in EFFORT_LEVELS order): the current one when it is supported (or nothing is
 * known about the model), else the nearest supported level BELOW it (a model
 * topping out at xhigh turns max into xhigh), else its lowest level.
 */
export function effortForModel(current: EffortLevel, efforts: readonly EffortLevel[]): EffortLevel {
  if (!efforts.length || efforts.includes(current)) return current;
  const rank = EFFORT_LEVELS.indexOf(current);
  const below = efforts.filter((e) => EFFORT_LEVELS.indexOf(e) < rank);
  return below.length ? below[below.length - 1] : efforts[0];
}
