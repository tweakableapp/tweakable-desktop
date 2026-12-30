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
import { translator, type Translate } from './i18n';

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
 * A name from an archive as a failure text shows it, between the language's
 * quotes: its JSON form (control characters escaped) without JSON's own
 * quotes.
 */
export function shownName(name: string): string {
  return JSON.stringify(name).slice(1, -1);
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
  /**
   * Words a failure (the install card shows it); default: English.
   */
  tr?: Translate;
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
  const tr = opts.tr ?? translator('en');
  const ac = new AbortController();
  let stall: ReturnType<typeof setTimeout> | undefined;
  const seconds = Math.round(opts.stallMs / 1000);
  const stalled = tr.t(
    `no data for ${seconds} s`,
    `aucune donnée depuis ${seconds} s`,
    `seit ${seconds} s keine Daten`,
    `sin datos durante ${seconds} s`,
    `${seconds}秒間データがありません`,
  );
  const kick = () => {
    clearTimeout(stall);
    stall = setTimeout(() => ac.abort(new Error(stalled)), opts.stallMs);
  };
  const mb = megabytes(opts.maxBytes);
  const tooLarge = tr.t(
    `larger than ${mb} MB`,
    `plus de ${mb} Mo`,
    `größer als ${mb} MB`,
    `más de ${mb} MB`,
    `${mb} MBを超えています`,
  );
  kick();
  try {
    const res = await opts.fetchImpl(url, { signal: ac.signal, redirect: 'follow' });
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      const status = res.status;
      return {
        error: tr.t(
          `the server answered ${status}`,
          `le serveur a répondu ${status}`,
          `der Server hat mit ${status} geantwortet`,
          `el servidor respondió ${status}`,
          `サーバーが${status}を返しました`,
        ),
      };
    }
    const total = Number(res.headers.get('content-length')) || 0;
    if (total > opts.maxBytes) {
      ac.abort();
      return { error: tooLarge };
    }
    if (total) {
      const size = megabytes(total);
      opts.onOutput(
        tr.t(
          `  ${size} MB\n`,
          `  ${size} Mo\n`,
          `  ${size} MB\n`,
          `  ${size} MB\n`,
          `  ${size} MB\n`,
        ),
      );
    }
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

// ---- The texts every such install shares ------------------------------------
// The install log under the panel's install card, and the failure it shows
// ("The installation failed: <text>"), worded by the install's `tr`.

/**
 * The install log's line as a download starts.
 */
export function downloadingLine(tr: Translate, url: string): string {
  return tr.t(
    `Downloading ${url}\n`,
    `Téléchargement de ${url}\n`,
    `${url} wird heruntergeladen\n`,
    `Descargando ${url}\n`,
    `${url}をダウンロードしています\n`,
  );
}

/**
 * The install log's line once the checksum matched.
 */
export function checksumVerifiedLine(tr: Translate): string {
  return tr.t(
    '  checksum verified\n',
    '  somme de contrôle vérifiée\n',
    '  Prüfsumme verifiziert\n',
    '  suma de comprobación verificada\n',
    '  チェックサムを確認しました\n',
  );
}

/**
 * The install log's line once the code signature passed.
 */
export function signatureVerifiedLine(tr: Translate): string {
  return tr.t(
    '  signature verified\n',
    '  signature vérifiée\n',
    '  Signatur verifiziert\n',
    '  firma verificada\n',
    '  署名を確認しました\n',
  );
}

/**
 * The install log's line when a download failed (`why`).
 */
export function failedLine(tr: Translate, why: string): string {
  return tr.t(
    `  failed: ${why}\n`,
    `  échec : ${why}\n`,
    `  fehlgeschlagen: ${why}\n`,
    `  falló: ${why}\n`,
    `  失敗しました：${why}\n`,
  );
}

/**
 * "its checksum <got> is not the expected <expected>".
 */
export function checksumMismatch(tr: Translate, got: string, expected: string): string {
  return tr.t(
    `its checksum ${got} is not the expected ${expected}`,
    `sa somme de contrôle ${got} n’est pas celle attendue, ${expected}`,
    `die Prüfsumme ${got} entspricht nicht der erwarteten (${expected})`,
    `su suma de comprobación ${got} no es la esperada, ${expected}`,
    `チェックサム${got}が想定の${expected}と一致しません`,
  );
}

/**
 * "<name> is not an executable for this system".
 */
export function notAnExecutableHere(tr: Translate, name: string): string {
  return tr.t(
    `${name} is not an executable for this system`,
    `${name} n’est pas un exécutable pour ce système`,
    `${name} ist keine ausführbare Datei für dieses System`,
    `${name} no es un ejecutable para este sistema`,
    `${name}はこのシステム用の実行ファイルではありません`,
  );
}

/**
 * "could not prepare the download: <why>".
 */
export function downloadNotPrepared(tr: Translate, why: string): string {
  return tr.t(
    `could not prepare the download: ${why}`,
    `impossible de préparer le téléchargement : ${why}`,
    `der Download konnte nicht vorbereitet werden: ${why}`,
    `no se pudo preparar la descarga: ${why}`,
    `ダウンロードを準備できませんでした：${why}`,
  );
}

/**
 * "could not unpack the download: <why>".
 */
export function downloadNotUnpacked(tr: Translate, why: string): string {
  return tr.t(
    `could not unpack the download: ${why}`,
    `impossible de décompresser le téléchargement : ${why}`,
    `der Download konnte nicht entpackt werden: ${why}`,
    `no se pudo descomprimir la descarga: ${why}`,
    `ダウンロードを展開できませんでした：${why}`,
  );
}

/**
 * "no download is known for this version".
 */
export function noDownloadKnown(tr: Translate): string {
  return tr.t(
    'no download is known for this version',
    'aucun téléchargement n’est connu pour cette version',
    'für diese Version ist kein Download bekannt',
    'no se conoce ninguna descarga para esta versión',
    'このバージョンのダウンロード先がわかりません',
  );
}

/**
 * "<url> is not a <vendor> download".
 */
export function notAVendorDownload(tr: Translate, url: string, vendor: string): string {
  return tr.t(
    `${url} is not a ${vendor} download`,
    `${url} n’est pas un téléchargement de ${vendor}`,
    `${url} ist kein Download von ${vendor}`,
    `${url} no es una descarga de ${vendor}`,
    `${url}は${vendor}のダウンロードではありません`,
  );
}

/**
 * The fallback of a failed install that gave no reason.
 */
export function notInstalled(tr: Translate): string {
  return tr.t(
    'not installed',
    'non installé',
    'nicht installiert',
    'no instalado',
    '未インストール',
  );
}
