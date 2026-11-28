//==============================================================================
// /api/settings/welcome - remember that the first-launch welcome dialog was
// dismissed.
//
// The page reads the flag in its SSR load (+page.server.ts); the dialog PUTs
// here when the user closes it, so it is shown only once.
//==============================================================================

import { json } from '@sveltejs/kit';
import { ContextServer } from '$lib/server/context';
import { markWelcomeSeen } from '$lib/server/settings/settingsService';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async () => {
  await markWelcomeSeen(ContextServer.createBasic());
  return json({ ok: true });
};
