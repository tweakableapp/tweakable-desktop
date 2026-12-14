// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// with-kit-export.ts - the export "with the Kit", from an exported app file to
// one bundle per system asked for: finds the Kit's installer for each system
// (kit-installer-fetch.ts: the website, else the cache when the website cannot
// be reached), asks ONCE before downloading anything, downloads what the cache
// lacks, and composes the bundles (kit-bundle.ts).
//
// Nothing is written where the user asked before every installer is in hand,
// and a bundle that cannot be composed takes the ones written before it away:
// a refusal or a failure leaves no bundle behind.
//
// Electron-free: the caller gives the question and the progress callbacks
// (apps-actions.ts: a native box, a push to the panel).
//==============================================================================

import fs from 'node:fs';
import { writeKitBundle } from './kit-bundle';
import type { WithKitTarget } from './shell-bridge';
import {
  askKitInstaller,
  cachedKitInstaller,
  fetchKitInstaller,
  isKitInstallerFailure,
  newestCachedKitInstaller,
  type KitInstallerDeps,
  type KitInstallerFailure,
  type KitInstallerInfo,
} from './kit-installer-fetch';

/**
 * The systems the Export form offers: the ones the website publishes an
 * installer for. macOS has ONE installer for both processors (universal).
 */
export const WITH_KIT_TARGETS: readonly WithKitTarget[] = [
  { os: 'linux', arch: 'x64' },
  { os: 'win', arch: 'x64' },
  { os: 'win', arch: 'arm64' },
  { os: 'macos', arch: 'universal' },
];

/**
 * `value` as the list of targets it names, each one of WITH_KIT_TARGETS and
 * named once; null when it is anything else (an empty list included).
 */
export function parseWithKitTargets(value: unknown): WithKitTarget[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const targets: WithKitTarget[] = [];
  for (const item of value as { os?: unknown; arch?: unknown }[]) {
    const known = WITH_KIT_TARGETS.find((t) => t.os === item?.os && t.arch === item?.arch);
    if (!known || targets.includes(known)) return null;
    targets.push(known);
  }
  return targets;
}

/**
 * Where the export is, for the panel: finding the installers, downloading one
 * (percent: tenths, 0 at its start), composing one bundle.
 */
export type WithKitProgress =
  | { step: 'asking' }
  | { step: 'downloading'; target: WithKitTarget; percent: number }
  | { step: 'composing'; target: WithKitTarget };

/**
 * What the export needs from its caller.
 */
export interface WithKitExportDeps {
  kitSlug: string;
  kitName: string;
  /**
   * This core's major: the installers are of the same one.
   */
  major: number;
  installer: Omit<KitInstallerDeps, 'onOutput'>;
  /**
   * The one question before any download: the installers the cache lacks,
   * with their signed sizes. False = the user declined.
   */
  confirmDownload: (
    downloads: { target: WithKitTarget; info: KitInstallerInfo }[],
  ) => Promise<boolean>;
  onProgress?: (progress: WithKitProgress) => void;
  /**
   * The bundle templates' folder; default: the core's own.
   */
  templatesDir?: string;
}

/**
 * The export's outcome: the bundles written, a refusal, or why an installer
 * could not be had (and for which system).
 */
export type WithKitExportResult =
  | { ok: true; files: string[] }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; target: WithKitTarget; failure: KitInstallerFailure };

/**
 * Export `appFile` (an ordinary export of the app `appName` `appVersion`) with
 * the Kit, one bundle per target, into `outDir`.
 */
export async function exportWithKit(
  inp: {
    appName: string;
    appVersion: string;
    appFile: string;
    outDir: string;
    targets: readonly WithKitTarget[];
  },
  deps: WithKitExportDeps,
): Promise<WithKitExportResult> {
  const progress = deps.onProgress ?? (() => {});

  // 1. Which installer, per system: the website's newest of this major; when
  //    the website cannot be reached, the newest one the cache holds.
  progress({ step: 'asking' });
  const found: { target: WithKitTarget; info: KitInstallerInfo; file: string | null }[] = [];
  for (const target of inp.targets) {
    const wanted = { slug: deps.kitSlug, os: target.os, arch: target.arch, major: deps.major };
    const asked = await askKitInstaller(wanted, deps.installer);
    if (!isKitInstallerFailure(asked)) {
      found.push({
        target,
        info: asked,
        file: await cachedKitInstaller(asked, deps.installer.cacheDir),
      });
      continue;
    }
    const cached =
      asked.reason === 'network' ? await newestCachedKitInstaller(wanted, deps.installer) : null;
    if (!cached) return { ok: false, target, failure: asked };
    found.push({ target, info: cached.info, file: cached.file });
  }

  // 2. The one question, when something must be downloaded.
  const missing = found.filter((f) => f.file === null);
  if (missing.length > 0) {
    const downloads = missing.map(({ target, info }) => ({ target, info }));
    if (!(await deps.confirmDownload(downloads))) return { ok: false, cancelled: true };
  }

  // 3. Every installer in hand first, then the bundles.
  for (const item of missing) {
    const { target } = item;
    progress({ step: 'downloading', target, percent: 0 });
    const got = await fetchKitInstaller(item.info, {
      ...deps.installer,
      onOutput: (text) => {
        const percent = /(\d+)%/.exec(text);
        if (percent) progress({ step: 'downloading', target, percent: Number(percent[1]) });
      },
    });
    if (!got.ok) return { ok: false, target, failure: got };
    item.file = got.file;
  }
  const files: string[] = [];
  try {
    for (const { target, info, file } of found) {
      progress({ step: 'composing', target });
      const bundle = await writeKitBundle(
        {
          appName: inp.appName,
          appVersion: inp.appVersion,
          appFile: inp.appFile,
          kitName: deps.kitName,
          installer: { info, file: file as string },
          templatesDir: deps.templatesDir,
        },
        inp.outDir,
      );
      files.push(bundle.file);
    }
  } catch (err) {
    for (const written of files) fs.rmSync(written, { force: true });
    throw err;
  }
  return { ok: true, files };
}
