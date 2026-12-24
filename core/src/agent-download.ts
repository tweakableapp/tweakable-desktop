// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-download.ts - the download of an agent CLI that is not an npm package
// (Grok Build, Antigravity, Mistral Vibe): one file fetched into the install's
// staging folder, hashed as it streams, its first bytes kept for the
// kind-of-file check, its size capped, a stall aborting it, progress in tenths
// for the panel's consent card. Also the checks every such install shares: a
// version's form, a checksum's form, an executable's first bytes. What each
// agent does with the result (the pinned checksum, the file type, unpacking,
// the code signature) stays in its own installer (grok-install.ts,
// antigravity-install.ts, vibe-install.ts).
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { errorText } from './error-text';

/**
 * A download with no data for this long is aborted.
 */
export const DOWNLOAD_STALL_MS = 60_000;

/**
 * How many of a file's first bytes are kept (the kind-of-file checks read at
 * most four: ELF, Mach-O, MZ, gzip).
 */
const HEAD_BYTES = 4;

/**
 * A version of such an agent as the core installs it: X.Y.Z, no suffix (Grok
 * Build's `stable` pointer, Antigravity's manifest, Vibe's release tags
 * without their `v`).
 */
export function isAgentReleaseVersion(v: unknown): v is string {
  return typeof v === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(v);
}

/**
 * Whether `s` is a SHA-512 checksum in lower-case hex (128 digits).
 */
export function isSha512Hex(s: string): boolean {
  return /^[0-9a-f]{128}$/.test(s);
}

/**
 * Whether `s` is a SHA-256 checksum in lower-case hex (64 digits).
 */
export function isSha256Hex(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

/**
 * Whether a program's first bytes (at most HEAD_BYTES are needed) are an
 * executable for `os` (pure): ELF (Linux), Mach-O 64-bit or universal
 * (macOS), PE "MZ" (Windows). An error page or a truncated file fails.
 */
export function executableMagicOk(os: 'linux' | 'macos' | 'windows', head: Uint8Array): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  if (os === 'linux') return starts(0x7f, 0x45, 0x4c, 0x46);
  if (os === 'macos') return starts(0xcf, 0xfa, 0xed, 0xfe) || starts(0xca, 0xfe, 0xba, 0xbe);
  return starts(0x4d, 0x5a);
}

/**
 * `bytes` in whole MB, for the progress lines.
 */
export function megabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

/**
 * What a download gives its installer to judge.
 */
export interface DownloadedFile {
  /**
   * The file's first bytes (fewer when it is that short).
   */
  head: Uint8Array;
  /**
   * The hash of the file's bytes, in hex.
   */
  digest: string;
}

export interface DownloadOptions {
  fetchImpl: typeof fetch;
  stallMs: number;
  onOutput: (text: string) => void;
  hash: 'sha256' | 'sha512';
  /**
   * The largest file accepted (as written, after `unpack`); a larger one -
   * or a larger announced download - is refused.
   */
  maxBytes: number;
  /**
   * A stream the bytes go through before they are hashed and written (Grok:
   * its builds are compressed, its checksum is the binary's).
   */
  unpack?: () => Transform;
}

/**
 * Fetch `url` into `file`: what it wrote, or why it failed (a status, a
 * stall, a size over the limit, a network error).
 */
export async function downloadFile(
  url: string,
  file: string,
  opts: DownloadOptions,
): Promise<DownloadedFile | { error: string }> {
  const ac = new AbortController();
  let stall: ReturnType<typeof setTimeout> | undefined;
  const kick = () => {
    clearTimeout(stall);
    stall = setTimeout(
      () => ac.abort(new Error(`no data for ${Math.round(opts.stallMs / 1000)} s`)),
      opts.stallMs,
    );
  };
  const tooLarge = `larger than ${megabytes(opts.maxBytes)} MB`;
  kick();
  try {
    const res = await opts.fetchImpl(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { error: `the server answered ${res.status}` };
    }
    const total = Number(res.headers.get('content-length')) || 0;
    if (total > opts.maxBytes) {
      ac.abort();
      return { error: tooLarge };
    }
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
    const hash = crypto.createHash(opts.hash);
    const head = Buffer.alloc(HEAD_BYTES);
    let size = 0;
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (size < head.length) chunk.copy(head, size, 0, head.length - size);
        size += chunk.length;
        if (size > opts.maxBytes) {
          cb(new Error(tooLarge));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const body = Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>);
    const write = fs.createWriteStream(file);
    await (opts.unpack
      ? pipeline(body, progress, opts.unpack(), check, write, { signal: ac.signal })
      : pipeline(body, progress, check, write, { signal: ac.signal }));
    return { head: head.subarray(0, Math.min(size, head.length)), digest: hash.digest('hex') };
  } catch (err) {
    const reason: unknown = ac.signal.aborted ? ac.signal.reason : err;
    return { error: errorText(reason) };
  } finally {
    clearTimeout(stall);
  }
}
