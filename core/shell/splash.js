// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// splash.js - swaps the "launching" message for the FIRST launch of an app. The
// very first time a copy is opened the Core must do a one-time dependency
// install + build (it has no node_modules / dist yet), which takes noticeably
// longer than a warm launch; this tells the user that up front so the wait is
// expected, not alarming.
//
// The Core loads shell://splash/splash.html?first=<0|1>&lang=<en|fr>
// (src/main.ts showSplash). The shell:// handler resolves the file from the
// pathname only, so the query never affects which file is served - it is read
// here from location.search. Pure DOM + same-origin (script-src 'self'); no
// preload / IPC needed because the splash needs only a boolean + the interface
// language. If the script is blocked, the HTML's built-in English "normal
// launch" text stays as the fallback.
//==============================================================================

(function () {
  var q = new URLSearchParams(location.search);
  var first = q.get('first') === '1';
  var lang = q.get('lang') === 'fr' ? 'fr' : 'en';

  // Kept here (not in the Core) because the splash needs no privileged data -
  // unlike the license page, whose strings come from the Core over a preload.
  var STRINGS = {
    en: {
      normalTitle: 'Getting your app ready',
      normalSub: 'This only takes a few seconds.',
      firstTitle: 'Setting up your app',
      firstSub:
        'The first launch takes a little longer while your app is built. This happens only once.',
    },
    fr: {
      normalTitle: 'Préparation de votre application',
      normalSub: 'Cela ne prend que quelques secondes.',
      firstTitle: 'Configuration de votre application',
      firstSub:
        "Le premier lancement prend un peu plus de temps, le temps de construire votre application. Cela n'arrive qu'une fois.",
    },
  };

  var s = STRINGS[lang];
  document.documentElement.lang = lang;

  var title = document.getElementById('title');
  var subtitle = document.getElementById('subtitle');
  if (title) title.textContent = first ? s.firstTitle : s.normalTitle;
  if (subtitle) subtitle.textContent = first ? s.firstSub : s.normalSub;
})();
