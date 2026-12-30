// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// file-associations.ts - the file types an app DECLARES it opens.
//
// Every installed app is already an "Open with" choice for ANY file (the
// catch-all: Linux "Other Application", the Windows `*\OpenWithProgids` list,
// the macOS `public.data` claim). An app whose manifest lists extensions -
// `"fileExtensions": ["mp3", "flac"]` in tweakable.json - is also SUGGESTED for
// those files: the launcher sync writes them into each OS's own registration (a
// `MimeType=` line on Linux, the extension's `OpenWithProgids` on Windows, a
// `CFBundleTypeExtensions` claim on macOS). Extensions are the one unit all
// three OSes take:
// Windows and macOS register by extension, and Linux maps each one to its MIME
// type through the system's shared-mime-info database - an extension it does
// not know (an app's own format) gets a MIME type of ours.
//
// An app can also declare LINK schemes it opens - `"urlSchemes": ["mailto"]` -
// so it can be the user's default app for those links (an email app for
// `mailto:` links). They are registered the same way (an
// `x-scheme-handler/<scheme>` MIME type on Linux, a `URLAssociations`
// capability on Windows, a `CFBundleURLTypes` claim on macOS), and the link
// reaches the app like an opened file (open-files.ts). Making the app the
// DEFAULT stays the user's choice (default-handler.ts).
//
// SECURITY: the manifest is agent-editable and every value lands in a file the
// core writes with the user's full rights (a `.desktop` file, a `.reg` import,
// an Info.plist, a shared-mime-info package). So an extension is reduced to a
// short `[a-z0-9_+-]` token - nothing that can end a line, a key, a quoted
// value or an XML attribute - and the list is capped. Pure (text in, text out),
// so it unit-tests under node --test.
//==============================================================================

import { LANGS, translate } from './i18n';

/**
 * At most this many extensions are registered per app (a real app opens a
 * handful).
 */
export const MAX_DECLARED_EXTENSIONS = 50;

/**
 * One extension: lowercase letters / digits, then `_ + -` too, at most 16
 * characters. No dot: Windows and macOS only ever match the LAST extension of a
 * file name (`tar.gz` would never match).
 */
const EXTENSION_RE = /^[a-z0-9][a-z0-9_+-]{0,15}$/;

/**
 * The manifest's `fileExtensions` as clean extensions: each entry trimmed, a
 * leading `.` dropped, lowercased, kept only when it is a valid extension
 * (EXTENSION_RE) and not a Tweakable App file's own (`tweakable-*` - the Core
 * installs those, an app is never their handler); deduped, at most
 * MAX_DECLARED_EXTENSIONS. Anything else (absent, not an array, junk entries)
 * is simply left out.
 */
export function declaredFileExtensions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const ext = raw.trim().replace(/^\./, '').toLowerCase();
    if (!EXTENSION_RE.test(ext) || ext.startsWith('tweakable')) continue;
    if (!out.includes(ext)) out.push(ext);
    if (out.length >= MAX_DECLARED_EXTENSIONS) break;
  }
  return out;
}

// ---- Link schemes -----------------------------------------------------------

/**
 * At most this many link schemes are registered per app.
 */
export const MAX_DECLARED_URL_SCHEMES = 10;

/**
 * One link scheme: a letter, then letters / digits / `+ . -`, 2 to 32
 * characters, lowercase. Never ONE letter: `c:` is a Windows drive, not a
 * scheme.
 */
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]{1,31}$/;

/**
 * Schemes an app may never claim: the web and the system's own (an app taking
 * `https` would ask to be the browser, `file` would see every local path), and
 * our own (`tweakable...`).
 */
const RESERVED_URL_SCHEMES = new Set([
  'about',
  'blob',
  'data',
  'file',
  'ftp',
  'http',
  'https',
  'javascript',
  'vbscript',
  'ws',
  'wss',
]);

/**
 * Whether `scheme` (lowercase, no `:`) is one an app may declare and receive.
 */
export function isDeclarableUrlScheme(scheme: string): boolean {
  return (
    URL_SCHEME_RE.test(scheme) &&
    !RESERVED_URL_SCHEMES.has(scheme) &&
    !scheme.startsWith('tweakable') &&
    !scheme.startsWith('ms-')
  );
}

/**
 * The manifest's `urlSchemes` as clean schemes: each entry trimmed, a trailing
 * `:` dropped, lowercased, kept only when declarable (isDeclarableUrlScheme);
 * deduped, at most MAX_DECLARED_URL_SCHEMES. Anything else is left out.
 */
