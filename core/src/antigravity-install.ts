// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// antigravity-install.ts - install one Antigravity version WITHOUT npm: Google
// serves one file per build (antigravity.ts ANTIGRAVITY_PIN, or its release
// manifest for a newer version), so the core downloads it itself, uncaged like
// its other installs, into <dataRoot>/tools/antigravity/<version>/. Google's
// own installer is never run (it would add itself to PATH and to the shell
// profile). Electron-free.
//
//   - One source: the exact URL of the build, in Google's bucket only
//     (isAntigravityDownloadUrl). Every version comes with the SHA-512 of that
//     file - the pin's, or the manifest's - so nothing is kept without it.
//   - Checks before anything is unpacked: the file starts like what the build
//     is (gzip, or a Windows executable) and its SHA-512 matches.
//   - Linux + macOS: the download is a .tar.gz holding ONE file, the binary. It
//     is unpacked here (no `tar` program): exactly one regular file with the
//     binary's name is accepted - a link, a second entry or any other name
//     refuses the whole archive. Windows: the download IS the binary.
//   - The binary is never run here: a version first runs in its caged test.
//   - Staged into <installDir>.partial-<pid> and renamed into place only once
//     it passed, as the other installs (agent-cli.ts installAgentPackage):
//     every Tweakable core process shares the tools folder; when another one
//     put the same version in place meanwhile, that install is kept.
//   - macOS: the unpacked binary must be signed by Google's Developer ID team
//     (ANTIGRAVITY_MAC_TEAM_ID), whatever its checksum said; Windows: by
//     Google's Authenticode signer (ANTIGRAVITY_WIN_SIGNER).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import {
  checkMacSigner,
  checkWinSigner,
  commitStagedInstall,
  defaultSignerCheck,
  judgeWinSignature,
  type InstallResult,
  type SignerCheck,
} from './agent-cli';
import { DOWNLOAD_STALL_MS, downloadFile, megabytes } from './agent-download';
import { errorText } from './error-text';
import {
  antigravityBinaryMagicOk,
  antigravityBinaryPath,
  antigravityDownloadMagicOk,
  antigravityPinnedDownload,
  findAntigravityBinary,
  isAntigravityDownloadUrl,
  isSha512Hex,
  type AntigravityDownload,
  type AntigravityPlatform,
} from './antigravity';

/**
 * A download larger than this is not Antigravity (1.5.25: 86-104 MiB for the
 * archives, 254-268 MiB for the Windows binaries): it stops there.
 */
export const ANTIGRAVITY_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * An unpacked binary larger than this is not Antigravity either (1.5.25: 304
 * MiB on Linux x64): the archive is refused.
 */
export const ANTIGRAVITY_MAX_BINARY_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * The temporary name of a download inside the staging folder, until it passed
 * its checks.
 */
const DOWNLOAD_NAME = 'antigravity.download';

/**
 * What a finished download must pass (pure, for the tests): the build's kind of
 * file, and the expected SHA-512. Null = it passed, else why not.
 */
export function judgeAntigravityDownload(
  plat: AntigravityPlatform,
  got: { head: Uint8Array; sha512: string },
  expectedSha512: string,
): string | null {
  if (!antigravityDownloadMagicOk(plat, got.head)) {
    return plat.archive === 'tar.gz' ? 'not a gzip archive' : 'not a Windows executable';
  }
  if (got.sha512 !== expectedSha512) {
    return `its checksum ${got.sha512} is not the expected ${expectedSha512}`;
  }
  return null;
}

// ---- The archive ------------------------------------------------------------
/**
 * A tar archive is made of blocks of this size: a header block per entry, its
 * data padded to whole blocks, and all-zero blocks at the end.
 */
const TAR_BLOCK = 512;

/**
 * One header block of a tar archive, as far as this install reads it.
 */
export interface TarHeader {
  /**
   * The entry's path (the ustar prefix joined in).
   */
  name: string;
  /**
   * The size of its data, in bytes.
   */
  size: number;
  /**
   * '0' (or NUL, read as '0') = a regular file; '1' / '2' = links, '5' = a
   * folder, 'x' / 'g' = pax headers, 'L' / 'K' = GNU long names...
   */
  type: string;
}

