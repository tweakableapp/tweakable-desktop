//==============================================================================
// /api/notes/import - turn the files the user opened WITH this app into notes
// (POST { paths: [...] }, absolute paths from window.tweakable.onOpenFiles).
// Returns { notes, skipped }: the new notes (top first) and the files that did
// not become one (`.txt` / `.md` only - see lib/server/notes/noteFiles.ts).
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { importNoteFiles } from '$lib/server/notes/notesService';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ url, request }) => {
  // This route reads files, so only the app's own page may call it: a JSON body
  // makes a browser ask first (a CORS preflight, which this server never
  // allows) before another site's page could send it.
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw error(415, 'Expected JSON');
  }
  const context = ContextServer.createBasic(url.searchParams.get('lang') ?? 'en');
  const body = await request.json().catch(() => ({}));
  try {
    return json(await importNoteFiles(context, body?.paths), { status: 201 });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
