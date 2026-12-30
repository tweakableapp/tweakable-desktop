// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// rate-limit-wait.ts - wait out a SHORT "slow down" (HTTP 429) from the AI
// service instead of failing the turn.
//
// Why: a free plan (Gemini's free key above all) has a per-MINUTE limit, and
// its 429 says how long to wait - but Google puts it in the error BODY ("Please
// retry in 44s" + a RetryInfo `retryDelay`), not in a Retry-After header. The
// AI SDK's own retry only reads headers, so alone it makes 3 quick tries (2 s,
// 4 s) and gives up with "Failed after 3 attempts" in the middle of a change.
// This model middleware catches a 429 around each model call (one agent step),
// reads the wait from the headers, the body or the message, shows it (onWait ->
// a "waiting Xs" note in the panel) and calls again. A wait that is too long
// (or a DAILY limit) ends the turn with a plain message instead. Stop cancels
// the wait at once.
//
// Electron-free + pure (time and sleep injectable) so it unit-tests under node
// --test.
//==============================================================================

import type { LanguageModelMiddleware } from 'ai';
import { errorText } from './error-text';
import { ContextServer } from './context-server';

/**
 * The longest wait we sit through in the panel (a per-minute limit asks for
 * under a minute).
 */
export const MAX_RATE_LIMIT_WAIT_MS = 120_000;
/**
 * How many waits in a row for ONE model call before giving up (the limit keeps
 * coming back).
 */
export const MAX_RATE_LIMIT_WAITS = 3;

export type RateLimitInfo = {
  /**
   * How long the service asks to wait, or null when it does not say.
   */
  delayMs: number | null;
  /**
   * A per-DAY quota (no point waiting a minute).
   */
  daily: boolean;
};

/**
 * The error the turn ends with when we do not wait (or stop waiting). A plain
 * Error on purpose: the AI SDK's own retry only re-tries an APICallError, so
 * this one goes straight to the panel.
 */
export class RateLimitStopError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'RateLimitStopError';
  }
}

/**
 * Whether this is the AI service saying "too many requests" (an
 * APICallError-shaped 429).
 */
export function isRateLimitError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { statusCode?: unknown }).statusCode === 429;
}

/**
 * "44s", "44.5s", "1m30s", "6ms", "2 minutes", "1h" -> milliseconds (null when
 * nothing parses).
 */
export function parseDurationMs(text: string): number | null {
  const re =
    /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|h|hours?|hrs?|m(?!s)|mins?|minutes?|s|secs?|seconds?)(?![a-z])/gi;
  let total = 0;
  let found = false;
  for (const m of text.matchAll(re)) {
    const n = parseFloat(m[1]);
    if (Number.isNaN(n)) continue;
    const unit = m[2].toLowerCase();
    found = true;
    if (unit.startsWith('ms') || unit.startsWith('milli')) total += n;
    else if (unit.startsWith('h')) total += n * 3_600_000;
    else if (unit.startsWith('m')) total += n * 60_000;
    else total += n * 1000;
  }
  return found ? Math.round(total) : null;
}

/**
 * Every value under a `retryDelay` key in a parsed body (Google's
 * google.rpc.RetryInfo detail).
 */
function findRetryDelay(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== 'object' || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = findRetryDelay(v, depth + 1);
      if (r) return r;
    }
    return null;
  }
  const o = value as Record<string, unknown>;
  if (typeof o.retryDelay === 'string') return o.retryDelay;
  for (const v of Object.values(o)) {
    const r = findRetryDelay(v, depth + 1);
    if (r) return r;
  }
  return null;
}

function headerDelayMs(headers: unknown, now: number): number | null {
  if (!headers || typeof headers !== 'object') return null;
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof v === 'string') h[k.toLowerCase()] = v;
  }
  const ms = parseFloat(h['retry-after-ms'] ?? '');
  if (!Number.isNaN(ms) && ms >= 0) return Math.round(ms);
  const ra = h['retry-after'];
  if (ra) {
    const s = parseFloat(ra);
    if (!Number.isNaN(s) && /^\s*\d/.test(ra)) return s >= 0 ? Math.round(s * 1000) : null;
    const date = Date.parse(ra);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  return null;
}

