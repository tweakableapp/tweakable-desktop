//==============================================================================
// +page.server.ts - server-side load for the home page.
//
// Reads everything the first render needs from the app's own database on the
// SERVER - the notes, the overview numbers, the saved UI layout and whether the
// welcome dialog was already seen - so the page arrives complete (no flash, no
// client round-trip). This is also why the layout persists across launches: the
// DB is stable, unlike localStorage (keyed by the loopback origin, which
// changes every launch).
//==============================================================================

import { ContextServer } from '$lib/server/context';
import { getNotes, getStats, seedSampleNotesOnce } from '$lib/server/notes/notesService';
import { getLang, getLayout, getWelcomeSeen } from '$lib/server/settings/settingsService';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
  // A brand-new app gets a few sample notes, written in its language (once -
  // see the service).
  const context = ContextServer.createBasic(await getLang(ContextServer.createBasic()));
  await seedSampleNotesOnce(context);
  return {
    notes: await getNotes(context),
    stats: await getStats(context),
    layout: await getLayout(context),
    welcomeSeen: await getWelcomeSeen(context),
  };
};
