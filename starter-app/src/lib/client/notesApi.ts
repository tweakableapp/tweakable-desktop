//==============================================================================
// notesApi.ts - the front-end's calls to the app's own backend for notes
// (/api/notes).
//
// Plain fetch() over HTTP - the app is a real web app talking to its own Node
// backend. Every call sends the app's current language (?lang=) so server-side
// messages come back localized, and throws an Error carrying the server's
// message when a call fails.
//==============================================================================

import type { Note, NoteImportResult, NoteInput, NoteStats } from '$lib/common/notes';

async function call<T>(lang: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/notes${path}?lang=${lang}`, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message || `HTTP ${res.status}`);
  }
  return res.json();
}

export const notesApi = {
  create: (lang: string, input: NoteInput) =>
    call<Note>(lang, '', { method: 'POST', body: JSON.stringify(input) }),
  update: (lang: string, id: number, patch: NoteInput) =>
    call<Note>(lang, `/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (lang: string, id: number) => call<{ ok: true }>(lang, `/${id}`, { method: 'DELETE' }),
  /**
   * Save the left list's order: every note id, top first.
   */
  reorder: (lang: string, ids: number[]) =>
    call<{ ok: true }>(lang, '/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  stats: (lang: string) => call<NoteStats>(lang, '/stats'),
  /**
   * Turn files opened WITH this app (absolute paths) into notes; the backend
   * reads them.
   */
  importFiles: (lang: string, paths: string[]) =>
    call<NoteImportResult>(lang, '/import', { method: 'POST', body: JSON.stringify({ paths }) }),
};
