-- A note: a title, an optional body, a color (one of NOTE_COLORS in lib/common/notes.ts) and its
-- card on the board: position + size (board_h NULL = the height fits the text until the user
-- resizes it). list_order = its place in the list (ascending). Times are epoch ms.
CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL,
  board_x INTEGER NOT NULL DEFAULT 0,
  board_y INTEGER NOT NULL DEFAULT 0,
  board_w INTEGER NOT NULL,
  board_h INTEGER,
  list_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Small app state as key -> text value: the UI layout (JSON), the language, the welcome and
-- sample-notes flags. Kept here rather than in localStorage, which is keyed by origin and the
-- app gets a fresh loopback port at each launch.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
