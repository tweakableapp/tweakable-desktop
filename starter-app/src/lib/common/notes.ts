//==============================================================================
// notes.ts - the shapes + constants shared by the notes backend
// (lib/server/notes) and the front-end (the home page + its components). Lives
// in lib/common so both sides import the SAME definitions: add a color here and
// the backend accepts it and the color picker shows it.
//==============================================================================

/**
 * One note, as stored in the app's database and returned by /api/notes - which
 * lists them in the left list's order (the user's own, set by drag and drop;
 * kept in the database's `list_order`).
 */
export interface Note {
  id: number;
  title: string;
  body: string;
  color: NoteColor;
  /**
   * The card's position + size on the board (the bottom pane), in board pixels.
   */
  board_x: number;
  board_y: number;
  board_w: number;
  /**
   * null = the card's height fits its text (until the user resizes it).
   */
  board_h: number | null;
  /**
   * Epoch milliseconds.
   */
  created_at: number;
  updated_at: number;
}

/**
 * The fields a note can be created or updated with (all optional on update).
 */
export interface NoteInput {
  title?: string;
  body?: string;
  color?: string;
  board_x?: number;
  board_y?: number;
  board_w?: number;
  /**
   * null resets the card to "fits its text".
   */
  board_h?: number | null;
  /**
   * On create only: the id of the note to place the new one right under (else
   * it goes on top).
   */
  after?: number;
}

/**
 * The overview numbers (the top pane's Notes overview tab), computed by the
 * database.
 */
export interface NoteStats {
  total: number;
  /**
   * Notes created in the last 7 days (today included).
   */
  lastWeek: number;
  /**
   * How many notes use each color, in NOTE_COLORS order; colors with no note
   * are left out.
   */
  perColor: { color: NoteColor; count: number }[];
}

/**
 * A file opened WITH this app that did not become a note: its name (never its
 * path) and why.
 */
export interface SkippedFile {
  name: string;
  /**
   * `type` = not a `.txt` / `.md` file, `size` = too large, `unreadable` =
   * could not be read.
   */
  reason: 'type' | 'size' | 'unreadable';
}

/**
 * What /api/notes/import returns: the new notes (in list order, top first) and
 * the skipped files.
 */
export interface NoteImportResult {
  notes: Note[];
  skipped: SkippedFile[];
}

/**
 * The note colors: an id (what the database stores), a light + a dark card
 * background, and the color's name in every language (en, fr, de, es, ja) for
 * screen readers and tooltips.
 */
export const NOTE_COLORS = [
  {
    id: 'yellow',
    light: '#fff4b8',
    dark: '#5c5220',
    en: 'Yellow',
    fr: 'Jaune',
    de: 'Gelb',
    es: 'Amarillo',
    ja: '黄色',
  },
  {
    id: 'green',
    light: '#d6f5d6',
    dark: '#24482c',
    en: 'Green',
    fr: 'Vert',
    de: 'Grün',
    es: 'Verde',
    ja: '緑',
  },
  {
    id: 'blue',
    light: '#d6e8ff',
    dark: '#22395c',
    en: 'Blue',
    fr: 'Bleu',
    de: 'Blau',
    es: 'Azul',
    ja: '青',
  },
  {
    id: 'pink',
    light: '#ffdbe8',
    dark: '#5c2639',
    en: 'Pink',
    fr: 'Rose',
    de: 'Rosa',
    es: 'Rosa',
    ja: 'ピンク',
  },
  {
    id: 'purple',
    light: '#e8dcff',
    dark: '#3e2c5c',
    en: 'Purple',
    fr: 'Violet',
    de: 'Lila',
    es: 'Morado',
    ja: '紫',
  },
] as const;

export type NoteColor = (typeof NOTE_COLORS)[number]['id'];

export const DEFAULT_NOTE_COLOR: NoteColor = 'yellow';

/**
 * True if `value` is one of the NOTE_COLORS ids.
 */
export function isNoteColor(value: unknown): value is NoteColor {
  return NOTE_COLORS.some((c) => c.id === value);
}

/**
 * Inline CSS variables for a note's color: `--note-bg` (light) +
 * `--note-bg-dark`. Components pick one with `background: var(--note-bg)` and
 * swap to the dark one under `@media (prefers-color-scheme: dark)`.
 */
export function noteColorVars(id: string): string {
  const c = NOTE_COLORS.find((x) => x.id === id) ?? NOTE_COLORS[0];
  return `--note-bg: ${c.light}; --note-bg-dark: ${c.dark};`;
}

/**
 * Card sizes on the board, in board pixels (shared by the board + the backend):
 * a new card's width, the height new cards are laid out for, the gap between
 * them, and the limits of a resize.
 */
export const NOTE_CARD = {
  width: 190,
  height: 120,
  gap: 24,
  minWidth: 120,
  minHeight: 60,
  maxSize: 900,
};
