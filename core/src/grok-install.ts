// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// grok-install.ts - install one Grok Build version WITHOUT npm: xAI serves one
// static binary per platform (grok.ts grokDownloadUrl), so the core downloads
// it itself, uncaged like its other installs, into
// <dataRoot>/tools/grok/<version>/grok[.exe]. Electron-free.
//
//   - Sources, in order: x.ai then its storage bucket, the .zst then the .gz
//     form of each (Node's zlib unpacks both); the next one is tried when one
//     fails (an HTTP error, a stall, a bad file, a checksum mismatch).
//   - Checks before anything runs it: the file starts like an executable for
//     this OS (grokBinaryMagicOk), and the pinned version's SHA-256 matches
//     (grok.ts GROK_PIN_SHA256). xAI publishes no checksum, so a version from
//     the update channel has none: it is trusted on TLS and first runs in its
//     caged test (grok-check.ts) - the core never runs a downloaded Grok
//     outside the cage. macOS and Windows also check its code signature,
//     pinned or not: xAI's Developer ID (GROK_MAC_SIGNER_REQUIREMENT), its
//     Authenticode signer X Corp. (GROK_WIN_SIGNER).
//   - Staged into <installDir>.partial-<pid> and renamed into place only once
//     it passed, as the npm installs (agent-cli.ts installAgentPackage): every
//     Tweakable core process shares the tools folder; when another one put the
//     same version in place meanwhile, that install is kept.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import zlib from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { InstallResult } from './agent-cli';
import { errorText } from './error-text';
import {
  GROK_DOWNLOAD_BASES,
  findGrokBinary,
  grokBinaryMagicOk,
  grokBinaryPath,
  grokDownloadUrl,
  grokPinnedSha256,
  type GrokCompression,
  type GrokPlatform,
} from './grok';

/**
 * The compressed forms tried, best first (~62 MB .zst, ~82 MB .gz for the 210
 * MB Linux x64 binary).
 */
export const GROK_COMPRESSIONS: readonly GrokCompression[] = ['zst', 'gz'];

/**
 * A binary larger than this is not Grok (1.0.97: 160-210 MB): the download
 * stops there.
 */
export const GROK_MAX_BINARY_BYTES = 1024 * 1024 * 1024;

/**
 * A download that sends nothing for this long is dropped (the next source is
 * tried).
 */
export const GROK_STALL_MS = 60_000;

/**
 * The temporary name of a download inside the staging folder, until it passed
 * its checks.
 */
const DOWNLOAD_NAME = 'grok.download';

export interface GrokSource {
  url: string;
  compression: GrokCompression;
}

/**
 * Where a version is fetched from, in the order tried.
 */
export function grokDownloadSources(
  version: string,
  plat: GrokPlatform,
  bases: readonly string[] = GROK_DOWNLOAD_BASES,
): GrokSource[] {
  return bases.flatMap((base) =>
    GROK_COMPRESSIONS.map((compression) => ({
      url: grokDownloadUrl(base, version, plat, compression),
      compression,
    })),
  );
}

/**
 * What a finished download must pass (pure, for the tests): an executable for
 * the OS, and the expected SHA-256 when there is one. Null = it passed, else
 * why not.
 */
export function judgeGrokDownload(
  plat: GrokPlatform,
  got: { head: Uint8Array; sha256: string },
  expectedSha256: string | null,
): string | null {
  if (!grokBinaryMagicOk(plat, got.head)) return 'not an executable for this system';
  if (expectedSha256 && got.sha256 !== expectedSha256) {
    return `its checksum ${got.sha256} is not the pinned build's ${expectedSha256}`;
  }
  return null;
}

/**
 * xAI's Apple Developer ID team (measured on the macOS builds 1.0.97:
 * "Developer ID Application: X.AI Corporation (5Y6N3AJ54S)", hardened
 * runtime).
 */
export const GROK_MAC_TEAM_ID = '5Y6N3AJ54S';

/**
 * The code requirement a downloaded macOS build must satisfy: signed through
 * Apple's Developer ID chain (its CA + a Developer ID Application leaf) by
 * xAI's team - an unsigned, tampered or other-team file fails (measured).
 */
export const GROK_MAC_SIGNER_REQUIREMENT =
  'anchor apple generic' +
  ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
  ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
  ` and certificate leaf[subject.OU] = "${GROK_MAC_TEAM_ID}"`;

/**
 * The argv of `codesign` checking `file` against GROK_MAC_SIGNER_REQUIREMENT.
 */
