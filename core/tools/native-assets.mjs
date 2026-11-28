// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// native-assets.mjs - the large prebuilt binaries under native/ (the node
// runtimes + headers, the Linux build toolchain, the toolbox programs) are NOT
// in git: they are GitHub Release assets of a separate public repo, fetched by
// their sha256.
//
// The pins stay in git: each folder's SHA256SUMS (native/node,
// native/toolchain, native/toolbox) lists every file with its hash, and
// native/assets.json names the repo + release tag holding them. A fetched file
// must match its pin or it is refused. `npm run build` fetches the host's
// missing files by itself (ensureNativeAssets); the CLI:
//   node tools/native-assets.mjs fetch [--all]   this host's set (or every
//                                                platform's), verified
//   node tools/native-assets.mjs stage <dir>     copy every local file, under
//                                                its asset name, for a new
//                                                release (maintainers)
//   node tools/native-assets.mjs check-remote    every asset downloadable from
//                                                the pinned release
// A new pin (a runtime bump) = new files + SHA256SUMS lines, `stage`, a NEW
// release tag holding EVERY asset, then the tag in native/assets.json: an old
// tag is never changed, so an older Kit's source still fetches its own bytes.
//==============================================================================

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

/**
 * The native/ folders whose SHA256SUMS list release assets.
 */
export const ASSET_DIRS = ['node', 'toolchain', 'toolbox'];

/**
 * A real asset is never this small; a smaller file is a leftover git-LFS
 * pointer (the files were LFS objects before 2026-11-28), not the payload.
 */
const MIN_ASSET_BYTES = 4096;

/**
 * Parse a SHA256SUMS text into [relative path, sha256] pairs.
 */
export function parseSums(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) out.push([m[2], m[1]]);
  }
  return out;
}

/**
 * The release asset name of a file: its path under native/ with "/" -> "--"
 * and anything GitHub might rewrite ("+" for one) -> "_". Stable + unique.
 */
export function assetName(rel) {
  return rel.replace(/\//g, '--').replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * The platform of `process.platform` in our file names: linux, win, darwin.
 */
export function platformToken(platform) {
  return platform === 'win32' ? 'win' : platform;
}

/**
 * Whether a host on `platform` (process.platform) uses the asset `rel`: its
 * own OS's node runtimes (both arches: the Mac build is universal, Windows
 * builds both) and toolbox; the build toolchain + node headers on Linux only.
 */
export function usedOnHost(rel, platform) {
  const os = platformToken(platform);
  const [dir, name] = [rel.split('/')[0], rel.slice(rel.indexOf('/') + 1)];
  if (dir === 'toolchain') return os === 'linux';
  if (dir === 'node') {
    if (/^node-v[\d.]+-headers\.tar\.gz$/.test(name)) return os === 'linux';
    return name.startsWith(`node-${os}-`);
  }
  if (dir === 'toolbox') return name.startsWith(`${os}-`);
  return false;
}

/**
 * Every asset the SHA256SUMS files pin: { rel, file, sha256, asset }.
 */
export function listNativeAssets(coreDir) {
  const out = [];
  for (const dir of ASSET_DIRS) {
    const sums = path.join(coreDir, 'native', dir, 'SHA256SUMS');
    if (!fs.existsSync(sums)) continue;
    for (const [name, sha256] of parseSums(fs.readFileSync(sums, 'utf8'))) {
      const rel = `${dir}/${name}`;
      out.push({
        rel,
        file: path.join(coreDir, 'native', dir, ...name.split('/')),
        sha256,
        asset: assetName(rel),
      });
    }
  }
  return out;
}

/**
 * The release holding the assets: native/assets.json { repo, tag }.
 */
export function readAssetsConfig(coreDir) {
  const config = JSON.parse(fs.readFileSync(path.join(coreDir, 'native', 'assets.json'), 'utf8'));
  if (typeof config.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(config.repo))
    throw new Error('native/assets.json: "repo" must be "<owner>/<name>"');
  if (typeof config.tag !== 'string' || !/^[\w.-]+$/.test(config.tag))
    throw new Error('native/assets.json: "tag" must be a release tag');
  return config;
}

/**
 * The download URL of an asset in the pinned release (`base` overrides the
 * GitHub URL - the tests serve the assets locally).
 */
export function assetUrl(config, asset, base) {
  const root = base ?? `https://github.com/${config.repo}/releases/download`;
  return `${root}/${encodeURIComponent(config.tag)}/${encodeURIComponent(asset)}`;
}

/**
 * The sha256 of a file (streamed: the runtimes are tens of MB).
 */
export async function sha256File(file) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Whether `entry` is already in place: present and not a git-LFS pointer;
 * with `verify`, also matching its pin.
 */
export async function isInPlace(entry, verify) {
  let size;
  try {
    size = fs.statSync(entry.file).size;
  } catch {
    return false;
  }
  if (size < MIN_ASSET_BYTES) return false;
  return !verify || (await sha256File(entry.file)) === entry.sha256;
}

/**
 * Download one asset to its place: into a temp sibling, hashed on the way,
 * renamed only when it matches its pin (else deleted + an error). The toolbox
 * programs are run directly, so they get the exec bit.
 */
export async function downloadAsset(entry, url) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`${entry.asset}: HTTP ${res.status} from ${url}`);
  fs.mkdirSync(path.dirname(entry.file), { recursive: true });
  const tmp = `${entry.file}.download-${process.pid}`;
  const hash = createHash('sha256');
  try {
    await pipeline(
      Readable.fromWeb(res.body),
      async function* hashing(source) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
      },
      fs.createWriteStream(tmp),
    );
    const actual = hash.digest('hex');
    if (actual !== entry.sha256)
      throw new Error(`${entry.asset}: sha256 ${actual} does not match the pinned ${entry.sha256}`);
    if (entry.rel.startsWith('toolbox/')) fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, entry.file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Fetch every missing asset this host uses (or every asset with `all`);
 * `verify` also re-hashes those in place and replaces a mismatch. Returns the
 * fetched entries. `base` overrides the download root (tests).
 */
export async function ensureNativeAssets({
  coreDir,
  all = false,
  verify = false,
  platform = process.platform,
  base,
  log = console.log,
}) {
  const entries = listNativeAssets(coreDir).filter((e) => all || usedOnHost(e.rel, platform));
  const missing = [];
  for (const entry of entries) if (!(await isInPlace(entry, verify))) missing.push(entry);
  if (missing.length === 0) return [];
  const config = readAssetsConfig(coreDir);
  log(`[native] fetching ${missing.length} file(s) from ${config.repo} release ${config.tag}`);
  for (const entry of missing) {
    log(`[native]   ${entry.rel}`);
    await downloadAsset(entry, assetUrl(config, entry.asset, base));
  }
  return missing;
}

/**
 * Copy every pinned asset (each must match its pin) into `outDir` under its
 * asset name, with a SHA256SUMS of the asset names: the files to upload to a
 * new release.
 */
export async function stageNativeAssets(coreDir, outDir) {
  const entries = listNativeAssets(coreDir);
  for (const entry of entries)
    if (!(await isInPlace(entry, true)))
      throw new Error(
        `${entry.rel} is missing or does not match its pin - fetch or rebuild it first`,
      );
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of entries) fs.copyFileSync(entry.file, path.join(outDir, entry.asset));
  const sums = entries.map((e) => `${e.sha256}  ${e.asset}\n`).join('');
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), sums);
  return entries;
}

