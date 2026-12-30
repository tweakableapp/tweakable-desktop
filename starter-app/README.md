# Tweakable starter app (SvelteKit)

The default app of Tweakable Desktop: a small notes app (a list, a board of note cards, an overview and
help tabs) meant to be reshaped into anything. The user changes it by asking the assistant; you can
also change it by hand like any SvelteKit project.

It is a full-stack app in one folder:

| Path              | What                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------ |
| `src/routes/`     | The pages and the `/api/*` endpoints                                                 |
| `src/lib/client/` | The UI components (titlebar, notes list, board, editor, settings...)                 |
| `src/lib/server/` | The backend: the database (`node:sqlite`), repositories and services                 |
| `src/lib/common/` | Code shared by both sides (the `t(en, fr, de, es, ja)` language context, note types) |
| `electron/`       | The app's own Electron main process and preload: window, tray, menus                 |
| `tweakable.json`  | The manifest: identity, the Kit it targets, and how to build and run it              |
| `AGENTS.md`       | The instructions the assistant reads about this app                                  |

The manifest tells the core how to run the app: `build.command` (`npm run build`), `server.entry`
(`build/index.js`, the adapter-node server) and `dev.command` (`vite dev`, used in edit mode so applied
changes show through hot reload). The core installs the dependencies, builds, and starts
`electron/main.cjs`, which starts the server on a free loopback port and opens the window.

The app's data (`data.db`, its preferences, its window state) is not in this folder: the core keeps it in a
folder of its own for each copy of the app and passes it as `TWEAKABLE_APP_DIR`, so the assistant that
reshapes the code never reaches the data. Run on its own (`npm run dev`), the app keeps it in the working
directory.

## Run it

Through the core, from source (see [`../core/README.md`](../core/README.md)):

```sh
cd ../core
npm install
npm start            # the core runs this folder by default
```

For front-end work alone, `npm install` then `npm run dev` here serves the app in a browser (without
the Electron bridge: no titlebar actions, no assistant).

## Check and test

```sh
npm run check        # svelte-check
npm run lint         # prettier + eslint
npm test             # unit tests (vitest): the backend services
npm run test:e2e     # end-to-end (Playwright): builds the app and drives it in a browser
```

The tests of the shared Electron files (`electron/*.cjs`) live with the core's tests.

The React Router starter (its own repository,
[tweakable-react-starter-app](https://github.com/tweakableapp/tweakable-react-starter-app)) is the same app in
React; its `electron/` folder is identical to this one.
