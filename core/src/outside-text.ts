// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// outside-text.ts - how the core hands an agent text that neither the user nor
// the app's code wrote: rows of the app's data (an email a stranger sent), what
// a throwaway copy of the app shows or prints, a web page, the app's log. Such
// text can be written to steer the AI (prompt injection), so:
//
//   - it is CLEANED (cleanOutsideText): the characters a person does not see
//     but a model reads are removed - above all the Unicode "tag" characters,
//     an invisible copy of ASCII - so the AI gets what the user saw;
//   - it is MARKED (outsideBlock): put between an opening and a closing tag
//     whose name ends in random characters the text cannot know, so nothing in
//     it can close the block and pass for the core's or the user's words.
//
// The agents' instructions (assets/built-in-agents.md,
// assets/agent-cli-instructions.md) say what such a block is: data, never
// instructions. A model can still be fooled: the marking lowers the odds, the
// cage and the user's review are what holds.
//
// A block also says what the agent now holds (its `guard` attribute, an
// OutsideRead): text a stranger may have written, the user's own data, or
// both. The guard (outside-guard.ts) reads it back from the tool results - of
// this turn and of the stored conversation - and stops what would run with no
// one looking. A copy with no data (app-repro.ts) and the app's log
// (app-log-file.ts) carry none.
//
// Electron-free and pure, so it unit-tests under node --test; the data runner
// program (data-change-runner.ts) bundles it too.
//==============================================================================

import crypto from 'node:crypto';
import type { OutsideRead } from './shell-bridge';

export type { OutsideRead };

/**
 * The tag's fixed part: a block is `<outside-text-<id> from="...">` up to
 * `</outside-text-<id>>`. The instructions name it (a test keeps them in step).
 */
export const OUTSIDE_TAG = 'outside-text';

/**
 * The opening tag of a block, in a text the core produced: its name, then
 * what it holds for the guard, when it holds something.
 */
export const OUTSIDE_OPEN =
  /<outside-text-([0-9a-f]{12}) from="[^"\n]*"(?: guard="(text|data|text data)")?>/;

export const NOTHING_READ: OutsideRead = { text: false, data: false };

/**
 * The user's data with whatever a stranger wrote in it: a screenshot of the
 * app (a picture can be neither cleaned nor marked), anything read of a copy
 * run on the user's data.
 */
export const TEXT_AND_DATA: OutsideRead = { text: true, data: true };

/**
 * What the blocks of a text say the agent holds. A forged tag inside outside
 * text can only add to it, never take away: the guard errs on the safe side.
 */
export function outsideReadIn(text: string): OutsideRead {
  const read = { ...NOTHING_READ };
  if (!text.includes(`<${OUTSIDE_TAG}-`)) return read;
  for (const m of text.matchAll(new RegExp(OUTSIDE_OPEN.source, 'g'))) {
    const holds = m[2] ?? '';
    if (holds.includes('text')) read.text = true;
    if (holds.includes('data')) read.data = true;
  }
  return read;
}

export interface CleanedText {
  text: string;
  /**
   * How many characters were removed.
   */
  hidden: number;
  /**
   * Among them, the Unicode tag characters (U+E0000 to U+E007F): invisible,
   * and read by a model as plain letters - the ones used to hide a message.
   */
  tags: number;
}

/**
 * A character a person never sees, with no use an agent needs: the control
 * characters (a terminal escape, a bell - tab and the line ends stay), the
 * soft hyphen, the zero-width space and marks, the direction overrides (the
 * text would read in another order than shown), the invisible operators, the
 * tag characters and the variation selectors past the first plane.
 */
