# Tweakable Desktop - the core

The core is the host every Tweakable desktop app runs on. It is installed once per machine and shared
by all the apps of this Kit. It starts an app, gives it an AI assistant the user can ask for changes,
and keeps those changes safe: they are reviewed before they apply, every version is kept, and the AI
works in a sandbox.

The core never changes when the user reshapes an app. Only the app folder does (see the starter in
[`../starter-app`](../starter-app)).

## What it does

- **Runs the app.** An app is a full-stack program in its own folder: a web front-end, its own Node
  backend and database, and its own Electron main process (`electron/main.cjs`). The core installs the
  app's dependencies (`npm ci`) and runs the build the app declares in `tweakable.json`
  (`build.command`), then starts the app's main process on the core's Electron. That process starts the
  app's server (`server.entry`, or `dev.command` in edit mode) and opens the window. Everything runs on
  the core's bundled Node runtime ([`native/node`](native/node)), so the user needs no Node install.
- **The assistant.** A separate window ([`shell/`](shell), Svelte) with a chat, Settings and the
  change review. The chat runs in the main process on the AI SDK, with the user's own API key
  (Claude, OpenAI, Gemini and others). The user can instead run Claude Code (or Codex, on Linux and
  macOS) in a terminal inside the assistant, also caged.
- **Changes are reviewed, versioned and reversible.** The assistant edits a working copy of the app.
  A change reaches the running app only when the user applies it (or automatically, if they chose
  so). Every applied version is kept in a Git history the assistant cannot touch, and Settings >
  Changes history restores any of them.
- **The AI is caged.** The assistant's tools and the terminal agents can only reach the app folder
  (plus folders the user shares read-only), through the OS sandbox: Landlock on Linux,
  `sandbox-exec` on macOS, AppContainer on Windows ([`native/sandbox-helper`](native/sandbox-helper)).
  Their network goes through an egress proxy with a host allow-list. The app itself is not caged:
  the user approves what it becomes.
- **Licensing.** Free to use; a Tweakable Pro serial unlocks the paid features and paid apps.
- **Installs and updates.** The Kit installers place the core and its apps, register them with the
  desktop ("Open with", the Start menu / Dock), and keep the user's apps and data when the core is
  updated or uninstalled.

The core's own settings live in its database, `core.db` (better-sqlite3), in the Electron user-data
folder - never in an app folder.

## Run it from source

You need Node 22.18 or newer (the tests run the TypeScript sources directly) and npm. The bundled Node
runtimes, the Linux build toolchain and the toolbox programs are not in git: they are release assets of
[tweakable-desktop-native](https://github.com/tweakableapp/tweakable-desktop-native), pinned by their
SHA-256 in `native/{node,toolchain,toolbox}/SHA256SUMS` (the release tag: `native/assets.json`). The
build downloads the ones your OS needs and refuses any file that does not match its pin
(`tools/native-assets.mjs`; `npm run native:fetch` does it alone, `-- --all` for every platform).

```sh
cd core
npm install          # also downloads Electron
npm start            # fetches the native binaries, builds the core, starts it on the SvelteKit starter
```

`npm run build` (run by `npm start`) bundles the main process (`src/` -> `dist/`, esbuild), the
assistant window (`shell/src/` -> `shell/assistant.bundle.*`) and extracts the bundled runtimes.

To run another app folder, name it in `KIT_APP_DIR` (an unpackaged core only):

```sh
KIT_APP_DIR=../../tweakable-react-starter-app npm start
```

`better-sqlite3` is a native module built for Electron's ABI by `npm install`.

## Test

```sh
npm test             # unit tests (Node's test runner, no display)
npm run test:e2e     # end-to-end tests (Playwright drives the real Electron app; Linux: under Xvfb)
npm run lint         # prettier + eslint + the TypeScript and Svelte type checks
npm run comments     # lay out the comments the way the lint wants them (their text unchanged)
npm run comments:verify  # prove the uncommitted changes touched comments only
```

See [`test/README.md`](test/README.md). The Pro and paid-app tests need a dev serial signing key; they
skip without one.

## Package the Kit

`npm run kit:linux`, `kit:win`, `kit:mac` (and their arm64 / universal variants) build the installable
Kit; `app:*` builds an app on its own. See [`tools/kit-packaging/README.md`](tools/kit-packaging/README.md).

## Layout

| Folder            | What                                                                      |
| ----------------- | ------------------------------------------------------------------------- |
| `src/`            | The main process (TypeScript, one module per concern; `main.ts` wires it). `boot.ts` is the entry point: a launch of an app that already runs hands over to it there, before the rest is loaded (`launch-forward.ts`) |
| `shell/`          | The assistant window, the splash and the license windows                  |
| `assets/`         | Icons and the instructions given to the AI agents                         |
| `native/`         | Bundled binaries: Node, build toolchain, sandbox helpers, toolbox         |
| `tools/`          | Packaging, signing and dev tools                                          |
| `test/`           | Unit tests; `test/e2e/` the end-to-end tests                              |
| `build-core.mjs`  | The build script                                                          |

## License

The [Tweakable License](../LICENSE) ([French](../LICENSE.fr)). The source is available; the license
says what you may do with it.
