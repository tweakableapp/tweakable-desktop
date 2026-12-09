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
 * The levels the Grok Build terminal offers: its plan models' own (measured
 * 1.0.97, Grok's model catalog: grok-4.7 / 4.7-build-fast / 4.6 = low, medium,
 * high, xhigh; grok-4.5 tops out at high). None has max: Grok then warns and
 * runs the model's default (grok.ts grokEffortArg turns a saved max / ultra
 * into xhigh).
 */
export const GROK_PLAN_EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * What picking the Grok Build terminal saves besides the choice (Settings > AI,
 * the "Connect an AI" screen): Grok's own default model (empty) and the effort
 * within its plan's levels (a Max / Ultra becomes Extra high).
 */
export function grokChoiceDefaults(current: EffortLevel | undefined): {
  model: string;
  effort: EffortLevel;
} {
  return { model: '', effort: effortForModel(current ?? 'high', GROK_PLAN_EFFORT_LEVELS) };
}

/**
 * One model of Antigravity's list as Settings > AI offers it: `id` is what
 * --model takes, `efforts` the levels the account's list names for it (none
 * known for a row that carries no level).
 */
export interface AntigravityModelChoice {
  id: string;
  name: string;
  efforts: EffortLevel[];
}

/**
 * Antigravity's own list (`agy models`) holds one row per model AND level
 * ("gemini-4-hydrogen-high" = "Gemini 4 Hydrogen (High)"), and it refuses such
 * a row beside another --effort ("--model ...-high conflicts with
 * --effort=low"). The id without its level takes any of the model's levels,
 * so the rows are grouped: one choice per model, its levels for the Effort
 * field. A row whose id ends with no level stays a choice of its own.
 */
export function antigravityModelChoices(
  rows: readonly { id: string; label: string }[],
): AntigravityModelChoice[] {
  const choices: AntigravityModelChoice[] = [];
  for (const row of rows) {
    const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(row.id);
    const id = m ? m[1] : row.id;
    const level = m ? (m[2] as EffortLevel) : null;
    let choice = choices.find((c) => c.id === id);
    if (!choice) {
      // Google's name without its "(High)".
      const name = level ? row.label.replace(/\s*\([^()]*\)\s*$/, '') : row.label;
      choice = { id, name: name || row.label, efforts: [] };
      choices.push(choice);
    }
    if (level && !choice.efforts.includes(level)) choice.efforts.push(level);
  }
  for (const c of choices) {
    c.efforts.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
  }
  return choices;
}

/**
 * The Effort levels to offer while Antigravity picks the model itself (an
 * empty model): every level that one of the account's models has (which model
 * it picks is not known here), or Antigravity's five while no list is known.
 */
export function antigravityDefaultEfforts(
  choices: readonly AntigravityModelChoice[],
): readonly EffortLevel[] {
  const known = STANDARD_EFFORT_LEVELS.filter((e) => choices.some((c) => c.efforts.includes(e)));
  return known.length ? known : STANDARD_EFFORT_LEVELS;
}

/**
 * What picking the Antigravity terminal saves besides the choice (Settings >
 * AI, the "Connect an AI" screen): Antigravity's own default model (empty -
 * another provider's model id left there would be refused at its start) and
 * the effort within its five levels (Codex's Ultra becomes Max).
 */
export function antigravityChoiceDefaults(current: EffortLevel | undefined): {
  model: string;
  effort: EffortLevel;
} {
  return { model: '', effort: effortForModel(current ?? 'high', STANDARD_EFFORT_LEVELS) };
}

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
