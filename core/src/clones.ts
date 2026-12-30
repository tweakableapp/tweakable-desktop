// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// clones.ts - the template + clone primitives.
//
// An installed app is an immutable `template/` seed plus its malleable copy (a
// CLONE) under `user-apps/<slug>/` - and it is the clone the Core builds, runs,
// and reshapes (never the template).
// An app runs ONE copy (pickAppCopy). This module owns the mechanical parts
// shared by every path that makes or lists a clone: the Core's app install
// materializing the initial clone (install-app.ts), the launch picking the copy
// to run (app-location.ts, apps-actions.ts, install-flow.ts), and the uninstall
// (uninstall.ts).
//
// The on-disk `<slug>` is a readable id derived from a display name at creation
// and then STABLE (the display name lives in core.db; the dir never moves).
// Slug rules: lowercase `[a-z0-9-]`, spaces/underscores -> `-`, other chars
// stripped, repeats collapsed, trimmed, capped; an empty result falls back to
// `app`; a collision gets a numeric suffix. `slugifyDisplayName` +
// `uniquifySlug` are PURE so they unit-test directly; the fs helpers do the
// copy + discovery. Registration (the core.db `CloneMeta` + history init) is
// the CALLER's job - this module never touches core.db, so it stays testable
// without a DB and reusable from the installer.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { type Translate, translator } from './i18n';

/**
 * The slug length cap. Comfortably under app-location's CLONE_SLUG_RE 64-char
 * limit, so a slugified name is always a valid clone slug (isValidCloneSlug).
 */
const MAX_SLUG_LEN = 48;
/**
 * The fallback when a display name slugifies to nothing (e.g. all-emoji /
 * all-punctuation).
 */
const FALLBACK_SLUG = 'app';

/**
 * Slugify a clone's display name into a stable on-disk `<slug>`: lowercase, map
 * whitespace + underscores to `-`, strip anything outside `[a-z0-9-]`, collapse
 * repeated `-`, trim leading/trailing `-`, and cap the length (re-trimming a
 * trailing `-` the cap may expose). An empty result falls back to `app`. The
 * output always satisfies app-location.isValidCloneSlug.
 */
export function slugifyDisplayName(name: string): string {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-') // whitespace + underscores become hyphens
    .replace(/[^a-z0-9-]+/g, '') // drop everything else (accents already lost to lowercasing latin)
    .replace(/-+/g, '-') // collapse runs of hyphens
    .replace(/^-+|-+$/g, '') // trim leading/trailing hyphens
    .slice(0, MAX_SLUG_LEN)
    .replace(/-+$/g, ''); // the slice may have left a trailing hyphen
  return slug || FALLBACK_SLUG;
}

/**
 * Make `base` unique against the slugs already `taken`: return `base` if free,
 * else the first free `base-2`, `base-3`, ... . Pure - `taken` is any iterable
 * of existing slugs (e.g. the on-disk clone dirs). The numeric suffix can push
 * a near-cap base slightly over MAX_SLUG_LEN; that is fine (still well under
 * isValidCloneSlug's 64), and keeping the readable base intact matters more
 * than the cap.
 */
export function uniquifySlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * The clone slugs already present on disk under a `user-apps/` root - the dir
 * names that hold a `tweakable.json` (a real clone work tree). Fail-soft: a
 * missing/unreadable root yields []. Used to uniquify a new slug and to list
 * existing clones.
 */
export function listCloneSlugs(userAppsRoot: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userAppsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((name) => fs.existsSync(path.join(userAppsRoot, name, 'tweakable.json')));
}

/**
 * The ONE copy an app runs (an app has a single malleable copy): `main` when
 * present, else the first by name (a copy folder made under another name, e.g.
 * by hand), else null. Pure.
 */
export function pickAppCopy(slugs: readonly string[]): string | null {
  if (slugs.includes('main')) return 'main';
  return [...slugs].sort()[0] ?? null;
}

/**
 * The `version` field of a template's `tweakable.json`, or null if
 * unreadable/absent. Provenance for a clone's `fromTemplateVersion`. Never
 * throws.
 */
export function readTemplateVersion(templateDir: string): string | null {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(templateDir, 'tweakable.json'), 'utf8'),
    ) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

/**
 * The metadata to seed for a clone registered for the FIRST time. Structurally
 * a shell-config `CloneMeta` (kept structural, not imported, so clones.ts stays
 * DB-free and DB-test-free).
 */
export interface InitialCloneMeta {
  displayName: string;
  createdAt: number;
  fromTemplateVersion: string | null;
}

/**
 * The `CloneMeta` record to seed when a clone is registered for the FIRST time
 * (install-flow.ts). The install materializes a clone's DIRECTORY but never
 * touches core.db, so a freshly-installed clone has no metadata; this fills the
 * honest defaults: the display name starts as the on-disk `<slug>`, created-at
 * is `now`, and the source template version is read from the sibling
 * `template/` for "made from vX" provenance (null if unreadable). Pure but for
 * reading the template manifest, so it unit-tests directly.
 */
