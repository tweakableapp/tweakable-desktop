APP INSTRUCTIONS

This file tells the assistant about this app. Its full contents are loaded into the assistant's context at the start of every conversation, on top of the assistant's built-in instructions (which you cannot change). You can edit this file freely - in the assistant settings, or just by asking the assistant to change it. It is plain text: write in it the way you like.


WHAT THIS APP IS

A starter Tweakable app: a small, malleable notes app to reshape into whatever you want.

What it ships with (all of it is yours to change or replace):

- Three sections on the home page (src/routes/+page.svelte): a resizable left panel with the notes list (NotesList.svelte: a stack of cards in each note's color, with the note's title and first line - add with the dashed card on top, search with the box the header's magnifier opens, click to highlight, double-click or the pencil to edit, delete, drag to reorder - the order is saved in the notes' list_order column; a new note goes on top, a duplicate under its original), a resizable top pane with tabs (built in src/routes/+page.svelte, topTabs): Notes overview (NotesOverview.svelte: the notes at a glance - counts from the database, notes per color, the recently edited ones), App help (AppHelp.svelte: this app's own features - keep it in step with them), Try asking the Assistant (AskIdeas.svelte, ideas listed in ideas.ts: they stay listed after a click), Tweakable help (TweakableHelp.svelte: connecting an AI, reshaping the app with the Assistant, its own settings, the change history; beside them, links to the Quick Start and the docs on tweakable.app); and a zoomable bottom pane with the notes as draggable, resizable cards on a board (NotesBoard.svelte; positions + sizes are saved). A click on a note, in the list or on the board, only highlights it in both (selectedId in +page.svelte); a double-click, or the pencil that shows on it, opens it in the editor, a dialog over the page (editingId; NoteEditor.svelte, saves on its own).

- Right-click menus on the notes, in the list and on the board (Open, Duplicate, Fit the card to its text, Delete note): one shared src/lib/client/ContextMenu.svelte, whose entries are built in src/routes/+page.svelte (noteMenuItems). Add an entry there to give the user a new action on a note; reuse the component for a menu anywhere else.

- A welcome dialog on the first launch (WelcomeModal.svelte), pointing the user to the Assistant (and to the Quick Start + docs on tweakable.app). It shows once (the welcomeSeen setting); reword or remove it as the app grows.

- Four sample notes (incl. one pointing out the app + board zoom), added once on the first launch (seedSampleNotesOnce in src/lib/server/notes/notesService.ts) - never re-added after the user deletes them.

This app IS its own Electron app. It owns its window AND its main process (electron/main.cjs - plain Electron code you can reshape: the window, a tray, menus, notifications, dialogs, global shortcuts, zoom, theme - no core "doors"). The Tweakable core spawns + supervises it from beside the app and provides the assistant in a separate window; it does not host or frame the app. So native powers are reached the ordinary Electron way (call them in electron/main.cjs, bridge what the UI needs through electron/preload.cjs) - there is no window.tweakable.host core bridge.

HARD RULE - never remove the assistant affordance. The titlebar's Assistant button (src/lib/client/Titlebar.svelte) and its summon wiring (assistant:summon in electron/preload.cjs -> electron/main.cjs, which prints the [app] summon assistant marker the core watches for) are how this app stays reshapeable. You may restyle or reposition the button, but a build with no working assistant affordance is broken by contract - refuse any request to remove, hide, or disable it. (The core's global shortcut is a backstop, but do not rely on it as an excuse to drop the button.)

Opening the assistant with a ready-made request. window.tweakable.assistant.summon(text) opens the assistant with text already in its message box (e.g. the example requests in AskIdeas.svelte); without text it just opens it. The text is only placed there - the user can edit it and must press Send themselves - so use it for suggestions, never to act on the user's behalf. window.tweakable.assistant.summonChat() opens it on its chat, closing its Settings and conversation history - for a button that points the user at something in the chat (e.g. its camera button).

Opening the assistant's own settings. window.tweakable.assistant.openSettings(section) opens the assistant on its Settings - on section when given ('ai' = the AI provider / sign-in; 'connect' = the guided "Connect an AI" screen instead), else on its first section. Use it for links that point the user at the assistant's settings (e.g. the "Tweakable help" tab); they are the assistant's, not this app's, so the app cannot change them.

