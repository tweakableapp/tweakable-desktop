# Tests

The core has two test suites, both run from this folder's parent (`core/`):

| Suite      | Files                   | Runner                     | Command            |
| ---------- | ----------------------- | -------------------------- | ------------------ |
| Unit       | `test/*.test.ts`        | Node's test runner         | `npm test`         |
| End-to-end | `test/e2e/*.spec.ts`    | Playwright, real Electron  | `npm run test:e2e` |

Each runner only picks up its own files, so the two never mix.

## Unit tests

Pure-logic tests: no Electron, no display. They import the TypeScript sources directly (Node strips the
types, no build step) and check real git / process / file state in throwaway temp folders. They cover the
core's modules (the change history and its apply gate, the agent sandbox policy and the egress broker,
licensing and serials, the app install and update paths, the assistant's helpers, ...) and the starter
apps' Electron helpers, which they reference by relative path (`../../starter-app/electron/*.cjs`).

```sh
npm test
```

The tests of the app templates live here, on the core side, on purpose: an app is reshaped by its user
(through the assistant) and travels with every share, so tests inside it could be edited away and would
ship with every app. A user is free to add their own tests to their app.

Two helpers worth knowing:

- **`test/hooks/`** (wired into `npm test` with `--import`) redirects the `better-sqlite3` import to a
  `node:sqlite`-backed shim and resolves the core's extensionless `.ts` imports, so `db.ts`,
  `shell-config.ts`, `conversations.ts` and the rest run unchanged with no native module. The real
  better-sqlite3 load is covered by the end-to-end `core-launch.spec.ts`. See `test/hooks/loader.mjs`.
- **`test/helpers.ts`** gives every fixture write a strictly increasing, whole-second-apart mtime:
  isomorphic-git's `statusMatrix` trusts the index's cached `(mtime, size)`, so two writes within the same
  mtime tick could be missed, while real edits are seconds apart.

## End-to-end tests

Playwright launches the core (and the app it spawns) as real Electron processes, offscreen, each in a
throwaway home folder with a throwaway copy of the starter app, so a run never touches your own data or
the app sources. `test/e2e/core-harness.ts` holds the shared helpers (launch, output markers, attaching to
the app window over CDP, process lookup, clean shutdown).

Before the first run:

```sh
npm install          # Playwright and Electron are devDependencies
npm run build        # the specs run the built core (dist/)
```

`app-launch.spec.ts` runs the SvelteKit starter directly, so it also needs that app built: `npm install`
and `npm run build` in `../starter-app`. The first core boot of a run installs and builds the staged app
copy itself (npm), which is slow with a cold npm cache.

Run them:

```sh
npm run test:e2e                              # Linux: under xvfb-run, no desktop needed
npm run test:e2e:win                          # Windows and macOS: Playwright directly
npm run test:e2e -- test/e2e/summon.spec.ts   # one spec
```

Useful environment variables:

- `TW_E2E_ECHO=1` streams the core's output live (otherwise it is only printed by a failed assertion).
- `TWEAKABLE_E2E_APP=<folder>` stages another app instead of the SvelteKit starter, e.g. the React Router
  starter from its own repo (an absolute path, or one relative to the Kit root). Only
  the starter-agnostic specs apply (`core-launch`, `crash-recovery`, `runtime-mode`, and `apply`'s
  `electron/` relaunch): the others edit SvelteKit files, so run those specs by name.

### Specs that need more

A spec whose prerequisite is missing skips itself and says why:

- **Dev signing keys.** The Pro specs mint a dev Tweakable Pro serial with the dev serial signing key
  (`serial-signing.json`); the paid-app specs sign a licensing marker with the dev kit signing key
  (`kit-signing.json`). Each key is looked for in the core's `.dev-keys/` folder (gitignored), or at the
  path in `TWEAKABLE_SERIAL_SIGNING_KEY` / `TWEAKABLE_DEV_KIT_SIGNING_KEY` - see
  `tools/kit-packaging/dev-keys.mjs`. A dev core trusts these keys; a release core does not.
- **Tools on the machine:** `git` (the linked folder and Git specs), `openssl` (the HTTPS Git server),
  `libfaketime` (the trial clock guard, Linux), `xwininfo` from x11-utils (the window class spec, Linux).
- **A platform:** some specs are for one OS only (e.g. the Windows cage grants, the Linux window classes).

Playwright's output (`test-results/`, `test/e2e/artifacts/`) is gitignored.
