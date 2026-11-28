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
  const gate = makeScopeGate({
    appRoot: scope.appDir,
    scope: { read: [scope.appDir, ...scope.grants], write: [], grants: [...scope.grants] },
  });
  let appReal = path.resolve(scope.appDir);
  try {
    appReal = fs.realpathSync(appReal);
  } catch {
    // keep it lexical
  }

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
    const wanted =
      target === '~' || target.startsWith('~/')
        ? path.join(scope.homeDir, target.slice(1))
        : path.resolve(baseDir, target);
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
    return (
      `[Imported from \`${file}\` - a relative link in it is relative to that file's folder]\n` +
      `${inner}\n[End of \`${file}\`]`
    );
  };

  const self = path.join(appReal, APP_INSTRUCTIONS_FILENAME);
  return { text: expand(String(text ?? ''), appReal, [self], true), imports };
}

/**
 * The app's instructions as the agent's PROMPT gets them: AGENTS.md (gated,
 * like readAppInstructions) with its `@<path>` imports expanded. The settings
 * editor keeps reading the raw file.
 */
export function readAppInstructionsForPrompt(
  appDir: string,
  grants: readonly string[],
  homeDir: string,
): ExpandedInstructions {
  const raw = readAppInstructions(appDir);
  if (!raw) return { text: '', imports: [] };
  return expandInstructionImports(raw, { appDir, grants, homeDir });
}