export function buildInitialCloneMeta(
  slug: string,
  templateDir: string,
  now: number,
): InitialCloneMeta {
  return {
    displayName: slug,
    createdAt: now,
    fromTemplateVersion: readTemplateVersion(templateDir),
  };
}

export interface CreateCloneOptions {
  /**
   * The immutable template seed to copy FROM
   * (`…/apps/<appId>/<major>/template`).
   */
  templateDir: string;
  /**
   * The clones parent to copy INTO (`…/apps/<appId>/<major>/user-apps`).
   * Created if absent.
   */
  userAppsRoot: string;
  /**
   * The clone's display name; slugified (then uniquified against existing
   * clones) for the dir name.
   */
  displayName: string;
  /**
   * The language of the errors when they reach the user (the launch's error
   * box); English when absent (the installer's technical detail, a log).
   */
  context?: Translate;
}

export interface CloneCreation {
  /**
   * The stable on-disk slug chosen for the clone (unique within the app).
   */
  slug: string;
  /**
   * The absolute path of the new clone work tree (`…/user-apps/<slug>`).
   */
  cloneDir: string;
  /**
   * The template version copied from (for the clone's `fromTemplateVersion`
   * record), or null.
   */
  templateVersion: string | null;
}

/**
 * Copy the template into a NEW clone work tree under `user-apps/`, returning
 * the chosen slug + path.
 * PURELY the filesystem step: the caller registers the clone (core.db
 * `CloneMeta`, history init) afterward - reusing the existing "history absent
 * -> adopt the work tree" launch path - so this stays DB-free and reusable from
 * the installer. Throws if the template does not exist (a clone must have a
 * seed) or the destination slug already exists (never clobber a clone).
 */
export function createCloneFromTemplate(opts: CreateCloneOptions): CloneCreation {
  const { templateDir, userAppsRoot, displayName } = opts;
  const context = opts.context ?? translator('en');
  if (!fs.existsSync(path.join(templateDir, 'tweakable.json'))) {
    throw new Error(
      context.t(
        `Cannot create a clone: no template found at ${templateDir}`,
        `Impossible de créer une copie : aucun modèle trouvé dans ${templateDir}`,
        `Kopie kann nicht erstellt werden: keine Vorlage unter ${templateDir} gefunden`,
        `No se puede crear una copia: no se encontró ninguna plantilla en ${templateDir}`,
        `コピーを作成できません：${templateDir}にテンプレートが見つかりません`,
      ),
    );
  }
  const slug = uniquifySlug(slugifyDisplayName(displayName), listCloneSlugs(userAppsRoot));
  const cloneDir = path.join(userAppsRoot, slug);
  if (fs.existsSync(cloneDir)) {
    // slug came from listCloneSlugs (tweakable.json-bearing dirs only), so this
    // only trips on a stray non-clone dir squatting the name - refuse rather
    // than overwrite it.
    throw new Error(
      context.t(
        `Cannot create a clone: ${cloneDir} already exists`,
        `Impossible de créer une copie : ${cloneDir} existe déjà`,
        `Kopie kann nicht erstellt werden: ${cloneDir} existiert bereits`,
        `No se puede crear una copia: ${cloneDir} ya existe`,
        `コピーを作成できません：${cloneDir}はすでに存在します`,
      ),
    );
  }
  fs.mkdirSync(userAppsRoot, { recursive: true });
  // A template is pure source (no node_modules / build output), so a plain
  // recursive copy is the whole clone. The clone's private store
  // (history/dist/scratch) is created separately, keyed per clone.
  fs.cpSync(templateDir, cloneDir, { recursive: true });
  return { slug, cloneDir, templateVersion: readTemplateVersion(templateDir) };
}

/**
 * The installed app SOURCE dirs for THIS core's major, under the apps root
 * (`<kitSlug>/apps`). The layout is app-identity-first then major
 * (`<appSlug>/<major>`), which under the template + clone model holds a
 * `template/` seed + a `user-apps/` tree of clones.
 * We discover LAUNCHABLE CLONES: for each `<appSlug>/<major>/user-apps/<slug>/`
 * work tree that has a `tweakable.json`, return its path. The immutable
 * `template/` seed is never a `user-apps/` entry, so it is excluded for free.
 * Used by the launch's packaged-mode discovery (install-flow.ts resolveAppDir,
 * launch-forward.ts). A missing/unreadable dir at any level yields [] for that
 * level (fail-closed to "no installed app"), never a throw.
 */
export function listInstalledAppDirs(appsRoot: string, major: number): string[] {
  const readDirs = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return [];
    }
  };
  const clones: string[] = [];
  for (const appEntry of readDirs(appsRoot)) {
    const userAppsRoot = path.join(appsRoot, appEntry.name, String(major), 'user-apps');
    for (const cloneEntry of readDirs(userAppsRoot)) {
      const cloneDir = path.join(userAppsRoot, cloneEntry.name);
      if (fs.existsSync(path.join(cloneDir, 'tweakable.json'))) clones.push(cloneDir);
    }
  }
  return clones;
}
