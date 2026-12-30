//==============================================================================
// settingsService.ts - business logic for persisted app settings.
//
// The UI layout (pane sizes, the board zoom, the Settings section list's width)
// is stored under one key as JSON through the generic settings store.
// Validation lives here (the repository only does SQL); every write goes
// through runInTransaction.
//==============================================================================

import { runInTransaction } from '../dbUtils';
import { getSetting, upsertSetting } from './settingsRepository';
import type { ContextServer } from '../context';
import { LANGS, type Lang, normalizeLang } from '../../common/i18n';

export interface Layout {
  leftW?: number;
  topH?: number;
  boardZoom?: number;
  /**
   * Width of the Settings modal's section list, saved on its own.
   */
  settingsNavW?: number;
}

const LAYOUT_KEY = 'layout';
const LAYOUT_FIELDS: (keyof Layout)[] = ['leftW', 'topH', 'boardZoom', 'settingsNavW'];
const LANG_KEY = 'lang';
const WELCOME_SEEN_KEY = 'welcomeSeen';

/**
 * Keep only the known numeric fields, so a malformed body can't store junk.
 * Null if nothing usable.
 */
function sanitizeLayout(value: unknown): Layout | null {
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const out: Layout = {};
  for (const key of LAYOUT_FIELDS) {
    const n = source[key];
    if (typeof n === 'number' && Number.isFinite(n)) out[key] = n;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The saved layout, or null if none / invalid.
 */
export async function getLayout(context: ContextServer): Promise<Layout | null> {
  const raw = await getSetting(context, LAYOUT_KEY);
  if (!raw) return null;
  try {
    return sanitizeLayout(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Persist the layout (validated, stored as JSON). The given fields are MERGED
 * into the saved ones, so the page (pane sizes + zoom) and the Settings modal
 * (its section list's width) each save their own part.
 */
export async function saveLayout(context: ContextServer, layout: unknown): Promise<void> {
  const clean = sanitizeLayout(layout);
  if (!clean) {
    throw new Error(
      context.t(
        'Invalid layout.',
        'Disposition invalide.',
        'Ungültiges Layout.',
        'Disposición no válida.',
        '無効なレイアウトです。',
      ),
    );
  }
  await runInTransaction(context, async (ctx) =>
    upsertSetting(ctx, LAYOUT_KEY, JSON.stringify({ ...(await getLayout(ctx)), ...clean })),
  );
}

/**
 * The language the app starts in while none is saved: the one the Core passes
 * (its assistant's language, TWEAKABLE_DEFAULT_LANG), else English - also when
 * the app runs without a Core.
 */
export function defaultLang(): Lang {
  return normalizeLang(process.env.TWEAKABLE_DEFAULT_LANG);
}

/**
 * The app's interface language: the one saved in Settings > General (while the
 * app still has it: a language may have been removed), else defaultLang().
 * Read on the server so the first render is already in the right language.
 */
export async function getLang(context: ContextServer): Promise<Lang> {
  const saved = await getSetting(context, LANG_KEY);
  return saved !== null && LANGS.includes(saved) ? saved : defaultLang();
}

/**
 * Persist the interface language (coerced to a supported value).
 */
export async function saveLang(context: ContextServer, lang: unknown): Promise<Lang> {
  const clean = normalizeLang(lang);
  await runInTransaction(context, (ctx) => upsertSetting(ctx, LANG_KEY, clean));
  return clean;
}

/**
 * True once the user has dismissed the first-launch welcome dialog (read on the
 * server, so the dialog never flashes for a returning user).
 */
export async function getWelcomeSeen(context: ContextServer): Promise<boolean> {
  return (await getSetting(context, WELCOME_SEEN_KEY)) === '1';
}

/**
 * Remember that the welcome dialog was dismissed, so it is not shown again.
 */
export async function markWelcomeSeen(context: ContextServer): Promise<void> {
  await runInTransaction(context, (ctx) => upsertSetting(ctx, WELCOME_SEEN_KEY, '1'));
}
