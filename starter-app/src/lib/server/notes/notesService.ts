//==============================================================================
// notesService.ts - business logic for the sample `notes` entity.
//
// The Service layer: validation + orchestration, NO raw SQL (that's the
// repository). Writes go through runInTransaction() - the pattern to use
// whenever a change should be all-or-nothing (e.g. seedSampleNotesOnce below
// inserts several notes AND a settings flag as one unit).
//==============================================================================

import { runInTransaction } from '../dbUtils';
import {
  countNotes,
  countNotesPerColor,
  countNotesSince,
  deleteNote,
  getListOrder,
  getNote,
  getTopListOrder,
  insertNote,
  listNoteIds,
  listNotes,
  setListOrder,
  shiftListOrderAfter,
  updateNote as updateNoteRow,
  type NewNote,
  type NoteFields,
} from './notesRepository';
import { getSetting, upsertSetting } from '../settings/settingsRepository';
import { readNoteFiles } from './noteFiles';
import {
  DEFAULT_NOTE_COLOR,
  isNoteColor,
  NOTE_CARD,
  NOTE_COLORS,
  type Note,
  type NoteImportResult,
  type NoteStats,
} from '../../common/notes';
import type { ContextServer } from '../context';

const TITLE_MAX = 200;
const BODY_MAX = 20_000;
const WEEK_DAYS = 7;

export function getNotes(context: ContextServer): Promise<Note[]> {
  return listNotes(context);
}

function parseId(context: ContextServer, id: unknown): number {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(
      context.t(
        'Invalid id.',
        'Identifiant invalide.',
        'Ungültige ID.',
        'ID no válido.',
        '無効なIDです。',
      ),
    );
  }
  return n;
}

function cleanTitle(context: ContextServer, value: unknown): string {
  const title = String(value ?? '').trim();
  if (!title) {
    // Server-side messages localize through the context too (context.t).
    throw new Error(
      context.t(
        'A title is required.',
        'Un titre est requis.',
        'Ein Titel ist erforderlich.',
        'El título es obligatorio.',
        'タイトルは必須です。',
      ),
    );
  }
  return title.slice(0, TITLE_MAX);
}

function cleanColor(context: ContextServer, value: unknown) {
  if (!isNoteColor(value)) {
    throw new Error(
      context.t(
        'Unknown color.',
        'Couleur inconnue.',
        'Unbekannte Farbe.',
        'Color desconocido.',
        '不明な色です。',
      ),
    );
  }
  return value;
}

/**
 * A board coordinate: a finite number, rounded, never negative (the board
 * starts at 0,0).
 */
function cleanPosition(context: ContextServer, value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(
      context.t(
        'Invalid position.',
        'Position invalide.',
        'Ungültige Position.',
        'Posición no válida.',
        '無効な位置です。',
      ),
    );
  }
  return Math.max(0, Math.round(n));
}

/**
 * A card size (width or height): a finite number, rounded, kept between `min`
 * and NOTE_CARD.maxSize.
 */
function cleanSize(context: ContextServer, value: unknown, min: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(
      context.t(
        'Invalid size.',
        'Taille invalide.',
        'Ungültige Größe.',
        'Tamaño no válido.',
        '無効なサイズです。',
      ),
    );
  }
  return Math.min(NOTE_CARD.maxSize, Math.max(min, Math.round(n)));
}

/**
 * Where a new card lands on the board: the next free slot of a 4-column grid.
 */
function nextBoardSlot(index: number) {
  const { width, height, gap } = NOTE_CARD;
  return {
    board_x: gap + (index % 4) * (width + gap),
    board_y: gap + Math.floor(index / 4) * (height + gap),
    board_w: width,
  };
}

/**
 * The list_order that puts a new note at the top of the list.
 */
async function topOfList(context: ContextServer): Promise<number> {
  return ((await getTopListOrder(context)) ?? 1) - 1;
}

/**
 * Create a note. It goes at the top of the list - or, with `after` (a note id,
 * e.g. when duplicating), right under that note.
 */
export async function addNote(context: ContextServer, input: any): Promise<Note> {
  const title = cleanTitle(context, input?.title);
  const body = String(input?.body ?? '').slice(0, BODY_MAX);
  const color = input?.color === undefined ? DEFAULT_NOTE_COLOR : cleanColor(context, input.color);
  const afterId = input?.after === undefined ? null : parseId(context, input.after);
  return runInTransaction(context, async (ctx) => {
    let listOrder = await topOfList(ctx);
    if (afterId !== null) {
      const afterOrder = await getListOrder(ctx, afterId);
      if (afterOrder === null) {
        throw new Error(
          context.t(
            'Note not found.',
            'Note introuvable.',
            'Notiz nicht gefunden.',
            'Nota no encontrada.',
            'メモが見つかりません。',
          ),
        );
      }
      await shiftListOrderAfter(ctx, afterOrder);
      listOrder = afterOrder + 1;
    }
    return insertNote(ctx, {
      title,
      body,
      color,
      ...nextBoardSlot(await countNotes(ctx)),
      list_order: listOrder,
    });
  });
}

