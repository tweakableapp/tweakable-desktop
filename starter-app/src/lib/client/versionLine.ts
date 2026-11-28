//==============================================================================
// versionLine.ts - the version line next to the app name in the titlebar, per
// the two switches of Settings > Appearance: "Show app version" (this app's own
// number) and "Show Tweakable versions" (Tweakable's - the core's - and the
// official version of the base app this app comes from - its full name is in
// Settings > About).
// No framework code: the titlebar only renders it.
//==============================================================================

/**
 * The versions next to the app name: the app's own, the core's and the
 * official version the app is based on ('' when unknown).
 */
export interface Versions {
  app: string;
  core: string;
  official: string;
}

/**
 * The versions as the main process sends them (any field may be missing, the
 * whole value too).
 */
export function toVersions(v: any): Versions {
  return { app: v?.app || '', core: v?.core || '', official: v?.official || '' };
}

/**
 * The version line: "v1.0.4 · Tweakable v1.0.441 · Base app v2.4.12" (''
 * when nothing is shown; the Tweakable version is the core's). `baseLabel`
 * names the base app in the app's language ("Base app").
 */
export function versionLine(
  v: Versions,
  showApp: boolean,
  showTweakable: boolean,
  baseLabel: string,
): string {
  const parts = [showApp && v.app && `v${v.app}`];
  if (showTweakable) {
    parts.push(v.core && `Tweakable v${v.core}`, v.official && `${baseLabel} v${v.official}`);
  }
  return parts.filter(Boolean).join(' · ');
}
