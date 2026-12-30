// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// format.ts - dates and times as the panel shows them, in its own language (its
// date locale, src/i18n.ts LANGS).
//==============================================================================

import { dateLocale } from '../../src/i18n';
import type { Translate } from './context.svelte';

const locale = (context: Translate): string => dateLocale(context.getCurrentLang());

/**
 * A date + time ("Nov 5, 2026, 3:42 p.m."); '' when missing or invalid.
 */
export function dateTimeText(context: Translate, when: string | number | null | undefined): string {
  if (when == null || when === '') return '';
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(locale(context), { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * How long ago `ts` (ms) was: "just now", "5 min ago", "3 h ago", "2 d ago",
 * then the date after a week. `compact` ("5m", "3h", "2d") fits a narrow list
 * (the conversation history).
 */
export function timeAgo(context: Translate, ts: number, compact = false, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return context.t('just now', "à l'instant", 'gerade eben', 'ahora mismo', 'たった今');
  const m = Math.floor(s / 60);
  if (m < 60)
    return compact
      ? context.t(`${m}m`, `${m} min`, `${m} Min.`, `${m} min`, `${m}分`)
      : context.t(`${m} min ago`, `il y a ${m} min`, `vor ${m} Min.`, `hace ${m} min`, `${m}分前`);
  const h = Math.floor(m / 60);
  if (h < 24)
    return compact
      ? context.t(`${h}h`, `${h} h`, `${h} Std.`, `${h} h`, `${h}時間`)
      : context.t(`${h} h ago`, `il y a ${h} h`, `vor ${h} Std.`, `hace ${h} h`, `${h}時間前`);
  const d = Math.floor(h / 24);
  if (d < 7) {
    return compact
      ? context.t(`${d}d`, `${d} j`, `${d} T`, `${d} d`, `${d}日`)
      : context.t(`${d} d ago`, `il y a ${d} j`, `vor ${d} Tg.`, `hace ${d} d`, `${d}日前`);
  }
  return new Date(ts).toLocaleDateString(locale(context), { dateStyle: 'medium' });
}