/**
 * Turn the files the user opened WITH this app into notes (readNoteFiles:
 * `.txt` / `.md` only). All of them are added in one transaction, the first
 * file at the top of the list. Returns the new notes (in list order) and the
 * files that were skipped, with the reason.
 */
export async function importNoteFiles(
  context: ContextServer,
  paths: unknown,
): Promise<NoteImportResult> {
  const { files, skipped } = readNoteFiles(paths);
  if (files.length === 0) return { notes: [], skipped };
  const notes = await runInTransaction(context, async (ctx) => {
    const first = await countNotes(ctx);
    // Each new note goes on top, so insert the LAST file first: the first file
    // ends up on top.
    const added: Note[] = [];
    for (const [i, f] of [...files.entries()].reverse()) {
      added.push(
        await insertNote(ctx, {
          title: f.title.slice(0, TITLE_MAX),
          body: f.body.slice(0, BODY_MAX),
          color: DEFAULT_NOTE_COLOR,
          ...nextBoardSlot(first + i),
          list_order: await topOfList(ctx),
        }),
      );
    }
    return added.reverse();
  });
  return { notes, skipped };
}

/**
 * Put the notes of the left list in this order (`ids`, top first - what a drag
 * and drop gives).
 * Notes missing from `ids` keep their order, after the listed ones. Their
 * updated_at is NOT touched: reordering is not editing.
 */
export async function reorderNotes(context: ContextServer, ids: unknown): Promise<void> {
  if (!Array.isArray(ids)) {
    throw new Error(
      context.t(
        'Invalid order.',
        'Ordre invalide.',
        'Ungültige Reihenfolge.',
        'Orden no válido.',
        '無効な順序です。',
      ),
    );
  }
  const order = ids.map((id) => parseId(context, id));
  if (new Set(order).size !== order.length) {
    throw new Error(
      context.t(
        'Invalid order.',
        'Ordre invalide.',
        'Ungültige Reihenfolge.',
        'Orden no válido.',
        '無効な順序です。',
      ),
    );
  }
  await runInTransaction(context, async (ctx) => {
    const current = await listNoteIds(ctx);
    if (order.some((id) => !current.includes(id))) {
      throw new Error(
        context.t(
          'Note not found.',
          'Note introuvable.',
          'Notiz nicht gefunden.',
          'Nota no encontrada.',
          'メモが見つかりません。',
        ),
      );
    }
    const rest = current.filter((id) => !order.includes(id));
    for (const [i, id] of [...order, ...rest].entries()) await setListOrder(ctx, id, i);
  });
}

/**
 * Change some fields of a note (only the ones present in `patch`) and return
 * the updated note.
 */
export async function updateNote(context: ContextServer, id: unknown, patch: any): Promise<Note> {
  const noteId = parseId(context, id);
  const fields: NoteFields = {};
  if (patch?.title !== undefined) fields.title = cleanTitle(context, patch.title);
  if (patch?.body !== undefined) fields.body = String(patch.body).slice(0, BODY_MAX);
  if (patch?.color !== undefined) fields.color = cleanColor(context, patch.color);
  if (patch?.board_x !== undefined) fields.board_x = cleanPosition(context, patch.board_x);
  if (patch?.board_y !== undefined) fields.board_y = cleanPosition(context, patch.board_y);
  if (patch?.board_w !== undefined) {
    fields.board_w = cleanSize(context, patch.board_w, NOTE_CARD.minWidth);
  }
  if (patch?.board_h !== undefined) {
    // null puts the card back to "its height fits its text".
    fields.board_h =
      patch.board_h === null ? null : cleanSize(context, patch.board_h, NOTE_CARD.minHeight);
  }

  return runInTransaction(context, async (ctx) => {
    if (!(await getNote(ctx, noteId))) {
      throw new Error(
        context.t(
          'Note not found.',
          'Note introuvable.',
          'Notiz nicht gefunden.',
          'Nota no encontrada.',
          'メモが見つかりません。',
        ),
      );
    }
    await updateNoteRow(ctx, noteId, fields);
    return (await getNote(ctx, noteId)) as Note;
  });
}

export async function removeNote(context: ContextServer, id: unknown): Promise<void> {
  const noteId = parseId(context, id);
  await runInTransaction(context, (ctx) => deleteNote(ctx, noteId));
}

/**
 * The overview numbers: total notes, notes created in the last 7 days, and
 * notes per color.
 */
export async function getStats(context: ContextServer, now = new Date()): Promise<NoteStats> {
  // Midnight (local time) six days ago, so "the last 7 days" includes today.
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (WEEK_DAYS - 1));
  const counts = new Map(
    (await countNotesPerColor(context)).map((r) => [r.color, Number(r.count)]),
  );
  return {
    total: await countNotes(context),
    lastWeek: await countNotesSince(context, weekStart.getTime()),
    perColor: NOTE_COLORS.filter((c) => counts.has(c.id)).map((c) => ({
      color: c.id,
      count: counts.get(c.id) ?? 0,
    })),
  };
}

const SAMPLES_SEEDED_KEY = 'sampleNotesSeeded';

