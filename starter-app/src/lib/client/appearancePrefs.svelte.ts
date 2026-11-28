/**
 * The title bar's display preferences (Settings > Appearance), shared by every
 * component showing what they control: "Show zoom control" (EVERY - / % / +
 * cluster on the page: the title bar's window zoom and the main area's), "Show
 * app version" (the app's own version after its name) and "Show Tweakable
 * versions" (the official version it is based on + the Core's). The main
 * process owns the saved values (app-prefs.json,
 * window.tweakable.win.get/set...); AppSettings announces a change with the
 * matching event so everything follows it live. Ctrl/Cmd + wheel zooms either
 * way.
 */
export const ZOOM_CONTROL_EVENT = 'tweakable:zoom-control-changed';
export const APP_VERSION_SHOWN_EVENT = 'tweakable:app-version-shown-changed';
export const TWEAKABLE_VERSIONS_SHOWN_EVENT = 'tweakable:tweakable-versions-shown-changed';

export const appearancePrefs = $state({
  zoomControl: true,
  appVersionShown: true,
  tweakableVersionsShown: false,
});

let following = false;

/**
 * Start following the preferences (once per window; safe to call from any
 * component).
 */
export function followAppearancePrefs(): void {
  if (following || typeof window === 'undefined') return;
  following = true;
  const win = (window as any).tweakable?.win;
  void win?.getZoomControl?.().then((v: unknown) => (appearancePrefs.zoomControl = v !== false));
  void win
    ?.getAppVersionShown?.()
    .then((v: unknown) => (appearancePrefs.appVersionShown = v !== false));
  void win
    ?.getTweakableVersionsShown?.()
    .then((v: unknown) => (appearancePrefs.tweakableVersionsShown = v === true));
  window.addEventListener(ZOOM_CONTROL_EVENT, (e) => {
    appearancePrefs.zoomControl = !!(e as CustomEvent).detail;
  });
  window.addEventListener(APP_VERSION_SHOWN_EVENT, (e) => {
    appearancePrefs.appVersionShown = !!(e as CustomEvent).detail;
  });
  window.addEventListener(TWEAKABLE_VERSIONS_SHOWN_EVENT, (e) => {
    appearancePrefs.tweakableVersionsShown = !!(e as CustomEvent).detail;
  });
}
