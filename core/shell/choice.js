// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// choice.js - the core's choice dialog page (src/choice-dialog.ts). Pulls the
// dialog from the core (window.choice, exposed by src/choice-preload.ts),
// builds its text + buttons, focuses the default one (Enter presses it,
// Escape = the cancel answer), and reports its height so the window fits it.
// No inline script/style (shell:// CSP is 'self' only).
//==============================================================================

(async () => {
  const api = window.choice;
  const el = (id) => document.getElementById(id);
  let spec = null;
  try {
    spec = await api.get();
  } catch {
    spec = null;
  }
  if (!spec) return;
  document.documentElement.lang = spec.lang || 'en';
  document.title = spec.title;
  // An SVG element has no `hidden` property: drop the attribute itself.
  el(spec.icon === 'warning' ? 'icon-warning' : 'icon-question').removeAttribute('hidden');
  el('message').textContent = spec.message;

  // The explanation: one paragraph per blank-line-separated block.
  const detail = el('detail');
  for (const para of String(spec.detail || '').split(/\n\s*\n/)) {
    if (!para.trim()) continue;
    const p = document.createElement('p');
    p.textContent = para.trim();
    detail.appendChild(p);
  }

  let answered = false;
  const choose = (i) => {
    if (answered) return;
    answered = true;
    for (const b of document.querySelectorAll('.btn')) b.disabled = true;
    void api.choose(i);
  };
  const actions = el('actions');
  let focus = null;
  spec.buttons.forEach((b, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn${b.style ? ` ${b.style}` : ''}`;
    btn.textContent = b.label;
    btn.addEventListener('click', () => choose(i));
    actions.appendChild(btn);
    if (i === spec.defaultId) focus = btn;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      choose(spec.cancelId);
    }
  });
  focus?.focus();
  api.size(Math.ceil(el('choice').getBoundingClientRect().height));
})();
