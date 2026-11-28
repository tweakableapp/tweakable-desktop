//==============================================================================
// notesRepository.ts - db access for the sample `notes` entity.
//
// The Repository layer: SQL lives ONLY here, and every function takes the
// context first so it runs on the right connection (the transaction's, inside
// runInTransaction). The sample entity shows the db + transactional context end
// to end; delete or reshape it as the app grows.
//==============================================================================

import { execute, getRow, getRows } from '../dbUtils';
import type { ContextServer } from '../context';
import type { Note } from '../../common/notes';

const COLUMNS =
  'id, title, body, color, board_x, board_y, board_w, board_h, created_at, updated_at';

/**
 * The columns an update may change (anything else in a patch is ignored).
 */
export type NoteFields = Partial<
  Pick<Note, 'title' | 'body' | 'color' | 'board_x' | 'board_y' | 'board_w' | 'board_h'>
>;
const UPDATABLE: (keyof NoteFields)[] = [
  'title',
  'body',
  'color',
  'board_x',
  'board_y',
  'board_w',
  'board_h',
];

/**
 * What a new note needs (its height starts as "fits its text"), plus its place
 * in the left list (`list_order`, ascending - a column of its own, not part of
 * the Note the front-end gets: the notes simply come back in that order).
 */
export type NewNote = Pick<Note, 'title' | 'body' | 'color' | 'board_x' | 'board_y' | 'board_w'> & {
  list_order: number;
};

/**
 * All the notes, in the left list's order (the user's own, set by drag and
 * drop).
 */
export async function listNotes(context: ContextServer): Promise<Note[]> {
  return getRows<Note>(context, `SELECT ${COLUMNS} FROM notes ORDER BY list_order, id DESC`);
}

/**
 * The ids of all the notes, in the left list's order.
 */
export async function listNoteIds(context: ContextServer): Promise<number[]> {
  const rows = await getRows<{ id: number }>(
    context,
    'SELECT id FROM notes ORDER BY list_order, id DESC',
  );
  return rows.map((r) => Number(r.id));
}

/**
 * The smallest list_order (the note at the top of the list), or null when there
 * is no note.
 */
export async function getTopListOrder(context: ContextServer): Promise<number | null> {
  const row = await getRow<{ top: number | null }>(
    context,
    'SELECT MIN(list_order) AS top FROM notes',
  );
  return row?.top ?? null;
}

/**
 * One note's list_order, or null when the note does not exist.
 */
export async function getListOrder(context: ContextServer, id: number): Promise<number | null> {
  const row = await getRow<{ list_order: number }>(
    context,
    'SELECT list_order FROM notes WHERE id = ?',
    [id],
  );
  return row ? Number(row.list_order) : null;
}

/**
 * Set one note's place in the list. Deliberately leaves updated_at alone:
 * reordering the list is not editing the note (the overview's "Recently edited"
 * must not change).
 */
export async function setListOrder(
  context: ContextServer,
  id: number,
  listOrder: number,
): Promise<void> {
  await execute(context, 'UPDATE notes SET list_order = ? WHERE id = ?', [listOrder, id]);
}

/**
 * Move every note placed after `listOrder` one step down, to free the slot
 * right after it.
 */
export async function shiftListOrderAfter(
  context: ContextServer,
  listOrder: number,
): Promise<void> {
  await execute(context, 'UPDATE notes SET list_order = list_order + 1 WHERE list_order > ?', [
    listOrder,
  ]);
}

export async function getNote(context: ContextServer, id: number): Promise<Note | null> {
  return getRow<Note>(context, `SELECT ${COLUMNS} FROM notes WHERE id = ?`, [id]);
}

export async function countNotes(context: ContextServer): Promise<number> {
  const row = await getRow<{ count: number }>(context, 'SELECT COUNT(*) AS count FROM notes');
  return Number(row?.count ?? 0);
}

/**
 * One statement (INSERT ... RETURNING), so the row read back is always the one
 * just inserted.
 */
export async function insertNote(
  context: ContextServer,
  note: NewNote,
  now = Date.now(),
): Promise<Note> {
  const row = await getRow<Note>(
    context,
    `INSERT INTO notes
       (title, body, color, board_x, board_y, board_w, list_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${COLUMNS}`,
    [
      note.title,
      note.body,
      note.color,
      note.board_x,
      note.board_y,
      note.board_w,
      note.list_order,
      now,
      now,
    ],
  );
  if (!row) throw new Error('Insert failed');
  return row;
}

/**
 * Update the given fields (and updated_at) of one note; a null clears a
 * nullable column.
 */
export async function updateNote(
  context: ContextServer,
  id: number,
  fields: NoteFields,
): Promise<void> {
  const keys = UPDATABLE.filter((k) => fields[k] !== undefined);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  await execute(context, `UPDATE notes SET ${sets}, updated_at = ? WHERE id = ?`, [
    ...keys.map((k) => fields[k] as string | number | null),
    Date.now(),
    id,
  ]);
}

export async function deleteNote(context: ContextServer, id: number): Promise<void> {
  await execute(context, 'DELETE FROM notes WHERE id = ?', [id]);
}

/**
 * How many notes were created since `sinceMs` (epoch milliseconds).
 */
export async function countNotesSince(context: ContextServer, sinceMs: number): Promise<number> {
  const row = await getRow<{ count: number }>(
    context,
    'SELECT COUNT(*) AS count FROM notes WHERE created_at >= ?',
    [sinceMs],
  );
  return Number(row?.count ?? 0);
}

/**
 * How many notes use each color - an aggregate computed by the database itself
 * (GROUP BY).
 */
export function countNotesPerColor(
  context: ContextServer,
): Promise<{ color: string; count: number }[]> {
  return getRows<{ color: string; count: number }>(
    context,
    'SELECT color, COUNT(*) AS count FROM notes GROUP BY color',
  );
}
