// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// license.js - the first-launch LICENSE gate renderer. Pulls the license text +
// localized chrome from the Core (window.license, exposed by
// src/license-preload.ts) and wires Agree / Decline. No inline script/style
// (shell:// CSP is 'self' only). See src/license-actions.ts showLicenseGate.
//==============================================================================

(async () => {
  const api = window.license;
  const el = (id) => document.getElementById(id);
  const heading = el('heading');
  const intro = el('intro');
  const note = el('note');
  const text = el('text');
  const agree = el('agree');
  const decline = el('decline');

  let info;
  try {
    info = await api.get();
  } catch {
    info = null;
  }
  if (info) {
    document.documentElement.lang = info.lang || 'en';
    if (info.t) {
      heading.textContent = info.t.heading;
      intro.textContent = info.t.intro;
      // The text in another language than the window (English inside a
      // German window): the note says so.
      if (info.t.note) {
        note.textContent = info.t.note;
        note.hidden = false;
      }
      agree.textContent = info.t.agree;
      decline.textContent = info.t.decline;
      // The window's title bar (the page title replaces the window's) and the
      // text box's name for a screen reader, when the Core gives them.
      if (info.t.title) document.title = info.t.title;
      if (info.t.textLabel) text.setAttribute('aria-label', info.t.textLabel);
    }
    text.textContent = info.text || '';
    if (info.textLang) text.lang = info.textLang;
  }

  const lock = () => {
    agree.disabled = true;
    decline.disabled = true;
  };
  agree.addEventListener('click', () => {
    lock();
    void api.accept();
  });
  decline.addEventListener('click', () => {
    lock();
    void api.decline();
  });
  agree.focus();
})();
