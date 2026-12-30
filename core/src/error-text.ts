// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// error-text.ts - turn an arbitrary thrown value (provider/API error, wrapped
// object, string) into a readable one-line message for the assistant panel. The
// naive `e instanceof Error ? e.message :
// String(e)` fails two real cases seen in the wild: (1) the AI SDK / provider
// hands us a PLAIN object (not an Error), so `String(e)` is the useless
// "[object Object]"; (2) something wrapped a provider error OBJECT via `new
// Error(obj)`, so it IS an Error but its `.message` is literally "[object
// Object]". With OpenAI out of quota, for example, the panel would show
// "[object Object]" instead of the real "You exceeded your current quota" text.
// This digs for a genuine message and NEVER returns "[object Object]".
// Electron-free + pure so it unit-tests under node --test.
//==============================================================================

import type { Translate } from './i18n';

const USELESS = '[object Object]';

/**
 * Common provider-error shapes nest the useful text: OpenAI/OpenAI-compatible
 * return `{ error: { message, type, code } }`; the AI SDK's APICallError
 * carries `responseBody` (the raw JSON string) + `data` (parsed) + `cause`.
 * Walk a few levels, preferring the first real `.message`. An error with no
 * text at all gets a fallback sentence: in `context`'s language when the
 * caller shows it to the user, else English (a log line).
 */
export function errorText(error: unknown, context?: Translate): string {
  const found = dig(error, 0);
  if (found) return found;
  return context
    ? context.t(
        'The request failed (no error details were returned).',
        "La requête a échoué (aucun détail sur l'erreur n'a été renvoyé).",
        'Die Anfrage ist fehlgeschlagen (es wurden keine Fehlerdetails zurückgegeben).',
        'La solicitud falló (no se devolvieron detalles del error).',
        'リクエストに失敗しました（エラーの詳細は返されませんでした）。',
      )
    : 'The request failed (no error details were returned).';
}

function dig(value: unknown, depth: number): string {
  if (value == null) return '';
  if (typeof value === 'string') return clean(value);
  if (typeof value !== 'object') return clean(String(value));

  const o = value as Record<string, unknown>;

  // A real message directly on this object (skip the useless placeholder).
  if (typeof o.message === 'string') {
    const m = clean(o.message);
    if (m) return m;
  }

  if (depth < 5) {
    // Nested error containers, in rough priority order.
    for (const nested of [o.error, o.data, o.cause, o.body]) {
      const r = dig(nested, depth + 1);
      if (r) return r;
    }
    // An APICallError-style raw response body: try to parse it, else use it
    // verbatim.
    if (typeof o.responseBody === 'string' && o.responseBody.trim()) {
      const rb = o.responseBody.trim();
      try {
        const parsed = dig(JSON.parse(rb), depth + 1);
        if (parsed) return parsed;
      } catch {
        /* not JSON - fall through to the raw body */
      }
      return rb;
    }
  }

  // Last resort for an object: compact JSON (still more useful than "[object
  // Object]").
  try {
    const json = JSON.stringify(value);
    if (json && json !== '{}' && json !== 'null') return json;
  } catch {
    /* circular reference - give up on this branch */
  }
  return '';
}

/**
 * Trim, and treat the "[object Object]" placeholder as "no message" so callers
 * keep digging.
 */
function clean(s: string): string {
  const t = s.trim();
  return t === USELESS ? '' : t;
}
