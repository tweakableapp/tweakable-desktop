// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// tech-level.ts - the user's TECHNICAL LEVEL, which shapes how the assistant
// talks to them (Settings > Assistant > Technical level). Four levels:
// 'beginner' (no coding knowledge - may not know what "HTML" is), 'standard'
// (the default), 'developer' (knows how things work and is fine with technical
// language, but does not want the exact code) and 'developer-details'
// (developer + technical details: files, functions, code excerpts, diffs). It
// describes the PERSON, not the app, so it is shell-owned in core.db
// (ShellConfig.assistantTechLevel) and never travels with a shared app the way
// AGENTS.md does.
//
// The level only changes how the assistant COMMUNICATES: buildSystemPrompt
// (assistant.ts) adds techLevelPrompt() to every run, and it says outright that
// the work itself (code quality, the safety rules, important warnings) is the
// same at every level. The panel follows it too (the review's plain summary,
// the tool chips, the error line); summaryStyle() words that review summary.
// Electron-free so it unit-tests.
//==============================================================================

export const TECH_LEVELS = ['beginner', 'standard', 'developer', 'developer-details'] as const;
export type TechLevel = (typeof TECH_LEVELS)[number];
export const DEFAULT_TECH_LEVEL: TechLevel = 'standard';

export function isTechLevel(v: unknown): v is TechLevel {
  return typeof v === 'string' && (TECH_LEVELS as readonly string[]).includes(v);
}

/**
 * An unknown / corrupt / absent stored value falls back to the default.
 */
export function normalizeTechLevel(v: unknown): TechLevel {
  return isTechLevel(v) ? v : DEFAULT_TECH_LEVEL;
}

const SAME_WORK =
  'This only changes how you explain things to the user. The code you write, its quality, ' +
  'your rules, and every important warning (a risky or hard-to-undo change, something that ' +
  'may not work on their computer) stay the same at every level - only the wording adapts. ' +
  'If the user asks for more or less detail, follow what they ask.';

/**
 * The user may have picked the wrong level (or never looked). The assistant
 * cannot change the setting (it is shell-owned, outside its cage), so it only
 * points at it - once.
 */
const SUGGEST_SWITCH =
  'The user picks this level in **Settings > Assistant > Technical level**. If their messages ' +
  'clearly show that another level would suit them better (for example they ask what a basic ' +
  'term like HTML means while the level is Developer, or they write code and ask precise ' +
  'technical questions while it is Non-technical), mention ONCE in the conversation, in a short ' +
  'sentence, that they can change it there. Do not repeat it, and you cannot change it yourself.';

const LEVEL_TEXT: Record<TechLevel, string> = {
  beginner:
    "The user's technical level is **Non-technical**: they do not know how to code and may " +
    'not know what words like HTML, CSS, component, file, function, database, backend or build ' +
    'mean. Talk to them like a patient friend, not a developer:\n' +
    '- Use plain everyday words. Avoid technical terms; when one is truly needed, explain it ' +
    'in a few simple words.\n' +
    '- Describe a change by what they will see or do in the app ("the Save button is now ' +
    'green"), never by the files or code behind it.\n' +
    '- Do not show code, file names, folder paths, commands or raw error messages in your ' +
    'replies unless they ask for them.\n' +
    '- When you need a decision, ask it in terms of what they see and want, with simple ' +
    'choices when that helps.\n' +
    '- When you need them to do something (for example copy debug output from the Dev Tools ' +
    'Console), prefer a way that needs nothing from them; otherwise give short numbered steps ' +
    'that say exactly what to click and what they should see.',
  standard:
    "The user's technical level is **Standard**: comfortable with computers, but not " +
    'necessarily a developer. Use light technical language and briefly explain a technical ' +
    'term the first time you use it. Describe a change mainly by its visible effect; mention ' +
    'a file or show a short code excerpt only when it really helps.',
  developer:
    "The user's technical level is **Developer**: they know how software works and are " +
    'comfortable with technical language, but they do not want the low-level details. Explain ' +
    'what you changed and why in technical terms (the component, the approach, a library), ' +
    'concisely. Do not show the code you wrote, diffs or long file lists unless they ask. Do not ' +
    'explain basic programming concepts.',
  'developer-details':
    "The user's technical level is **Developer (+ technical details)**: comfortable with code " +
    'and technical language, and they want the details. Be precise and technical: name the ' +
    'files, components and functions you changed, show short code excerpts or diffs when ' +
    'useful, and mention trade-offs, libraries and alternatives when relevant. Do not explain ' +
    'basic programming concepts.',
};

/**
 * The system-prompt block for a level (an unknown value gets the default
 * level's block).
 */
export function techLevelPrompt(level: unknown): string {
  return `# Who you are talking to\n\n${LEVEL_TEXT[normalizeTechLevel(level)]}\n\n${SAME_WORK}\n\n${SUGGEST_SWITCH}`;
}

const SUMMARY_STYLE: Record<TechLevel, string> = {
  beginner:
    'The reader does not know how to code: use plain everyday words, no technical terms, no ' +
    'file or code names - describe only what they will see or be able to do in the app.',
  standard:
    'The reader is not necessarily a developer: describe the visible effect first; a light ' +
    'technical term is fine if it helps.',
  developer:
    'The reader is a developer who wants the gist, not the code: technical terms are fine ' +
    '(the component, the approach), but no code, no long file lists.',
  'developer-details':
    'The reader is a developer: be precise and technical, name the main files or components.',
};

/**
 * How the review's plain-language "What changed" summary is worded for a level.
 */
export function summaryStyle(level: unknown): string {
  return SUMMARY_STYLE[normalizeTechLevel(level)];
}