/**
 * The assets the pinned release does NOT serve (an HTTP HEAD per asset).
 */
export async function missingRemoteAssets(coreDir, base) {
  const config = readAssetsConfig(coreDir);
  const missing = [];
  for (const entry of listNativeAssets(coreDir)) {
    const res = await fetch(assetUrl(config, entry.asset, base), {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) missing.push(entry);
  }
  return missing;
}

async function main(argv) {
  const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [command, ...rest] = argv;
  if (command === 'fetch') {
    const all = rest.includes('--all');
    const fetched = await ensureNativeAssets({ coreDir, all, verify: true });
    console.log(
      fetched.length === 0
        ? `[native] every ${all ? '' : "host's "}asset is in place and matches its pin.`
        : `[native] fetched ${fetched.length} file(s); run "npm run build" to extract them.`,
    );
    return;
  }
  if (command === 'stage' && rest[0]) {
    const outDir = path.resolve(rest[0]);
    const entries = await stageNativeAssets(coreDir, outDir);
    const config = readAssetsConfig(coreDir);
    console.log(`[native] staged ${entries.length} assets + SHA256SUMS in ${outDir}`);
    console.log(`[native] upload them all to a NEW release of ${config.repo}, then set its tag in`);
    console.log('[native] native/assets.json (now: ' + config.tag + ') and run check-remote.');
    return;
  }
  if (command === 'check-remote') {
    const missing = await missingRemoteAssets(coreDir);
    const config = readAssetsConfig(coreDir);
    if (missing.length > 0) {
      console.error(
        `[native] ${config.repo} release ${config.tag} lacks ${missing.length} asset(s):`,
      );
      for (const entry of missing) console.error(`  ${entry.asset}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[native] ${config.repo} release ${config.tag} serves every pinned asset.`);
    return;
  }
  console.error('usage: node tools/native-assets.mjs fetch [--all] | stage <dir> | check-remote');
  process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[native] ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  });
}
