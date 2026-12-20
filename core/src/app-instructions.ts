// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-instructions.ts - read/write the app's OWN editable assistant
// instructions (its AGENTS.md, which buildSystemPrompt appends to the system
// prompt). Kept out of assistant.ts so it is electron-free + unit-testable
// and - the security point - so BOTH accesses go through the SAME
// canonicalizing scope gate the file tools use (agent-tools.ts makeScopeGate).
//
// Why the gate matters here: AGENTS.md lives in the agent-writable app folder,
// so the confined `run` tool can `ln -sf <anything> AGENTS.md` - the cage
// grants make-symlink inside the app folder and never validates the link
// TARGET. A raw fs.readFileSync/writeFileSync would FOLLOW that link:
//   - the READ would splice an arbitrary out-of-cage file (an SSH key, the
//     core's own core.db with the OAuth token/license, another app's data)
//     straight into the system prompt the agent then reads - an
//     arbitrary-file-read escape needing no user action;
//   - the WRITE (settings "edit instructions") would land the content outside
//     the cage.
// Routing through makeScopeGate canonicalizes the real on-disk target and
// refuses one that resolves outside the app folder, exactly as for
// write_file/read_file.
//
// WHICH AGENTS.md the agents get (effectiveAppInstructions): never the one in
// the folder the agent writes in. An agent steered by outside text
// (outside-text.ts) could write its orders there, and have them as
// "instructions" at its next turn, in every later conversation, before anyone
// reviewed them. So the prompt is built from the last APPLIED version (the
// dist tree, which only an Apply writes) - a change an AI makes to AGENTS.md,
// or to an app file it imports, takes effect once the user applied it - or
// from the text the USER saved in Settings since then (theirs: in force at
// once). The settings editor keeps showing the file in the app folder.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { makeScopeGate } from './agent-tools';

/**
 * The app's editable instructions file, in the app folder (appended to the
 * system prompt).
 */
export const APP_INSTRUCTIONS_FILENAME = 'AGENTS.md';

/**
 * The app's editable instructions. Missing/empty - or a path that escapes the
 * app folder (a planted symlink) - yields '' : the app simply adds nothing, and
 * we NEVER splice an out-of-cage file into the system prompt.
 */
