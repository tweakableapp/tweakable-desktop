// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-install.ts - install one Vibe version WITHOUT Python or `uv`: Mistral's
// GitHub release carries two standalone programs per build (vibe.ts VIBE_PIN),
// so the core downloads both itself, uncaged like its other installs, into
// <dataRoot>/tools/vibe/<version>/. Mistral's own installer is never run (it
// would install `uv`, a Python, and add itself to PATH). Electron-free.
//
//   - One source: the exact URL of each file, in Mistral's GitHub releases
//     only (isVibeDownloadUrl), with its checksum - the pin's SHA-512, or for
//     a version of the update channel the SHA-256 GitHub gave for that file
//     (vibe-updates.ts); nothing is kept without one.
//   - Checks before anything is unpacked: the file is a zip and its checksum
//     matches. Both zips are read by our own strict reader (zip-reader.ts):
//     a refusal writes nothing.
//   - From `vibe-acp-<build>.zip`: ONLY the terminal UI
//     (`_internal/vibe/_bin/vibe-rs`), kept as <installDir>/vibe-rs.
//   - From `vibe-app-server-<build>.zip`: the whole back end (its program + its
//     `_internal` folder) into <installDir>/app-server/; any other top-level
//     member refuses the archive. Links (the macOS Python framework has four)
//     are kept only when they stay inside that folder.
//   - Exec bits: the archive's own (Linux, macOS); both programs get them in
//     any case. The Windows zips carry no modes (none needed there).
//   - Nothing is run here: a version first runs in its caged test.
//   - Staged into <installDir>.partial-<pid> and renamed into place only once
//     it passed (agent-cli.ts commitStagedInstall): every core process shares
//     the tools folder; when another one put the same version in place
//     meanwhile, that install is kept.
//   - No code signature check on any system: Mistral's macOS builds are only
//     ad-hoc signed and its Windows builds unsigned (measured); the checksum
//     vouches for the download, as on Linux.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { commitStagedInstall, type InstallResult } from './agent-cli';
import {
  DOWNLOAD_STALL_MS,
  checksumMismatch,
  checksumVerifiedLine,
  downloadFile,
  downloadNotUnpacked,
  downloadingLine,
  executableMagicOk,
  failedLine,
  isSha256Hex,
  isSha512Hex,
  megabytes,
  noDownloadKnown,
  notAVendorDownload,
  notAnExecutableHere,
  notInstalled,
  shownName,
} from './agent-download';
import { errorText } from './error-text';
import type { Translate } from './i18n';
import {
  VIBE_APP_SERVER_DIR,
  VIBE_VERSION,
  findVibeInstall,
  isVibeDownloadUrl,
  vibeAppServerPath,
  vibePinnedDownloads,
  vibeUiArchivePath,
  vibeUiPath,
  type VibeArchiveKind,
  type VibeDownload,
  type VibePlatform,
} from './vibe';
import { notAZipArchive, unpackZip, type ZipMember } from './zip-reader';

/**
 * A download larger than this is not one of Vibe's (3.2.7: 97-155 MiB).
 */
const VIBE_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * The back end unpacked must stay under this (3.2.7 Linux x64: 351 MB).
 */
const VIBE_MAX_APP_SERVER_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * The terminal UI unpacked must stay under this (3.2.7 Linux x64: 212 MB).
 */
const VIBE_MAX_UI_BYTES = 1024 * 1024 * 1024;

/**
 * The most members an archive may hold (3.2.7: 922-988).
 */
const VIBE_MAX_ZIP_MEMBERS = 20_000;

/**
 * The checksum a download is checked against: its SHA-512 when it has one
 * (128 lower-case hex digits), else its SHA-256 (64); null when neither is
 * well formed.
 */
export function vibeDownloadChecksum(
  d: VibeDownload,
): { hash: 'sha512' | 'sha256'; hex: string } | null {
  if (d.sha512 !== undefined) {
    return isSha512Hex(d.sha512) ? { hash: 'sha512', hex: d.sha512 } : null;
  }
  if (d.sha256 !== undefined) {
    return isSha256Hex(d.sha256) ? { hash: 'sha256', hex: d.sha256 } : null;
  }
  return null;
}

/**
 * What a finished download must pass (pure, for the tests): a zip, with the
 * expected checksum. Null = it passed, else why not (worded by `tr`).
 */
export function judgeVibeDownload(
  got: { head: Uint8Array; digest: string },
  expected: string,
  tr: Translate,
): string | null {
  const h = got.head;
  if (!(h[0] === 0x50 && h[1] === 0x4b && h[2] === 0x03 && h[3] === 0x04)) {
    return notAZipArchive(tr);
  }
  if (got.digest !== expected) return checksumMismatch(tr, got.digest, expected);
  return null;
}

