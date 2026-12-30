// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// splash.js - shows the "launching" message the Core passes, in its interface
// language. The very first time a copy is opened the Core must do a one-time
// dependency install + build (it has no node_modules / dist yet), which takes
// noticeably longer than a warm launch; the Core's message then tells the user
// that up front so the wait is expected, not alarming.
//
// The Core loads shell://splash/splash.html?lang=<code>&title=<text>&sub=<text>
// (src/main.ts openSplashWindow, its texts translated there like every other
// label). The shell:// handler resolves the file from the pathname only, so the
// query never affects which file is served - it is read here from
// location.search. Pure DOM + same-origin (script-src 'self'); no preload / IPC
// needed. If the script is blocked, the HTML's built-in English "normal launch"
// text stays as the fallback.
//==============================================================================

(function () {
  var q = new URLSearchParams(location.search);
  document.documentElement.lang = q.get('lang') || 'en';

  var title = document.getElementById('title');
  var subtitle = document.getElementById('subtitle');
  if (title && q.get('title')) title.textContent = q.get('title');
  if (subtitle && q.get('sub')) subtitle.textContent = q.get('sub');
})();
