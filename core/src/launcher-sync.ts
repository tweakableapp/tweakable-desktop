// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// launcher-sync.ts - keep an installed app's Start-menu entry in step with the
// app itself.
//
// The launcher (a `.desktop` file on Linux, a `.lnk` shortcut on Windows - see
// "Windows" below, a wrapper `.app` on macOS - see "macOS" at the end) is
// written ONCE at install - by the Kit's install.sh for the starter app, by the
// Core's --install-app receiver for any other app - with the app's name + icon
// AT THAT MOMENT. A later rename / new icon / new description made through the
// assistant lives in the copy's tweakable.json, which the launcher never
// re-reads; and KDE's taskbar shows the MATCHED launcher's icon over the
// window's own, so without a sync the change would reach neither the Start menu
// nor the taskbar.
// The Core (unconfined, outside the agent's cage) re-syncs the entry after
// every apply and at every launch. One entry per app, shared by its copies: the
// last copy that applied or opened wins.
//
// Rule: an entry keeps its INSTALLED branding until the running copy has
// CHANGED its name / icon / description (tweakable.json `description` -> the
// entry's `Comment`) from the app's original (its template) - the starter's
// entry deliberately shows the Kit name + brand icon, which a never-customized
// copy must not rename. A customized field follows the copy; an uncustomized
// one is put back from the `X-Tweakable-Original-*` keys recorded in the entry
// the first time it was changed.
//
// SECURITY: the Core writes this file with the user's full rights, and every
// value comes from the app, which the agent can edit. A name or description
// carrying a newline could add an `Exec=` line and escape the agent's cage, so
// both are stripped of control characters and escaped; the Exec line is never
// touched; an icon must be a real PNG / SVG under a size cap. Pure (text /
// bytes in, text / bytes out) so it unit-tests; app-launchers.ts
// (syncAppLauncher) does the reads, writes and cache refresh.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { resolveAppReadPath } from './agent-tools';
import { desktopEntryTargetsAppSlug, isValidCloneSlug } from './app-location';
import type { AssistantAppIdentity } from './shell-bridge';

/**
 * The installed values, recorded in the entry the first time the Core changes
 * its branding.
 */
export const DESKTOP_ORIGINAL_NAME_KEY = 'X-Tweakable-Original-Name';
export const DESKTOP_ORIGINAL_ICON_KEY = 'X-Tweakable-Original-Icon';
export const DESKTOP_ORIGINAL_COMMENT_KEY = 'X-Tweakable-Original-Comment';

/**
 * A launcher name longer than this is cut (menus truncate far earlier anyway).
 */
const MAX_LAUNCHER_NAME_CHARS = 120;
/**
 * An icon file larger than this is ignored (a real app icon is a few hundred KB
 * at most).
 */
export const MAX_LAUNCHER_ICON_BYTES = 8 * 1024 * 1024;

/**
 * Untrusted text as ONE clean line: every control character - CR / LF / TAB,
 * the C1 range, U+2028 / U+2029 - becomes a space, whitespace collapses, the
 * result is trimmed and capped (at `max` characters, never inside one). ''
 * when nothing usable is left. (The Windows
 * shortcut description uses it as-is; a `.desktop` value adds the escaping
 * below.)
 */
