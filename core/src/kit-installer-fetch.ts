// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// kit-installer-fetch.ts - gets the Kit's own installer for a given system, to
// put in an export "with the Kit" (one download = the Kit + the app): asks the
// website which installer is the newest of this core's major, checks that
// answer's signature, downloads the file, checks its bytes, and keeps it in a
// cache so that the next export downloads nothing.
//
// The website is not trusted: the core rebuilds the signed manifest from what
// it ASKED for (slug, system, processor) and what the website answered
// (version, hash, size), and the signature over it must come from the core's
// own key ring (artifact-verifier.ts). A wrong answer therefore fails before
// anything is downloaded, and a file whose bytes are not the signed ones is
// never kept. The download address is built here, never taken from the answer.
//
// Electron-free: the caller gives the website, the fetch and the cache folder.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { verifyCanonicalSignature, type VerifyFailureReason } from './artifact-verifier';
import { DOWNLOAD_STALL_MS, downloadFile, isSha256Hex } from './agent-download';
import { errorText } from './error-text';
import {
  buildKitArtifactManifest,
  canonicalManifestString,
  KIT_ARTIFACT_MANIFEST_KIND,
  SIGNATURE_SIDECAR_SUFFIX,
  type KitArtifactManifest,
  type KitSignature,
  type KitSigningPublicKey,
} from './signing-manifest';
import { compareVersions } from './version-compare';

/**
 * The largest installer accepted (the real ones are a few hundred MB).
 */
const KIT_INSTALLER_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * How long the website has to answer "which installer".
 */
const ASK_TIMEOUT_MS = 30_000;

/**
 * The installer wanted: which Kit, for which system and processor (the
 * website's names: linux / win / macos, x64 / arm64 / universal), of which
 * major.
 */
export interface KitInstallerTarget {
  slug: string;
  os: string;
  arch: string;
  major: number;
}

/**
 * An installer the core may use: its signed identity (version, hash, size)
 * and the signature, already checked against the key ring.
 */
export interface KitInstallerInfo {
  manifest: KitArtifactManifest;
  signature: KitSignature;
}

/**
 * Why no installer was obtained: `detail` is for the log, the reason is what
 * the screen words.
 * - network: the website could not be reached, or the download broke;
 * - not-found: the website has no such installer;
 * - bad-answer: the answer is not the expected shape;
 * - wrong-major: the newest installer is of another major;
 * - not-signed: the signature is missing or is not from the core's key ring;
 * - wrong-bytes: the file is not the signed one (size or hash).
 */
export type KitInstallerFailure = {
  ok: false;
  reason: 'network' | 'not-found' | 'bad-answer' | 'wrong-major' | 'not-signed' | 'wrong-bytes';
  detail: string;
};

/**
 * Whether an answer is a failure rather than an installer (KitInstallerInfo
 * has no `ok`: it is also the signature record written beside the file).
 */
export function isKitInstallerFailure(
  value: KitInstallerInfo | KitInstallerFailure,
): value is KitInstallerFailure {
  return 'ok' in value && value.ok === false;
}

/**
 * Write an installer's signature record beside `file`
 * (SIGNATURE_SIDECAR_SUFFIX).
 */
export function writeKitInstallerRecord(file: string, info: KitInstallerInfo): void {
  fs.writeFileSync(file + SIGNATURE_SIDECAR_SUFFIX, JSON.stringify(info, null, 2) + '\n');
}

/**
 * Where an installer comes from: the website, the fetch, the cache folder.
 */
export interface KitInstallerDeps {
  /**
   * The website, no trailing slash (web-links.ts `siteUrl`).
   */
  site: string;
  fetchImpl: typeof fetch;
  /**
   * The folder the installers are kept in (created when missing).
   */
  cacheDir: string;
  /**
   * The trusted keys; default: the core's embedded ring.
   */
  ring?: KitSigningPublicKey[];
  /**
   * A download with no data for this long is aborted (default: a minute).
   */
  stallMs?: number;
  /**
   * The download's progress lines (the size, then tenths).
   */
  onOutput?: (text: string) => void;
}

/**
 * The extension of the Kit's installer for a system: a self-installing `.exe`
 * on Windows, a `.dmg` on macOS, a `.tar.gz` on Linux (the extension the
 * website publishes it with).
 */
export function kitInstallerExtension(os: string): 'exe' | 'dmg' | 'tar.gz' {
  return os === 'win' ? 'exe' : os === 'macos' ? 'dmg' : 'tar.gz';
}