/**
 * Read how long a 429 asks to wait, and whether it is a daily quota. Looks, in
 * order, at the Retry-After headers, a `retryDelay` in the JSON body (Google),
 * then "retry in 44s" / "try again in 1m30s" in the body or the message
 * (Google, OpenAI).
 */
export function rateLimitInfo(err: unknown, now = Date.now()): RateLimitInfo {
  const o = (err && typeof err === 'object' ? err : {}) as Record<string, unknown>;
  const body = typeof o.responseBody === 'string' ? o.responseBody : '';
  const message = typeof o.message === 'string' ? o.message : '';
  const text = `${body}\n${message}`;

  // A per-day quota: Google names it (quotaId "...PerDay..."), others say "per
  // day" / "daily".
  const daily = /PerDay|per[ _-]day|daily (limit|quota)/i.test(text);

  let delayMs = headerDelayMs(o.responseHeaders, now);
  if (delayMs == null && body) {
    try {
      const rd = findRetryDelay(JSON.parse(body));
      if (rd) delayMs = parseDurationMs(rd);
    } catch {
      /* not JSON - the text search below still applies */
    }
  }
  if (delayMs == null) {
    const m = /(?:retry|try again)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)/i.exec(text);
    if (m) delayMs = parseDurationMs(m[1]);
  }
  return { delayMs, daily };
}

/**
 * "about 3 minutes" / "environ 3 minutes" for the too-long message.
 */
function humanWait(context: ContextServer, ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min >= 120) {
    const h = Math.round(min / 60);
    return context.t(
      `about ${h} hours`,
      `environ ${h} heures`,
      `etwa ${h} Stunden`,
      `unas ${h} horas`,
      `約${h}時間`,
    );
  }
  if (min >= 2)
    return context.t(
      `about ${min} minutes`,
      `environ ${min} minutes`,
      `etwa ${min} Minuten`,
      `unos ${min} minutos`,
      `約${min}分`,
    );
  const s = Math.max(1, Math.round(ms / 1000));
  return context.t(`${s} seconds`, `${s} secondes`, `${s} Sekunden`, `${s} segundos`, `${s}秒`);
}

export function rateLimitStopMessage(
  context: ContextServer,
  reason: 'daily' | 'too-long' | 'still-limited',
  err: unknown,
  delayMs = 0,
): string {
  const detail = errorText(err, context);
  const stronger = context.t(
    'or connect a stronger AI in **Settings** > **AI**',
    'ou connectez une IA plus puissante dans **Paramètres** > **IA**',
    'oder verbinde eine stärkere KI unter **Einstellungen** > **KI**',
    'o conecta una IA más potente en **Ajustes** > **IA**',
    'または**設定** > **AI**でより高性能なAIを接続してください',
  );
  if (reason === 'daily') {
    return context.t(
      `The AI service's daily limit for your plan is reached. Try again tomorrow, ${stronger}. (${detail})`,
      `La limite quotidienne de votre forfait auprès du service d'IA est atteinte. Réessayez demain, ${stronger}. (${detail})`,
      `Das Tageslimit deines Abos beim KI-Dienst ist erreicht. Versuche es morgen erneut ${stronger}. (${detail})`,
      `Se alcanzó el límite diario de tu plan en el servicio de IA. Vuelve a intentarlo mañana, ${stronger}. (${detail})`,
      `ご利用のプランでのAIサービスの1日の上限に達しました。明日もう一度お試しください（${stronger}）。（${detail}）`,
    );
  }
  if (reason === 'too-long') {
    const wait = humanWait(context, delayMs);
    return context.t(
      `The AI service's usage limit is reached and it asks to wait ${wait}. Try again then, ${stronger}. (${detail})`,
      `La limite d'utilisation du service d'IA est atteinte et il demande d'attendre ${wait}. Réessayez à ce moment-là, ${stronger}. (${detail})`,
      `Das Nutzungslimit des KI-Dienstes ist erreicht, und er bittet, ${wait} zu warten. Versuche es dann erneut ${stronger}. (${detail})`,
      `Se alcanzó el límite de uso del servicio de IA y pide esperar ${wait}. Vuelve a intentarlo entonces, ${stronger}. (${detail})`,
      `AIサービスの利用上限に達し、${wait}待つよう求められています。その後にもう一度お試しください（${stronger}）。（${detail}）`,
    );
  }
  return context.t(
    `The AI service's usage limit is still reached after waiting several times. Try again in a few minutes (a smaller request uses less), ${stronger}. (${detail})`,
    `La limite d'utilisation du service d'IA est toujours atteinte après plusieurs attentes. Réessayez dans quelques minutes (une demande plus petite en utilise moins), ${stronger}. (${detail})`,
    `Das Nutzungslimit des KI-Dienstes ist auch nach mehrmaligem Warten noch erreicht. Versuche es in ein paar Minuten erneut (eine kleinere Anfrage verbraucht weniger) ${stronger}. (${detail})`,
    `El límite de uso del servicio de IA sigue alcanzado tras esperar varias veces. Vuelve a intentarlo en unos minutos (una solicitud más pequeña usa menos), ${stronger}. (${detail})`,
    `何度か待った後も、AIサービスの利用上限に達したままです。数分後にもう一度お試しください（${stronger}）。小さなリクエストほど使用量が少なくなります。（${detail}）`,
  );
}