/**
 * Parse one 512-byte tar header block: null for an all-zero block (the end of
 * the archive). Throws on a block whose checksum does not match (not a tar, or
 * a damaged one) or whose size is not plain octal.
 */
export function parseTarHeader(block: Uint8Array): TarHeader | null {
  if (block.length !== TAR_BLOCK) throw new Error('a short tar header');
  if (block.every((b) => b === 0)) return null;
  const text = (from: number, to: number) => {
    const end = block.indexOf(0, from);
    return Buffer.from(block.subarray(from, end >= from && end < to ? end : to)).toString('utf8');
  };
  const octal = (from: number, to: number, what: string) => {
    const s = text(from, to).trim();
    if (!/^[0-7]+$/.test(s)) throw new Error(`a tar header with an unreadable ${what}`);
    return parseInt(s, 8);
  };
  // The checksum: every byte of the header, its own field counted as spaces.
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  if (octal(148, 156, 'checksum') !== sum) throw new Error('a tar header with a wrong checksum');
  const prefix = text(257, 262) === 'ustar' ? text(345, 500) : '';
  const name = text(0, 100);
  const type = String.fromCharCode(block[156] || 0x30);
  return { name: prefix ? `${prefix}/${name}` : name, size: octal(124, 136, 'size'), type };
}

/**
 * Reads exact byte counts off a stream of chunks.
 */
class ChunkReader {
  private readonly it: AsyncIterator<Buffer>;
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.it.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, next.value]) : next.value;
    return true;
  }

  /**
   * Exactly `n` bytes; null at a clean end (nothing left); throws when the
   * stream ends inside them.
   */
  async read(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) {
      if (!(await this.fill())) {
        if (!this.buf.length) return null;
        throw new Error('the archive ends in the middle of an entry');
      }
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /**
   * The next `n` bytes as they come, chunk by chunk (never all in memory).
   */
  async *take(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (!this.buf.length && !(await this.fill())) {
        throw new Error('the archive ends in the middle of an entry');
      }
      const chunk = this.buf.subarray(0, left);
      this.buf = this.buf.subarray(chunk.length);
      left -= chunk.length;
      yield chunk;
    }
  }
}

/**
 * Unpack a tar stream that must hold exactly ONE regular file named `name`
 * (a leading "./" allowed) into `outFile`; returns its size and first bytes.
 * Throws - leaving a partial `outFile` for the caller to remove - on anything
 * else: another name, a link / folder / long-name / pax entry, a second
 * entry, a file over `maxBytes`, an empty or damaged archive. Strict on
 * purpose: a release packed another way is refused, not guessed at.
 */
export async function extractSingleFileTar(
  source: AsyncIterable<Buffer>,
  name: string,
  outFile: string,
  maxBytes: number,
): Promise<{ size: number; head: Uint8Array }> {
  const reader = new ChunkReader(source);
  const block = await reader.read(TAR_BLOCK);
  const header = block && parseTarHeader(block);
  if (!header) throw new Error('the archive is empty');
  const entry = header.name.replace(/^\.\//, '');
  if (header.type !== '0' || entry !== name) {
    throw new Error(
      `the archive holds ${JSON.stringify(header.name)} (type ${header.type}), not the one file ${name}`,
    );
  }
  if (header.size > maxBytes) throw new Error(`${name} is larger than ${megabytes(maxBytes)} MB`);
  const head = Buffer.alloc(4);
  let size = 0;
  const out = fs.createWriteStream(outFile);
  // A write error (a full disk) comes as an event: kept, so it fails this
  // unpack instead of the whole process.
  const failure: { error?: Error } = {};
  out.on('error', (err) => {
    failure.error = err;
  });
  try {
    for await (const chunk of reader.take(header.size)) {
      if (failure.error) throw failure.error;
      if (size < head.length) chunk.copy(head, size, 0, head.length - size);
      size += chunk.length;
      if (!out.write(chunk)) await once(out, 'drain');
    }
  } finally {
    await endStream(out);
  }
  if (failure.error) throw failure.error;
  // The data is padded to a whole block; after it, only the end of the
  // archive may follow (all-zero blocks).
  const padding = (TAR_BLOCK - (header.size % TAR_BLOCK)) % TAR_BLOCK;
  if (padding) await reader.read(padding);
  for (;;) {
    const rest = await reader.read(TAR_BLOCK);
    if (!rest) break;
    const more = parseTarHeader(rest);
    if (more) throw new Error(`the archive holds a second entry, ${JSON.stringify(more.name)}`);
  }
  return { size, head: head.subarray(0, Math.min(size, head.length)) };
}

/**
 * End a write stream and wait until its file is closed (also when it already
 * failed).
 */
function endStream(out: fs.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (out.closed) {
      resolve();
      return;
    }
    out.once('close', () => resolve());
    out.end();
  });
}