export function readAppInstructions(appDir: string): string {
  try {
    const gate = makeScopeGate({ appRoot: appDir });
    return fs.readFileSync(gate.resolveRead(APP_INSTRUCTIONS_FILENAME), 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Write the app's editable instructions. Goes through the gate, so a symlinked
 * AGENTS.md pointing outside the app folder is refused (throws) rather than
 * followed out of the cage.
 */
export function writeAppInstructions(appDir: string, content: string): void {
  const gate = makeScopeGate({ appRoot: appDir });
  const file = gate.resolveWrite(APP_INSTRUCTIONS_FILENAME);
  // Normalize to LF and end with a single trailing newline.
  const body = String(content ?? '').replace(/\r\n/g, '\n');
  fs.writeFileSync(file, body.replace(/\n*$/, '\n'));
}

// ---- `@<path>` imports ------------------------------------------------------
// The agent CLIs never load the app's instructions themselves: Claude Code runs
// with `--setting-sources user`, which also turns off its CLAUDE.md loading and
// with it the `@path` import syntax, and Codex has no import syntax. So the
// core expands them when it builds the prompt: a line of AGENTS.md that is ONLY
// `@<path>` (no spaces in the path) is replaced by that file's content - e.g. a
// notes file the user shares across apps, loaded at every start. The path is
// absolute, `~/...`, or relative to the file holding the line; an imported file
// may import in turn (up to MAX_IMPORT_DEPTH). Only files the agent may already
// read: inside the app folder or a read-only folder the user shared (the same
// scope gate as the file tools, so a symlink can't escape it). A line inside a
// fenced code block is left alone; an import that can't load becomes a short
// note the agent can relay, never a silent drop.

export const MAX_IMPORT_DEPTH = 5;
export const MAX_IMPORT_BYTES = 256 * 1024;

const IMPORT_LINE = /^[ \t]*@(\S+)[ \t]*$/;
const FENCE_LINE = /^[ \t]*(```|~~~)/;

export interface InstructionImportScope {
  appDir: string;
  /**
   * The applied tree to read the app's own files from, when not `appDir`
   * itself (AppInstructionsSource). The paths shown to the agent stay those of
   * `appDir`, the folder it works in.
   */
  appliedDir?: string | null;
  /**
   * The user's read-only shared folders (the ACTIVE containment scope's
   * grants).
   */
  grants: readonly string[];
  homeDir: string;
}

export interface ExpandedInstructions {
  /**
   * The text with every import line replaced by its block.
   */
  text: string;
  /**
   * The top-level import blocks alone, in order (Codex reads AGENTS.md itself,
   * so it gets only these).
   */
  imports: string[];
}

export function expandInstructionImports(
  text: string,
  scope: InstructionImportScope,
): ExpandedInstructions {
  const realOf = (dir: string): string => {
    try {
      return fs.realpathSync(path.resolve(dir));
    } catch {
      // keep it lexical
      return path.resolve(dir);
    }
  };
  // Where the app's own files are read (`appReal`), and the folder the agent
  // knows them in (`shownReal`): the same, unless the applied tree is read.
  const readDir = scope.appliedDir || scope.appDir;
  const gate = makeScopeGate({
    appRoot: readDir,
    scope: { read: [readDir, ...scope.grants], write: [], grants: [...scope.grants] },
  });
  const appReal = realOf(readDir);
  const shownReal = scope.appliedDir ? realOf(scope.appDir) : appReal;
  const inside = (file: string, dir: string): string | null => {
    const rel = path.relative(dir, file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  // A path given as the agent's folder's reads the applied tree's file; a file
  // read there is named as the agent's folder's. The agent may spell its folder
  // either way: as given or resolved (macOS: /var is /private/var).
  const shownGiven = path.resolve(scope.appDir);
  const toRead = (file: string): string => {
    if (shownReal === appReal) return file;
    const wanted = path.resolve(file);
    const rel = inside(wanted, shownReal) ?? inside(wanted, shownGiven);
    return rel === null ? file : path.join(appReal, rel);
  };
  const toShow = (file: string): string => {
    const rel = shownReal === appReal ? null : inside(file, appReal);
    return rel === null ? file : path.join(shownReal, rel);
  };

  const imports: string[] = [];
  const expand = (body: string, baseDir: string, stack: string[], top: boolean): string => {
    let inFence = false;
    return body
      .split('\n')
      .map((line) => {
        if (FENCE_LINE.test(line)) inFence = !inFence;
        const m = inFence ? null : IMPORT_LINE.exec(line.replace(/\r$/, ''));
        if (!m) return line;
        const block = importBlock(m[1], baseDir, stack);
        if (top) imports.push(block);
        return block;
      })
      .join('\n');
  };
  const importBlock = (target: string, baseDir: string, stack: string[]): string => {
    const notLoaded = (why: string) => `[Not loaded: \`@${target}\` - ${why}]`;
    if (stack.length > MAX_IMPORT_DEPTH)
      return notLoaded(`imports nest deeper than ${MAX_IMPORT_DEPTH}`);
    const wanted = toRead(
      target === '~' || target.startsWith('~/')
        ? path.join(scope.homeDir, target.slice(1))
        : path.resolve(baseDir, target),
    );
    const why = (err: unknown) =>
      (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (err as Error).message;
    let file: string;
    try {
      file = gate.resolveRead(wanted);
    } catch (err) {
      return notLoaded(why(err));
    }
    if (stack.includes(file)) return notLoaded('it imports itself (a loop)');
    let content: string;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return notLoaded('not a file');
      if (st.size > MAX_IMPORT_BYTES) return notLoaded(`larger than ${MAX_IMPORT_BYTES / 1024} KB`);
      content = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
    } catch (err) {
      return notLoaded(why(err));
    }
    const inner = expand(content, path.dirname(file), [...stack, file], false);
    const shown = toShow(file);
    return (
      `[Imported from \`${shown}\` - a relative link in it is relative to that file's folder]\n` +
      `${inner}\n[End of \`${shown}\`]`
    );
  };

  const self = path.join(appReal, APP_INSTRUCTIONS_FILENAME);
  return { text: expand(String(text ?? ''), appReal, [self], true), imports };
}

/**
 * Where an agent's prompt takes the app's instructions from (see the header).
 */
export interface AppInstructionsSource {
  /**
   * The app folder: the tree the agent works - and writes - in.
   */
  appDir: string;
  /**
   * The last APPLIED tree (the dist tree). null = `appDir` itself is read (a
   * test with no applied tree): always given, so no caller falls back to an
   * unreviewed AGENTS.md by leaving it out.
   */
  appliedDir: string | null;
  /**
   * The text the user saved in Settings and has not applied yet, or null.
   */
  userText?: string | null;
}

/**
 * AGENTS.md as it is IN FORCE for the agents: the user's own saved text when
 * there is one, else the applied version - never an unreviewed change.
 */
export function effectiveAppInstructions(source: AppInstructionsSource): string {
  if (!source.appliedDir) return readAppInstructions(source.appDir);
  if (typeof source.userText === 'string') return source.userText.trim();
  return readAppInstructions(source.appliedDir);
}

/**
 * The app's instructions as the agent's PROMPT gets them: AGENTS.md in force
 * (effectiveAppInstructions; gated, like readAppInstructions) with its
 * `@<path>` imports expanded - an imported file of the app from the applied
 * tree too. The settings editor keeps reading the raw file.
 */
export function readAppInstructionsForPrompt(
  source: AppInstructionsSource,
  grants: readonly string[],
  homeDir: string,
): ExpandedInstructions {
  const raw = effectiveAppInstructions(source);
  if (!raw) return { text: '', imports: [] };
  return expandInstructionImports(raw, {
    appDir: source.appDir,
    appliedDir: source.appliedDir,
    grants,
    homeDir,
  });
}
