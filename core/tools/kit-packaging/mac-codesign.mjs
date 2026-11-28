// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mac-codesign.mjs - Apple code signing for the macOS Kit build, shared by the
// two places that sign:
//
//   - build-mac-kit.mjs: every Mach-O program and library INSIDE the Core
//     .app, inside-out (the deepest first, the .app itself last), after the
//     build has edited the bundle (Info.plist, native trim, embedded payload);
//   - make-mac-dmg.mjs: the .dmg, then Apple's notarization + the staple.
//
// Two setups, picked by the environment (macSignConfig):
//
//   none      TWEAKABLE_MAC_SIGN_IDENTITY unset: AD-HOC signatures (`-`), no
//             hardened runtime - what a local build has always had (Apple
//             Silicon runs only signed code). Nothing leaves the machine.
//   identity  TWEAKABLE_MAC_SIGN_IDENTITY = a code-signing identity of the
//             keychain (its name, e.g. "Developer ID Application: <name>
//             (<team>)", or its SHA-1 hash): the hardened runtime + the
//             entitlements below on every program. A "Developer ID
//             Application" identity also gets a secure timestamp and is for
//             a RELEASE build only (the callers check). Any other identity
//             (a self-signed one, to test the signed shape before the Apple
//             account exists) is a TEST setup: no timestamp, and - having no
//             Team ID - library validation off (see MAC_ENTITLEMENTS).
//
//   TWEAKABLE_MAC_NOTARY_PROFILE  the `xcrun notarytool store-credentials`
//             keychain profile: set, make-mac-dmg.mjs notarizes + staples the
//             .dmg (Developer ID only). No password is stored anywhere else.
//
// A program that already carries another publisher's Developer ID signature
// with the hardened runtime (the official node, signed by the Node.js
// project, with its own entitlements) keeps it, as on Windows.
//==============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The entitlements per role, the hardened-runtime exceptions each program
 * needs (docs/building-and-signing-macos.md section 6). Only Electron's own
 * minimum: V8's JIT for the core and its GPU / renderer / utility helpers,
 * and the plugin helper's pair (Electron's default). Every other program
 * (the toolbox, node-pty's spawn-helper, the native addons, the frameworks)
 * gets none. The bundled node keeps its own (it loads the native addons an
 * app builds on the device: library validation is off THERE, not in the
 * core). No App Sandbox (`com.apple.security.inherit` is an App Sandbox key),
 * no camera / microphone / Apple Events: the core uses none.
 */
export const MAC_ENTITLEMENTS = {
  main: ['com.apple.security.cs.allow-jit'],
  helper: ['com.apple.security.cs.allow-jit'],
  plugin: [
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation',
  ],
};

/**
 * Added to the core + helpers by a TEST identity only: with no Team ID,
 * library validation would refuse Electron's own framework (signed by the
 * same test identity, but "no Team ID" never matches). A Developer ID build
 * never has it.
 */
export const TEST_IDENTITY_EXTRA = 'com.apple.security.cs.disable-library-validation';

/**
 * The prefix of Apple's distribution-outside-the-App-Store certificate name.
 */
const DEVELOPER_ID_PREFIX = 'Developer ID Application:';

/**
 * The signing setup the environment describes: null = ad-hoc (no identity),
 * else `{ identity, name, hash, developerId, teamId, notaryProfile }`. Throws
 * when the identity is not in the keychain (or matches several), or when a
 * notary profile is set without a Developer ID identity, so a release never
 * falls back to ad-hoc by mistake. `findIdentities` is a seam for the unit
 * test.
 */
export function macSignConfig(env = process.env, { findIdentities = keychainIdentities } = {}) {
  const wanted = (env.TWEAKABLE_MAC_SIGN_IDENTITY || '').trim();
  const notaryProfile = (env.TWEAKABLE_MAC_NOTARY_PROFILE || '').trim() || null;
  if (!wanted) {
    if (notaryProfile) {
      throw new Error(
        'Apple signing: TWEAKABLE_MAC_NOTARY_PROFILE is set but TWEAKABLE_MAC_SIGN_IDENTITY is not ' +
          '(notarization needs a Developer ID signature)',
      );
    }
    return null;
  }
  const all = findIdentities();
  const exact = all.filter((i) => i.hash === wanted.toUpperCase() || i.name === wanted);
  const matches = exact.length ? exact : all.filter((i) => i.name.includes(wanted));
  if (matches.length === 0) {
    throw new Error(
      `Apple signing: no code-signing identity "${wanted}" in the keychain ` +
        `(security find-identity -p codesigning lists ${all.length})`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Apple signing: "${wanted}" matches ${matches.length} identities - give its SHA-1 hash:\n` +
        matches.map((i) => `  ${i.hash} "${i.name}"`).join('\n'),
    );
  }
  const { name, hash } = matches[0];
  const developerId = name.startsWith(DEVELOPER_ID_PREFIX);
  const teamId = developerId ? (/\(([A-Z0-9]{10})\)$/.exec(name)?.[1] ?? null) : null;
  if (notaryProfile && !developerId) {
    throw new Error(
      `Apple signing: notarization needs a "${DEVELOPER_ID_PREFIX} ..." identity, not "${name}"`,
    );
  }
  return { identity: hash, name, hash, developerId, teamId, notaryProfile };
}

/**
 * A one-line description of a setup for the build log.
 */
export function describeMacConfig(config) {
  if (!config) return 'ad-hoc (no TWEAKABLE_MAC_SIGN_IDENTITY)';
  const kind = config.developerId ? 'Developer ID' : 'TEST identity';
  const notary = config.notaryProfile ? `, notary profile ${config.notaryProfile}` : '';
  return `${kind} "${config.name}"${notary}`;
}

/**
 * Parse `security find-identity -p codesigning` output into `{ hash, name }`
 * (every identity listed, valid or not: codesign itself decides).
 */
export function parseIdentities(text) {
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"/gm)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ hash: m[1], name: m[2] });
  }
  return out;
}

function keychainIdentities() {
  const text = execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
  return parseIdentities(text);
}

/**
 * True when `file` is a Mach-O: a thin 32/64-bit one, or a fat (universal)
 * one - whose 0xcafebabe magic a Java class file shares, told apart by the
 * architecture count (a class file's version is far larger).
 */
export function isMachO(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(8);
    if (fs.readSync(fd, head, 0, 8, 0) < 8) return false;
    const le = head.readUInt32LE(0);
    if (le === 0xfeedfacf || le === 0xfeedface) return true;
    const be = head.readUInt32BE(0);
    if (be === 0xcafebabe || be === 0xcafebabf) {
      const count = head.readUInt32BE(4);
      return count > 0 && count < 20;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The role of a bundle, which picks its entitlements: the core (`main`), an
 * Electron helper (`helper`, the plugin one `plugin`), a framework (none).
 */
export function bundleRole(bundlePath, appPath) {
  if (path.resolve(bundlePath) === path.resolve(appPath)) return 'main';
  const base = path.basename(bundlePath);
  if (base.endsWith('.framework')) return null;
  if (/ Helper \(Plugin\)\.app$/.test(base)) return 'plugin';
  if (/ Helper( \([^)]+\))?\.app$/.test(base)) return 'helper';
  return null;
}

/**
 * The signing plan of a .app: every nested Mach-O file and bundle, deepest
 * first, the .app itself last - so each signature seals what is inside it.
 * A bundle's main executable is signed WITH its bundle (codesign signs it
 * when it signs the bundle), never on its own. Symlinks are skipped (the
 * framework's `Versions/Current` links point at what is signed anyway).
 * Each step: `{ path, kind: 'file' | 'bundle', role }`. `exeOf` reads a
 * bundle's CFBundleExecutable (a seam for the unit test).
 */
export function planMacSigning(appPath, { exeOf = bundleExecutable } = {}) {
  const files = [];
  const bundles = [];
  const mainExes = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.app') || entry.name.endsWith('.framework')) {
          bundles.push(full);
          const exe = bundleMainExecutable(full, exeOf);
          if (exe) mainExes.add(exe);
        }
        walk(full);
      } else if (entry.isFile() && isMachO(full)) {
        files.push(full);
      }
    }
  };
  walk(appPath);
  mainExes.add(bundleMainExecutable(appPath, exeOf));

  const depth = (p) => p.split(path.sep).length;
  const steps = [
    ...files.filter((f) => !mainExes.has(f)).map((p) => ({ path: p, kind: 'file', role: null })),
    ...bundles.map((p) => ({ path: p, kind: 'bundle', role: bundleRole(p, appPath) })),
  ];
  steps.sort((a, b) => depth(b.path) - depth(a.path) || a.path.localeCompare(b.path));
  steps.push({ path: appPath, kind: 'bundle', role: 'main' });
  return steps;
}

/**
 * A bundle's main executable path: an app's
 * Contents/MacOS/<CFBundleExecutable>, a framework's
 * Versions/<version>/<name>; null when there is none.
 */
function bundleMainExecutable(bundle, exeOf) {
  if (bundle.endsWith('.framework')) {
    const name = path.basename(bundle, '.framework');
    const versions = path.join(bundle, 'Versions');
    if (!fs.existsSync(versions)) return path.join(bundle, name);
    for (const v of fs.readdirSync(versions, { withFileTypes: true })) {
      if (v.isDirectory() && !v.isSymbolicLink()) {
        const exe = path.join(versions, v.name, name);
        if (fs.existsSync(exe)) return exe;
      }
    }
    return null;
  }
  const exe = exeOf(bundle);
  return exe ? path.join(bundle, 'Contents', 'MacOS', exe) : null;
}

function bundleExecutable(bundle) {
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  if (!fs.existsSync(plist)) return null;
  try {
    return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', plist], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The entitlement keys of a role under a setup (null = none): a TEST
 * identity adds TEST_IDENTITY_EXTRA to the core + helpers. Ad-hoc signs
 * without the hardened runtime, so it needs none.
 */
export function entitlementsFor(role, config) {
  if (!config || !role) return null;
  const keys = [...MAC_ENTITLEMENTS[role]];
  if (!config.developerId && role !== 'plugin' && !keys.includes(TEST_IDENTITY_EXTRA)) {
    keys.push(TEST_IDENTITY_EXTRA);
  }
  return keys;
}

/**
 * An entitlements plist (every key set to true).
 */
export function entitlementsPlist(keys) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...keys.flatMap((k) => [`  <key>${k}</key>`, '  <true/>']),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * codesign's arguments for one step. Ad-hoc: `--sign -` only. An identity:
 * the hardened runtime (`--options runtime`), the entitlements file when
 * the role has some, and a secure timestamp for a Developer ID (Apple's
 * notarization requires it; a test identity skips the network call).
 */
export function codesignArgs(config, step, entitlementsFile = null) {
  if (!config) return ['--force', '--sign', '-', step.path];
  const args = ['--force', '--sign', config.identity, '--options', 'runtime'];
  args.push(config.developerId ? '--timestamp' : '--timestamp=none');
  if (entitlementsFile) args.push('--entitlements', entitlementsFile);
  args.push(step.path);
  return args;
}

/**
 * What `codesign -dvv` says of a file: `{ signed, adhoc, runtime,
 * authority }` (authority = the leaf certificate's name, or null).
 */
export function parseCodesignDisplay(text) {
  if (/code object is not signed at all/.test(text)) {
    return { signed: false, adhoc: false, runtime: false, authority: null };
  }
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(text)?.[1] ?? '';
  return {
    signed: true,
    adhoc: /Signature=adhoc/.test(text) || flags.split(',').includes('adhoc'),
    runtime: flags.split(',').includes('runtime'),
    authority: /^Authority=(.+)$/m.exec(text)?.[1] ?? null,
  };
}

/**
 * A program's stdout, or - when it fails - its stdout + stderr (the caller
 * reads the failure from the text).
 */
function spawnText(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return `${e.stdout || ''}${e.stderr || ''}`;
  }
}

/**
 * True when a file keeps the signature it already has: another publisher's
 * Developer ID with the hardened runtime that still verifies (the official
 * node). Our own identity's signature is redone (the file may have changed).
 */
export function keepsUpstreamSignature(file, config, { display, verify } = {}) {
  const info = parseCodesignDisplay((display ?? readDisplay)(file));
  if (!info.signed || info.adhoc || !info.runtime || !info.authority) return false;
  if (!info.authority.startsWith(DEVELOPER_ID_PREFIX)) return false;
  if (config && info.authority === config.name) return false;
  return (verify ?? verifyQuiet)(file);
}

/**
 * `codesign -dvv` of a file: its details go to stderr, so both streams are
 * merged (an unsigned file exits non-zero and says so).
 */
function readDisplay(file) {
  try {
    return execFileSync('/bin/sh', ['-c', '/usr/bin/codesign -dvv "$1" 2>&1', 'sh', file], {
      encoding: 'utf8',
    });
  } catch (e) {
    return `${e.stdout || ''}${e.stderr || ''}`;
  }
}

function verifyQuiet(file) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', file], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sign a whole .app inside-out (planMacSigning), then verify it: the bundle
 * deep + strict, and every loose program on its own (a deep check does not
 * open the files under Resources/). With an identity, every signature we
 * made must carry the hardened runtime (notarization refuses one without).
 * Returns `{ signed, kept }` (counts). Throws on the first failure.
 */
export function signMacApp(appPath, config, { log = console.log } = {}) {
  const steps = planMacSigning(appPath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakable-entitlements-'));
  const plistFor = new Map();
  const entitlementsFile = (role) => {
    const keys = entitlementsFor(role, config);
    if (!keys) return null;
    const id = keys.join(',');
    if (!plistFor.has(id)) {
      const file = path.join(tmp, `${role}.plist`);
      fs.writeFileSync(file, entitlementsPlist(keys));
      plistFor.set(id, file);
    }
    return plistFor.get(id);
  };
  let signed = 0;
  const kept = [];
  try {
    for (const step of steps) {
      const shown = path.relative(path.dirname(appPath), step.path);
      if (step.kind === 'file' && keepsUpstreamSignature(step.path, config)) {
        kept.push(step.path);
        log(`[mac-sign] ${shown}: already signed (${readAuthority(step.path)}), kept`);
        continue;
      }
      // Quiet on success (codesign notes "replacing existing signature" for
      // each file); its own words on a failure.
      try {
        execFileSync('/usr/bin/codesign', codesignArgs(config, step, entitlementsFile(step.role)), {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        throw new Error(`codesign failed on ${shown}:\n${e.stderr || e.message}`, { cause: e });
      }
      signed++;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], {
    stdio: 'inherit',
  });
  for (const step of steps) {
    if (step.kind !== 'file') continue;
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', step.path], { stdio: 'inherit' });
    if (config && !kept.includes(step.path)) {
      const info = parseCodesignDisplay(readDisplay(step.path));
      if (!info.runtime) {
        throw new Error(`Apple signing: ${step.path} has no hardened runtime after signing`);
      }
    }
  }
  return { signed, kept: kept.length };
}

function readAuthority(file) {
  return parseCodesignDisplay(readDisplay(file)).authority ?? 'unknown';
}

/**
 * Sign the .dmg itself (no hardened runtime: an image is not a program).
 * Developer ID: with a secure timestamp.
 */
export function signDmg(dmg, config) {
  execFileSync(
    '/usr/bin/codesign',
    [
      '--force',
      '--sign',
      config.identity,
      config.developerId ? '--timestamp' : '--timestamp=none',
      dmg,
    ],
    { stdio: 'inherit' },
  );
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', dmg], { stdio: 'inherit' });
}

/**
 * Notarize `file` with Apple (notarytool, waits for the verdict), then staple
 * the ticket to it and check Gatekeeper accepts it. On a refusal, prints
 * Apple's log (which file, which problem) and throws. Stapling changes the
 * bytes: our ring signature comes AFTER this.
 */
export function notarizeAndStaple(file, config, { log = console.log } = {}) {
  const profile = ['--keychain-profile', config.notaryProfile];
  log(`[mac-notary] submitting ${path.basename(file)} to Apple (waits for the verdict)...`);
  const raw = spawnText('/usr/bin/xcrun', [
    'notarytool',
    'submit',
    file,
    ...profile,
    '--wait',
    '--output-format',
    'json',
  ]);
  const result = parseNotaryResult(raw);
  if (result.status !== 'Accepted') {
    if (result.id) {
      log(spawnText('/usr/bin/xcrun', ['notarytool', 'log', result.id, ...profile]));
    }
    throw new Error(
      `Apple notarization: ${result.status || 'no verdict'}${result.message ? ` (${result.message})` : ''}` +
        `${result.id ? `, submission ${result.id}` : ''}\n${result.id ? '' : raw}`,
    );
  }
  log(`[mac-notary] accepted (submission ${result.id}); stapling...`);
  execFileSync('/usr/bin/xcrun', ['stapler', 'staple', file], { stdio: 'inherit' });
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', file], { stdio: 'inherit' });
  execFileSync(
    '/usr/sbin/spctl',
    ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', file],
    { stdio: 'inherit' },
  );
}

/**
 * notarytool's JSON verdict (`{ id, status, message }`); the last JSON
 * object of the output (progress lines may come first).
 */
export function parseNotaryResult(text) {
  const start = text.lastIndexOf('\n{');
  const json = text.slice(start >= 0 ? start + 1 : text.indexOf('{'));
  try {
    const r = JSON.parse(json);
    return { id: r.id ?? null, status: r.status ?? null, message: r.message ?? null };
  } catch {
    return { id: null, status: null, message: null };
  }
}
