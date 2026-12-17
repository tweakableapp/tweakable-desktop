// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-identity.mjs - the ONE source of a Kit's identity for every packaging
// tool.
//
// A Kit's identity (`slug` + `name`, its only two fields) lives in the Kit
// root's `tweakable.json`, BESIDE the `core/` folder. The `slug` is the
// MARKETPLACE slug assigned by the website's admin, and it is the SAME string
// as the on-disk install namespace
// (`<dataRoot>/<slug>/cores/<major>`,
// `<dataRoot>/<slug>/apps/<appSlug>/<major>`) - so no packaging tool may bake a
// slug constant: it reads it here, and every produced name / path / envelope
// derives from it. The build refuses to run on a missing or malformed slug.
//
// Naming rule: the slug CARRIES the name, generated names add NO `tweakable-`
// prefix: bundle files are `<slug>-<version>-<os>-<arch>.<ext>`, the Linux
// hicolor icon / .desktop name and the Core's private userData dir are
// `<slug>-<major>`.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';

/**
 * A well-formed slug: the website's slug rule (lowercase, digits, hyphens; 1-64
 * chars). Shared with build-app.mjs for the App's own slug + its target Kit
 * slug.
 */
export const SLUG_RE = /^[a-z0-9-]{1,64}$/;

/**
 * Read + validate the Kit identity from `<coreRoot>/../tweakable.json`. Exits
 * the process with a clear message on a missing file / unparsable JSON /
 * malformed slug (a build must never proceed on a guessed identity).
 * @param {string} coreRoot the core package dir (the Kit's `core/` folder)
 * @returns {{ slug: string, name: string, kitJsonPath: string }}
 */
export function readKitIdentity(coreRoot) {
  const kitJsonPath = path.join(coreRoot, '..', 'tweakable.json');
  if (!fs.existsSync(kitJsonPath)) {
    console.error(
      `ERROR: tweakable.json not found beside the core: ${kitJsonPath}\n` +
        `(the Kit's identity - slug + name - lives there; a submission carries it at its root)`,
    );
    process.exit(1);
  }
  let kit;
  try {
    kit = JSON.parse(fs.readFileSync(kitJsonPath, 'utf8'));
  } catch (err) {
    console.error(`ERROR: cannot parse ${kitJsonPath}: ${err?.message}`);
    process.exit(1);
  }
  const slug = kit?.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    console.error(
      `ERROR: ${kitJsonPath} must carry a well-formed "slug" matching ${SLUG_RE} (got ${JSON.stringify(slug)}).\n` +
        `The slug is the marketplace slug the admin assigned this Kit - edit tweakable.json to match it.`,
    );
    process.exit(1);
  }
  const name = typeof kit.name === 'string' && kit.name.trim() ? kit.name.trim() : slug;
  return { slug, name, kitJsonPath };
}

/**
 * `<slug>-<version>-<os>-<arch>.<ext>` - the bundle file name every OS
 * builder + signer agrees on.
 */
export function kitBundleName(slug, version, os, arch, ext) {
  return `${slug}-${version}-${os}-${arch}.${ext}`;
}

/**
 * The per-Kit App-payload extension BODY (no leading dot). It ALWAYS begins
 * with `tweakable`: a slug that already starts with `tweakable-` is used as-is,
 * otherwise `tweakable-` is prefixed (idempotent - never
 * `tweakable-tweakable-`). Ours: `tweakable-desktop`; a creator's
 * `creatorb-desktop-java` -> `tweakable-creatorb-desktop-java`. The file type
 * IS the Kit, so the OS routes an App to the right Kit's Core. MUST match the
 * core's `brandedKitExtension` (src/install-app.ts) and the website's
 * `appInstallerExtension` byte-for-byte. NB not reversible from the extension
 * alone - the authoritative target Kit slug is the payload envelope's
 * `targetKitSlug`.
 * @param {string} kitSlug
 * @returns {string}
 */
export function brandedKitExtension(kitSlug) {
  return kitSlug.startsWith('tweakable-') ? kitSlug : `tweakable-${kitSlug}`;
}