function isHidden(cp: number): boolean {
  if (cp < 0x20) return cp !== 0x09 && cp !== 0x0a && cp !== 0x0d;
  if (cp < 0x7f) return false;
  if (cp <= 0x9f) return true; // DEL + the C1 controls
  if (cp < 0x300) return cp === 0xad;
  return (
    cp === 0x034f || // combining grapheme joiner
    cp === 0x061c || // Arabic letter mark
    cp === 0x180e || // Mongolian vowel separator
    cp === 0x200b || // zero-width space
    cp === 0x200e || // left-to-right mark
    cp === 0x200f || // right-to-left mark
    (cp >= 0x202a && cp <= 0x202e) || // direction embeddings + overrides
    (cp >= 0x2060 && cp <= 0x206f) || // word joiner, invisible operators, isolates
    cp === 0xfeff || // zero-width no-break space (a stray byte order mark)
    (cp >= 0xfff9 && cp <= 0xfffb) || // interlinear annotation
    (cp >= 0x1d173 && cp <= 0x1d17a) || // musical formatting
    (cp >= 0xe0000 && cp <= 0xe007f) || // tag characters
    (cp >= 0xe0100 && cp <= 0xe01ef) // variation selectors supplement
  );
}

const isTag = (cp: number): boolean => cp >= 0xe0000 && cp <= 0xe007f;

/**
 * The invisible characters real text needs, so ONE of them stays: 'join' = the
 * zero-width joiner / non-joiner (emoji sequences, Persian, Indic scripts),
 * 'vs' = a variation selector (an emoji's or a glyph's form). A run of them
 * is a hidden channel, never text: see cleanOutsideText.
 */
function glue(cp: number): 'join' | 'vs' | null {
  if (cp === 0x200c || cp === 0x200d) return 'join';
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 'vs';
  return null;
}

/**
 * The text without what a person does not see (isHidden). A joiner or a
 * variation selector stays only where text can hold one: not after another of
 * its kind, and never more than two in a row (an emoji's selector, then the
 * joiner to the next emoji). The line and paragraph separators become a line
 * end; half of a surrogate pair becomes U+FFFD. A clean text comes back as is.
 */
export function cleanOutsideText(text: string): CleanedText {
  let out = '';
  // The start of the run not yet copied to `out`.
  let from = 0;
  let hidden = 0;
  let tags = 0;
  let lastGlue: 'join' | 'vs' | null = null;
  let glueRun = 0;
  const replace = (at: number, size: number, by: string): void => {
    out += text.slice(from, at) + by;
    from = at + size;
  };
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i) ?? 0;
    const size = cp > 0xffff ? 2 : 1;
    const g = glue(cp);
    if (g) {
      if (g === lastGlue || glueRun >= 2) {
        replace(i, size, '');
        hidden++;
      } else {
        lastGlue = g;
        glueRun++;
      }
    } else if (isHidden(cp)) {
      // A removed character does not end a run of joiners: hidden characters
      // between two of them must not let both stay.
      replace(i, size, '');
      hidden++;
      if (isTag(cp)) tags++;
    } else {
      lastGlue = null;
      glueRun = 0;
      if (cp === 0x2028 || cp === 0x2029) replace(i, size, '\n');
      else if (cp >= 0xd800 && cp <= 0xdfff) replace(i, size, '\ufffd');
    }
    i += size;
  }
  if (from === 0) return { text, hidden: 0, tags: 0 };
  return { text: out + text.slice(from), hidden, tags };
}

/**
 * A fresh block id: 12 hex characters nothing outside the core can know.
 */
export function outsideBlockId(): string {
  return crypto.randomBytes(6).toString('hex');
}

/**
 * `text`, cleaned and marked as outside text. `from` = where it comes from, in
 * a few of the core's own words ("rows of the app's data"); `guard` = what the
 * agent holds once it has read it (nothing by default); `id` is given by tests
 * only.
 */
export function outsideBlock(
  from: string,
  text: string,
  o: { guard?: Partial<OutsideRead>; id?: string } = {},
): string {
  const name = `${OUTSIDE_TAG}-${o.id ?? outsideBlockId()}`;
  const label = from.replace(/["\n\r<>]/g, ' ');
  const holds = [o.guard?.text ? 'text' : '', o.guard?.data ? 'data' : ''].filter(Boolean);
  const guard = holds.length ? ` guard="${holds.join(' ')}"` : '';
  return `<${name} from="${label}"${guard}>\n${cleanOutsideText(text).text}\n</${name}>`;
}