export function declaredUrlSchemes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const scheme = raw.trim().replace(/:$/, '').toLowerCase();
    if (!isDeclarableUrlScheme(scheme)) continue;
    if (!out.includes(scheme)) out.push(scheme);
    if (out.length >= MAX_DECLARED_URL_SCHEMES) break;
  }
  return out;
}

/**
 * Linux: the MIME type a desktop entry lists to handle `<scheme>:` links.
 */
export function linuxSchemeMimeType(scheme: string): string {
  return `x-scheme-handler/${scheme}`;
}

// ---- Linux: extensions -> MIME types ----------------------------------------

/**
 * The MIME type we define for an extension the system does not know: one per
 * EXTENSION, not per app, so two apps declaring the same own format share it
 * (their packages define it identically).
 */
const CUSTOM_MIME_PREFIX = 'application/x-tweakable-ext-';

export function customMimeType(ext: string): string {
  return `${CUSTOM_MIME_PREFIX}${ext}`;
}

/**
 * A MIME type as it may appear in a `.desktop` `MimeType=` list:
 * `type/subtype`, no `;`, no space.
 */
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/**
 * Extension -> its MIME types (the highest-weight ones) from shared-mime-info
 * `globs2` files (`weight:type: glob[:flags]` per line -
 * `<dataDir>/mime/globs2`, pass them in precedence order, the user's first).
 * Only plain `*.<ext>` globs count. Our own `application/x-tweakable-ext-*`
 * types are skipped: they are what WE define for an unknown extension, and
 * counting them would make it "known" at the next sync (and drop the definition
 * it relies on).
 */
export function parseMimeGlobs(texts: readonly string[]): Map<string, string[]> {
  const best = new Map<string, { weight: number; types: string[] }>();
  for (const text of texts) {
    for (const line of String(text ?? '').split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const [w, type, glob, flags] = line.trim().split(':');
      if (!type || !glob || !MIME_TYPE_RE.test(type) || type.startsWith(CUSTOM_MIME_PREFIX))
        continue;
      const m = /^\*\.([^*?[\]]+)$/.exec(glob);
      if (!m) continue;
      const caseSensitive = (flags ?? '').split(',').includes('cs');
      if (caseSensitive && m[1] !== m[1].toLowerCase()) continue;
      const ext = m[1].toLowerCase();
      const weight = Number(w) || 50;
      const cur = best.get(ext);
      if (!cur || weight > cur.weight) best.set(ext, { weight, types: [type] });
      else if (weight === cur.weight && !cur.types.includes(type)) cur.types.push(type);
    }
  }
  return new Map([...best].map(([ext, v]) => [ext, v.types]));
}

/**
 * The `MimeType=` list for `exts` (declaredFileExtensions output): each one's
 * system MIME types, or - for an extension the system does not know - our
 * customMimeType, also returned in `custom` so the caller defines it
 * (buildLinuxMimePackage).
 */
export function linuxMimeTypesFor(
  exts: readonly string[],
  globs: ReadonlyMap<string, readonly string[]>,
): { mimeTypes: string[]; custom: string[] } {
  const mimeTypes: string[] = [];
  const custom: string[] = [];
  for (const ext of exts) {
    const known = globs.get(ext);
    const types = known && known.length ? known : [customMimeType(ext)];
    if (!known || !known.length) custom.push(ext);
    for (const t of types) if (!mimeTypes.includes(t)) mimeTypes.push(t);
  }
  return { mimeTypes, custom };
}

/**
 * The file type's name (`.mine file`) as `<comment>` lines: the English one,
 * then one `xml:lang` line per other language - the file manager shows the
 * one of its locale, so no runtime language is needed.
 */
function mimeComments(ext: string): string {
  return LANGS.map((l) => {
    const text = translate(
      l.code,
      `.${ext} file`,
      `Fichier .${ext}`,
      `.${ext}-Datei`,
      `Archivo .${ext}`,
      `.${ext}ファイル`,
    );
    const lang = l.code === 'en' ? '' : ` xml:lang="${l.code}"`;
    return `    <comment${lang}>${text}</comment>\n`;
  }).join('');
}

/**
 * The shared-mime-info package (`<dataHome>/mime/packages/<name>.xml`) defining
 * our MIME type for each unknown extension in `custom`, or null when there is
 * none (= remove the package). The glob's low weight lets a real definition the
 * system gains later win.
 */
export function buildLinuxMimePackage(custom: readonly string[]): string | null {
  if (custom.length === 0) return null;
  const types = custom.map(
    (ext) =>
      `  <mime-type type="${customMimeType(ext)}">\n` +
      mimeComments(ext) +
      `    <glob pattern="*.${ext}" weight="10"/>\n` +
      '  </mime-type>',
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">',
    ...types,
    '</mime-info>',
    '',
  ].join('\n');
}
