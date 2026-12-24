// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vibe-pin.ts - the pinned Vibe release (version, the twelve files' URL,
// SHA-512 and size) and Mistral's build per platform. No Node import: the
// assistant's consent card (shell/src/ai-text.ts) reads the download size from
// it too. vibe.ts re-exports all of it.
//==============================================================================

/**
 * The pinned Vibe version: the first install and the fallback. Bump it here,
 * with VIBE_PIN, only after testing the new version.
 */
export const VIBE_VERSION = '3.2.7';

/**
 * A build of Vibe as Mistral's release files name it (<os>-<arch>).
 */
export type VibeBuildName =
  | 'linux-x86_64'
  | 'linux-aarch64'
  | 'darwin-x86_64'
  | 'darwin-aarch64'
  | 'windows-x86_64'
  | 'windows-aarch64';

/**
 * The two release programs the core installs from: `vibe-acp` (only for the
 * terminal UI inside it) and `vibe-app-server`.
 */
export type VibeArchiveKind = 'acp' | 'appServer';

export interface VibeDownload {
  /**
   * The exact file: a .zip (the format Mistral ships for every platform and
   * both programs).
   */
  url: string;
  /**
   * The SHA-512 of that file, lower-case hex: the pin's (hashed from a real
   * download). The install checks it when it is there.
   */
  sha512?: string;
  /**
   * Else its SHA-256, lower-case hex: the update channel's (GitHub's own
   * `digest` of the release file, vibe-updates.ts).
   */
  sha256?: string;
  /**
   * Its size in bytes (the consent card names the download's size).
   */
  size: number;
}

/**
 * A pinned download: always its own SHA-512.
 */
export type VibePinnedDownload = VibeDownload & { sha512: string };

/**
 * Where Mistral serves the builds; a download URL anywhere else is refused
 * (isVibeDownloadUrl).
 */
export const VIBE_DOWNLOAD_PREFIX = 'https://github.com/mistralai/mistral-vibe/releases/download/';

/**
 * The URL of one release file.
 */
export function vibeDownloadUrl(
  version: string,
  kind: VibeArchiveKind,
  build: VibeBuildName,
): string {
  const program = kind === 'acp' ? 'vibe-acp' : 'vibe-app-server';
  return `${VIBE_DOWNLOAD_PREFIX}v${version}/${program}-${build}-${version}.zip`;
}

/**
 * Both downloads of each VIBE_VERSION build, each SHA-512 taken from a real
 * download (Mistral publishes no checksums file beside them). Bump together
 * with VIBE_VERSION, all twelve.
 */
export const VIBE_PIN: Readonly<
  Record<VibeBuildName, Readonly<Record<VibeArchiveKind, VibePinnedDownload>>>