/**
 * Unpack the downloaded .tar.gz `archive` into `outFile` (extractSingleFileTar
 * behind gunzip).
 */
export async function unpackAntigravityArchive(
  archive: string,
  name: string,
  outFile: string,
  maxBytes: number = ANTIGRAVITY_MAX_BINARY_BYTES,
): Promise<{ size: number; head: Uint8Array }> {
  const done: { result?: { size: number; head: Uint8Array } } = {};
  await pipeline(fs.createReadStream(archive), zlib.createGunzip(), async (source) => {
    done.result = await extractSingleFileTar(
      source as AsyncIterable<Buffer>,
      name,
      outFile,
      maxBytes,
    );
  });
  if (!done.result) throw new Error('the archive could not be read');
  return done.result;
}

// ---- Who signed it (macOS, Windows) -----------------------------------------
/**
 * Google's Apple Developer ID team (the macOS arm64 build 1.5.25 is signed
 * "Developer ID Application: Google LLC (EQHXZ8M8AV)", hardened runtime,
 * notarized).
 */
export const ANTIGRAVITY_MAC_TEAM_ID = 'EQHXZ8M8AV';

/**
 * macOS: is `file` signed by Google (agent-cli.ts checkMacSigner)? Null = it
 * is, else why not. Google's 1.5.25 build passes in about 0.2 s; the same file
 * with one byte changed, or one signed by another team, is refused.
 */
export function checkAntigravityMacSigner(file: string): Promise<string | null> {
  return checkMacSigner(file, ANTIGRAVITY_MAC_TEAM_ID, 'Google');
}

/**
 * The Authenticode signer of Google's Windows builds: its CN and O must both
 * be this (agent-cli.ts checkWinSigner). The 1.5.25 x64 build is signed
 * "CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US" with an
 * EV certificate issued by DigiCert Trusted G4 Code Signing RSA4096 SHA384
 * 2021 CA1, timestamped by DigiCert. That certificate expires on 2027-04-10:
 * the names are pinned, not its thumbprint, so its renewal passes too.
 */
export const ANTIGRAVITY_WIN_SIGNER = 'Google LLC';

/**
 * Judge an Authenticode answer for Google (pure, for the tests): null = a
 * valid signature by ANTIGRAVITY_WIN_SIGNER, else why not.
 */
export function judgeAntigravityWinSignature(output: string): string | null {
  return judgeWinSignature(output, ANTIGRAVITY_WIN_SIGNER, 'Google');
}

/**
 * Windows: is `file` signed by Google (agent-cli.ts checkWinSigner)? Null =
 * it is, else why not.
 */
export function checkAntigravityWinSigner(file: string): Promise<string | null> {
  return checkWinSigner(file, ANTIGRAVITY_WIN_SIGNER, 'Google');
}

// ---- The install ------------------------------------------------------------
/**
 * What installAntigravity needs.
 */