export function grokMacSignerArgs(file: string): string[] {
  return ['--verify', '--strict', `-R=${GROK_MAC_SIGNER_REQUIREMENT}`, file];
}

const CODESIGN = '/usr/bin/codesign';

/**
 * The Authenticode signer of xAI's Windows builds (measured on 1.0.97 x64:
 * "CN=X Corp., O=X Corp., L=Bastrop, S=Texas, C=US", issued by GlobalSign GCC
 * R45 CodeSigning CA 2020, timestamped by DigiCert): its CN and O must both be
 * this. The issuing CA is not pinned (a renewal may come from another one);
 * Windows checks the chain up to a trusted root.
 */
export const GROK_WIN_SIGNER = 'X Corp.';

/**
 * The PowerShell that reads a file's Authenticode signature: its status, then
 * its signer's subject, one per line. The file comes in through
 * TWEAKABLE_SIGNED_FILE (no quoting); plain strings only, so it also runs in
 * PowerShell's Constrained Language Mode.
 */
const WIN_SIGNATURE_SCRIPT =
  '$s = Get-AuthenticodeSignature -LiteralPath $env:TWEAKABLE_SIGNED_FILE; ' +
  '[string]$s.Status; [string]$s.SignerCertificate.Subject';

/**
 * The attributes of a distinguished name ("CN=X Corp., O=X Corp., C=US"), a
 * quoted value kept whole (quotes removed); an attribute given twice keeps
 * every value.
 */
export function parseDistinguishedName(dn: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const parts: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of dn) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    out.set(key, [...(out.get(key) ?? []), value]);
  }
  return out;
}

/**
 * Judge WIN_SIGNATURE_SCRIPT's output (pure, for the tests): null = a valid
 * signature by GROK_WIN_SIGNER, else why not.
 */
export function judgeGrokWinSignature(output: string): string | null {
  const [status = '', subject = ''] = output
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  if (status.trim() !== 'Valid') {
    return `its signature is not valid (${status.trim() || 'no answer'})`;
  }
  const dn = parseDistinguishedName(subject.trim());
  const only = (key: string) => {
    const v = dn.get(key);
    return v?.length === 1 ? v[0] : null;
  };
  if (only('CN') !== GROK_WIN_SIGNER || only('O') !== GROK_WIN_SIGNER) {
    return `it is not signed by xAI (${GROK_WIN_SIGNER}): ${subject.trim() || 'no signer'}`;
  }
  return null;
}

/**
 * Windows: is `file` signed by xAI (Get-AuthenticodeSignature through the
 * system's Windows PowerShell, ~1 s)? Null = it is, else why not.
 */
export function checkGrokWinSigner(file: string): Promise<string | null> {
  const powershell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const encoded = Buffer.from(WIN_SIGNATURE_SCRIPT, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        timeout: 60_000,
        windowsHide: true,
        env: { ...process.env, TWEAKABLE_SIGNED_FILE: file },
      },
      (err, stdout) => {
        if (err) return resolve(`its signature could not be read: ${errorText(err)}`);
        resolve(judgeGrokWinSignature(String(stdout)));
      },
    );
  });
}

/**
 * macOS: is `file` signed by xAI (codesign, ~0.5 s)? Null = it is, else why
 * not.
 */
export function checkGrokMacSigner(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(CODESIGN, grokMacSignerArgs(file), { timeout: 60_000 }, (err, _out, stderr) => {
      if (!err) return resolve(null);
      const said = String(stderr || err.message)
        .trim()
        .split('\n')
        .pop();
      resolve(`it is not signed by xAI (Developer ID ${GROK_MAC_TEAM_ID}): ${said}`);
    });
  });
}

export interface GrokInstallOptions {
  /**
   * <toolsDir>/<version> (grok.ts grokPaths).
   */
  installDir: string;
  plat: GrokPlatform;
  version: string;
  /**
   * Progress lines for the panel's consent card.
   */
  onOutput: (text: string) => void;
  /**
   * The SHA-256 required; default: the pinned build's (grokPinnedSha256).
   */
  sha256?: string | null;
  fetchImpl?: typeof fetch;
  bases?: readonly string[];
  stallMs?: number;
  /**
   * The code signature check of a passed download (null = it passed, else why
   * not); default: checkGrokMacSigner for a macOS build on macOS,
   * checkGrokWinSigner for a Windows build on Windows, none elsewhere.
   */
  checkSigner?: ((file: string) => Promise<string | null>) | null;
}

/**
 * Install `version` into `installDir` (a no-op when it is there already).
 */