/**
 * An abortable sleep that rejects with an AbortError (what the AI SDK treats as
 * a Stop).
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortErr = () => new DOMException('The wait was stopped.', 'AbortError');
    if (signal?.aborted) return reject(abortErr());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortErr());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type RateLimitWaitOptions = {
  signal?: AbortSignal;
  /**
   * The language of the stop messages (English when absent).
   */
  context?: ContextServer;
  /**
   * Called with the seconds we are about to wait, then with 0 when the wait
   * ends (or is stopped).
   */
  onWait?: (seconds: number) => void;
  maxWaitMs?: number;
  maxWaits?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
};

/**
 * Run one model call, waiting out short 429s (see the header comment). Anything
 * else is rethrown untouched, so the AI SDK's own retry still covers a 5xx or a
 * 429 that names no wait.
 */
export async function callWithRateLimitWait<T>(
  call: () => PromiseLike<T>,
  opts: RateLimitWaitOptions = {},
): Promise<T> {
  const context = opts.context ?? ContextServer.createWithLang('en');
  const maxWaitMs = opts.maxWaitMs ?? MAX_RATE_LIMIT_WAIT_MS;
  const maxWaits = opts.maxWaits ?? MAX_RATE_LIMIT_WAITS;
  const sleep = opts.sleep ?? abortableSleep;
  let waits = 0;
  for (;;) {
    try {
      return await call();
    } catch (err) {
      if (!isRateLimitError(err) || opts.signal?.aborted) throw err;
      const info = rateLimitInfo(err, opts.now?.() ?? Date.now());
      if (info.daily)
        throw new RateLimitStopError(rateLimitStopMessage(context, 'daily', err), err);
      if (info.delayMs == null) throw err;
      if (info.delayMs > maxWaitMs) {
        throw new RateLimitStopError(
          rateLimitStopMessage(context, 'too-long', err, info.delayMs),
          err,
        );
      }
      if (waits >= maxWaits) {
        throw new RateLimitStopError(rateLimitStopMessage(context, 'still-limited', err), err);
      }
      waits++;
      // One extra second: the service's own count rounds, and a retry a hair
      // early fails again.
      const seconds = Math.ceil(info.delayMs / 1000) + 1;
      opts.onWait?.(seconds);
      try {
        await sleep(seconds * 1000, opts.signal);
      } finally {
        opts.onWait?.(0);
      }
    }
  }
}

/**
 * The middleware form for wrapLanguageModel: every step of the agent loop (a
 * doStream) and every one-shot call (a doGenerate) goes through
 * callWithRateLimitWait.
 */
export function rateLimitWaitMiddleware(opts: RateLimitWaitOptions = {}): LanguageModelMiddleware {
  return {
    wrapStream: ({ doStream }) => callWithRateLimitWait(doStream, opts),
    wrapGenerate: ({ doGenerate }) => callWithRateLimitWait(doGenerate, opts),
  };
}