/**
 * Whether a program's first bytes are an executable for its build's system
 * (pure): ELF (Linux), Mach-O 64-bit or universal (macOS), MZ (Windows).
 */
export function vibeProgramMagicOk(plat: VibePlatform, head: Uint8Array): boolean {
  const b = plat.build;
  return executableMagicOk(
    b.startsWith('linux') ? 'linux' : b.startsWith('darwin') ? 'macos' : 'windows',
    head,
  );
}

/**
 * Which member of the back end's zip goes where (pure): its program and
 * everything under `_internal/`, at the same place below the app-server
 * folder; anything else throws (an archive packed another way; the text
 * worded by `tr`).
 */
export function vibeAppServerPick(
  plat: VibePlatform,
  tr: Translate,
): (m: ZipMember) => string | null {
  return (m) => {
    const rel = m.name.replace(/\/$/, '');
    if (rel === plat.appServer && m.kind === 'file') return rel;
    if (rel === '_internal' || rel.startsWith('_internal/')) return rel;
    const n = shownName(m.name);
    throw new Error(
      tr.t(
        `the back end's archive holds an unexpected "${n}"`,
        `l’archive du back-end contient un élément inattendu, « ${n} »`,
        `das Archiv des Backends enthält ein unerwartetes „${n}“`,
        `el archivo zip del backend contiene un elemento inesperado, “${n}”`,
        `バックエンドのアーカイブに想定外の「${n}」が含まれています`,
      ),
    );
  };
}

/**
 * What installVibe needs.
 */
export interface VibeInstallOptions {
  /**
   * <toolsDir>/<version> (vibe.ts vibePaths).
   */
  installDir: string;
  plat: VibePlatform;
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
   * Both files to fetch, with their checksum; default: the pinned version's
   * (vibe.ts vibePinnedDownloads). A version from the update channel passes
   * what the channel recorded for it (vibe-updates.ts vibeChannelDownloads).
   */
  downloads?: Readonly<Record<VibeArchiveKind, VibeDownload>> | null;
  fetchImpl?: typeof fetch;
  /**
   * A download that sends nothing for this long is dropped; default
   * DOWNLOAD_STALL_MS.
   */
  stallMs?: number;
}

/**
 * The first bytes of a file (fewer when it is that short).
 */