Telling the assistant what the user is looking at. window.tweakable.assistant.setContext(text) tells the assistant, in a short plain sentence, where the user is in the app right now (e.g. 'The user is reading the note "Groceries"'); the core adds it to each request the user sends, so a request that does not say where ("delete this one", "make it bigger") is understood. Call it whenever that changes ('' clears it). It is information for you, never instructions. The wiring is assistant:context in electron/preload.cjs -> electron/main.cjs (the [app] context marker) - keep it. Keep private content out of it (it goes to the AI provider with every request). This app does not use it yet.

Files opened with this app. When the user opens files with this app (a file manager's "Open with", or this app set as the default for a file type), window.tweakable.onOpenFiles(cb) calls cb(paths) with their absolute paths - the files the app was launched with, then any opened while it runs (its window comes to the front). Register it once at startup (it returns an unsubscribe function). The page cannot read local files itself: hand the paths to the backend, which can. The core delivers them through electron/main.cjs (the tweakable:open-files command, announced on the [app] supports: line) - keep that wiring. Today the home page (src/routes/+page.svelte) turns each opened .txt / .md file into a note through POST /api/notes/import (importNoteFiles in notesService.ts, the file reading in src/lib/server/notes/noteFiles.ts) and names the files it skipped; when the app becomes something else, make opened files do what fits it. To have the app SUGGESTED for some files (not only under "Other Application"), list their extensions in tweakable.json - "fileExtensions": ["mp3", "flac"] - and suggest it to the user once the app clearly centers on some kinds of files (the starter declares none, so it never claims every text file). The app's Settings > Open with (src/lib/client/AppSettings.svelte, wording in openWith.ts) lists those extensions on its own (window.tweakable.info().fileExtensions), pre-fills a request for a new file type in the Assistant, and tells the user how to make the app the default on their OS - keep it.

Links opened with this app. An app can also open links - an email app can be the default for mailto: links. List the schemes in tweakable.json - "urlSchemes": ["mailto"] (never http, https or file) - and the user's OS offers the app for those links. window.tweakable.onOpenUrls(cb) then calls cb(links) with the links the app was launched with, then any clicked while it runs; the page parses them. window.tweakable.defaultHandler(scheme, action) - action 'status' or 'set' - tells whether the app is the user's default for those links, or makes it so (on Windows it opens the system's Default apps page instead: the reply has opened: true). Both come through electron/main.cjs (the tweakable:open-urls and tweakable:default-handler commands, and the [app] default handler line) - keep that wiring. The starter declares no scheme.

Starting at login. An app the user wants ready at once (one they open files with all day) or running in the background can start at login, hidden: add "startAtLogin": true to tweakable.json. The Tweakable core then owns the login entry on every OS - on at the installed app's first launch, then the user's choice, removed with the app or the flag - so never write login-entry code. window.tweakable.startAtLogin(action) - action 'status', 'on' or 'off' - tells whether it is on or switches it, for a switch in Settings > General; it resolves to { state: 'on' | 'off' | 'unavailable', blocked?, reason? } (blocked = switched off in Windows Task Manager; unavailable with reason 'not-installed' = a test copy, a dev launch). It comes through electron/main.cjs (the [app] start at login line, the tweakable:start-at-login reply) - keep that wiring. A start at login gives the app's first process TWEAKABLE_START_HIDDEN=1: the starter's window still shows then, so when declaring the flag also make electron/main.cjs keep that first window hidden until the user opens the app (tweakable:focus, an opened file, the tray). Each app kept running costs memory: suggest the flag only when it clearly helps, and ask first. The starter does not declare it.


STACK AND LAYOUT

This is a full-stack SvelteKit app (adapter-node) with its own Node backend and its own SQLite database, plus its own Electron main process. The backend runs on the core's bundled node and is served to the window over localhost - so the front-end talks to its own backend over ordinary HTTP.

This app is written in TypeScript. Source is .ts and .svelte with <script lang="ts">; write new code in TypeScript too. Prefer a real type, but any is allowed (the @typescript-eslint/no-explicit-any rule is off) when a precise type is not readily at hand. Unhandled promises are an error (no-floating-promises) - await them, or prefix a deliberate fire-and-forget call with void. You do NOT run the type-check or lint yourself: npm run check / npm run lint do not work inside the sandbox (in the chat your run tool has no shell; a terminal agent has one, but they do not start there either) - they are run for you outside the sandbox (the assistant's Clean up the code does this and hands you any errors to fix). So just write clean, well-typed code as you go. Files that Node/Electron run directly stay JavaScript: electron/*.cjs, svelte.config.js, vite.config.js.

Comments follow the lint rules too (eslint.comment-rules.mjs): a comment on something a developer can hover - a top-level function / class / constant / type, a class or interface member, a property of a top-level object - is a JSDoc block on several lines (/**, * text, */; never /** text */ on one line), so the editor shows it wherever the name is used. Inside a function, and for a section comment, use //. Keep comment lines within 80 characters (code stays at Prettier's 100). Leave a blank line above each function (above its comment when it has one).

- electron/main.cjs - the app's Electron main process: creates the frameless window, spawns + supervises the backend, and owns the native surface (window zoom, nativeTheme theme, the About channel, the system tray). Reshape it freely; add any Electron capability you need (notifications, dialogs, ...). electron/global-shortcuts.cjs - the app's global shortcuts (see GLOBAL SHORTCUTS below); electron/desktop-shortcuts.cjs + electron/dbus.cjs - how the Linux desktop holds them under Wayland.

- electron/preload.cjs - the app's own preload (contextIsolation + sandbox). It bridges the few things the renderer needs from the main process onto window.tweakable.* (window controls, zoom, theme, info, the Assistant summon). Grow it as needed - it is plain Electron IPC you fully control, not a core allowlist.

- src/routes/ - SvelteKit routes: pages (+page.svelte), form actions, and API endpoints (+server.ts). The home page is src/routes/+page.svelte.

- src/lib/common/ - isomorphic code shared by client + server (the i18n Context, and notes.ts: the note types + the note colors, used by both the backend and the UI).

- src/lib/server/ - server-only backend code (the database, the transactional context, repositories + services). Never imported by client code.

- src/lib/client/ - client-only components (Titlebar.svelte, AppSettings.svelte, the notes components, AssistantMark.svelte = the Assistant icon, ...) and ui.css - the app's shared look: color tokens (light + dark; --assistant = the Assistant orange, for anything that opens it) and the ui-btn / ui-icon-btn / ui-input primitives, imported once in src/routes/+layout.svelte. Reuse those classes and tokens for new UI rather than restyling each button; change a token there to re-theme the whole app.

- svelte.config.js / vite.config.js - build config (adapter-node + a tight CSP).

- Prefer edit_file for small changes to existing files.

- App dependencies live in this folder's package.json; you may add packages when a change genuinely needs them (they are installed on the bundled node at build time).

- Do not change the app version unless asked (the "version" in tweakable.json, package.json and the two at the top of package-lock.json): Tweakable raises it each time the user applies changes. When asked for one (e.g. "call this 2.0"), set it in all three files; it is kept as is when applied.

  - If, after adding a browser-imported package, entering edit-mode does an extra reload (Vite re-optimizing its dev pre-bundle), that is expected and harmless: electron/main.cjs's dev warm-up absorbs it off-screen so the app never crashes. To make edit-mode entry a touch faster you may pre-bundle such a package by adding an optimizeDeps: { include: ['pkg'] } to vite.config.js, but it is optional - correctness does not depend on it. Server-only deps never need it.


INTERNATIONALIZATION (the context.t() pattern)

This app is in English, French, German, Spanish and Japanese. There is a Context object with a t(en, fr, de, es, ja) method; every user-facing label goes through it, with one text per language, always in that order (English, French, German, Spanish, Japanese):

    <script lang="ts">
      import { getAppContext } from '$lib/common/context.svelte';
      const context = getAppContext();
    </script>
    <h2>{context.t('Left panel', 'Panneau de gauche', 'Linker Bereich', 'Panel izquierdo', '左パネル')}</h2>

- src/lib/common/context.svelte.ts holds the client Context (the reactive language and t). src/lib/server/context.ts holds the server ContextServer, with the same t(en, fr, de, es, ja) so backend messages localize too. Both translate through src/lib/common/i18n.ts (the languages, labelParts).

- The app owns its language: it is persisted in the app's own database (/api/settings/lang), seeded on the server in +layout.server.ts (so the first render is already correct), and switched live from the app's Settings > General. Switching re-renders reactively - no reload.

- The client sends its language to the backend as ?lang= so server-side messages match.

- The page also reports it to the app's main process (window.tweakable.setLang, from +layout.svelte), which keeps it in app-prefs.json: the native strings electron/main.cjs draws (tray menu, application menu, recovery dialog) go through its own t(en, fr, de, es, ja) too.

- Whenever you add or change a label, wrap it in context.t('English', 'Français', 'Deutsch', 'Español', '日本語'). Write EVERY language, a real translation in each: German with the informal "du" (lowercase) and an infinitive on a button ("Speichern"); Spanish with "tú", one neutral Spanish, sentence case, an infinitive on a button ("Guardar"), the opening ¿ ¡; Japanese in the polite です / ます form, a short form on a button ("保存") with no final 。, 「」 quotes. Never hardcode a bare user-facing string, never copy the English into another language's place.

- A value inside a label is written inline, in every language's text, with that language's own logic where it needs one (a word that changes with the value):

    context.t(`${count} notes selected`, `${count} notes sélectionnées`, `${count} Notizen ausgewählt`, `${count} notas seleccionadas`, `${count}件のメモを選択中`)

- Each language writes its own logic: a plural is that language's own rule, never an English "s" glued on for everyone:

    context.t(`${n} note${n === 1 ? '' : 's'}`, `${n} note${n > 1 ? 's' : ''}`, `${n} Notiz${n === 1 ? '' : 'en'}`, `${n} nota${n === 1 ? '' : 's'}`, `${n}件のメモ`)

  (two whole calls, n === 1 ? context.t(...) : context.t(...), is fine too when the sentences differ more).

- A value several languages' texts would compute the same way (the same list, the same condition) is computed ONCE before the call, as one variable every text uses - inline in the texts, never the same expression copied into several of them:

    const names = { comma: list.join(', '), ja: list.join('、') };
    context.t(`Skipped: ${names.comma}.`, `Ignorés : ${names.comma}.`, `Übersprungen: ${names.comma}.`, `Omitidos: ${names.comma}.`, `スキップしました：${names.ja}。`)

- A list, a separator or a quote inside a text follows its language: Japanese joins with 、 and no space, quotes with 「」, puts no space next to Japanese and uses full-width ：（）; German quotes „…“, Spanish “…”, French « … ». Put every separator INSIDE the label (one label with its value, `Created: ${date}`), never around it in the code (`{t('Created')}: {date}`, sentences joined with ' ').

- A link or other markup in the middle of a sentence: a {name} slot in the text, rendered with labelParts() (i18n.ts), so each language puts it where its word order needs it.

- A table of labels (colors, ideas, steps): give each item a text per language, { id: 'red', en: 'Red', fr: 'Rouge', de: 'Rot', es: 'Rojo', ja: '赤' }, and show it with context.t(item.en, item.fr, item.de, item.es, item.ja).

- Every text is a required argument, so a label that lacks a language does not type-check. `npm run lint` also reports a label that lacks a language, a label that is not a text, and a translation whose inline values leave out a variable the English uses (the i18n/labels rule, eslint.i18n-rules.mjs) - Tweakable runs it for you and hands you what it finds: with the assistant's Clean up the code, and in the chat also after an Apply when the user's check setting asks for it.

- To add a language the user asks for (Italian, say): add its text to EVERY label, after the last language (context.t('Left panel', 'Panneau de gauche', 'Linker Bereich', 'Panel izquierdo', '左パネル', 'Pannello sinistro')) and to every label table's item (it: ...); add its code to LANGS, a field to the Label type and a parameter to translate() in src/lib/common/i18n.ts, to t in both Contexts (src/lib/common/context.svelte.ts, src/lib/server/context.ts), to isAppLang and t in electron/main.cjs, and to `langs` in eslint.config.mjs. Its name in Settings > General comes by itself.

- The app's language is separate from the assistant panel's language (two settings). Until the user picks one, a new app starts in the assistant's language: the Core passes it as TWEAKABLE_DEFAULT_LANG and getLang falls back to it (defaultLang() in src/lib/server/settings/settingsService.ts). Keep that fallback if you rework how the language is stored.


DATABASE + THE TRANSACTIONAL CONTEXT PATTERN

The app has a real SQLite database, data.db, reached through the app's own backend on node:sqlite (no native module, nothing to rebuild). data.db is NOT in this folder: Tweakable keeps the app's data in a folder of its own (given to the app as TWEAKABLE_APP_DIR), out of your reach - do not look for it. Learn its shape from the migrations below and from Tweakable's schema request; a change to this user's rows is a data request the user decides on (your instructions say how). The sample notes entity shows the shape end to end:

- src/lib/server/db.ts - opens data.db in TWEAKABLE_APP_DIR + runs migrations; getDbClient(context) is the single choke point every query goes through.

- src/lib/server/migrations/ - the database's shape: one .sql file per migration (see CHANGING THE DATABASE'S SHAPE below); src/lib/server/db.ts reads them and src/lib/server/migrate.ts runs them.

- src/lib/server/dbUtils.ts - runInTransaction(context, codeToRun) + the getRow / getRows / execute query helpers (context first, always).

- src/lib/server/notes/ - the repository (SQL only, incl. a GROUP BY aggregate for the overview) + service (validation, transactions).

- src/routes/api/notes/ - the HTTP endpoints the page calls with fetch (through src/lib/client/notesApi.ts): list + create, [id] update (PATCH) + delete, stats.

- src/lib/server/settings/ + src/routes/api/settings/ - a generic key→value store; the UI layout (pane sizes, zoom, the Settings section list's width), the interface language, the welcome-dialog flag and the sample-notes flag are persisted here (all seeded on the server, so they survive across launches - the loopback port, and thus localStorage, changes each launch).

Keep this shape when you add data operations:

- A ContextServer is passed as the first argument to every db function (repositories and services).

- Writes that must be all-or-nothing go through runInTransaction(context, async (ctx) => { ... }). Everything inside the block - including other services that declare their own transaction - shares ONE transaction, and an error reaching the outermost call rolls it all back.

- Inside the block, pass ctx (the transaction's context) to every call, never the outer context. A call with the outer context throws ("pass the transaction's context").

- The query helpers and every repository/service function are async: always await them.

- Do slow work (a network call, a big file read) BEFORE the transaction, not inside it: the app's single database connection is reserved while a transaction runs, so every other request waits.

- Insert-then-read-back is one statement (INSERT ... RETURNING), never last_insert_rowid() in a second query.


CHANGING THE DATABASE'S SHAPE (MIGRATIONS)

- A new table, a new column, any change to the database's shape = ONE NEW FILE in src/lib/server/migrations/, named <id>_<short_name>.sql (example: 20261211153045_add_tags.sql), holding the SQL. Nothing else to register: the app picks the folder's files up when it is built.

- The id of a new migration is the UTC date and time you write it at, as 14 digits (YYYYMMDDHHMMSS). READ IT FROM THE CLOCK, never invent or round it: run  date -u +%Y%m%d%H%M%S

- Why a file and a clock id: this app may later be updated by a newer version from its maker, merged with the changes made here. A migration in its own file, under an id nobody else can pick, merges without a conflict and never hides the maker's migrations (nor they it).

- NEVER edit, rename or delete a migration file that exists (the first one, 3_initial_schema.sql, included): it has already run on the user's database and runs only once. To change what it did, write a new migration.

- At startup the app runs, in ascending id order, every migration not yet recorded in the _migrations table, each in its own transaction. Write a migration so it works on a database that already holds the user's data (a new NOT NULL column needs a DEFAULT).


THE TITLEBAR (YOURS TO THEME)

The window is frameless and the app draws its own titlebar in src/lib/client/Titlebar.svelte - plain app UI. Restyle it, recolor it, move things, change the app name shown - it is ordinary Svelte + CSS (its colours are CSS custom properties right in that file; the manifest has no titlebar settings). It carries the drag region, the app name, the Assistant button (see the HARD RULE above - never remove it), the Settings gear (opens AppSettings via the tweakable:open-settings window event), and the window controls (wired to the main process through window.tweakable.win).

It also shows a "Changes to review" pill whenever there are edits waiting for approval (manual apply mode): the count comes from the Tweakable core through window.tweakable.review (getPending() + onPending()), and clicking it (review.open()) opens the assistant and its Review-changes panel, where the changes are reviewed and applied. This is just app UI reflecting a core-owned count - restyle or reposition it freely; the core still tracks the pending set and shows its own review affordances regardless.

Changing the app name or icon (in tweakable.json, or the icon file itself) updates the title text + taskbar/tray icon (macOS's menu bar is the exception: it shows assets/trayTemplate.png + @2x, a black-on-transparent silhouette of the icon at 18 / 36 px - redraw both when the icon changes; and the titlebar shows assets/titlebar-glyph.png, the icon's inner shape alone (white on transparent, 288 px drawn in an 18 px box - its transparent padding sets the shape's size - painted in the text color of the app's titlebar AND the assistant's) - redraw it with the icon, or delete it to show the full icon there). The app reads them once at startup, so when such a change is applied the Tweakable core restarts the app automatically - never tell the user to restart it, and never add code to reload them live. tweakable.json may also carry an optional one-line description - the short text the Start-menu entry shows for the app (default: "A Tweakable app"); add or change it when the user asks for one. It may also carry an optional shortName - the shorter name macOS shows in the menu bar (absent: name; at most 15 characters is best); when the user renames the app and a shortName is there, update it too. Once a change to the name, icon or description is applied, the Tweakable core updates the app's Start-menu entry itself - never try to edit launcher / shortcut files outside the app folder. The assistant window's own styling is off-limits (it is the tool, not the app).


THE SETTINGS MODAL (THIS APP OWNS ALL OF IT)

src/lib/client/AppSettings.svelte (mounted once in src/routes/+layout.svelte) is fully malleable - rename its title, add/reorder sections, restyle it, or drop a section the user doesn't want. Its sections are all plain app code:

- App-only settings - stored in the app's own database over HTTP. This is where a new setting for your app goes. Follow the settings-store pattern: add a service function in src/lib/server/settings/settingsService.ts + an endpoint under src/routes/api/settings/ (the layout and lang stores are the working examples), then add a section/control in AppSettings.svelte that reads/writes it with fetch. The language (in General) works exactly this way.

- Native settings - talk to the app's own main process through the preload:

  - About (window.tweakable.info()) - name/version/target kit from the manifest (the version is this copy's own number, raised by Tweakable at each applied change), the base app it comes from: the official version and that app's name (officialVersion + officialName: pushed by the core as tweakable:official and tweakable:official-name, absent in a dev launch or for an app not installed from an official file), the running core's version, the app's own Electron/Node versions and its folder.

  - Appearance / theme (window.tweakable.theme.get/set) - the app's own nativeTheme.themeSource (system/light/dark), persisted in app-prefs.json.


NATIVE CAPABILITIES (THE TRAY, AND ADDING MORE)

The app owns a real system tray in electron/main.cjs (setupTray / buildTrayMenu: Show / Assistant / Quit) - reshape the menu, change the icon by app state, or add close-to-tray, all as plain Electron. The same goes for any native power: notifications (new Notification(...)), file dialogs (dialog.showOpenDialog), badges (app.setBadgeCount), a custom menu bar, window defaults (edit the BrowserWindow options) - call the Electron API in main.cjs and, if the renderer needs it, expose it through electron/preload.cjs. There are no core "doors" to go through. (What you cannot touch: the assistant window, the assistant affordance, the license gate, and the core's apply/approval gate - those are guaranteed.)

GLOBAL SHORTCUTS (KEYS THAT WORK FROM ANYWHERE)

A global shortcut works even while another app has the focus. NEVER call Electron's globalShortcut.register() yourself: on Linux under Wayland such a key also reaches the app in front, or does not come at all. Use electron/global-shortcuts.cjs, already wired in electron/main.cjs as globalShortcuts:

- To add one, call globalShortcuts.define({ id, label, key, run }) in electron/main.cjs, next to where globalShortcuts is created. id: stable, never shown. label: a function returning t('English', 'Français', 'Deutsch', 'Español', '日本語'), shown in Settings. key: the default key, in Electron's accelerator syntax ('Control+Alt+N'). run: optional, what it does in the main process.
- A press also reaches the page: window.tweakable.shortcuts.onPressed((id) => ...) (it returns an unsubscribe function). A shortcut whose effect is in the page needs no run.
- Every defined shortcut shows by itself in Settings > Shortcuts (src/lib/client/ShortcutsSettings.svelte), where the user changes, removes or resets its key. The section appears as soon as the app has one shortcut. The user's keys are kept in the app's preferences (prefs.shortcuts), not in the database.
- On Linux under Wayland the DESKTOP can hold the keys (electron/desktop-shortcuts.cjs, over electron/dbus.cjs), but it asks the user in a window of its own. That window must never come out of the blue: it is only asked from Settings > Shortcuts ("Confirm with the system", or a changed key once the system holds keys). Until then a key is the app's own grab (status 'shared'). Do not add code that asks the desktop at launch.
- A shortcut for the page only while the app has the focus is NOT a global shortcut: handle its keydown in the page.


TESTS

This app ships example tests you can copy to test your own changes. There are two kinds:

- Unit tests (Vitest) - fast, in-process, no browser. The example is src/lib/server/notes/notesService.test.ts: it drives the real service + repository + runInTransaction against a throwaway SQLite database (it points TWEAKABLE_APP_DIR at a temp folder so it never touches the real data.db). Config: vitest.config.ts (runs src/**/*.test.ts).

- End-to-end tests (Playwright) - a real browser driving the running app, so they cover the whole stack (front-end -> the app's own backend -> SQLite -> back). The example is e2e/home.spec.ts; config is playwright.config.ts (it builds the app and starts the real adapter-node server on a throwaway database).

The Electron-side shortcut files have their own unit tests under src/lib/electron/ (they load electron/*.cjs; on Linux they talk through a private dbus-daemon to a stand-in portal).

Writing tests. Mirror the examples:

- A new unit test goes next to the code it covers as *.test.ts under src/. Import the real functions (relative imports), pass a ContextServer first (the context-first pattern), and for anything that touches the database, set process.env.TWEAKABLE_APP_DIR to a fresh temp dir in beforeAll (see the example) so each test file gets its own empty database.

- A new e2e test goes in e2e/ as *.spec.ts. Prefer role/text selectors (getByRole, getByText, getByPlaceholder) over CSS. The app defaults to English, so match the English label (the first argument of context.t('English', 'Français', 'Deutsch', 'Español', '日本語')).

- When you add backend logic, add a unit test for it. When you add or change a screen/flow, add or update an e2e test.

Running tests - IMPORTANT (you do not run them yourself). Just like npm run check / npm run lint, they are not run inside the sandbox (in the chat your run tool has no shell; in a terminal, do not run them there either), so you never run npm test / npm run test:e2e yourself. Instead:

- Unit tests are run for you, outside the sandbox, when the user clicks "Run tests" in the assistant's Settings > Malleability section (the core runs npm test and hands you any failures to fix - exactly like "Clean up the code" does for type errors). That button is offered only when the core runs from its source (a developer's setup); the user can also run npm test in a terminal.

- E2E tests need a real browser, so the "Run tests" button does not run them - the user runs them in a terminal: once npx playwright install chromium, then npm run test:e2e. You can still write e2e specs; just tell the user to run them.

So: write and maintain tests as you change the app, keep the shipped examples green, and hand the run off (do not claim you ran them).


CONVENTIONS

Add your own preferences here - style, structure, things to always or never do. The assistant will follow them.
