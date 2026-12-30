# CLAUDE.md - Tweakable Desktop (the Kit)

Tweakable Desktop runs **malleable** desktop apps: apps the user reshapes from the inside by asking an AI
assistant. This repo is the Kit's source: [`core/`](core) (the host, installed once per machine: runs the
apps, the assistant, the change review and history, the sandbox) and [`starter-app/`](starter-app) (the
default SvelteKit app, the template new apps start from). Start with [`README.md`](README.md), then
[`core/README.md`](core/README.md) and [`core/test/README.md`](core/test/README.md).

The one hard requirement: the Kit **stays malleable** - the assistant can reshape an app, and every change is
reviewed, kept in the history and easy to roll back. The core is immutable in normal use: an app's changes
never touch it.

## Rules

- **LF newlines only**, never CRLF.
- **No em dash or en dash** anywhere: a regular hyphen "-".
- **No external requests from the front-end**: never reference assets from another origin (fonts, CDNs,
  scripts, styles, images). Self-host everything.
- **Bump the version on every change**, patch by default, only the side you touched:
  - core: `core/package.json` (+ `core/package-lock.json`, lines 3 and 9);
  - starter app: `starter-app/tweakable.json` (what the titlebar shows) + `package.json` +
    `package-lock.json` - `src/lib/version.test.ts` fails when they differ.
- **Every user-facing label in every language**, one text each, always in this order (English, French,
  German, Spanish, Japanese): `context.t('Settings', 'Paramètres', 'Einstellungen', 'Ajustes', '設定')`. Every
  text is a required argument. German uses "du", Spanish "tú" (one neutral Spanish), Japanese the polite
  です / ます form. A value is inline in each text (`${n}`), each language with its own logic (its own plural rule, never an English "s" for everyone); a value several texts would compute the same way (a list, a condition) is computed ONCE before the call, as one variable every text uses (`const names = { comma: list.join(', '), ja: list.join('、') }`); a list, separator or quote follows its language (Japanese 、 with no space, 「」, full-width ：（）, no space next to Japanese) and every separator goes inside the label, never around it in the code; markup in the middle of a sentence (a link) = a `{name}` slot rendered with `labelParts()` (`i18n.ts`). A list of labels = items with `en` / `fr` / `de` /
  `es` / `ja` texts, shown with `t(item.en, item.fr, item.de, item.es, item.ja)`. `npm run lint` (the
  `i18n/labels` rule of `eslint.i18n-rules.mjs`, identical in `core/` and `starter-app/`) and, in `core/`,
  `npm run i18n -- check` (also a unit test) report a label that lacks a language, or a translation whose inline values leave out a variable the English uses. Adding a
  language: `npm run i18n -- export <lang>` (the list to translate), then `npm run i18n -- apply <lang> <file>
  --write` puts it in every call.
- **Test new core code**: a `node:test` unit under `core/test/` for pure logic, an e2e spec for the rest
  (`core/test/README.md`).
- **License header** on every core source file: line 1 (after a shebang / doctype) =
  `SPDX-License-Identifier: LicenseRef-Tweakable`, line 2 = `Copyright (c) Tweakable -
  https://tweakable.app/license`, in the file's comment form. `node tools/license-headers.mjs --fix` (in
  `core/`) adds it; `test/license-headers.test.ts` fails without it. NOT in `starter-app/` (it becomes the
  user's own app), not in the vendored Detours sources, not in `eslint.comment-rules.mjs` /
  `eslint.i18n-rules.mjs`.
- **How comments are written** (JS / TS / Svelte; enforced by `npm run lint` through
  `eslint.comment-rules.mjs`, identical in `core/` and `starter-app/`):
  - a comment on anything a developer can hover (a top-level declaration, a class / interface / type / enum
    member, a property of a top-level object constant) is a JSDoc block on several lines, never
    `/** text */` on one line;
  - `//` inside functions and for section comments, with a blank line before the code;
  - a file's header comment sits between two `//====...` banner lines that end at column 80 (in a Svelte
    component: the comment at the top of its `<script>`, the banners at the script's indent);
  - a comment line is at most 80 characters (code stays at Prettier's 100);
  - a function declaration has a blank line above it (above its comment when it has one), unless it opens
    its block (`npx eslint --fix .` adds it);
  - `npm run comments [-- <path>]` (in `core/`, default: the whole Kit) lays existing comments out this way
    without changing their text; `npm run comments:verify` proves a change touched comments only.
- **Starter app = a user's app**: `starter-app/` is copied into every new app and then belongs to its user.
  Keep it plain and self-contained (it cannot import from `core/`); its `AGENTS.md` is what the in-app
  assistant reads.

## Checks

In `core/`: `npm run typecheck`, `npm run lint`, `npm test` (unit), `npm run test:e2e` (Linux: under `xvfb-run`).
In `starter-app/`: `npm run check`, `npm run lint`, `npm test`.
