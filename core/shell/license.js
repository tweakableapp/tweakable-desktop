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
      agree.textContent = info.t.agree;
      decline.textContent = info.t.decline;
    }
    text.textContent = info.text || '';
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
