//==============================================================================
// tweakableSite.ts - the pages of Tweakable's website this app links to (the
// Tweakable help tab, the welcome dialog, Settings > About) and how they open:
// in the user's browser (the main process's shell:open-url), never inside the
// app window. In a plain browser (a dev run without Electron) such a link stays
// a normal link.
//==============================================================================

/**
 * Tweakable's website.
 */
export const TWEAKABLE_URL = 'https://tweakable.app';

/**
 * The Kit's Quick Start: install it, then connect the Assistant to an AI, step
 * by step.
 */
export const QUICK_START_PATH = '/kits/tweakable-desktop/quick-start';

/**
 * The Kit's documentation: what it is and its guide.
 */
export const DOCS_PATH = '/kits/tweakable-desktop';

/**
 * The full address of a website page, in the app's language (the French pages
 * live under /fr).
 */
export function tweakableSiteUrl(path: string, lang: string): string {
  return `${TWEAKABLE_URL}${lang === 'fr' ? '/fr' : ''}${path}`;
}

/**
 * A website link's click handler: open `url` in the user's browser instead of
 * following the link. Without the Electron bridge (a plain browser) it does
 * nothing, so the link is followed as usual.
 */
export function openInBrowser(e: { preventDefault(): void }, url: string): void {
  const openUrl = typeof window !== 'undefined' ? window.tweakable?.openUrl : undefined;
  if (!openUrl) return;
  e.preventDefault();
  void openUrl(url);
}
