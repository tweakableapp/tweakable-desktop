//==============================================================================
// noteFiles.ts - read the files the user opened WITH this app ("Open with" in
// the file manager) so they can become notes (notesService.importNoteFiles).
//
// The paths come from the page, which got them from
// window.tweakable.onOpenFiles (the core hands the app the files the OS gave
// it). Only plain-text files become notes: `.txt` and `.md`, up to
// NOTE_FILE_MAX_BYTES each. Anything else is reported back as skipped, with the
// reason, so the page can tell the user. To open more kinds of files, add their
// extension to NOTE_FILE_EXTENSIONS (and declare it in tweakable.json
// `fileExtensions` to have the file manager suggest this app for it).
//==============================================================================

import { readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute } from 'node:path';
import type { SkippedFile } from '../../common/notes';

/**
 * The extensions that become notes (lowercase, with the dot).
 */
export const NOTE_FILE_EXTENSIONS = ['.txt', '.md'];

/**
 * A larger file is skipped (a note body keeps at most 20,000 characters
 * anyway).
 */
export const NOTE_FILE_MAX_BYTES = 1024 * 1024;

/**
 * At most this many files are read per import.
 */
export const NOTE_FILES_MAX = 50;

export interface NoteFile {
  title: string;
  body: string;
}

/**
 * Read `paths` (absolute file paths): the text of each `.txt` / `.md` file as a
 * note, the rest skipped.
 */
export function readNoteFiles(paths: unknown): { files: NoteFile[]; skipped: SkippedFile[] } {
  const list = Array.isArray(paths) ? paths : [];
  const files: NoteFile[] = [];
  const skipped: SkippedFile[] = [];
  for (const p of list.slice(0, NOTE_FILES_MAX)) {
    if (typeof p !== 'string' || !isAbsolute(p)) continue;
    const name = basename(p);
    const ext = extname(name).toLowerCase();
    if (!NOTE_FILE_EXTENSIONS.includes(ext)) {
      skipped.push({ name, reason: 'type' });
      continue;
    }
    try {
      const st = statSync(p);
      if (!st.isFile()) {
        skipped.push({ name, reason: 'unreadable' });
        continue;
      }
      if (st.size > NOTE_FILE_MAX_BYTES) {
        skipped.push({ name, reason: 'size' });
        continue;
      }
      const body = readFileSync(p, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
      // The title is the file name without its extension (the whole name if
      // nothing is left).
      files.push({ title: name.slice(0, name.length - ext.length).trim() || name, body });
    } catch {
      skipped.push({ name, reason: 'unreadable' });
    }
  }
  return { files, skipped };
}
