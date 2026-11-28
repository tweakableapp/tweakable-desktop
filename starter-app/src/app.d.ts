//==============================================================================
// app.d.ts - ambient type declarations for the app.
//
// See https://svelte.dev/docs/kit/types#app.d.ts for the SvelteKit `App`
// namespace (Error, Locals, PageData, PageState, Platform) - left empty here
// (the defaults are fine).
//
// `window.tweakable` is the preload bridge the app's OWN main process
// (electron/main.cjs) injects: the window/zoom controls, the assistant summon,
// the review pill count, the recovery hooks, etc. It is absent during SSR and
// in a plain browser (vite dev without Electron), so every call site guards it.
// Typed loosely as `any` on purpose: it is a wide, evolving surface the app
// talks to defensively (optional chaining everywhere), and pinning an exact
// shape here would just fight the malleable main process.
//==============================================================================

declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
    // interface Platform {}
  }

  interface Window {
    tweakable?: any;
  }
}

export {};