/**
 * Give a brand-new app a few sample notes so the board isn't empty on first
 * launch. Runs on every page load but only acts ONCE: a settings flag records
 * that it ran, so notes the user deletes never come back. The samples are
 * written in the app's language at that moment.
 */
export async function seedSampleNotesOnce(context: ContextServer): Promise<void> {
  if (await getSetting(context, SAMPLES_SEEDED_KEY)) return;
  const samples = [
    {
      title: context.t(
        'Welcome!',
        'Bienvenue !',
        'Willkommen!',
        '¡Te damos la bienvenida!',
        'ようこそ！',
      ),
      body: context.t(
        'This app is yours. Ask the Assistant to change anything you see, or to turn it into something else entirely.',
        "Cette application vous appartient. Demandez à l'Assistant de modifier tout ce que vous voyez, ou d'en faire tout autre chose.",
        'Diese App gehört dir. Bitte den Assistenten, alles zu ändern, was du siehst, oder sie in etwas völlig anderes zu verwandeln.',
        'Esta app es tuya. Pídele al asistente que cambie cualquier cosa que veas, o que la convierta en algo totalmente distinto.',
        'このアプリはあなたのものです。目に見えるものを何でも変えるよう、またはまったく別のものに作り変えるよう、アシスタントに頼んでください。',
      ),
      color: 'yellow',
    },
    {
      title: context.t(
        'Drag me around',
        'Déplacez-moi',
        'Zieh mich herum',
        'Arrástrame',
        'ドラッグして動かしてください',
      ),
      body: context.t(
        'Notes live on the board. Their positions are saved in the app database.',
        "Les notes vivent sur le tableau. Leur position est enregistrée dans la base de données de l'application.",
        'Notizen hängen an der Pinnwand. Ihre Positionen werden in der Datenbank der App gespeichert.',
        'Las notas están en el tablero. Sus posiciones se guardan en la base de datos de la app.',
        'メモはボード上に置かれます。位置はアプリのデータベースに保存されます。',
      ),
      color: 'blue',
    },
    {
      title: context.t(
        'Double-click a note to edit it',
        'Double-cliquez sur une note pour la modifier',
        'Doppelklicke auf eine Notiz, um sie zu bearbeiten',
        'Haz doble clic en una nota para editarla',
        'メモをダブルクリックして編集',
      ),
      body: context.t(
        'Or click the pencil that shows on it. Its title, text and color open in a small window. Changes save on their own.',
        "Ou cliquez sur le crayon qui apparaît dessus. Son titre, son texte et sa couleur s'ouvrent dans une petite fenêtre. Les modifications s'enregistrent toutes seules.",
        'Oder klicke auf den Stift, der darauf erscheint. Titel, Text und Farbe öffnen sich in einem kleinen Fenster. Änderungen werden automatisch gespeichert.',
        'O haz clic en el lápiz que aparece encima. Su título, texto y color se abren en una ventana pequeña. Los cambios se guardan solos.',
        'または、表示される鉛筆アイコンをクリックします。タイトル、テキスト、色が小さなウィンドウで開きます。変更は自動的に保存されます。',
      ),
      color: 'green',
    },
    {
      title: context.t(
        'Zoom in and out',
        'Zoomez',
        'Hinein- und herauszoomen',
        'Acercar y alejar',
        '拡大と縮小',
      ),
      body: context.t(
        'The whole app is zoomable (Ctrl/Cmd + mouse wheel, or the zoom buttons at the top), and this board zooms on its own too. A handy default for many apps.',
        "Toute l'application est zoomable (Ctrl/Cmd + molette, ou les boutons de zoom en haut), et ce tableau a aussi son propre zoom. Un choix par défaut pratique pour bien des applications.",
        'Die ganze App ist zoombar (Ctrl/Cmd + Mausrad oder die Zoom-Schaltflächen oben), und diese Pinnwand hat zusätzlich ihren eigenen Zoom. Ein praktischer Standard für viele Apps.',
        'Toda la app admite zoom (Ctrl/Cmd + rueda del ratón, o los botones de zoom de arriba), y este tablero también hace zoom por su cuenta. Un punto de partida práctico para muchas apps.',
        'アプリ全体をズームできます（Ctrl/Cmd + マウスホイール、または上部のズームボタン）。このボードも単独でズームできます。多くのアプリで便利な初期設定です。',
      ),
      color: 'purple',
    },
  ];
  await runInTransaction(context, async (ctx) => {
    // Re-check inside the transaction so two concurrent first loads can't both
    // seed.
    if (await getSetting(ctx, SAMPLES_SEEDED_KEY)) return;
    // The welcome note takes the first board slot, but is inserted LAST so it
    // also tops the list (each new note goes on top) and is the most recent
    // one.
    const first = await countNotes(ctx);
    const placed = samples.map((s, i) => ({ ...s, ...nextBoardSlot(first + i) }));
    for (const sample of placed.reverse()) {
      await insertNote(ctx, { ...sample, list_order: await topOfList(ctx) } as NewNote);
    }
    await upsertSetting(ctx, SAMPLES_SEEDED_KEY, '1');
  });
}