export interface AntigravityInstallOptions {
  /**
   * <toolsDir>/<version> (antigravity.ts antigravityPaths).
   */
  installDir: string;
  plat: AntigravityPlatform;
  version: string;
  /**
   * Progress lines for the panel's consent card.
   */
  onOutput: (text: string) => void;
  /**
   * The file to fetch and its SHA-512; default: the pinned version's
   * (antigravityPinnedDownload). A version from the update channel passes what
   * the release manifest said when the core first saw it
   * (antigravity-updates.ts antigravityChannelDownload).
   */
  download?: AntigravityDownload | null;
  fetchImpl?: typeof fetch;
  /**
   * A download that sends nothing for this long is dropped; default
   * DOWNLOAD_STALL_MS.
   */
  stallMs?: number;
  /**
   * The code signature check of the binary once it passed the rest; default:
   * checkAntigravityMacSigner for a macOS build on macOS,
   * checkAntigravityWinSigner for a Windows build on Windows, none elsewhere
   * (agent-cli.ts defaultSignerCheck).
   */
  checkSigner?: SignerCheck | null;
}

/**
 * Install `version` into `installDir` (a no-op when it is there already).
 */
export async function installAntigravity(opts: AntigravityInstallOptions): Promise<InstallResult> {
  const { installDir, plat, version, onOutput } = opts;
  const already = findAntigravityBinary(installDir, plat);
  if (already) return { ok: true, binary: already };
  const source =
    opts.download !== undefined ? opts.download : antigravityPinnedDownload(version, plat);
  const fail = (why: string): InstallResult => ({
    ok: false,
    error: `could not install Antigravity ${version}: ${why}`,
  });
  if (!source) return fail('no download is known for this version');
  if (!isAntigravityDownloadUrl(source.url)) return fail(`${source.url} is not a Google download`);
  if (!isSha512Hex(source.sha512)) return fail('its checksum is not a SHA-512');

  const staging = `${installDir}.partial-${process.pid}`;
  const giveUp = (why: string): InstallResult => {
    onOutput(`  failed: ${why}\n`);
    fs.rmSync(staging, { recursive: true, force: true });
    return fail(why);
  };
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const download = path.join(staging, DOWNLOAD_NAME);
  const binary = antigravityBinaryPath(staging, plat);

  onOutput(`Downloading ${source.url}\n`);
  const got = await downloadFile(source.url, download, {
    fetchImpl: opts.fetchImpl ?? fetch,
    stallMs: opts.stallMs ?? DOWNLOAD_STALL_MS,
    onOutput,
    hash: 'sha512',
    maxBytes: ANTIGRAVITY_MAX_DOWNLOAD_BYTES,
  });
  if ('error' in got) return giveUp(got.error);
  const why = judgeAntigravityDownload(plat, { head: got.head, sha512: got.digest }, source.sha512);
  if (why) return giveUp(why);
  onOutput('  checksum verified\n');

  try {
    let head: Uint8Array;
    if (plat.archive === 'tar.gz') {
      const unpacked = await unpackAntigravityArchive(download, plat.bin, binary);
      head = unpacked.head;
      fs.rmSync(download, { force: true });
      fs.chmodSync(binary, 0o755);
      onOutput(`  unpacked (${megabytes(unpacked.size)} MB)\n`);
    } else {
      fs.renameSync(download, binary);
      head = got.head;
    }
    if (!antigravityBinaryMagicOk(plat, head)) {
      return giveUp(`${plat.bin} is not an executable for this system`);
    }
  } catch (err) {
    return giveUp(
      plat.archive === 'tar.gz'
        ? `could not unpack the download: ${errorText(err)}`
        : `could not prepare the download: ${errorText(err)}`,
    );
  }
  const checkSigner =
    opts.checkSigner !== undefined
      ? opts.checkSigner
      : defaultSignerCheck(
          plat.manifest.startsWith('darwin_')
            ? 'darwin'
            : plat.manifest.startsWith('windows_')
              ? 'win32'
              : 'linux',
          { mac: checkAntigravityMacSigner, win: checkAntigravityWinSigner },
        );
  if (checkSigner) {
    const unsigned = await checkSigner(binary);
    if (unsigned) return giveUp(unsigned);
    onOutput('  signature verified\n');
  }

  const installed = commitStagedInstall(
    staging,
    installDir,
    (dir) => findAntigravityBinary(dir, plat),
    plat.bin,
  );
  return installed.ok ? installed : fail(installed.error ?? 'not installed');
}