export function singleLineText(text: string, max = MAX_LAUNCHER_NAME_CHARS): string {
  const isControl = (cp: number): boolean =>
    cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029;
  const flat = Array.from(String(text ?? ''), (ch) => (isControl(ch.codePointAt(0)!) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(flat).slice(0, max).join('').trim();
}

/**
 * The `name` an app folder's manifest declares, trimmed; '' when it declares
 * none or cannot be read.
 */
export function manifestAppName(appDir: string): string {
  try {
    // The folder is agent-writable (or a received file's): never follow a link
    // planted at the manifest's name.
    const m = JSON.parse(fs.readFileSync(resolveAppReadPath(appDir, 'tweakable.json'), 'utf8')) as {
      name?: unknown;
    };
    if (typeof m.name === 'string' && m.name.trim()) return m.name.trim();
  } catch {
    // none
  }
  return '';
}

/**
 * Untrusted text made safe as a `.desktop` string value (Name / Comment):
 * singleLineText (so no value can start a new line, hence no injected key),
 * then `\` escaped as `\\` per the Desktop Entry spec.
 */
export function desktopEntryValue(text: string): string {
  return singleLineText(text).replace(/\\/g, '\\\\');
}

export type LauncherIconKind = 'png' | 'svg';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * What an icon file really is, by content (never by its name): 'png', 'svg', or
 * null for anything else (a JPEG, an .ico, a renamed binary, an empty or
 * oversized file) - null means "do not install it".
 */
export function sniffLauncherIcon(bytes: Uint8Array): LauncherIconKind | null {
  if (bytes.length === 0 || bytes.length > MAX_LAUNCHER_ICON_BYTES) return null;
  if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'png';
  // An SVG: text whose first element is <svg>, after an optional BOM, XML
  // declaration, comments, doctype.
  const head = Buffer.from(bytes.subarray(0, 4096))
    .toString('utf8')
    .replace(/^\uFEFF/, '');
  const svgStart =
    /^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i;
  return svgStart.test(head) ? 'svg' : null;
}

/**
 * The largest icon the assistant's titlebar shows (MAX_LAUNCHER_ICON_BYTES is
 * for the installed launcher): the icon crosses to the panel as a data: URL on
 * every push, and a real app icon is far smaller.
 */
export const MAX_ASSISTANT_ICON_BYTES = 1024 * 1024;

/**
 * What the assistant shows for the app it belongs to (its titlebar chip + the
 * window title), from the running copy's manifest: the name as one clean line
 * ('' when none is declared), and the icon and the titlebar glyph
 * (assets/titlebar-glyph.png) as data: URLs only when their bytes really are a
 * PNG / SVG within MAX_ASSISTANT_ICON_BYTES - null otherwise (no glyph: the
 * chip shows the icon; no icon either: a generic glyph). All agent-editable:
 * the panel shows the name as text, the icon through an <img> and the glyph as
 * a CSS mask, neither of which runs an SVG's scripts.
 */
export function assistantAppIdentity(
  name: string | null | undefined,
  icon: Uint8Array | null | undefined,
  glyph?: Uint8Array | null,
): AssistantAppIdentity {
  return {
    name: typeof name === 'string' ? singleLineText(name) : '',
    icon: assistantImageUrl(icon),
    glyph: assistantImageUrl(glyph),
  };
}

/**
 * An app image as a typed data: URL for the assistant, or null when it is
 * missing, oversized (MAX_ASSISTANT_ICON_BYTES) or neither a PNG nor an SVG.
 */
function assistantImageUrl(bytes: Uint8Array | null | undefined): string | null {
  const kind = bytes && bytes.length <= MAX_ASSISTANT_ICON_BYTES ? sniffLauncherIcon(bytes) : null;
  if (!bytes || !kind) return null;
  const mime = kind === 'png' ? 'image/png' : 'image/svg+xml';
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

/**
 * The assistant window's OS title (taskbar, Alt-Tab, Mission Control): the
 * app's name first, so two open assistants tell apart where only a few
 * characters show. `name` comes from assistantAppIdentity.
 */
export function assistantWindowTitle(name: string): string {
  return name ? `${name} - Tweakable assistant` : 'Tweakable assistant';
}

/**
 * The icon-theme name a customized icon is installed under: content-hashed, so
 * a NEW icon gets a NEW name and every desktop's icon cache (which keys on the
 * name) picks it up - rewriting the same name in place can keep showing the old
 * pixels until a re-login. Prefixed apart from the receiver's own
 * `tweakable-app-<appSlug>` (the installed icon) so the two never collide.
 */
export function customLauncherIconName(appSlug: string, bytes: Uint8Array): string {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  return `tweakable-custom-${appSlug}-${hash}`;
}

/**
 * Whether an icon FILE name (`<name>.png|svg`, the Windows `.ico` or the macOS
 * `.icns`) is a customized icon of exactly this app - so stale ones can be
 * cleaned up. The hash tail must be exactly 12 hex chars, so app `foo` never
 * matches app `foo-bar`'s icons (`tweakable-custom-foo-bar-<hash>` leaves
 * `bar-<hash>`, not a bare hash).
 */
export function isCustomLauncherIconFile(fileName: string, appSlug: string): boolean {
  const m = /^(.+)\.(png|svg|ico|icns)$/.exec(fileName);
  if (!m) return false;
  const prefix = `tweakable-custom-${appSlug}-`;
  return m[1].startsWith(prefix) && /^[0-9a-f]{12}$/.test(m[1].slice(prefix.length));
}

/**
 * What the entry should show. `name` / `comment` are already-escaped values, or
 * null = the installed ones; `icon` is the icon to install + show, or null =
 * the installed icon.
 */
export interface LauncherBranding {
  name: string | null;
  comment: string | null;
  icon: { kind: LauncherIconKind; bytes: Uint8Array } | null;
}

/**
 * Decide the branding from the running copy's APPLIED manifest vs the app's
 * original (template). A field follows the copy only when the copy CHANGED it:
 * a name / description that differs (after sanitizing, so stray spaces don't
 * count), an icon whose bytes differ and that is a real PNG / SVG. Anything
 * else - unchanged, missing, unreadable, not an image - keeps the installed
 * branding.
 */
export function planLauncherBranding(inp: {
  copyName: string | null | undefined;
  originalName: string | null | undefined;
  copyDescription?: string | null | undefined;
  originalDescription?: string | null | undefined;
  copyIcon: Uint8Array | null;
  originalIcon: Uint8Array | null;
}): LauncherBranding {
  const changedText = (copy: string | null | undefined, orig: string | null | undefined) => {
    const v = desktopEntryValue(copy ?? '');
    return v && v !== desktopEntryValue(orig ?? '') ? v : null;
  };
  let icon: LauncherBranding['icon'] = null;
  if (inp.copyIcon) {
    const kind = sniffLauncherIcon(inp.copyIcon);
    const unchanged =
      inp.originalIcon !== null && Buffer.from(inp.copyIcon).equals(Buffer.from(inp.originalIcon));
    if (kind && !unchanged) icon = { kind, bytes: inp.copyIcon };
  }
  return {
    name: changedText(inp.copyName, inp.originalName),
    comment: changedText(inp.copyDescription, inp.originalDescription),
    icon,
  };
}

/**
 * One `Key=value` or `Key[locale]=value` line (spaces around `=` are
 * insignificant per the spec).
 */
const KEY_LINE = /^([A-Za-z0-9-]+)(\[[^\]\s]+\])?\s*=\s?(.*)$/;

/**
 * The [Desktop Entry] group's line range [start, end) in `lines` (start = the
 * header line), or null.
 */
function desktopEntryGroup(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((l) => l.trim() === '[Desktop Entry]');
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith('[')) end++;
  return { start, end };
}

/**
 * The value of `key` (e.g. `Name`, `Comment[fr]`) in the [Desktop Entry] group,
 * or undefined.
 */
export function desktopEntryKey(text: string, key: string): string | undefined {
  const lines = String(text ?? '').split('\n');
  const group = desktopEntryGroup(lines);
  if (!group) return undefined;
  for (let i = group.start + 1; i < group.end; i++) {
    const m = KEY_LINE.exec(lines[i].replace(/\r$/, ''));
    if (m && `${m[1]}${m[2] ?? ''}` === key) return m[3];
  }
  return undefined;
}

/**
 * Whether a `.desktop` file is THE identity-bound launcher of the app installed
 * as `appSlug` - its Exec runs the Core with `--app=<appSlug>` as a whole
 * token. Per-copy `--app-dir=` launchers and the Kit's `--install-app` file
 * handler are not: only the one shared app entry is kept in step.
 */
export function isIdentityLauncherFor(text: string, appSlug: string): boolean {
  if (!isValidCloneSlug(appSlug)) return false;
  const exec = desktopEntryKey(text, 'Exec');
  return exec !== undefined && new RegExp(`(^|[\\s"'])--app=${appSlug}(?=$|[\\s"'])`).test(exec);
}

/**
 * The program an entry's Exec runs (its first argument, unquoted per the
 * Desktop Entry spec: inside `"..."` a `\` escapes the next character), or null
 * when there is no Exec. The sync keeps only the entries whose program is THIS
 * Core, so a copy on one Kit major never rebrands another major's entry - both
 * carry the same `--app=<appSlug>`, only the Core path
 * (`.../cores/<major>/...`) tells them apart.
 */
export function desktopEntryProgram(text: string): string | null {
  const exec = desktopEntryKey(text, 'Exec')?.trim();
  if (!exec) return null;
  if (!exec.startsWith('"')) return exec.split(/\s/)[0];
  let out = '';
  for (let i = 1; i < exec.length; i++) {
    if (exec[i] === '\\' && i + 1 < exec.length) out += exec[++i];
    else if (exec[i] === '"') return out;
    else out += exec[i];
  }
  return null; // an unterminated quote is not a program
}

/**
 * Whether the app uninstall removes this `.desktop` file: its Exec runs THIS
 * Core (`isThisCore` - app-launchers.ts isThisCoreExe compares real paths, as
 * install.sh writes the unresolved `cores/<major>` path) and launches the app -
 * the identity-bound `--app=<appSlug>` entry or a per-copy
 * `--app-dir=…/apps/<appSlug>/…` one (desktopEntryTargetsAppSlug). Another Kit
 * major's entry for the same appSlug runs its own Core and stays.
 */
export function isOwnLinuxAppLauncher(
  text: string,
  appSlug: string,
  isThisCore: (program: string) => boolean,
): boolean {
  const exec = desktopEntryKey(text, 'Exec');
  const program = desktopEntryProgram(text);
  if (exec === undefined || program === null || !isThisCore(program)) return false;
  return desktopEntryTargetsAppSlug(exec, appSlug);
}

/**
 * What the Linux app uninstall does with the `.desktop` files it scanned: the
 * files to remove (this app's entries on THIS Core - isOwnLinuxAppLauncher) and
 * the icon names it may then delete - every icon a removed entry uses, its
 * installed one recorded under X-Tweakable-Original-Icon included (a synced
 * custom icon replaced it in `Icon`), unless a KEPT entry still uses that name
 * (the other major's entry shares `tweakable-app-<appSlug>`). Only plain theme
 * icon names are returned (no path separator, no leading `.`): the caller joins
 * them under hicolor/, and an absolute `Icon=` path is not a theme icon of
 * ours. `only` narrows what is removed (the receiver replaces just the identity
 * entry, never a per-copy one).
 */
export function planLinuxLauncherRemoval(
  entries: { file: string; text: string }[],
  appSlug: string,
  isThisCore: (program: string) => boolean,
  only: (text: string) => boolean = () => true,
): { remove: string[]; icons: string[] } {
  const iconsOf = (text: string): string[] =>
    [desktopEntryKey(text, 'Icon'), desktopEntryKey(text, DESKTOP_ORIGINAL_ICON_KEY)]
      .map((v) => v?.trim())
      .filter((v): v is string => !!v && !/[/\\]/.test(v) && !v.startsWith('.'));
  const remove: string[] = [];
  const removedIcons = new Set<string>();
  const keptIcons = new Set<string>();
  for (const { file, text } of entries) {
    const own = isOwnLinuxAppLauncher(text, appSlug, isThisCore) && only(text);
    if (own) remove.push(file);
    for (const icon of iconsOf(text)) (own ? removedIcons : keptIcons).add(icon);
  }
  return { remove, icons: [...removedIcons].filter((i) => !keptIcons.has(i)) };
}

/**
 * The keys the sync may change, with their localized variants (`Name[fr]`,
 * `Comment[fr]`).
 */
const BRANDED_KEYS = ['Name', 'Icon', 'Comment'] as const;
type BrandedKey = (typeof BRANDED_KEYS)[number];
/**
 * The installed values are recorded under this prefix, locale kept
 * (`X-Tweakable-Original-Comment[fr]`).
 */
const ORIGINAL_PREFIX = 'X-Tweakable-Original-';

/**
 * One install of an app on a Kit major, for appMajorNameSuffix: the Kit major
 * and the app's OWN version major (from its installed template's `version`;
 * null when unreadable).
 */
export interface InstalledAppMajor {
  kitMajor: number;
  appMajor: number | null;
}

/**
 * What tells an app's launchers apart when the SAME app is installed on several
 * Kit majors (each major has its own Linux menu entry / Windows shortcut): the
 * app's own version major ("My app 2"), plus the Kit major when another
 * installed Kit major carries the same app major ("My app 2 (Kit v3)"). '' when
 * the app is installed on one major only (the normal case keeps its plain name)
 * and for the Kit's starter, whose launchers the Kit installer already names
 * per Kit major ("<Kit> v1"). Returned without the leading space.
 */
export function appMajorNameSuffix(
  appSlug: string,
  ownKitMajor: number,
  installed: InstalledAppMajor[],
  starterSlug: string,
): string {
  if (appSlug === starterSlug) return '';
  const own = installed.find((i) => i.kitMajor === ownKitMajor);
  const others = installed.filter((i) => i.kitMajor !== ownKitMajor);
  if (!own || others.length === 0) return '';
  const kit = `(Kit v${ownKitMajor})`;
  if (own.appMajor === null) return kit;
  return others.some((o) => o.appMajor === own.appMajor || o.appMajor === null)
    ? `${own.appMajor} ${kit}`
    : String(own.appMajor);
}

/**
 * Apply a branding to a `.desktop` file's text. Each of `name` / `iconName` /
 * `comment` is the value to show, or null for the INSTALLED one. A customized
 * field replaces its localized variants too (a leftover `Comment[fr]` would
 * otherwise win over a custom description under a French locale). The first
 * time the entry moves off its installed values, every installed `Name` /
 * `Icon` / `Comment` line (locales included) is recorded under
 * `X-Tweakable-Original-<key>`; later syncs read the originals from that
 * record, and once everything is back to installed the record is dropped, so
 * the file returns to exactly its installed text.
 * Only those keys of the [Desktop Entry] group are ever touched - never `Exec`,
 * never another group. Returns the input unchanged (same string) when there is
 * nothing to do or no [Desktop Entry] group.
 */
export function rewriteDesktopEntryBranding(
  text: string,
  want: {
    name: string | null;
    iconName: string | null;
    comment?: string | null;
    /**
     * Appended to every shown name (`Name`, `Name[fr]`, ...) -
     * appMajorNameSuffix; '' / absent = none. The records keep the names
     * WITHOUT it, so dropping the suffix restores the installed text.
     */
    nameSuffix?: string;
  },
): string {
  const lines = String(text ?? '').split('\n');
  const group = desktopEntryGroup(lines);
  if (!group) return text;
  const wanted: Record<BrandedKey, string | null> = {
    Name: want.name,
    Icon: want.iconName,
    Comment: want.comment ?? null,
  };

  // The group's branded lines (current) and recorded originals, keyed by full
  // key (`Comment[fr]`).
  const current = new Map<string, string>();
  const recorded = new Map<string, string>();
  const lineKind: ({ kind: 'field' | 'record'; key: string } | null)[] = lines.map(() => null);
  for (let i = group.start + 1; i < group.end; i++) {
    const m = KEY_LINE.exec(lines[i].replace(/\r$/, ''));
    if (!m) continue;
    const locale = m[2] ?? '';
    if ((BRANDED_KEYS as readonly string[]).includes(m[1])) {
      const key = `${m[1]}${locale}`;
      if (!current.has(key)) current.set(key, m[3]);
      lineKind[i] = { kind: 'field', key };
    } else if (
      m[1].startsWith(ORIGINAL_PREFIX) &&
      (BRANDED_KEYS as readonly string[]).includes(m[1].slice(ORIGINAL_PREFIX.length))
    ) {
      const key = `${m[1].slice(ORIGINAL_PREFIX.length)}${locale}`;
      if (!recorded.has(key)) recorded.set(key, m[3]);
      lineKind[i] = { kind: 'record', key };
    }
  }
  const originals = recorded.size > 0 ? recorded : current;
  const baseOf = (key: string): BrandedKey => key.replace(/\[.*$/, '') as BrandedKey;

  // The values to show: a customized field -> its value on the base key AND
  // every localized variant the installed entry had; otherwise the installed
  // value (undefined = the line must not exist).
  const desired = new Map<string, string>();
  for (const [key, v] of originals) desired.set(key, wanted[baseOf(key)] ?? v);
  for (const base of BRANDED_KEYS) if (wanted[base] !== null) desired.set(base, wanted[base]!);
  const suffix = desktopEntryValue(want.nameSuffix ?? '');
  if (suffix)
    for (const [key, v] of desired) if (baseOf(key) === 'Name') desired.set(key, `${v} ${suffix}`);
  const restored =
    desired.size === originals.size && [...desired].every(([k, v]) => originals.get(k) === v);

  const out: string[] = [];
  const written = new Set<string>();
  let lastContent = group.end - 1;
  while (lastContent > group.start && lines[lastContent].trim() === '') lastContent--;
  for (let i = 0; i < lines.length; i++) {
    const kind = lineKind[i];
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    if (kind?.kind === 'field') {
      const v = desired.get(kind.key);
      if (v !== undefined && !written.has(kind.key)) {
        out.push(`${kind.key}=${v}${cr}`);
        written.add(kind.key);
      }
    } else if (kind?.kind === 'record') {
      if (!restored) out.push(lines[i]); // a record, once written, is never rewritten
    } else {
      out.push(lines[i]);
    }
    if (i === lastContent) {
      // Fields the entry did not have yet, then (first customization only) the
      // record of the originals - right after the group's last non-blank line,
      // so a blank separator before the next group stays put.
      for (const [key, v] of desired) if (!written.has(key)) out.push(`${key}=${v}`);
      if (!restored && recorded.size === 0) {
        for (const [key, v] of current) {
          const base = baseOf(key);
          out.push(`${ORIGINAL_PREFIX}${base}${key.slice(base.length)}=${v}`);
        }
      }
    }
  }
  const next = out.join('\n');
  return next === text ? text : next;
}

/**
 * Point a `.desktop` file's `StartupWMClass` at the window class the app really
 * uses. Electron names an X11 / XWayland window's class after the process's app
 * name - the app's main calls `app.setName(<its manifest name>)`, and
 * Chromium's `--class` switch is ignored - and GNOME's Dock ties a window to
 * its launcher (the icon, "pinned" state) ONLY by matching that class against
 * `StartupWMClass`: a stale value shows a generic icon. The name is malleable,
 * so the entry follows the applied copy's name rather than the installed slug.
 * `wmClass` is untrusted (desktopEntryValue-sanitized here); empty / null =
 * leave the entry as it is.
 * Replaces the group's first `StartupWMClass` line (dropping duplicates), or
 * adds one after its last non-blank line. Only that key of the [Desktop Entry]
 * group is touched. Returns the input unchanged (same string) when nothing
 * changes.
 */
export function setDesktopEntryWmClass(text: string, wmClass: string | null | undefined): string {
  const value = desktopEntryValue(wmClass ?? '');
  if (!value) return text;
  return setDesktopEntryField(text, 'StartupWMClass', value);
}

/**
 * Set the [Desktop Entry] group's `MimeType` (the types the desktop SUGGESTS
 * the app for - the app's declared file types, file-associations.ts) to
 * `mimeTypes`, or remove the line when there are none. Each type must be a
 * clean `type/subtype` token (linuxMimeTypesFor's output); any other is
 * dropped, so nothing can end the line.
 * Same placement rule as setDesktopEntryWmClass. Returns the input unchanged
 * (same string) when nothing changes.
 */
export function setDesktopEntryMimeTypes(text: string, mimeTypes: readonly string[]): string {
  const clean = mimeTypes.filter((t) => /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(t));
  return setDesktopEntryField(text, 'MimeType', clean.length ? `${clean.join(';')};` : null);
}

/**
 * Replace the [Desktop Entry] group's first unlocalized `key` line with
 * `key=value` (dropping duplicates), or add one after the group's last
 * non-blank line; `value` null removes every such line. `value` must already be
 * safe.
 */
function setDesktopEntryField(text: string, key: string, value: string | null): string {
  const lines = String(text ?? '').split('\n');
  const group = desktopEntryGroup(lines);
  if (!group) return text;
  const out: string[] = [];
  let written = value === null;
  let lastContent = group.end - 1;
  while (lastContent > group.start && lines[lastContent].trim() === '') lastContent--;
  for (let i = 0; i < lines.length; i++) {
    const m = i > group.start && i < group.end ? KEY_LINE.exec(lines[i].replace(/\r$/, '')) : null;
    if (m && m[1] === key && !m[2]) {
      if (!written) out.push(`${key}=${value}${lines[i].endsWith('\r') ? '\r' : ''}`);
      written = true;
    } else {
      out.push(lines[i]);
    }
    if (i === lastContent && !written) {
      // Every key line of the group sits at or before lastContent, so the group
      // has none: add it here.
      out.push(`${key}=${value}`);
      written = true;
    }
  }
  const next = out.join('\n');
  return next === text ? text : next;
}

/**
 * The key marking a HIDDEN window entry: the Kit's install.sh gives the starter
 * app's window its own `NoDisplay` entry (`X-Tweakable-Window-Of=<appSlug>`)
 * carrying the app's icon, because the visible Kit entry keeps the brand icon
 * and GNOME's Dock takes a window's icon only from the entry it matches.
 */
export const DESKTOP_WINDOW_OF_KEY = 'X-Tweakable-Window-Of';

/**
 * Whether a `.desktop` file is the hidden window entry of the app installed as
 * `appSlug`.
 */
export function isWindowEntryFor(text: string, appSlug: string): boolean {
  return desktopEntryKey(text, DESKTOP_WINDOW_OF_KEY) === appSlug;
}

/**
 * Whether a `.desktop` file is the Kit's hidden entry for the CORE's own
 * windows (the assistant, the license gate, the splash): it claims the core's
 * window class (`coreWmClass` = the core's app name). install.sh gives it the
 * same `--app=<appSlug>` Exec as the app's entries, but it is never the app's:
 * it keeps the brand.
 */
export function isCoreWindowEntry(text: string, coreWmClass: string | null | undefined): boolean {
  return !!coreWmClass && desktopEntryKey(text, 'StartupWMClass') === coreWmClass;
}

/**
 * One of an app's Linux entries as the launcher sync wants it. A VISIBLE menu
 * entry gets the branding plan (name / icon / description only where the copy
 * changed them, plus the per-major name suffix) and claims the app's window
 * (StartupWMClass = the app's name) - unless the app has a hidden window entry
 * (the Kit's starter app), which then claims it instead and always shows the
 * copy's CURRENT name + icon (`iconName` null = the installed one: for that
 * entry, the app's own). `appName` is the applied copy's manifest name
 * (untrusted). The core windows' hidden entry (`coreWmClass`) always gets back
 * its installed branding - otherwise the copy's icon would show on the
 * assistant window too. `mimeTypes` (the app's declared file types,
 * file-associations.ts) go on the VISIBLE entry only - the one "Open with"
 * lists; absent = leave its `MimeType` as it is.
 */
export function syncedDesktopEntry(
  text: string,
  inp: {
    appSlug: string;
    plan: { name: string | null; comment: string | null };
    iconName: string | null;
    nameSuffix?: string;
    appName: string | null;
    hasWindowEntry: boolean;
    coreWmClass?: string | null;
    mimeTypes?: readonly string[];
  },
): string {
  if (isCoreWindowEntry(text, inp.coreWmClass))
    return rewriteDesktopEntryBranding(text, { name: null, iconName: null, comment: null });
  if (isWindowEntryFor(text, inp.appSlug)) {
    const name = desktopEntryValue(inp.appName ?? '') || null;
    return setDesktopEntryWmClass(
      rewriteDesktopEntryBranding(text, { name, iconName: inp.iconName, comment: null }),
      inp.appName,
    );
  }
  const branded = rewriteDesktopEntryBranding(text, {
    name: inp.plan.name,
    iconName: inp.iconName,
    comment: inp.plan.comment,
    nameSuffix: inp.nameSuffix,
  });
  const claimed = inp.hasWindowEntry ? branded : setDesktopEntryWmClass(branded, inp.appName);
  return inp.mimeTypes ? setDesktopEntryMimeTypes(claimed, inp.mimeTypes) : claimed;
}

// ---- Windows: the Start-menu / Desktop `.lnk` -------------------------------
// The same rule as the `.desktop` above, for a Windows shortcut: its NAME is
// the `.lnk` file name, its description the shortcut's comment, its icon an
// `.ico` path + index. A `.lnk` has no room for extra keys, so the installed
// values are recorded in a small core-owned JSON beside the app's template
// (OUTSIDE the agent's cage, like `app-icon.ico`), one record per folder the
// app has a shortcut in - the Kit installer makes one in the Start menu AND one
// on the Desktop.

/**
 * The core-owned record of the installed shortcut branding, in the app's
 * `<major>` dir beside `template\`.
 */
export const WINDOWS_SHORTCUT_RECORD_FILE = 'launcher-original.json';

/**
 * The folders an app's shortcut can sit in (one shortcut per app in each).
 */
export type WindowsShortcutFolder = 'startMenu' | 'desktop';

/**
 * A shortcut's branded fields: its display name (the `.lnk` file name without
 * the extension), its description and its icon location.
 */
export interface WindowsShortcutBranding {
  name: string;
  description: string;
  icon: string;
  iconIndex: number;
}

export type WindowsShortcutRecord = Partial<Record<WindowsShortcutFolder, WindowsShortcutBranding>>;

/**
 * Whether a shortcut is THE identity-bound launcher of `appSlug` on THIS Core:
 * it runs this Core's exe (compared case-insensitively, as Windows paths are)
 * with `--app=<appSlug>` as a whole token. Another major's Core has its own
 * exe, so a v1 copy never rebrands the v2 entry; a per-copy `--app-dir=`
 * shortcut or any other program's shortcut is not matched.
 */
export function isIdentityShortcutFor(
  link: { target?: string; args?: string },
  coreExe: string,
  appSlug: string,
): boolean {
  if (!isValidCloneSlug(appSlug)) return false;
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!link.target || norm(link.target) !== norm(coreExe)) return false;
  return new RegExp(`(^|[\\s"'])--app=${appSlug}(?=$|[\\s"'])`).test(link.args ?? '');
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * Untrusted text as a Windows file name for a `.lnk` (without the extension),
 * or null when nothing safe is left: one clean line, no `\ / : * ? " < > |`, no
 * trailing dot or space (Windows drops them), never a reserved device name
 * (`CON`, `NUL`, `COM1`, ... - also with an extension, `nul.txt` is still NUL).
 */
export function windowsShortcutFileName(text: string): string | null {
  const name = singleLineText(text)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (!name || WINDOWS_RESERVED_NAME.test(name.split('.')[0].trim())) return null;
  return name;
}

/**
 * A `.lnk` base name for a NEW shortcut that never replaces another app's:
 * `name`, else `name (2)`, `name (3)`, ... - the first one `isFree` accepts
 * (absent, or already THIS app's own shortcut, which a re-import rewrites in
 * place). Two apps can share a display name (two imports, or a starter copy
 * renamed like an imported app), and writing a `.lnk` silently replaces an
 * existing file. Null when none of the first 99 candidates is free.
 */
export function pickShortcutBaseName(
  name: string,
  isFree: (candidate: string) => boolean,
): string | null {
  for (let n = 1; n <= 99; n++) {
    const candidate = n === 1 ? name : `${name} (${n})`;
    if (isFree(candidate)) return candidate;
  }
  return null;
}

/**
 * A shortcut's file name with the per-major suffix (appMajorNameSuffix): "My
 * app 2". The NAME is shortened (by whole characters) - never the suffix - so
 * the whole fits windowsShortcutFileName's character cap
 * (MAX_LAUNCHER_NAME_CHARS): cutting the suffix of a long name would give two
 * majors' shortcuts the same name (the peer of macLauncherNameWithSuffix). The
 * name alone when there is no suffix.
 */
export function windowsShortcutNameWithSuffix(name: string, suffix: string | undefined): string {
  if (!suffix) return name;
  const tail = ` ${singleLineText(suffix)}`;
  const maxChars = MAX_LAUNCHER_NAME_CHARS - Array.from(tail).length;
  const base = Array.from(singleLineText(name).replace(/[\\/:*?"<>|]/g, ''))
    .slice(0, maxChars)
    .join('')
    .trimEnd();
  return windowsShortcutFileName(`${base}${tail}`) || name;
}

/**
 * The next state of one shortcut, from what the copy changed (`plan`, from
 * planLauncherBranding) and the installed values (`recorded`, or the shortcut
 * as it is when nothing was recorded yet). A customized field follows the copy;
 * an uncustomized one gets its installed value back. `customIcon` is the `.ico`
 * built for `plan.icon` (null when there is none, e.g. an SVG icon, which the
 * Core cannot turn into an `.ico` - the installed icon stays). `nameSuffix`
 * (appMajorNameSuffix) is appended to the shown name; the record keeps the name
 * WITHOUT it, so dropping the suffix brings back the installed name. Returns
 * the fields to show and the record to keep: the installed values while
 * anything differs from them, null once everything is back (so the record file
 * can be dropped).
 */
export function planWindowsShortcut(inp: {
  current: WindowsShortcutBranding;
  recorded: WindowsShortcutBranding | null;
  plan: LauncherBranding;
  customIcon: string | null;
  nameSuffix?: string;
}): { next: WindowsShortcutBranding; record: WindowsShortcutBranding | null } {
  const original = inp.recorded ?? inp.current;
  // planLauncherBranding hands out `.desktop`-escaped values (`\` doubled); a
  // `.lnk` wants the plain text.
  const plain = (v: string) => v.replace(/\\\\/g, '\\');
  const name = (inp.plan.name !== null && windowsShortcutFileName(plain(inp.plan.name))) || null;
  const next: WindowsShortcutBranding = {
    name: windowsShortcutNameWithSuffix(name ?? original.name, inp.nameSuffix),
    description: inp.plan.comment !== null ? plain(inp.plan.comment) : original.description,
    icon: inp.plan.icon && inp.customIcon ? inp.customIcon : original.icon,
    iconIndex: inp.plan.icon && inp.customIcon ? 0 : original.iconIndex,
  };
  const restored =
    next.name === original.name &&
    next.description === original.description &&
    next.icon === original.icon &&
    next.iconIndex === original.iconIndex;
  return { next, record: restored ? null : original };
}

/**
 * The record file's content, validated (it is core-owned, but a hand-edited or
 * damaged one must never feed garbage into a shortcut): only well-formed
 * entries survive; anything else reads as "nothing recorded".
 */
export function parseWindowsShortcutRecord(text: string | null): WindowsShortcutRecord {
  let v: unknown;
  try {
    v = text === null ? null : JSON.parse(text);
  } catch {
    return {};
  }
  const out: WindowsShortcutRecord = {};
  if (!v || typeof v !== 'object') return out;
  for (const folder of ['startMenu', 'desktop'] as const) {
    const e = (v as Record<string, unknown>)[folder] as Record<string, unknown> | undefined;
    if (
      e &&
      typeof e.name === 'string' &&
      e.name &&
      typeof e.description === 'string' &&
      typeof e.icon === 'string' &&
      Number.isInteger(e.iconIndex)
    ) {
      out[folder] = {
        name: e.name,
        description: e.description,
        icon: e.icon,
        iconIndex: e.iconIndex as number,
      };
    }
  }
  return out;
}

/**
 * The Kit installer's NSIS product GUID for one Kit MAJOR - the SAME
 * deterministic RFC-4122 v5 UUID of `app.tweakable.<kitSlug>.<major>` that
 * tools/kit-packaging/build-windows-kit.mjs sets as `nsis.guid` (keep the two
 * in step; a unit test pins a known value). electron-builder keeps the
 * install's registry state under `HKCU\Software\<guid>`, including
 * `ShortcutName`: the name its uninstaller and its upgrade step use to find the
 * Start-menu + Desktop shortcuts. When the launcher sync renames the Kit
 * starter's shortcuts it updates that value, so an uninstall still removes them
 * and an upgrade still finds them.
 */
export function kitInstallGuid(kitSlug: string, major: number): string {
  const ns = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex'); // the RFC-4122 DNS namespace
  const b = crypto
    .createHash('sha1')
    .update(ns)
    .update(Buffer.from(`app.tweakable.${kitSlug}.${major}`, 'utf8'))
    .digest()
    .subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50; // version 5
  b[8] = (b[8] & 0x3f) | 0x80; // RFC-4122 variant
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * The `ShortcutName` value out of a `reg query ... /v ShortcutName` output, or
 * null when absent.
 */
export function parseRegShortcutName(output: string): string | null {
  const m = /^\s*ShortcutName\s+REG_SZ\s+(.*?)\s*$/m.exec(String(output ?? ''));
  return m ? m[1] : null;
}

/**
 * Width x height of a PNG from its IHDR chunk, or null when the bytes are not a
 * PNG.
 */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/**
 * An `.ico` holding the given PNG images as-is (PNG-compressed entries,
 * supported since Windows Vista), smallest first. Each entry's size byte is its
 * PNG's real size, 0 meaning 256 or more.
 */
export function buildIco(pngs: readonly Uint8Array[]): Buffer {
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach((png, i) => {
    const size = pngSize(png);
    if (!size) throw new Error('buildIco: not a PNG');
    const e = 6 + 16 * i;
    header.writeUInt8(size.width >= 256 ? 0 : size.width, e);
    header.writeUInt8(size.height >= 256 ? 0 : size.height, e + 1);
    header.writeUInt8(0, e + 2); // no palette
    header.writeUInt8(0, e + 3); // reserved
    header.writeUInt16LE(1, e + 4); // color planes
    header.writeUInt16LE(32, e + 6); // bits per pixel
    header.writeUInt32LE(png.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pngs.map((p) => Buffer.from(p))]);
}

/**
 * Whether an apply changed the app's startup IDENTITY - its manifest `name` (or
 * `shortName`, macOS's menu-bar name), its `icon` path, or the icon file's own
 * bytes (an overwrite at the same path). An app's main process reads these ONCE
 * at startup (window title, app name, taskbar / tray / Dock icon), so an
 * in-place reload would keep showing the old ones: the core relaunches the app
 * instead, like it does for main-process code. `description` is deliberately
 * not part of it - only the Start-menu entry shows it, and the launcher sync
 * updates that without a restart. `changedPaths` are the applied diff's
 * app-relative POSIX paths; the manifests are the raw tweakable.json texts
 * before / after (null = absent or unreadable). Pure.
 */
export function brandingNeedsRelaunch(
  changedPaths: readonly string[],
  oldManifestText: string | null,
  newManifestText: string | null,
): boolean {
  type Branding = { name?: unknown; shortName?: unknown; icon?: unknown };
  const parse = (text: string | null): Branding => {
    try {
      const v: unknown = text === null ? {} : JSON.parse(text);
      return v && typeof v === 'object' ? (v as Branding) : {};
    } catch {
      return {};
    }
  };
  const before = parse(oldManifestText);
  const after = parse(newManifestText);
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  if (text(before.name) !== text(after.name)) return true;
  // macOS's menu-bar name: the app bundle is rebuilt at the next spawn.
  if (text(before.shortName) !== text(after.shortName)) return true;
  const icon = text(after.icon).replace(/^\.\//, '');
  if (text(before.icon).replace(/^\.\//, '') !== icon) return true;
  return icon !== '' && changedPaths.includes(icon);
}

// -----------------------------------------------------------------------------
// macOS: the `~/Applications/<App name>.app` wrapper the --install-app receiver
// writes (createMacAppLauncher, app-launchers.ts). Its Contents/MacOS/launch
// script is `exec "<coreExe>" --app=<appSlug>` (buildMacLauncherScript,
// install-app.ts). The bundle is named by the app's DISPLAY name, and
// ~/Applications also holds real apps the user keeps there, so a wrapper is
// only ever replaced or removed once its launch script proves it is THIS app's
// on THIS Core (another Kit major's wrapper carries the same `--app=<appSlug>`
// with its own Core).

/**
 * The program + arguments of a wrapper launch script's `exec` line, the program
 * unquoted the sh way (inside `"..."` a `\` escapes the next character), or
 * null when there is no such line.
 */
export function macLauncherExec(script: string): { program: string; args: string } | null {
  const line = script
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('exec '));
  const exec = line?.slice('exec '.length).trim();
  if (!exec) return null;
  if (!exec.startsWith('"')) {
    const program = exec.split(/\s/)[0];
    return { program, args: exec.slice(program.length) };
  }
  let program = '';
  for (let i = 1; i < exec.length; i++) {
    if (exec[i] === '\\' && i + 1 < exec.length) program += exec[++i];
    else if (exec[i] === '"') return { program, args: exec.slice(i + 1) };
    else program += exec[i];
  }
  return null; // an unterminated quote is not a program
}

/**
 * The program a wrapper launch script runs, or null when it has no `exec` line.
 */
export function macLauncherScriptProgram(script: string): string | null {
  return macLauncherExec(script)?.program ?? null;
}

/**
 * Whether a bundle's launch script (null = none / unreadable, so not a wrapper
 * of ours) is THE wrapper of `appSlug` on THIS Core: its `exec` runs a program
 * `isThisCore` accepts (app-launchers.ts isThisCoreExe compares real paths)
 * with `--app=<appSlug>` as a whole token.
 */
export function isOwnMacLauncher(
  script: string | null,
  appSlug: string,
  isThisCore: (program: string) => boolean,
): boolean {
  if (script === null || !isValidCloneSlug(appSlug)) return false;
  const exec = macLauncherExec(script);
  if (!exec || !isThisCore(exec.program)) return false;
  return new RegExp(`(^|[\\s"'])--app=${appSlug}(?=$|[\\s"'])`).test(exec.args);
}

/**
 * What sits at a candidate `~/Applications/<base>.app`: nothing, or a bundle
 * and its launch script (null when it has none - a real app, or one the Core
 * cannot read).
 */
export type MacBundleAt = { exists: false } | { exists: true; script: string | null };

/**
 * The wrapper base name (without `.app`) for a NEW or re-imported app that
 * never replaces another bundle: `name`, else `name (2)`, `name (3)`, ... (the
 * pickShortcutBaseName rule), else `name (<appSlug>)` - the first one that is
 * absent or already THIS app's own wrapper on this Core (a re-import rewrites
 * it in place). Null when none is free, so the caller writes no wrapper rather
 * than delete someone else's.
 */
export function pickMacLauncherBaseName(
  name: string,
  appSlug: string,
  bundleAt: (base: string) => MacBundleAt,
  isThisCore: (program: string) => boolean,
): string | null {
  const isFree = (base: string): boolean => {
    const at = bundleAt(base);
    return !at.exists || isOwnMacLauncher(at.script, appSlug, isThisCore);
  };
  const picked = pickShortcutBaseName(name, isFree);
  if (picked !== null) return picked;
  const fallback = `${name} (${appSlug})`;
  return isFree(fallback) ? fallback : null;
}

/**
 * The wrapper's installed values, recorded as extra keys in its own
 * `Info.plist` the first time the sync changes it (the `X-Tweakable-Original-*`
 * way of the Linux `.desktop`), dropped once everything is back.
 */
export const MAC_ORIGINAL_NAME_KEY = 'TweakableOriginalName';
export const MAC_ORIGINAL_ICON_KEY = 'TweakableOriginalIconFile';
/**
 * The `CFBundleIconFile` the receiver writes (`Contents/Resources/icon.icns`).
 * A custom icon goes BESIDE it, content-hashed (customLauncherIconName), so the
 * installed one is never overwritten and a restore is only a matter of pointing
 * `CFBundleIconFile` back at it.
 */
export const MAC_INSTALLED_ICON_FILE = 'icon';

/**
 * A wrapper's branded fields: its display name (`CFBundleName` /
 * `CFBundleDisplayName`; the bundle folder follows it) and its
 * `CFBundleIconFile` (a file in `Contents/Resources`, without `.icns`).
 */
export interface MacLauncherBranding {
  name: string;
  iconFile: string;
}

/**
 * Text escaped for an XML string (a plist value).
 */
export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

/**
 * The `<key>K</key><string>V</string>` pairs of a wrapper's `Info.plist` (the
 * flat shape buildMacLauncherPlist writes, one per line), values XML-unescaped.
 * Anything else in the file is ignored, so a plist that is not ours simply
 * yields no `CFBundleIdentifier` and the caller leaves it alone.
 */
export function parseMacLauncherPlist(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    out[m[1]] = m[2].replace(/&(amp|lt|gt|quot|apos);/g, (e) => XML_ENTITIES[e]);
  }
  return out;
}

/**
 * The installed values a wrapper's plist recorded (both keys present and
 * usable), else null. The icon file must be a bare file name - a hand-edited
 * `../x` never points `CFBundleIconFile` out of Resources.
 */
export function macLauncherRecord(keys: Record<string, string>): MacLauncherBranding | null {
  const name = keys[MAC_ORIGINAL_NAME_KEY];
  const iconFile = keys[MAC_ORIGINAL_ICON_KEY];
  if (!name || !iconFile || !/^[A-Za-z0-9._-]+$/.test(iconFile) || iconFile.startsWith('.')) {
    return null;
  }
  return { name, iconFile };
}

/**
 * The UTF-8 byte budget of a wrapper folder base name (macLauncherAppName,
 * install-app.ts): a file name is capped at 255 bytes, and a ` (99).app` suffix
 * must still fit.
 */
export const MAX_MAC_LAUNCHER_NAME_BYTES = 200;

/**
 * A wrapper's shown name with the per-major suffix (appMajorNameSuffix): "My
 * app 2". The name is made one clean line (singleLineText) and shortened -
 * never the suffix - so the whole stays within both caps the wrapper applies:
 * MAX_LAUNCHER_NAME_CHARS (its `CFBundleName`) and MAX_MAC_LAUNCHER_NAME_BYTES
 * (its folder).
 * A cut suffix would give two majors' wrappers the same name. The name alone
 * when there is no suffix.
 */
export function macLauncherNameWithSuffix(name: string, suffix: string | undefined): string {
  if (!suffix) return name;
  const tail = ` ${suffix}`;
  const maxBytes = MAX_MAC_LAUNCHER_NAME_BYTES - Buffer.byteLength(tail);
  const maxChars = MAX_LAUNCHER_NAME_CHARS - Array.from(tail).length;
  let base = '';
  let chars = 0;
  for (const ch of singleLineText(name)) {
    if (chars + 1 > maxChars || Buffer.byteLength(base + ch) > maxBytes) break;
    base += ch;
    chars++;
  }
  return `${base.trimEnd()}${tail}`;
}

/**
 * The next state of the wrapper, from what the copy changed (`plan`, from
 * planLauncherBranding) and the installed values (`recorded`, or the wrapper as
 * it is when nothing was recorded yet) - the peer of planWindowsShortcut. A
 * customized name / icon follows the copy, an uncustomized one gets its
 * installed value back. `customIconFile` is the `.icns` built for `plan.icon`
 * (null when there is none: an SVG, which sips + iconutil cannot take, keeps
 * the installed icon). macOS has no launcher description field, so the copy's
 * `description` is not shown here. `nameSuffix` (appMajorNameSuffix) is
 * appended to the shown name; the record keeps the name WITHOUT it, so dropping
 * the suffix brings back the installed name. Returns the fields to show and the
 * record to keep: the installed values while anything differs from them, null
 * once everything is back.
 */
export function planMacLauncher(inp: {
  current: MacLauncherBranding;
  recorded: MacLauncherBranding | null;
  plan: LauncherBranding;
  customIconFile: string | null;
  nameSuffix?: string;
}): { next: MacLauncherBranding; record: MacLauncherBranding | null } {
  const original = inp.recorded ?? inp.current;
  // planLauncherBranding hands out `.desktop`-escaped values (`\` doubled); a
  // plist wants the plain text.
  const name = inp.plan.name !== null ? inp.plan.name.replace(/\\\\/g, '\\') : null;
  const next: MacLauncherBranding = {
    name: macLauncherNameWithSuffix(name || original.name, inp.nameSuffix),
    iconFile: inp.plan.icon && inp.customIconFile ? inp.customIconFile : original.iconFile,
  };
  const restored = next.name === original.name && next.iconFile === original.iconFile;
  return { next, record: restored ? null : original };
}
