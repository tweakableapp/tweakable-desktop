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
import zlib from 'node:zlib';
import {
  checkMacSigner,
  checkWinSigner,
  commitStagedInstall,
  defaultSignerCheck,
  judgeWinSignature,
  type InstallResult,
  type SignerCheck,
} from './agent-cli';
import {
  DOWNLOAD_STALL_MS,
  checksumVerifiedLine,
  downloadFile,
  downloadNotPrepared,
  downloadingLine,
  failedLine,
  signatureVerifiedLine,
} from './agent-download';
import { errorText } from './error-text';
import type { Translate } from './i18n';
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
const GROK_MAX_BINARY_BYTES = 1024 * 1024 * 1024;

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
 * why not (worded by `tr`).
 */
export function judgeGrokDownload(
  plat: GrokPlatform,
  got: { head: Uint8Array; sha256: string },
  expectedSha256: string | null,
  tr: Translate,
): string | null {
  if (!grokBinaryMagicOk(plat, got.head)) {
    return tr.t(
      'not an executable for this system',
      'ce n’est pas un exécutable pour ce système',
      'keine ausführbare Datei für dieses System',
      'no es un ejecutable para este sistema',
      'このシステム用の実行ファイルではありません',
    );
  }
  if (expectedSha256 && got.sha256 !== expectedSha256) {
    const sum = got.sha256;
    return tr.t(
      `its checksum ${sum} is not the pinned build's ${expectedSha256}`,
      `sa somme de contrôle ${sum} n’est pas celle du build épinglé, ${expectedSha256}`,
      `die Prüfsumme ${sum} entspricht nicht der des festgelegten Builds (${expectedSha256})`,
      `su suma de comprobación ${sum} no es la de la compilación fijada, ${expectedSha256}`,
      `チェックサム${sum}が固定ビルドの${expectedSha256}と一致しません`,
    );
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
 * The Authenticode signer of xAI's Windows builds (measured on 1.0.97 x64:
 * "CN=X Corp., O=X Corp., L=Bastrop, S=Texas, C=US", issued by GlobalSign GCC
 * R45 CodeSigning CA 2020, timestamped by DigiCert): its CN and O must both be
 * this. The issuing CA is not pinned (a renewal may come from another one);
 * Windows checks the chain up to a trusted root.
 */
export const GROK_WIN_SIGNER = 'X Corp.';

/**
 * Judge an Authenticode answer for xAI (agent-cli.ts judgeWinSignature; pure,
 * for the tests): null = a valid signature by GROK_WIN_SIGNER, else why not
 * (worded by `tr`).
 */
export function judgeGrokWinSignature(output: string, tr: Translate): string | null {
  return judgeWinSignature(output, GROK_WIN_SIGNER, 'xAI', tr);
}

/**
 * Windows: is `file` signed by xAI (agent-cli.ts checkWinSigner, ~1 s)?
 * Null = it is, else why not (worded by `tr`).
 */
export function checkGrokWinSigner(file: string, tr: Translate): Promise<string | null> {
  return checkWinSigner(file, GROK_WIN_SIGNER, 'xAI', tr);
}

/**
 * macOS: is `file` signed by xAI (codesign, ~0.5 s)? Null = it is, else why
 * not (worded by `tr`).
 */
export function checkGrokMacSigner(file: string, tr: Translate): Promise<string | null> {
  return checkMacSigner(file, GROK_MAC_TEAM_ID, 'xAI', tr);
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
   * Words the progress lines and a failure (the install card shows both).
   */
  tr: Translate;
  /**
   * The SHA-256 required; default: the pinned build's (grokPinnedSha256).
   */
  sha256?: string | null;
  fetchImpl?: typeof fetch;
  bases?: readonly string[];
  /**
   * A download that sends nothing for this long is dropped (the next source
   * is tried); default DOWNLOAD_STALL_MS.
   */
  stallMs?: number;
  /**
   * The code signature check of a passed download; default: checkGrokMacSigner
   * for a macOS build on macOS, checkGrokWinSigner for a Windows build on
   * Windows, none elsewhere (agent-cli.ts defaultSignerCheck).
   */
  checkSigner?: SignerCheck | null;
}

/**
 * Install `version` into `installDir` (a no-op when it is there already).
 */
export async function installGrok(opts: GrokInstallOptions): Promise<InstallResult> {
  const { installDir, plat, version, onOutput, tr } = opts;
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
      : defaultSignerCheck(
          plat.os === 'macos' ? 'darwin' : plat.os === 'windows' ? 'win32' : 'linux',
          { mac: checkGrokMacSigner, win: checkGrokWinSigner },
        );
  const failures: string[] = [];
  let passed = false;
  for (const source of sources) {
    onOutput(downloadingLine(tr, source.url));
    // Its checksum is the binary's: hashed once unpacked.
    const got = await downloadFile(source.url, download, {
      fetchImpl: opts.fetchImpl ?? fetch,
      stallMs: opts.stallMs ?? DOWNLOAD_STALL_MS,
      onOutput,
      hash: 'sha256',
      maxBytes: GROK_MAX_BINARY_BYTES,
      tr,
      unpack: () =>
        source.compression === 'zst' ? zlib.createZstdDecompress() : zlib.createGunzip(),
    });
    let why =
      'error' in got
        ? got.error
        : judgeGrokDownload(plat, { head: got.head, sha256: got.digest }, expected, tr);
    if (!why && checkSigner) why = await checkSigner(download, tr);
    if (!why) {
      passed = true;
      break;
    }
    onOutput(failedLine(tr, why));
    const url = source.url;
    failures.push(
      tr.t(
        `${url}: ${why}`,
        `${url} : ${why}`,
        `${url}: ${why}`,
        `${url}: ${why}`,
        `${url}：${why}`,
      ),
    );
    fs.rmSync(download, { force: true });
  }
  if (!passed) {
    fs.rmSync(staging, { recursive: true, force: true });
    // Each source's failure, one after the other (a full-width slash in
    // Japanese).
    const tried = { slash: failures.join(' / '), ja: failures.join('／') };
    return {
      ok: false,
      error: tr.t(
        `could not download Grok ${version}: ${tried.slash}`,
        `impossible de télécharger Grok ${version} : ${tried.slash}`,
        `Grok ${version} konnte nicht heruntergeladen werden: ${tried.slash}`,
        `no se pudo descargar Grok ${version}: ${tried.slash}`,
        `Grok ${version}をダウンロードできませんでした：${tried.ja}`,
      ),
    };
  }
  try {
    if (plat.os !== 'windows') fs.chmodSync(download, 0o755);
    fs.renameSync(download, grokBinaryPath(staging, plat));
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    return { ok: false, error: downloadNotPrepared(tr, errorText(err)) };
  }
  onOutput(
    expected
      ? checksumVerifiedLine(tr)
      : tr.t(
          '  downloaded (no checksum for this version)\n',
          '  téléchargé (aucune somme de contrôle pour cette version)\n',
          '  heruntergeladen (keine Prüfsumme für diese Version)\n',
          '  descargado (no hay suma de comprobación para esta versión)\n',
          '  ダウンロードしました（このバージョンのチェックサムはありません）\n',
        ),
  );
  if (checkSigner) onOutput(signatureVerifiedLine(tr));
  return commitStagedInstall(staging, installDir, (dir) => findGrokBinary(dir, plat), plat.bin, tr);
}
