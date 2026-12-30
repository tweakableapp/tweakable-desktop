<script lang="ts">
  //============================================================================
  // The malleable app's root page: a small notes app the user reshapes by
  // talking to the assistant. Three sections:
  //   - LEFT (resizable): the notes list - add, search, pick a note, drag to
  //     reorder (NotesList).
  //   - TOP (resizable): tabs - Notes overview (NotesOverview), App help
  //     (AppHelp), Try asking the Assistant (AskIdeas), Tweakable help
  //     (TweakableHelp).
  //   - BOTTOM (zoomable): the notes as cards on a board you can drag around
  //     (NotesBoard).
  // A click on a note (in the list or on the board) HIGHLIGHTS it in both
  // (selectedId); a double-click, or the pencil on it, OPENS it in the editor,
  // a dialog over the page (editingId, NoteEditor).
  // This page owns the data: it talks to the app's own backend (/api/notes,
  // through notesApi) and hands the notes to the components, which only display
  // them and report what the user did.
  // Sizes + the board zoom persist across launches in the app's OWN database
  // (via /api/settings/layout), loaded on the server (+page.server.ts) with the
  // notes, so the first render already has everything. A welcome dialog
  // (WelcomeModal) greets the first launch.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { type Note, type NoteInput, type NoteStats, type SkippedFile } from '$lib/common/notes';
  import { notesApi } from '$lib/client/notesApi';
  import { appearancePrefs, followAppearancePrefs } from '$lib/client/appearancePrefs.svelte';
  import NotesList from '$lib/client/NotesList.svelte';
  import NoteEditor from '$lib/client/NoteEditor.svelte';
  import NotesOverview from '$lib/client/NotesOverview.svelte';
  import AskIdeas from '$lib/client/AskIdeas.svelte';
  import AppHelp from '$lib/client/AppHelp.svelte';
  import TweakableHelp from '$lib/client/TweakableHelp.svelte';
  import NotesBoard from '$lib/client/NotesBoard.svelte';
  import WelcomeModal from '$lib/client/WelcomeModal.svelte';
  import ContextMenu, { type MenuItem } from '$lib/client/ContextMenu.svelte';
  import { onMount } from 'svelte';

  import type { PageProps } from './$types';

  /**
   * Server-loaded data (+page.server.ts): the notes, their stats, the saved
   * layout (or null on first run) and whether the welcome dialog was already
   * dismissed.
   */
  const { data }: PageProps = $props();

  /**
   * The app's Context: the `context.t(en, fr, de, es, ja)` i18n pattern.
   * Every label goes through it, and its language is the app's OWN setting
   * (separate from the assistant's), switched live from the app's Settings >
   * General.
   */
  const context = getAppContext();
  const lang = () => context.getCurrentLang();

  const LIMITS: Record<string, [number, number]> = {
    leftW: [160, 640],
    topH: [120, 900],
    boardZoom: [0.5, 3],
  };
  const clamp = (v: number, [min, max]: [number, number]) => Math.min(max, Math.max(min, v));

  /**
   * --- The notes, in the app's OWN full-stack backend + SQLite database
   *     (data.db, in the folder Tweakable keeps for the data)
   * Seeded from the server load, then kept in sync with each change the backend
   * confirms.
   * Reading `data` once to seed is intentional (it does not change after load).
   */
  // svelte-ignore state_referenced_locally
  let notes: Note[] = $state(data.notes);
  // svelte-ignore state_referenced_locally
  let stats: NoteStats = $state(data.stats);
  /**
   * The highlighted note (in the list and on the board), and the one open in
   * the editor dialog. Opening a note highlights it too.
   */
  let selectedId: number | null = $state(null);
  let editingId: number | null = $state(null);
  const editing = $derived(notes.find((n) => n.id === editingId) ?? null);

  function openNote(id: number) {
    selectedId = id;
    editingId = id;
  }
  /**
   * Whether the left panel's search box shows (the magnifier in its header).
   */
  let notesSearch = $state(false);
  // svelte-ignore state_referenced_locally
  let showWelcome = $state(!data.welcomeSeen);
  let errorMsg = $state('');

  function fail(e: unknown) {
    errorMsg = e instanceof Error ? e.message : String(e);
  }
  const replaceNote = (note: Note) => (notes = notes.map((n) => (n.id === note.id ? note : n)));

  /**
   * The overview numbers change when a note is added, removed or recolored -
   * ask the database again.
   */
  async function refreshStats() {
    try {
      stats = await notesApi.stats(lang());
    } catch (e) {
      fail(e);
    }
  }

  async function addNote(title: string) {
    try {
      const note = await notesApi.create(lang(), { title });
      notes = [note, ...notes];
      openNote(note.id);
      errorMsg = '';
      void refreshStats();
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  }

  /**
   * Used by the editor, which shows its own saving status - so failures are
   * re-thrown to it.
   */
  async function saveNote(id: number, patch: NoteInput) {
    replaceNote(await notesApi.update(lang(), id, patch));
    // The overview counts notes per color.
    if (patch.color !== undefined) void refreshStats();
  }

  /**
   * A card moved or resized on the board changes at once; if the backend
   * refuses, it goes back.
   */
  async function changeCard(
    id: number,
    patch: Pick<NoteInput, 'board_x' | 'board_y' | 'board_w' | 'board_h'>,
  ) {
    const before = notes.find((n) => n.id === id);
    if (!before) return;
    replaceNote({ ...before, ...patch } as Note);
    try {
      replaceNote(await notesApi.update(lang(), id, patch));
    } catch (e) {
      replaceNote(before);
      fail(e);
    }
  }

  /**
   * The copy goes right under the original in the list.
   */
  async function duplicateNote(note: Note) {
    try {
      const copy = await notesApi.create(lang(), {
        title: context.t(
          `${note.title} (copy)`,
          `${note.title} (copie)`,
          `${note.title} (Kopie)`,
          `${note.title} (copia)`,
          `${note.title}（コピー）`,
        ),
        body: note.body,
        color: note.color,
        after: note.id,
      });
      const at = notes.findIndex((n) => n.id === note.id) + 1;
      notes = [...notes.slice(0, at), copy, ...notes.slice(at)];
      selectedId = copy.id;
      void refreshStats();
    } catch (e) {
      fail(e);
    }
  }

  /**
   * A note dragged to a new place in the list: the list changes at once, then
   * the order is saved (every note id, top first); if the backend refuses, the
   * list goes back.
   */
  async function reorderNotes(ids: number[]) {
    const before = notes;
    const byId = new Map(notes.map((n) => [n.id, n]));
    notes = ids.map((id) => byId.get(id)).filter((n): n is Note => !!n);
    try {
      await notesApi.reorder(lang(), ids);
    } catch (e) {
      notes = before;
      fail(e);
    }
  }

  // --- Files opened WITH this app (the file manager's "Open with") ---
  /**
   * The backend turns each `.txt` / `.md` file into a note
   * (lib/server/notes/noteFiles.ts); the first one opens. Any other file is
   * named in the message pill with the reason.
   */
  async function importFiles(paths: string[]) {
    if (paths.length === 0) return;
    try {
      const result = await notesApi.importFiles(lang(), paths);
      if (result.notes.length) {
        notes = [...result.notes, ...notes];
        openNote(result.notes[0].id);
        void refreshStats();
      }
      errorMsg = skippedMessage(result.skipped);
    } catch (e) {
      fail(e);
    }
  }

  function skippedMessage(skipped: SkippedFile[]): string {
    // The names for one reason, as each language lists them (Japanese with
    // 、), once.
    const names = (reason: SkippedFile['reason']) => {
      const list = skipped.filter((f) => f.reason === reason).map((f) => f.name);
      return { comma: list.join(', '), ja: list.join('、') };
    };
    const type = names('type');
    const size = names('size');
    const unreadable = names('unreadable');
    const parts: string[] = [];
    if (type.comma) {
      parts.push(
        context.t(
          `Only .txt and .md files become notes: ${type.comma}.`,
          `Seuls les fichiers .txt et .md deviennent des notes : ${type.comma}.`,
          `Nur .txt- und .md-Dateien werden zu Notizen: ${type.comma}.`,
          `Solo los archivos .txt y .md se convierten en notas: ${type.comma}.`,
          `メモにできるのは.txtと.mdファイルだけです：${type.ja}。`,
        ),
      );
    }
    if (size.comma) {
      parts.push(
        context.t(
          `Too large to become a note: ${size.comma}.`,
          `Trop volumineux pour devenir une note : ${size.comma}.`,
          `Zu groß für eine Notiz: ${size.comma}.`,
          `Demasiado grande para convertirse en nota: ${size.comma}.`,
          `大きすぎてメモにできません：${size.ja}。`,
        ),
      );
    }
    if (unreadable.comma) {
      parts.push(
        context.t(
          `Could not be read: ${unreadable.comma}.`,
          `Lecture impossible : ${unreadable.comma}.`,
          `Nicht lesbar: ${unreadable.comma}.`,
          `No se pudieron leer: ${unreadable.comma}.`,
          `読み取れませんでした：${unreadable.ja}。`,
        ),
      );
    }
    // Japanese sentences follow each other with no space.
    return parts.join(context.t(' ', ' ', ' ', ' ', ''));
  }

  // The files the app was launched with, then any opened while it runs
  // (preload.cjs onOpenFiles).
  onMount(() =>
    window.tweakable?.onOpenFiles?.((paths: unknown[]) => {
      void importFiles(paths.filter((p): p is string => typeof p === 'string'));
    }),
  );

  // --- The right-click menu of a note (in the left list or on the board) ---
  /**
   * One ContextMenu, opened where the user right-clicked. Its entries are built
   * here: add one to give the user a new action on a note.
   */
  let menu: { x: number; y: number; id: number; onBoard: boolean } | null = $state(null);

  function openNoteMenu(e: MouseEvent, id: number, onBoard: boolean) {
    e.preventDefault(); // replaces the browser's own menu
    menu = { x: e.clientX, y: e.clientY, id, onBoard };
  }

  function noteMenuItems(note: Note, onBoard: boolean): MenuItem[] {
    return [
      {
        label: context.t('Edit', 'Modifier', 'Bearbeiten', 'Editar', '編集'),
        onSelect: () => openNote(note.id),
      },
      {
        label: context.t('Duplicate', 'Dupliquer', 'Duplizieren', 'Duplicar', '複製'),
        onSelect: () => void duplicateNote(note),
      },
      ...(onBoard
        ? [
            {
              label: context.t(
                'Fit the card to its text',
                'Ajuster la carte au texte',
                'Karte an den Text anpassen',
                'Ajustar la tarjeta a su texto',
                'カードをテキストに合わせる',
              ),
              disabled: note.board_h === null,
              onSelect: () => void changeCard(note.id, { board_h: null }),
            },
          ]
        : []),
      'separator',
      {
        label: context.t(
          'Delete note',
          'Supprimer la note',
          'Notiz löschen',
          'Eliminar nota',
          'メモを削除',
        ),
        danger: true,
        onSelect: () => void removeNote(note.id),
      },
    ];
  }
  const menuNote = $derived(menu ? (notes.find((n) => n.id === menu?.id) ?? null) : null);

  async function removeNote(id: number) {
    try {
      await notesApi.remove(lang(), id);
      notes = notes.filter((n) => n.id !== id);
      if (selectedId === id) selectedId = null;
      if (editingId === id) editingId = null;
      void refreshStats();
    } catch (e) {
      fail(e);
    }
  }

  // --- The top pane's tabs ---
  /**
   * The four fixed views of the top pane.
   */
  type TopTab = 'overview' | 'ideas' | 'app-help' | 'tweakable-help';
  let tab = $state<TopTab>('overview');
  const topTabs = $derived([
    {
      id: 'overview' as const,
      label: context.t(
        'Notes overview',
        'Aperçu des notes',
        'Notizübersicht',
        'Resumen de notas',
        'メモの概要',
      ),
    },
    {
      id: 'app-help' as const,
      label: context.t(
        'App help',
        "Aide de l'application",
        'App-Hilfe',
        'Ayuda de la app',
        'アプリのヘルプ',
      ),
    },
    {
      id: 'ideas' as const,
      label: context.t(
        'Try asking the Assistant',
        "Essayez de demander à l'Assistant",
        'Den Assistenten fragen',
        'Intenta pedirle al asistente',
        'アシスタントに頼んでみましょう',
      ),
    },
    {
      id: 'tweakable-help' as const,
      label: context.t(
        'Tweakable help',
        'Aide Tweakable',
        'Tweakable-Hilfe',
        'Ayuda de Tweakable',
        'Tweakableヘルプ',
      ),
    },
  ]);
  /**
   * The tab shown (back to the overview if the chosen one went away).
   */
  const activeTab = $derived<TopTab>(topTabs.some((t) => t.id === tab) ? tab : 'overview');

  /**
   * Left/Right arrows move between the tabs (the usual tab-list keyboard
   * pattern).
   */
  function onTabsKey(e: KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const list = [
      ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]'),
    ];
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    const next = list[(i + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length];
    next.focus();
    next.click();
  }

  function closeWelcome() {
    showWelcome = false;
    void fetch('/api/settings/welcome', { method: 'PUT' }).catch(() => {
      /* backend unreachable - the dialog simply shows again next launch */
    });
  }

  /**
   * Seed the sizes/zoom from the server-loaded saved layout (clamped, so a
   * stale value can't break the layout), falling back to defaults on first run.
   * Seeding here - not in onMount - means the very first render already has the
   * right sizes (no flash).
   */
  // svelte-ignore state_referenced_locally
  const savedLayout = data?.layout ?? null;
  let leftW = $state(clamp(savedLayout?.leftW ?? 280, LIMITS.leftW));
  let topH = $state(clamp(savedLayout?.topH ?? 260, LIMITS.topH));
  let boardZoom = $state(clamp(savedLayout?.boardZoom ?? 1, LIMITS.boardZoom));

  /**
   * The bottom pane's scroll area - Ctrl+wheel over it zooms just that pane.
   */
  let bottomBody: HTMLElement | undefined;

  onMount(() => {
    // Ctrl/Cmd + wheel over the bottom pane zooms that pane only (its own CSS
    // zoom).
    // Elsewhere the event bubbles up to the layout's handler, which zooms the
    // whole app window. Capture phase + stopPropagation so that whole-window
    // handler doesn't also fire for the bottom pane.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (!bottomBody) return;
      const r = bottomBody.getBoundingClientRect();
      const inside =
        e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) return;
      e.preventDefault();
      e.stopPropagation();
      setBoardZoom(boardZoom + (e.deltaY < 0 ? 0.1 : -0.1));
    };
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => window.removeEventListener('wheel', onWheel, { capture: true });
  });

  /**
   * Debounced persist to the app's backend whenever a size/zoom changes. The
   * FIRST run is skipped so seeding the initial (already-saved) values doesn't
   * write them straight back.
   */
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let firstPersist = true;
  $effect(() => {
    // Read the tracked values so the effect re-runs when any of them changes.
    const snapshot = { leftW, topH, boardZoom };
    if (firstPersist) {
      firstPersist = false;
      return;
    }
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      void fetch(`/api/settings/layout?lang=${lang()}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(snapshot),
      }).catch(() => {
        /* backend unreachable - the next change retries */
      });
    }, 400);
  });

  followAppearancePrefs();

  function setBoardZoom(v: number) {
    boardZoom = clamp(Math.round(v * 10) / 10, LIMITS.boardZoom);
  }

  /**
   * The panes being resized, bound so a drag can anchor on their ACTUAL
   * rendered size.
   */
  let leftEl: HTMLElement | undefined;
  let topEl: HTMLElement | undefined;

  /**
   * One pointer-drag resizer for both splitters. axis 'x' drives leftW, 'y'
   * drives topH. startVal is measured from the element's real box
   * (getBoundingClientRect), NOT the state variable: after SSR + hydration the
   * rendered size is the source of truth, so anchoring on the measured size
   * makes the drag start exactly where the divider is - no first-drag jump if
   * the state and the DOM ever momentarily disagree. (.left / .pane-top are
   * box-sizing: border-box, so the measured width/height equals the
   * `width/height: Npx` we set, keeping measure and state in the same units.)
   */
  function makeResizer(
    axis: 'x' | 'y',
    getEl: () => HTMLElement | undefined,
    set: (v: number) => void,
  ) {
    return (e: PointerEvent) => {
      e.preventDefault();
      const el = e.currentTarget as HTMLElement;
      const start = axis === 'x' ? e.clientX : e.clientY;
      const rect = getEl()?.getBoundingClientRect();
      const startVal = rect ? (axis === 'x' ? rect.width : rect.height) : 0;
      const range = axis === 'x' ? LIMITS.leftW : LIMITS.topH;
      el.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) =>
        set(clamp(startVal + ((axis === 'x' ? ev.clientX : ev.clientY) - start), range));
      const up = () => {
        el.releasePointerCapture(e.pointerId);
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
    };
  }
  const onResizeX = makeResizer(
    'x',
    () => leftEl,
    (v) => (leftW = v),
  );
  const onResizeY = makeResizer(
    'y',
    () => topEl,
    (v) => (topH = v),
  );
</script>

<main class="layout">
  <section class="left" style="width:{leftW}px" bind:this={leftEl}>
    <header class="section-head">
      <h2 class="section-title">
        {context.t('My notes', 'Mes notes', 'Meine Notizen', 'Mis notas', '自分のメモ')}
      </h2>
      {#if notes.length > 0}
        <button
          class="ui-icon-btn search-toggle"
          type="button"
          aria-pressed={notesSearch}
          aria-label={context.t(
            'Search notes',
            'Rechercher des notes',
            'Notizen durchsuchen',
            'Buscar notas',
            'メモを検索',
          )}
          title={context.t(
            'Search notes',
            'Rechercher des notes',
            'Notizen durchsuchen',
            'Buscar notas',
            'メモを検索',
          )}
          onclick={() => (notesSearch = !notesSearch)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"
            ><circle cx="11" cy="11" r="7" /><line x1="16.5" y1="16.5" x2="21" y2="21" /></svg
          >
        </button>
      {/if}
    </header>
    <div class="section-body">
      <NotesList
        {notes}
        {selectedId}
        searchOpen={notesSearch}
        onSearchClose={() => (notesSearch = false)}
        onAdd={addNote}
        onSelect={(id) => (selectedId = id)}
        onOpen={openNote}
        onRemove={(id) => void removeNote(id)}
        onReorder={(ids) => void reorderNotes(ids)}
        onMenu={(e, id) => openNoteMenu(e, id, false)}
      />
    </div>
    <div
      class="resize-x"
      onpointerdown={onResizeX}
      role="separator"
      aria-orientation="vertical"
      aria-label={context.t(
        'Resize left panel',
        'Redimensionner le panneau de gauche',
        'Größe des linken Bereichs ändern',
        'Cambiar el tamaño del panel izquierdo',
        '左パネルのサイズを変更',
      )}
    ></div>
  </section>

  <section class="right">
    <div class="pane-top" style="height:{topH}px" bind:this={topEl}>
      <!-- Tabs: the four fixed views. -->
      <header class="section-head tabs-head">
        <div
          class="tabs"
          role="tablist"
          tabindex="-1"
          aria-label={context.t(
            'Top panel',
            'Panneau du haut',
            'Oberer Bereich',
            'Panel superior',
            '上部パネル',
          )}
          onkeydown={onTabsKey}
        >
          {#each topTabs as t (t.id)}
            {@const active = activeTab === t.id}
            <button
              class="tab"
              type="button"
              role="tab"
              id="tab-{t.id}"
              aria-selected={active}
              tabindex={active ? 0 : -1}
              onclick={() => (tab = t.id)}>{t.label}</button
            >
          {/each}
        </div>
      </header>
      <div class="section-body" role="tabpanel" aria-labelledby="tab-{activeTab}">
        {#if activeTab === 'ideas'}
          <AskIdeas />
        {:else if activeTab === 'app-help'}
          <AppHelp />
        {:else if activeTab === 'tweakable-help'}
          <TweakableHelp onShowWelcome={() => (showWelcome = true)} />
        {:else}
          <NotesOverview {stats} {notes} onSelect={openNote} />
        {/if}
      </div>
      <div
        class="resize-y"
        onpointerdown={onResizeY}
        role="separator"
        aria-orientation="horizontal"
        aria-label={context.t(
          'Resize top pane',
          'Redimensionner le volet supérieur',
          'Größe des oberen Bereichs ändern',
          'Cambiar el tamaño del panel superior',
          '上部ペインのサイズを変更',
        )}
      ></div>
    </div>

    <div class="pane-bottom">
      <header class="section-head">
        <h2 class="section-title">
          {context.t('Board', 'Tableau', 'Pinnwand', 'Tablero', 'ボード')}
        </h2>
        <!-- Hidden with the title bar's when Settings > Appearance turns the
             zoom control off (Ctrl/Cmd + wheel over the board still zooms it).
        -->
        {#if appearancePrefs.zoomControl}
          <div class="zoom-cluster">
            <button
              class="zoom-btn"
              onclick={() => setBoardZoom(boardZoom - 0.1)}
              disabled={boardZoom <= LIMITS.boardZoom[0]}
              aria-label={context.t('Zoom out', 'Zoom arrière', 'Verkleinern', 'Alejar', '縮小')}
              >&minus;</button
            >
            <button
              class="zoom-btn pct"
              onclick={() => setBoardZoom(1)}
              aria-label={context.t(
                'Reset zoom',
                'Réinitialiser le zoom',
                'Zoom zurücksetzen',
                'Restablecer zoom',
                'ズームをリセット',
              )}>{Math.round(boardZoom * 100)}%</button
            >
            <button
              class="zoom-btn"
              onclick={() => setBoardZoom(boardZoom + 0.1)}
              disabled={boardZoom >= LIMITS.boardZoom[1]}
              aria-label={context.t('Zoom in', 'Zoom avant', 'Vergrößern', 'Acercar', '拡大')}
              >+</button
            >
          </div>
        {/if}
      </header>
      <div class="section-body" bind:this={bottomBody}>
        <div class="zoom-layer" style="--z:{boardZoom}">
          <NotesBoard
            {notes}
            {selectedId}
            zoom={boardZoom}
            onSelect={(id) => (selectedId = id)}
            onOpen={openNote}
            onMove={(id, x, y) => void changeCard(id, { board_x: x, board_y: y })}
            onResize={(id, w, h) => void changeCard(id, { board_w: w, board_h: h })}
            onMenu={(e, id) => openNoteMenu(e, id, true)}
          />
        </div>
      </div>
    </div>
  </section>

  {#if editing}
    {#key editing.id}
      <NoteEditor
        note={editing}
        onSave={(patch) => saveNote(editing.id, patch)}
        onRemove={() => void removeNote(editing.id)}
        onClose={() => (editingId = null)}
      />
    {/key}
  {/if}

  {#if errorMsg}
    <!-- Keyed on the message: each new one slides in again. -->
    {#key errorMsg}
      <div class="error-pill" role="alert">
        <span>{errorMsg}</span>
        <button
          class="ui-icon-btn"
          type="button"
          aria-label={context.t('Dismiss', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
          onclick={() => (errorMsg = '')}>&times;</button
        >
      </div>
    {/key}
  {/if}

  {#if menu && menuNote}
    {#key menu}
      <ContextMenu
        x={menu.x}
        y={menu.y}
        items={noteMenuItems(menuNote, menu.onBoard)}
        label={menuNote.title}
        onClose={() => (menu = null)}
      />
    {/key}
  {/if}

  {#if showWelcome}
    <WelcomeModal onClose={closeWelcome} />
  {/if}
</main>

<style>
  /*
   * Fill the app area below the titlebar. The root layout (+layout.svelte) owns
   * the viewport (100dvh, flex column: Titlebar + .app-content); this page
   * renders inside .app-content - a real flex box - so a plain 100% height
   * resolves against it.
   */
  .layout {
    height: 100%;
    flex: 1;
    width: 100%;
    display: flex;
    min-height: 0;
    font-family: system-ui, sans-serif;
    background: var(--bg);
    color: var(--text);
  }

  .left {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: var(--surface);
    padding-right: 8px;
    /*
     * border-box so getBoundingClientRect().width == the `width: Npx` we set
     * (the drag anchors on the measured width - see makeResizer).
     */
    box-sizing: border-box;
  }
  .right {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .pane-top {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--bg);
    padding-bottom: 8px;
    /*
     * border-box so getBoundingClientRect().height == the `height: Npx` we set.
     */
    box-sizing: border-box;
  }
  .pane-bottom {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }

  .section-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 30px;
    padding: 0 8px 0 12px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  /* The magnifier in the left panel's header: shows / hides the search box. */
  .search-toggle svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.2;
    stroke-linecap: round;
  }
  .search-toggle[aria-pressed='true'] {
    background: var(--hover);
    color: var(--text);
  }
  .section-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--heading);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .section-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 14px 16px;
  }
  /* The bottom pane scales its own content via the CSS zoom property. */
  .zoom-layer {
    zoom: var(--z, 1);
    /*
     * Fill the pane at any zoom (100% would be scaled by the zoom too), so the
     * board's empty area - which deselects the note on click - covers the whole
     * pane.
     */
    min-height: calc(100% / var(--z, 1));
    display: flex;
    flex-direction: column;
  }

  .zoom-cluster {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .zoom-cluster .zoom-btn {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 24px;
    min-width: 24px;
    padding: 0 6px;
    font-size: 0.8rem;
    line-height: 1;
    background: transparent;
    color: var(--muted);
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    cursor: pointer;
  }
  .zoom-cluster .zoom-btn.pct {
    min-width: 44px;
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
  }
  .zoom-cluster .zoom-btn:hover {
    background: var(--hover);
    color: var(--text);
  }
  .zoom-cluster .zoom-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .zoom-cluster .zoom-btn:disabled:hover {
    background: transparent;
    color: var(--muted);
  }

  /*
   * Splitters: an 8px hit strip with a 2px center line that thickens on
   * hover/drag.
   */
  .resize-x {
    position: absolute;
    top: 0;
    right: 0;
    width: 8px;
    height: 100%;
    cursor: ew-resize;
    z-index: 5;
    touch-action: none;
  }
  .resize-x::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    transform: translateX(-50%);
    width: 2px;
    background: var(--border-strong);
    transition: background 0.12s ease;
  }
  .resize-x:hover::before,
  .resize-x:active::before {
    width: 3px;
    background: var(--accent);
  }
  .resize-y {
    position: absolute;
    left: 0;
    bottom: 0;
    width: 100%;
    height: 8px;
    cursor: ns-resize;
    z-index: 5;
    touch-action: none;
    background: var(--bg);
  }
  .resize-y::before {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    height: 2px;
    background: var(--border-strong);
    transition: background 0.12s ease;
  }
  .resize-y:hover::before,
  .resize-y:active::before {
    height: 3px;
    background: var(--accent);
  }

  /*
   * The top pane's tabs: folder tabs standing on the header bar's bottom line.
   * The inactive ones are a shade darker than the bar; the active one takes the
   * pane's own background, opens its bottom edge onto the content below it and
   * has an accent line on top. The tab strip reaches 1px down over the bar's
   * border, so each tab draws that line itself (the active one in the pane's
   * color, which "opens" it).
   */
  .tabs-head {
    align-items: stretch;
    padding-left: 6px;
  }
  .tabs {
    display: flex;
    align-items: stretch;
    gap: 2px;
    min-width: 0;
    margin-bottom: -1px;
    padding-top: 5px;
    overflow: hidden;
  }
  .tab {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    padding: 0 12px;
    font: inherit;
    font-size: 0.8rem;
    color: var(--muted);
    background: color-mix(in srgb, var(--surface) 94%, var(--heading));
    border: 1px solid var(--border);
    border-radius: var(--radius) var(--radius) 0 0;
    cursor: pointer;
    white-space: nowrap;
  }
  .tab:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--surface) 97%, var(--heading));
  }
  .tab[aria-selected='true'] {
    color: var(--heading);
    font-weight: 600;
    background: var(--bg);
    border-color: var(--border-strong);
    border-bottom-color: var(--bg);
    box-shadow: inset 0 2px 0 var(--accent);
  }

  /*
   * A failed backend call, shown until dismissed (or replaced by the next one).
   */
  .error-pill {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    /*
     * Above the welcome dialog (900) and the settings window (1000), below a
     * right-click menu (1100).
     */
    z-index: 1050;
    max-width: min(720px, calc(100% - 32px));
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 12px 12px 22px;
    font-size: 1.05rem;
    font-weight: 600;
    line-height: 1.35;
    color: #fff;
    background: var(--danger);
    border-radius: 14px;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.3);
    /* Slides up into view, so a new message catches the eye. */
    animation: error-pill-in 0.25s ease-out;
  }
  @keyframes error-pill-in {
    from {
      opacity: 0;
      transform: translate(-50%, 12px);
    }
  }
  .error-pill .ui-icon-btn {
    color: #fff;
    font-size: 1.25rem;
  }
</style>