/**
 * The LICENSE text a Kit build places in its signed `.tweakable/` envelope -
 * the text the core shows and REQUIRES accepting at first launch. The accepted
 * text is kept as a per-app sha256, so this must be the real, byte-exact
 * license: any other text makes users accept the wrong one, and the next real
 * build changes the hash and asks every installed app again. Resolution:
 *   1. an explicit --license path (must exist), else
 *   2. the Kit's root LICENSE beside the core (`<coreRoot>/../LICENSE`).
 * Exits when neither exists. The returned path is the MAIN (English) file; its
 * `<path>.<lang>` translations beside it travel with it (copyLicenseSet below).
 * @param {string} coreRoot the core package dir
 * @param {string|null|undefined} explicit the --license value (or empty/null to
 *   auto-resolve)
 * @returns {string} absolute path to the license text to place
 */
export function resolveKitLicense(coreRoot, explicit) {
  if (explicit) {
    const p = path.resolve(explicit);
    if (!fs.existsSync(p)) {
      console.error(`ERROR: --license text not found: ${p}`);
      process.exit(1);
    }
    return p;
  }
  const rootLicense = path.join(coreRoot, '..', 'LICENSE');
  if (fs.existsSync(rootLicense)) {
    return rootLicense;
  }
  console.error(
    `ERROR: no license text found: no Kit root LICENSE (${rootLicense}) and no --license. A build must ` +
      "place the license for the core's first-launch acceptance gate.",
  );
  process.exit(1);
}

/**
 * The translations shipped beside a main license file: every `<main>.<lang>`
 * sibling (a lowercase 2-3 letter language code, e.g. `LICENSE.fr`), sorted by
 * lang. The license is ONE file per language - `LICENSE` is the English
 * default - and the Core shows the user the one in their language
 * (src/license-files.ts, the runtime twin of these helpers).
 * @param {string} mainPath
 * @returns {{ lang: string, file: string }[]}
 */
export function licenseTranslations(mainPath) {
  const dir = path.dirname(mainPath);
  const prefix = `${path.basename(mainPath)}.`;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith(prefix) && /^[a-z]{2,3}$/.test(n.slice(prefix.length)))
    .map((n) => ({ lang: n.slice(prefix.length), file: path.join(dir, n) }))
    .filter((t) => fs.statSync(t.file).isFile())
    .sort((a, b) => a.lang.localeCompare(b.lang));
}

/**
 * Copy a license SET into a build's envelope: the main file to `destMainPath` +
 * every translation to `<destMainPath>.<lang>`; a translation at the
 * destination that the source set lacks is removed.
 * @param {string} srcMainPath the main (English) license file
 * @param {string} destMainPath e.g. `<stage>/.tweakable/LICENSE`
 * @returns {string[]} the languages placed ('en' = the main file)
 */
export function copyLicenseSet(srcMainPath, destMainPath) {
  fs.mkdirSync(path.dirname(destMainPath), { recursive: true });
  fs.copyFileSync(srcMainPath, destMainPath);
  const shipped = licenseTranslations(srcMainPath);
  for (const t of shipped) fs.copyFileSync(t.file, `${destMainPath}.${t.lang}`);
  const keep = new Set(shipped.map((t) => t.lang));
  for (const stale of licenseTranslations(destMainPath)) {
    if (!keep.has(stale.lang)) fs.rmSync(stale.file, { force: true });
  }
  return ['en', ...shipped.map((t) => t.lang)];
}

/**
 * The on-disk apps folder name (appSlug) RESERVED for a Kit's bundled starter
 * app (mirrors the website's RESERVED_APP_SLUGS): EVERY Kit - ours or a
 * Creator's - installs its bundled starter under `starter-app`
 * (assertStarterManifest below expects it), so a listed App can never claim it
 * and an App-alone build refuses it. Our React Router peer
 * (`tweakable-react-starter-app`, listed on its own) is NOT bundled into any
 * Kit, so it reserves nothing.
 */
export const RESERVED_APP_SLUGS = new Set(['starter-app']);

/**
 * Reserved prefix for PERSONAL apps (a user's exported, unsigned app): the
 * receiving Core installs one under a `local-<name>` app slug so it can never
 * collide with an official/marketplace app. A listed/built App must therefore
 * never claim a slug in this namespace. Mirrors the website's
 * LOCAL_APP_SLUG_PREFIX.
 */
export const LOCAL_APP_SLUG_PREFIX = 'local-';

/**
 * Is `slug` barred as a LISTED App's marketplace slug? Its exact reserved name
 * (`starter-app`), or the personal `local-` namespace. Mirrors the website's
 * isReservedAppSlug.
 */