/**
 * The installer's file name, in the cache and in a bundle:
 * `<slug>-<version>-<os>-<arch>.<ext>` (the name the website's download has).
 */
export function kitInstallerFileName(manifest: KitArtifactManifest): string {
  const { slug, version, os, arch } = manifest;
  return `${slug}-${version}-${os}-${arch}.${kitInstallerExtension(os)}`;
}

/**
 * A slug / system / processor name that is safe in a URL and in a file name.
 */
function isPlainName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/.test(name);
}

/**
 * The failure for a signature the key ring refused.
 */
function notSigned(reason: VerifyFailureReason, detail?: string): KitInstallerFailure {
  return { ok: false, reason: 'not-signed', detail: detail ? `${reason}: ${detail}` : reason };
}

/**
 * The checked installer described by `version` / `sha256` / `size` /
 * `signature` (the website's answer, or a cache record) for this target: the
 * manifest is rebuilt from the target, so a signature made for another Kit,
 * system or processor does not verify.
 */
function checkedInfo(
  target: KitInstallerTarget,
  fields: { version: unknown; sha256: unknown; size: unknown; signature: unknown },
  ring: KitSigningPublicKey[] | undefined,
): KitInstallerInfo | KitInstallerFailure {
  const { version, sha256, size } = fields;
  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof sha256 !== 'string' ||
    !isSha256Hex(sha256) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > KIT_INSTALLER_MAX_BYTES
  ) {
    return { ok: false, reason: 'bad-answer', detail: 'version, sha256 or size' };
  }
  if (Number(version.split('.')[0]) !== target.major) {
    return {
      ok: false,
      reason: 'wrong-major',
      detail: `version ${version}, wanted major ${target.major}`,
    };
  }
  const manifest = buildKitArtifactManifest({
    slug: target.slug,
    version,
    os: target.os,
    arch: target.arch,
    sha256,
    size,
  });
  const signature = fields.signature as KitSignature | null | undefined;
  const verified = verifyCanonicalSignature(canonicalManifestString(manifest), signature, ring);
  if (!verified.ok) return notSigned(verified.reason, verified.detail);
  return { manifest, signature: signature as KitSignature };
}

/**
 * Ask the website for the newest installer of this target's major, and check
 * its signature. Nothing is downloaded yet: the size it gives is the signed
 * one, fit for a consent card.
 */
export async function askKitInstaller(
  target: KitInstallerTarget,
  deps: Pick<KitInstallerDeps, 'site' | 'fetchImpl' | 'ring'>,
): Promise<KitInstallerInfo | KitInstallerFailure> {
  if (![target.slug, target.os, target.arch].every(isPlainName)) {
    return { ok: false, reason: 'bad-answer', detail: 'the slug, system or processor asked for' };
  }
  const query = new URLSearchParams({
    os: target.os,
    arch: target.arch,
    major: String(target.major),
  });
  const url = `${deps.site}/api/kits/${target.slug}/resolve?${query.toString()}`;
  let text: string;
  try {
    const res = await deps.fetchImpl(url, {
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'not-found', detail: 'the website has no such installer' };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'network', detail: `the website answered ${res.status}` };
    }
    text = await res.text();
  } catch (err) {
    return { ok: false, reason: 'network', detail: errorText(err) };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = null;
  }
  if (!answer || typeof answer !== 'object') {
    return { ok: false, reason: 'bad-answer', detail: 'not a JSON object' };
  }
  const a = answer as Record<string, unknown>;
  return checkedInfo(
    target,
    { version: a.version, sha256: a.sha256, size: a.size_bytes, signature: a.signature },
    deps.ring,
  );
}

/**
 * The sha256 (hex) of a file, read as a stream: an installer is too large to
 * hold in memory.
 */
async function fileSha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Whether `file` holds exactly the signed bytes (size, then hash).
 */
async function isSignedFile(file: string, manifest: KitArtifactManifest): Promise<boolean> {
  try {
    if (fs.statSync(file).size !== manifest.size) return false;
    return (await fileSha256(file)) === manifest.sha256;
  } catch {
    return false;
  }
}

/**
 * The cache's copy of this installer, or null when it has none - a file there
 * that is not the signed one is removed.
 */
export async function cachedKitInstaller(
  info: KitInstallerInfo,
  cacheDir: string,
): Promise<string | null> {
  const file = path.join(cacheDir, kitInstallerFileName(info.manifest));
  if (!fs.existsSync(file)) return null;
  if (await isSignedFile(file, info.manifest)) return file;
  fs.rmSync(file, { force: true });
  fs.rmSync(file + SIGNATURE_SIDECAR_SUFFIX, { force: true });
  return null;
}

