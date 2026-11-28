//==============================================================================
// /api/notes - list + create notes.
//
// The front-end (src/routes/+page.svelte) calls these over ordinary HTTP
// (fetch) - the app is a real web app talking to its own backend. Each request
// builds a fresh ContextServer (the "pass context first" pattern); the language
// is read from the ?lang query the client sends (its current app language), so
// server-side validation messages localize too.
//==============================================================================

import { error, json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { addNote, getNotes } from '$lib/server/notes/notesService';
import type { RequestHandler } from './$types';

function contextFrom(url: URL) {
  return ContextServer.createBasic(url.searchParams.get('lang') ?? 'en');
}

export const GET: RequestHandler = async ({ url }) => {
  return json(await getNotes(contextFrom(url)));
};

export const POST: RequestHandler = async ({ url, request }) => {
  const context = contextFrom(url);
  const body = await request.json().catch(() => ({}));
  try {
    const note = await addNote(context, body);
    return json(note, { status: 201 });
  } catch (err) {
    throw error(400, err instanceof Error ? err.message : 'Bad request');
  }
};