export function isReservedAppSlug(slug) {
  const v = String(slug ?? '').toLowerCase();
  return RESERVED_APP_SLUGS.has(v) || v.startsWith(LOCAL_APP_SLUG_PREFIX);
}

/**
 * `targetKit.majorVersion`: a positive integer written as a STRING ("1"), per
 * the manifest contract.
 */
export const MAJOR_VERSION_RE = /^[1-9][0-9]*$/;

// The paywall fact for a build. Whether a Kit/App is PAID - and the day its
// major first shipped (`proSince`, `YYYY-MM-DD`, what a Tweakable Pro serial is
// compared against) - is decided by the publisher and signed into the manifest
// at build time (licensing-marker.mjs). Sources, in order:
//   - the env variables TWEAKABLE_PAID (`1` / `true`) + TWEAKABLE_PRO_SINCE
//     (`YYYY-MM-DD`);
//   - for an APP, its own source manifest: `"licensing": { "paid": true,
//     "proSince": "YYYY-MM-DD" }` - the durable declaration in a paid app's
//     repository (update proSince when a new major ships).
// There is no price: the core only needs to know Pro (or the trial) is
// REQUIRED.

/**
 * The paid licensing of a build, or null when it is free.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {any} [manifest] the APP's tweakable.json (omit for a Kit)
 * @returns {{ paid: true, proSince: string | undefined } | null}
 */
export function paidLicensingFromEnv(env = process.env, manifest = undefined) {
  const raw = String(env.TWEAKABLE_PAID ?? '').toLowerCase();
  const envPaid = raw === '1' || raw === 'true';
  const declared = manifest?.licensing?.paid === true;
  if (!envPaid && !declared) return null;
  const proSince =
    String(env.TWEAKABLE_PRO_SINCE ?? '').trim() ||
    (typeof manifest?.licensing?.proSince === 'string' ? manifest.licensing.proSince.trim() : '');
  return { paid: true, proSince: proSince || undefined };
}

/**
 * The trial length a core build bakes (`__KIT_TRIAL_DAYS__`), from the
 * TWEAKABLE_TRIAL_DAYS env variable (a whole number of
 * days, 0 = already over), or null for the core's DEFAULT_TRIAL_DAYS. A DEV /
 * TEST knob only: a RELEASE build refuses it, since the length also sets the
 * Claude Code terminal's free trial on the free Kit (pro-features.ts
 * PRO_FEATURE_TRIALS) - a value left in the shell would ship every user a
 * wrong trial (0 = none at all).
 * @param {NodeJS.ProcessEnv} env
 * @param {{ release: boolean }} build
 * @returns {number | null}
 */
export function bakedTrialDaysFromEnv(env, { release }) {
  const raw = String(env.TWEAKABLE_TRIAL_DAYS ?? '').trim();
  if (raw === '') return null;
  const n = Number(raw);
  const days = Number.isFinite(n) && n >= 0 ? n : null;
  if (days !== null && release) {
    throw new Error(
      `release build: TWEAKABLE_TRIAL_DAYS=${raw} is a dev / test trial length - unset it ` +
        '(a release core uses the default trial length)',
    );
  }
  return days;
}

/**
 * Read + validate an APP's identity + target from its `tweakable.json`: `slug`
 * (the app's identity = its on-disk apps folder name (appSlug) = its
 * marketplace slug for a listed app) and the `targetKit` block -
 * `targetKit.slug` (the Kit whose Core it targets = the `<kitSlug>` install
 * namespace) + `targetKit.majorVersion` (the Core MAJOR it is guaranteed
 * compatible with, as a string like "1" - a major is the compatibility
 * promise: the app installs under `<kitSlug>/apps/<slug>/<major>/` and any
 * installed Core of that major runs it, unless its optional
 * `targetKit.minVersion` names a newer minor - build-app.mjs). All three
 * must be present + well-formed; a build never proceeds on a guessed
 * identity. The obsolete manifest fields `id`, `kitSlug` and `core.version`
 * are not read; their presence is reported as stale so an outdated manifest
 * gets fixed rather than half-read.
 * @param {string} appDir the app source dir holding tweakable.json
 * @returns {{ slug: string, kitSlug: string, coreMajor: number, manifest: any,
 *   manifestPath: string }}
 */