function headOf(file: string, n = 4): Uint8Array {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Install `version` into `installDir` (a no-op when it is there already).
 */
export async function installVibe(opts: VibeInstallOptions): Promise<InstallResult> {
  const { installDir, plat, version, onOutput, tr } = opts;
  const already = findVibeInstall(installDir, plat);
  if (already) return { ok: true, binary: already };
  const fail = (why: string): InstallResult => ({
    ok: false,
    error: tr.t(
      `could not install Vibe ${version}: ${why}`,
      `impossible d’installer Vibe ${version} : ${why}`,
      `Vibe ${version} konnte nicht installiert werden: ${why}`,
      `no se pudo instalar Vibe ${version}: ${why}`,
      `Vibe ${version}をインストールできませんでした：${why}`,
    ),
  });
  const sources =
    opts.downloads !== undefined
      ? opts.downloads
      : version === VIBE_VERSION
        ? vibePinnedDownloads(plat)
        : null;
  if (!sources) return fail(noDownloadKnown(tr));
  for (const kind of ['acp', 'appServer'] as const) {
    const s = sources[kind];
    if (!s || !isVibeDownloadUrl(s.url)) {
      return fail(notAVendorDownload(tr, String(s?.url), 'Mistral'));
    }
    if (!vibeDownloadChecksum(s)) {
      return fail(
        tr.t(
          'its checksum is not a SHA-512 or a SHA-256',
          'sa somme de contrôle n’est ni un SHA-512 ni un SHA-256',
          'die Prüfsumme ist weder ein SHA-512 noch ein SHA-256',
          'su suma de comprobación no es un SHA-512 ni un SHA-256',
          'チェックサムがSHA-512でもSHA-256でもありません',
        ),
      );
    }
  }

  const staging = `${installDir}.partial-${process.pid}`;
  const giveUp = (why: string): InstallResult => {
    onOutput(failedLine(tr, why));
    fs.rmSync(staging, { recursive: true, force: true });
    return fail(why);
  };
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });

  // Each archive: fetched, checked, unpacked, then deleted (never two on
  // disk at once).
  const fetchOne = async (kind: VibeArchiveKind): Promise<string | { error: string }> => {
    const source = sources[kind];
    const sum = vibeDownloadChecksum(source)!;
    const file = path.join(staging, `${kind}.download`);
    onOutput(downloadingLine(tr, source.url));
    const got = await downloadFile(source.url, file, {
      fetchImpl: opts.fetchImpl ?? fetch,
      stallMs: opts.stallMs ?? DOWNLOAD_STALL_MS,
      onOutput,
      hash: sum.hash,
      maxBytes: VIBE_MAX_DOWNLOAD_BYTES,
      tr,
    });
    if ('error' in got) return got;
    const why = judgeVibeDownload(got, sum.hex, tr);
    if (why) return { error: why };
    onOutput(checksumVerifiedLine(tr));
    return file;
  };

  const ui = vibeUiPath(staging, plat);
  const appServer = vibeAppServerPath(staging, plat);
  try {
    const acp = await fetchOne('acp');
    if (typeof acp !== 'string') return giveUp(acp.error);
    const inner = vibeUiArchivePath(plat);
    const unpackedUi = await unpackZip(acp, staging, {
      pick: (m) => (m.name === inner && m.kind === 'file' ? plat.ui : null),
      maxMembers: VIBE_MAX_ZIP_MEMBERS,
      maxBytes: VIBE_MAX_UI_BYTES,
      tr,
    });
    fs.rmSync(acp, { force: true });
    if (unpackedUi.files !== 1) return giveUp(archiveLacks(tr, inner));
    const uiName = plat.ui;
    const uiMb = megabytes(unpackedUi.bytes);
    onOutput(
      tr.t(
        `  ${uiName} unpacked (${uiMb} MB)\n`,
        `  ${uiName} décompressé (${uiMb} Mo)\n`,
        `  ${uiName} entpackt (${uiMb} MB)\n`,
        `  ${uiName} descomprimido (${uiMb} MB)\n`,
        `  ${uiName}を展開しました（${uiMb} MB）\n`,
      ),
    );

    const server = await fetchOne('appServer');
    if (typeof server !== 'string') return giveUp(server.error);
    const unpackedServer = await unpackZip(server, path.join(staging, VIBE_APP_SERVER_DIR), {
      pick: vibeAppServerPick(plat, tr),
      allowLinks: true,
      maxMembers: VIBE_MAX_ZIP_MEMBERS,
      maxBytes: VIBE_MAX_APP_SERVER_BYTES,
      tr,
    });
    fs.rmSync(server, { force: true });
    if (!fs.existsSync(appServer)) return giveUp(archiveLacks(tr, plat.appServer));
    const name = plat.appServer;
    const files = unpackedServer.files;
    const mb = megabytes(unpackedServer.bytes);
    onOutput(
      files === 1
        ? tr.t(
            `  ${name} unpacked (1 file, ${mb} MB)\n`,
            `  ${name} décompressé (1 fichier, ${mb} Mo)\n`,
            `  ${name} entpackt (1 Datei, ${mb} MB)\n`,
            `  ${name} descomprimido (1 archivo, ${mb} MB)\n`,
            `  ${name}を展開しました（1ファイル、${mb} MB）\n`,
          )
        : tr.t(
            `  ${name} unpacked (${files} files, ${mb} MB)\n`,
            `  ${name} décompressé (${files} fichiers, ${mb} Mo)\n`,
            `  ${name} entpackt (${files} Dateien, ${mb} MB)\n`,
            `  ${name} descomprimido (${files} archivos, ${mb} MB)\n`,
            `  ${name}を展開しました（${files}ファイル、${mb} MB）\n`,
          ),
    );
  } catch (err) {
    return giveUp(downloadNotUnpacked(tr, errorText(err)));
  }

  for (const program of [ui, appServer]) {
    if (!vibeProgramMagicOk(plat, headOf(program))) {
      return giveUp(notAnExecutableHere(tr, path.basename(program)));
    }
    if (!plat.build.startsWith('windows')) fs.chmodSync(program, 0o755);
  }
  const installed = commitStagedInstall(
    staging,
    installDir,
    (dir) => findVibeInstall(dir, plat),
    plat.ui,
    tr,
  );
  return installed.ok ? installed : fail(installed.error ?? notInstalled(tr));
}

/**
 * "the archive holds no <name>".
 */
function archiveLacks(tr: Translate, name: string): string {
  return tr.t(
    `the archive holds no ${name}`,
    `l’archive ne contient pas ${name}`,
    `das Archiv enthält ${name} nicht`,
    `el archivo zip no contiene ${name}`,
    `アーカイブに${name}が含まれていません`,
  );
}