/**
 * Remove the cache's other installers of the same Kit, system and processor
 * (older versions, an interrupted download): one is kept per system.
 */
function dropOtherVersions(cacheDir: string, keep: KitArtifactManifest): void {
  const keepName = kitInstallerFileName(keep);
  const tail = `-${keep.os}-${keep.arch}.${kitInstallerExtension(keep.os)}`;
  for (const name of fs.readdirSync(cacheDir)) {
    const base = [SIGNATURE_SIDECAR_SUFFIX, '.part'].reduce(
      (n, suffix) => (n.endsWith(suffix) ? n.slice(0, -suffix.length) : n),
      name,
    );
    if (base === keepName || !base.startsWith(`${keep.slug}-`) || !base.endsWith(tail)) continue;
    if (!/^\d+\.\d+\.\d+$/.test(base.slice(keep.slug.length + 1, -tail.length))) continue;
    fs.rmSync(path.join(cacheDir, name), { force: true });
  }
}

/**
 * The installer's file: the cache's copy, else a download into the cache. The
 * downloaded bytes must be the signed ones (size + hash), or nothing is kept.
 */
export async function fetchKitInstaller(
  info: KitInstallerInfo,
  deps: KitInstallerDeps,
): Promise<{ ok: true; file: string; fromCache: boolean } | KitInstallerFailure> {
  const { manifest } = info;
  fs.mkdirSync(deps.cacheDir, { recursive: true });
  const cached = await cachedKitInstaller(info, deps.cacheDir);
  if (cached) return { ok: true, file: cached, fromCache: true };

  const file = path.join(deps.cacheDir, kitInstallerFileName(manifest));
  const part = `${file}.part`;
  const query = new URLSearchParams({
    version: manifest.version,
    os: manifest.os,
    arch: manifest.arch,
  });
  const got = await downloadFile(
    `${deps.site}/api/kits/${manifest.slug}/download?${query.toString()}`,
    part,
    {
      fetchImpl: deps.fetchImpl,
      stallMs: deps.stallMs ?? DOWNLOAD_STALL_MS,
      onOutput: deps.onOutput ?? (() => {}),
      hash: 'sha256',
      maxBytes: manifest.size,
    },
  );
  if ('error' in got) {
    fs.rmSync(part, { force: true });
    return { ok: false, reason: 'network', detail: got.error };
  }
  const size = fs.statSync(part).size;
  if (size !== manifest.size || got.digest !== manifest.sha256) {
    fs.rmSync(part, { force: true });
    return {
      ok: false,
      reason: 'wrong-bytes',
      detail:
        size !== manifest.size
          ? `size ${size}, signed ${manifest.size}`
          : `sha256 ${got.digest}, signed ${manifest.sha256}`,
    };
  }
  fs.renameSync(part, file);
  writeKitInstallerRecord(file, info);
  dropOtherVersions(deps.cacheDir, manifest);
  return { ok: true, file, fromCache: false };
}

/**
 * The newest installer of this target that the cache already holds, checked
 * (its record's signature, then the file's bytes), or null. For an export made
 * without the network.
 */
export async function newestCachedKitInstaller(
  target: KitInstallerTarget,
  deps: Pick<KitInstallerDeps, 'cacheDir' | 'ring'>,
): Promise<{ info: KitInstallerInfo; file: string } | null> {
  let names: string[];
  try {
    names = fs.readdirSync(deps.cacheDir).filter((name) => name.endsWith(SIGNATURE_SIDECAR_SUFFIX));
  } catch {
    return null;
  }
  const found: KitInstallerInfo[] = [];
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(deps.cacheDir, name), 'utf8')) as {
        manifest?: Partial<KitArtifactManifest>;
        signature?: unknown;
      };
      const m = record.manifest;
      if (m?.kind !== KIT_ARTIFACT_MANIFEST_KIND) continue;
      if (m.slug !== target.slug || m.os !== target.os || m.arch !== target.arch) continue;
      const info = checkedInfo(
        target,
        { version: m.version, sha256: m.sha256, size: m.size, signature: record.signature },
        deps.ring,
      );
      if (!isKitInstallerFailure(info)) found.push(info);
    } catch {
      // Not a record of ours: skipped.
    }
  }
  found.sort((a, b) => compareVersions(b.manifest.version, a.manifest.version));
  for (const info of found) {
    const file = await cachedKitInstaller(info, deps.cacheDir);
    if (file) return { info, file };
  }
  return null;
}