> = {
  'linux-x86_64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'linux-x86_64'),
      sha512:
        'a9580d02e92f18c8ae6686dd2aa6115f5a538a27c15b24bea310d775a66426e5' +
        '11e3ec5b22bfaea301b4f8481af0fc4504a1e917944da810cca73bec01360f0c',
      size: 162757045,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'linux-x86_64'),
      sha512:
        'c0b374205f123ff43a1805a7ea138baba638f89d4ea12369f2ba815db38acf3f' +
        'f085803f3e6ffdca9b86a34598ce5d46a76d8e8c18a8fcb936acdc4ceffd7c4d',
      size: 134671457,
    },
  },
  'linux-aarch64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'linux-aarch64'),
      sha512:
        '82ac8fe9912ac7bece1585eb2895ea6dd89feb3bf6cd40f1487f93dd2c963c6c' +
        '215b56e0a708bbe40b173d55afdca198ff8353a65715c0ea62abbd5631079ec0',
      size: 154708059,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'linux-aarch64'),
      sha512:
        '1b311d046b62d53e95ca82da25f12ba48a59c4ed40b9b51da8c13eafe57579d4' +
        'ffb989bdef445aeca899ac53f4a20bcc81bfd6585fce9ec493e6e3aa4c006775',
      size: 130019262,
    },
  },
  'darwin-x86_64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'darwin-x86_64'),
      sha512:
        '9d0afec7ca20d8f69f435df721313bb1dd6a9fac18fcfd412e65c4056ba5056a' +
        'b6cb51468a56e4efcf4bb4bea2ac0e17b37afe923fc0208617c58df77f0c44c7',
      size: 112155694,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'darwin-x86_64'),
      sha512:
        '96be0a2c3d9c7f5ea68c629660ba6bc04e40a5eb74916a440a1c4a848d9f82ec' +
        'f42adbc45a07c45eaed6c0fd91111de6863470080be7b6985af550e42dfb7d45',
      size: 127469273,
    },
  },
  'darwin-aarch64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'darwin-aarch64'),
      sha512:
        'e95acfc37665737abf98d3a6bd3b32a216ed2c061343f166d91dd14c4beb8b61' +
        '56f5a074f1fe6b2665ae269e72792a31856371dd97f49731469ff34f05818ea2',
      size: 106531780,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'darwin-aarch64'),
      sha512:
        '54a2a3e8020f005271788029eed7dfcd167714f4860839a7655bcddc640fbd69' +
        'c9d510dac70a5202564b6777c066e6a0418e4bb8fde8a8f266c62a3ca6cd95ac',
      size: 120447797,
    },
  },
  'windows-x86_64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'windows-x86_64'),
      sha512:
        'c45194de592bc21ab7a88a8151efcbc64752d6ee3e71468c9125f1320e202ac0' +
        '81365fa419be4f5bf4507a04fd1d6e046e3349bdda9a464ebbe8b5d7dd7e2a68',
      size: 106947274,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'windows-x86_64'),
      sha512:
        'ed932e665145a309091191d544c492eba86c5721eb5dace915900c5ae4f16588' +
        '37ee4c6b61272be691f66e3a36ef8a53db12eb5c10a84025fba4c62db5e1479e',
      size: 122578902,
    },
  },
  'windows-aarch64': {
    acp: {
      url: vibeDownloadUrl('3.2.7', 'acp', 'windows-aarch64'),
      sha512:
        '776667ddf5b69293bfeff5cf9b14eed0fd69bd20b7c4d5971d1d5524ca5fec01' +
        'f15ed205099d811700a3e1b05c440f559c2c029172aa00c65f7ec76608a92d0f',
      size: 101673019,
    },
    appServer: {
      url: vibeDownloadUrl('3.2.7', 'appServer', 'windows-aarch64'),
      sha512:
        '764d77ba8013562cf7d61d286b1dbace130eac3e8311a4ea241b466708047197' +
        'cd6582dda81c451bc22fb0657671b2f6501343a8a0ee4101d5aa9b2e91ba41c4',
      size: 101651395,
    },
  },
};

/**
 * A platform's Vibe build: its release name and its two programs' names.
 */
export interface VibePlatform {
  build: VibeBuildName;
  /**
   * The terminal UI's file name (the archive holds it at
   * `_internal/vibe/_bin/<ui>`; the install keeps it at its root).
   */
  ui: string;
  /**
   * The back end's program name, in VIBE_APP_SERVER_DIR.
   */
  appServer: string;
}

/**
 * Mistral's build for a Node platform + arch; null where it has none (another
 * system or arch, a Linux without glibc).
 */
export function vibePlatform(
  platform: string,
  arch: string,
  hasGlibc: boolean = true,
): VibePlatform | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  const cpu = arch === 'x64' ? 'x86_64' : 'aarch64';
  if (platform === 'linux') {
    if (!hasGlibc) return null;
    return { build: `linux-${cpu}`, ui: 'vibe-rs', appServer: 'vibe-app-server' };
  }
  if (platform === 'darwin') {
    return { build: `darwin-${cpu}`, ui: 'vibe-rs', appServer: 'vibe-app-server' };
  }
  if (platform === 'win32') {
    return { build: `windows-${cpu}`, ui: 'vibe-rs.exe', appServer: 'vibe-app-server.exe' };
  }
  return null;
}

/**
 * The two downloads of a platform's pinned build.
 */
export function vibePinnedDownloads(
  plat: VibePlatform,
): Readonly<Record<VibeArchiveKind, VibePinnedDownload>> {
  return VIBE_PIN[plat.build];
}

/**
 * What the consent card names: both archives together, in bytes.
 */
export function vibeDownloadSize(plat: VibePlatform): number {
  const d = vibePinnedDownloads(plat);
  return d.acp.size + d.appServer.size;
}
