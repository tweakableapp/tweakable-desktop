//==============================================================================
// Example UNIT test for the sample `notes` entity - copy this shape for your
// own backend logic. It drives the REAL service + repository + runInTransaction
// against a THROWAWAY SQLite database, so it proves the whole db +
// transactional-context pattern end to end without ever touching the app's real
// data.db.
//
// How the throwaway DB works: db.ts opens data.db LAZILY (on the first query)
// from the folder in TWEAKABLE_APP_DIR (falling back to the working directory).
// Pointing that env var at a fresh temp folder BEFORE any query runs gives this
// test file its own empty database - each Vitest test file runs in its own
// process, so files never share a database.
//
// Run it with `npm test` (or click "Run tests" in the assistant's Malleability
// settings, offered when the core runs from its source).
//==============================================================================

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import {
  addNote,
  getNotes,
  getStats,
  importNoteFiles,
  removeNote,
  reorderNotes,
  seedSampleNotesOnce,
  updateNote,
} from './notesService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tweakable-app-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('notesService', () => {
  // Every db function takes a ContextServer FIRST (the "pass context first"
  // pattern). The context also carries the language, so service errors localize
  // through context.t(en, fr, de, es, ja).
  const context = ContextServer.createBasic('en');

  // Start each test from an empty table so the tests do not depend on one
  // another's order.
  beforeEach(async () => {
    for (const note of await getNotes(context)) await removeNote(context, note.id);
  });

  it('has no notes to begin with', async () => {
    expect(await getNotes(context)).toEqual([]);
  });

  it('adds a note with a trimmed title, the default color and a board position', async () => {
    const note = await addNote(context, { title: '  Buy milk  ' });
    expect(note.title).toBe('Buy milk');
    expect(note.body).toBe('');
    expect(note.color).toBe('yellow');
    expect(note.id).toBeGreaterThan(0);
    expect(note.board_x).toBeGreaterThan(0);
    expect((await getNotes(context)).map((n) => n.title)).toContain('Buy milk');
  });

  it('places each new note in its own board slot', async () => {
    const a = await addNote(context, { title: 'A' });
    const b = await addNote(context, { title: 'B' });
    expect([a.board_x, a.board_y]).not.toEqual([b.board_x, b.board_y]);
  });

  it('lists a new note on top, and a note added `after` another right under it', async () => {
    const a = await addNote(context, { title: 'A' });
    await addNote(context, { title: 'B' });
    expect((await getNotes(context)).map((n) => n.title)).toEqual(['B', 'A']);

    // What "Duplicate" does: the copy goes under the original, not on top.
    await addNote(context, { title: 'A (copy)', after: a.id });
    await addNote(context, { title: 'C' });
    expect((await getNotes(context)).map((n) => n.title)).toEqual(['C', 'B', 'A', 'A (copy)']);
    await expect(addNote(context, { title: 'x', after: 999999 })).rejects.toThrow(
      'Note not found.',
    );
  });

  it('reorders the list without changing when the notes were edited', async () => {
    const a = await addNote(context, { title: 'A' });
    const b = await addNote(context, { title: 'B' });
    const c = await addNote(context, { title: 'C' });
    const editedBefore = (await getNotes(context)).map((n) => [n.id, n.updated_at]);
    await new Promise((r) => setTimeout(r, 5)); // so a wrongly bumped updated_at would differ

    await reorderNotes(context, [a.id, c.id, b.id]);
    expect((await getNotes(context)).map((n) => n.title)).toEqual(['A', 'C', 'B']);
    // Reordering is not editing: updated_at (the overview's "Recently edited")
    // is untouched.
    expect(Object.fromEntries((await getNotes(context)).map((n) => [n.id, n.updated_at]))).toEqual(
      Object.fromEntries(editedBefore),
    );

    // Notes left out keep their order, after the listed ones; a new note still
    // goes on top.
    await reorderNotes(context, [b.id]);
    expect((await getNotes(context)).map((n) => n.title)).toEqual(['B', 'A', 'C']);
    await addNote(context, { title: 'D' });
    expect((await getNotes(context))[0].title).toBe('D');
  });

  it('rejects a bad order: not a list, a repeated id, or an unknown note', async () => {
    const a = await addNote(context, { title: 'A' });
    await expect(reorderNotes(context, 'nope')).rejects.toThrow('Invalid order.');
    await expect(reorderNotes(context, [a.id, a.id])).rejects.toThrow('Invalid order.');
    await expect(reorderNotes(context, [a.id, 999999])).rejects.toThrow('Note not found.');
    await expect(reorderNotes(context, ['x'])).rejects.toThrow('Invalid id.');
  });

  it('rejects an empty title, in the context language', async () => {
    await expect(addNote(context, { title: '   ' })).rejects.toThrow('A title is required.');

    const french = ContextServer.createBasic('fr');
    await expect(addNote(french, {})).rejects.toThrow('Un titre est requis.');
  });

  it('updates only the fields it is given', async () => {
    const note = await addNote(context, { title: 'Draft', body: 'Some text' });
    const updated = await updateNote(context, note.id, { color: 'blue', board_x: 300.4 });
    expect(updated.title).toBe('Draft');
    expect(updated.body).toBe('Some text');
    expect(updated.color).toBe('blue');
    expect(updated.board_x).toBe(300);
  });

  it('rejects an unknown color or a missing note, and clamps a negative position', async () => {
    const note = await addNote(context, { title: 'Draft' });
    await expect(updateNote(context, note.id, { color: 'plaid' })).rejects.toThrow(
      'Unknown color.',
    );
    expect((await updateNote(context, note.id, { board_y: -50 })).board_y).toBe(0);
    await expect(updateNote(context, 999999, { title: 'x' })).rejects.toThrow('Note not found.');
  });

  it('starts a card at the default width with a height that fits its text, then resizes it', async () => {
    const note = await addNote(context, { title: 'Card' });
    expect(note.board_w).toBe(190);
    expect(note.board_h).toBeNull();

    const resized = await updateNote(context, note.id, { board_w: 260.6, board_h: 140 });
    expect([resized.board_w, resized.board_h]).toEqual([261, 140]);
    // Kept within the limits, and null puts the height back to "fits its text".
    const tiny = await updateNote(context, note.id, { board_w: 5, board_h: 99999 });
    expect([tiny.board_w, tiny.board_h]).toEqual([120, 900]);
    expect((await updateNote(context, note.id, { board_h: null })).board_h).toBeNull();
    await expect(updateNote(context, note.id, { board_w: 'wide' })).rejects.toThrow(
      'Invalid size.',
    );
  });

  it('rejects a non-integer id on remove', async () => {
    await expect(removeNote(context, 'not-a-number')).rejects.toThrow('Invalid id.');
  });

  it('removes a note', async () => {
    const note = await addNote(context, { title: 'temporary' });
    await removeNote(context, note.id);
    expect((await getNotes(context)).map((n) => n.id)).not.toContain(note.id);
  });

  it('counts the notes: in total, this week, and per color', async () => {
    await addNote(context, { title: 'one' });
    await addNote(context, { title: 'two', color: 'blue' });
    await addNote(context, { title: 'three', color: 'blue' });
    const stats = await getStats(context);
    expect(stats.total).toBe(3);
    expect(stats.lastWeek).toBe(3);
    // In NOTE_COLORS order, unused colors left out.
    expect(stats.perColor).toEqual([
      { color: 'yellow', count: 1 },
      { color: 'blue', count: 2 },
    ]);
    // A week from now, none of them is "this week" any more.
    expect((await getStats(context, new Date(Date.now() + 8 * 86_400_000))).lastWeek).toBe(0);
  });

  it('seeds the sample notes only once, even after they are deleted', async () => {
    await seedSampleNotesOnce(context);
    const seeded = await getNotes(context);
    expect(seeded).toHaveLength(4);
    expect(seeded[0].title).toBe('Welcome!');

    for (const note of seeded) await removeNote(context, note.id);
    await seedSampleNotesOnce(context);
    expect(await getNotes(context)).toEqual([]);
  });

  // Files opened WITH this app ("Open with"): `.txt` / `.md` become notes, the
  // rest is skipped.
  it('turns opened .txt / .md files into notes, the first one on top', async () => {
    const dir = join(tmpDir, 'opened');
    mkdirSync(dir, { recursive: true });
    const a = join(dir, 'Shopping list.txt');
    const b = join(dir, 'Ideas.MD');
    writeFileSync(a, 'milk\neggs\n');
    // A byte-order mark and Windows line ends are cleaned up.
    writeFileSync(b, '\uFEFF# Ideas\r\nOne\r\n');
    await addNote(context, { title: 'Older note' });

    const { notes, skipped } = await importNoteFiles(context, [a, b]);
    expect(skipped).toEqual([]);
    expect(notes.map((n) => [n.title, n.body])).toEqual([
      ['Shopping list', 'milk\neggs\n'],
      ['Ideas', '# Ideas\nOne\n'],
    ]);
    expect((await getNotes(context)).map((n) => n.title)).toEqual([
      'Shopping list',
      'Ideas',
      'Older note',
    ]);
    expect([notes[0].board_x, notes[0].board_y]).not.toEqual([notes[1].board_x, notes[1].board_y]);
  });

  it('skips files that cannot become notes, naming them (never their path)', async () => {
    const dir = join(tmpDir, 'skipped');
    mkdirSync(join(dir, 'folder.txt'), { recursive: true });
    writeFileSync(join(dir, 'photo.png'), 'not text');
    writeFileSync(join(dir, 'huge.txt'), 'x'.repeat(1024 * 1024 + 1));
    const { notes, skipped } = await importNoteFiles(context, [
      join(dir, 'photo.png'),
      join(dir, 'huge.txt'),
      join(dir, 'folder.txt'),
      join(dir, 'missing.md'),
      'relative.txt', // not an absolute path: ignored
      42,
    ]);
    expect(notes).toEqual([]);
    expect(skipped).toEqual([
      { name: 'photo.png', reason: 'type' },
      { name: 'huge.txt', reason: 'size' },
      { name: 'folder.txt', reason: 'unreadable' },
      { name: 'missing.md', reason: 'unreadable' },
    ]);
    expect(await getNotes(context)).toEqual([]);
    // Not a list at all: nothing happens.
    expect(await importNoteFiles(context, 'x')).toEqual({ notes: [], skipped: [] });
  });
});