export function readAppIdentity(appDir) {
  const manifestPath = path.join(appDir, 'tweakable.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`ERROR: app manifest not found: ${manifestPath}`);
    process.exit(1);
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    console.error(`ERROR: cannot parse ${manifestPath}: ${err?.message}`);
    process.exit(1);
  }
  const slug = manifest?.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    console.error(
      `ERROR: ${manifestPath} must carry a well-formed "slug" matching ${SLUG_RE} (got ${JSON.stringify(slug)}).\n` +
        `The slug is the app's identity: its on-disk install appSlug and, for a listed app, the marketplace ` +
        `slug the admin assigned it - edit tweakable.json to match it.` +
        (manifest?.id !== undefined ? `\n(the old "id" field is no longer read - remove it)` : ''),
    );
    process.exit(1);
  }
  const stale = [];
  if (manifest?.kitSlug !== undefined) stale.push('"kitSlug" (now "targetKit.slug")');
  if (manifest?.core?.version !== undefined)
    stale.push('"core.version" (now "targetKit.majorVersion")');
  const staleNote = stale.length
    ? `\n(the old ${stale.join(' + ')} field(s) are no longer read - remove them)`
    : '';
  const targetKit = manifest?.targetKit;
  const kitSlug = targetKit?.slug;
  if (typeof kitSlug !== 'string' || !SLUG_RE.test(kitSlug)) {
    console.error(
      `ERROR: ${manifestPath} must carry a well-formed "targetKit.slug" matching ${SLUG_RE} (got ${JSON.stringify(kitSlug)}).\n` +
        `It names the Kit whose Core this app targets (the install namespace <dataRoot>/<kitSlug>/).` +
        staleNote,
    );
    process.exit(1);
  }
  const majorVersion = targetKit?.majorVersion;
  if (typeof majorVersion !== 'string' || !MAJOR_VERSION_RE.test(majorVersion)) {
    console.error(
      `ERROR: ${manifestPath} must carry "targetKit.majorVersion" as a string holding a positive integer, e.g. "1" ` +
        `(got ${JSON.stringify(majorVersion)}).\n` +
        `It is the MAJOR version of the target Kit's Core this app is guaranteed compatible with ` +
        `(the app installs under <dataRoot>/<kitSlug>/apps/<slug>/<major>/).` +
        staleNote,
    );
    process.exit(1);
  }
  const coreMajor = Number(majorVersion);
  if (staleNote) console.warn(`WARNING: ${manifestPath}${staleNote}`);
  return { slug, kitSlug, coreMajor, manifest, manifestPath };
}

/**
 * A Kit build ships its bundled starter under the reserved `appSlug`; the
 * starter's manifest must carry that very string as its `slug` (the Core keys
 * the app's private store by the appSlug), the Kit's own slug as
 * `targetKit.slug`, and THIS Core's major as `targetKit.majorVersion` (the
 * starter is built with the Core it ships beside, so any other major is a stale
 * manifest). Exits with a precise message otherwise.
 * @param {string} starterAppDir
 * @param {string} kitSlug the Kit's slug (root tweakable.json)
 * @param {string} appSlug the reserved on-disk appSlug the Kit installs the
 *   starter under
 * @param {number} coreMajor the Core's own MAJOR (package.json version)
 * @returns {{ slug: string, kitSlug: string, coreMajor: number, manifest: any,
 *   manifestPath: string }}
 */
export function assertStarterManifest(starterAppDir, kitSlug, appSlug, coreMajor) {
  const app = readAppIdentity(starterAppDir);
  if (app.slug !== appSlug) {
    console.error(
      `ERROR: ${app.manifestPath} "slug" is ${JSON.stringify(app.slug)} but the Kit installs its bundled ` +
        `starter under the reserved appSlug ${JSON.stringify(appSlug)} - they must be the same string.`,
    );
    process.exit(1);
  }
  if (app.kitSlug !== kitSlug) {
    console.error(
      `ERROR: ${app.manifestPath} "targetKit.slug" is ${JSON.stringify(app.kitSlug)} but this Kit's slug ` +
        `(root tweakable.json) is ${JSON.stringify(kitSlug)} - the bundled starter must target its own Kit.`,
    );
    process.exit(1);
  }
  if (app.coreMajor !== coreMajor) {
    console.error(
      `ERROR: ${app.manifestPath} "targetKit.majorVersion" is ${JSON.stringify(String(app.coreMajor))} but this ` +
        `Core's major is ${JSON.stringify(String(coreMajor))} - the bundled starter must target the Core it ships with.`,
    );
    process.exit(1);
  }
  return app;
}