export async function installGrok(opts: GrokInstallOptions): Promise<InstallResult> {
  const { installDir, plat, version, onOutput } = opts;
  const already = findGrokBinary(installDir, plat);
  if (already) return { ok: true, binary: already };
  const expected = opts.sha256 !== undefined ? opts.sha256 : grokPinnedSha256(version, plat);
  let sources: GrokSource[];
  try {
    sources = grokDownloadSources(version, plat, opts.bases);
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
  const staging = `${installDir}.partial-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const download = path.join(staging, DOWNLOAD_NAME);
  const checkSigner =
    opts.checkSigner !== undefined
      ? opts.checkSigner
      : plat.os === 'macos' && process.platform === 'darwin'
        ? checkGrokMacSigner
        : plat.os === 'windows' && process.platform === 'win32'
          ? checkGrokWinSigner
          : null;
  const failures: string[] = [];
  let passed = false;
  for (const source of sources) {
    onOutput(`Downloading ${source.url}\n`);
    const got = await downloadOne(source, download, {
      fetchImpl: opts.fetchImpl ?? fetch,
      stallMs: opts.stallMs ?? GROK_STALL_MS,
      onOutput,
    });
    let why = 'error' in got ? got.error : judgeGrokDownload(plat, got, expected);
    if (!why && checkSigner) why = await checkSigner(download);
    if (!why) {
      passed = true;
      break;
    }
    onOutput(`  failed: ${why}\n`);
    failures.push(`${source.url}: ${why}`);
    fs.rmSync(download, { force: true });
  }
  if (!passed) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: `could not download Grok ${version}: ${failures.join(' / ')}` };
  }
  try {
    if (plat.os !== 'windows') fs.chmodSync(download, 0o755);
    fs.renameSync(download, grokBinaryPath(staging, plat));
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: `could not prepare the download: ${errorText(err)}` };
  }
  onOutput(expected ? '  checksum verified\n' : '  downloaded (no checksum for this version)\n');
  if (checkSigner) onOutput('  signature verified\n');
  const other = findGrokBinary(installDir, plat);
  if (other) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: true, binary: other };
  }
  try {
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.renameSync(staging, installDir);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: `could not move the install into place: ${errorText(err)}` };
  }
  const binary = findGrokBinary(installDir, plat);
  return binary ? { ok: true, binary } : { ok: false, error: `${plat.bin} went missing` };
}

/**
 * Fetch one source into `file`, unpacked, hashing the unpacked bytes and
 * keeping their first ones (the executable check). A stall aborts it.
 */
async function downloadOne(
  source: GrokSource,
  file: string,
  opts: { fetchImpl: typeof fetch; stallMs: number; onOutput: (text: string) => void },
): Promise<{ head: Uint8Array; sha256: string } | { error: string }> {
  const ac = new AbortController();
  let stall: ReturnType<typeof setTimeout> | undefined;
  const kick = () => {
    clearTimeout(stall);
    stall = setTimeout(
      () => ac.abort(new Error(`no data for ${Math.round(opts.stallMs / 1000)} s`)),
      opts.stallMs,
    );
  };
  kick();
  try {
    const res = await opts.fetchImpl(source.url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok || !res.body) return { error: `the server answered ${res.status}` };
    const total = Number(res.headers.get('content-length')) || 0;
    if (total) opts.onOutput(`  ${megabytes(total)} MB\n`);
    let received = 0;
    let shownTenths = 0;
    const progress = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        kick();
        received += chunk.length;
        const tenths = total ? Math.floor((received / total) * 10) : 0;
        if (tenths > shownTenths && tenths < 10) {
          shownTenths = tenths;
          opts.onOutput(`  ${tenths * 10}%\n`);
        }
        cb(null, chunk);
      },
    });
    const hash = crypto.createHash('sha256');
    const head = Buffer.alloc(4);
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (size < head.length) chunk.copy(head, size, 0, head.length - size);
        size += chunk.length;
        if (size > GROK_MAX_BINARY_BYTES) {
          cb(new Error(`larger than ${megabytes(GROK_MAX_BINARY_BYTES)} MB`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const unpack = source.compression === 'zst' ? zlib.createZstdDecompress() : zlib.createGunzip();
    await pipeline(
      Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>),
      progress,
      unpack,
      check,
      fs.createWriteStream(file),
      { signal: ac.signal },
    );
    return { head: head.subarray(0, Math.min(size, head.length)), sha256: hash.digest('hex') };
  } catch (err) {
    const reason: unknown = ac.signal.aborted ? ac.signal.reason : err;
    return { error: errorText(reason) };
  } finally {
    clearTimeout(stall);
  }
}

function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}
