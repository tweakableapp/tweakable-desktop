<script lang="ts">
  //============================================================================
  // NotesOverview.svelte - the "Notes overview" tab of the top pane: the notes
  // at a glance (how many, how many this week, how many of each color - counted
  // by the database, see getStats in lib/server/notes/notesService.ts) and the
  // most recently edited notes (click one to open it), laid straight on the
  // pane like a page of a notebook: a big serif count on the left with the
  // week's and the colors' figures under it, the recent notes on the right
  // (under it when the pane is narrow). The serif face is the system's own
  // (`--font-serif` in ui.css).
  //============================================================================

  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { NOTE_COLORS, noteColorVars, type Note, type NoteStats } from '$lib/common/notes';

  interface Props {
    stats: NoteStats;
    notes: Note[];
    onSelect: (id: number) => void;
  }
  const { stats, notes, onSelect }: Props = $props();

  const context = getAppContext();
  const RECENT_COUNT = 4;

  const recent = $derived(
    [...notes].sort((a, b) => b.updated_at - a.updated_at).slice(0, RECENT_COUNT),
  );

  /**
   * "2 min ago" labels: re-evaluated every 30 s so they don't go stale while
   * the pane stays open.
   */
  let now = $state(Date.now());
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  function ago(ms: number) {
    const rtf = new Intl.RelativeTimeFormat(context.getCurrentLang(), { numeric: 'auto' });
    const s = Math.round((ms - now) / 1000);
    if (s > -45)
      return context.t('just now', "à l'instant", 'gerade eben', 'ahora mismo', 'たった今');
    const m = Math.round(s / 60);
    if (m > -60) return rtf.format(m, 'minute');
    const h = Math.round(m / 60);
    if (h > -24) return rtf.format(h, 'hour');
    return rtf.format(Math.round(h / 24), 'day');
  }

  const colorName = (id: string) => {
    const c = NOTE_COLORS.find((x) => x.id === id);
    return c ? context.t(c.en, c.fr, c.de, c.es, c.ja) : id;
  };

  /**
   * "Yellow: 2 notes" - a color's count in words (its tooltip, and what a
   * screen reader says: on screen it is only a dot and a number).
   */
  const colorCount = (id: string, count: number) => {
    const name = colorName(id);
    return count === 1
      ? context.t(
          `${name}: ${count} note`,
          `${name} : ${count} note`,
          `${name}: ${count} Notiz`,
          `${name}: ${count} nota`,
          `${name}：${count}件のメモ`,
        )
      : context.t(
          `${name}: ${count} notes`,
          `${name} : ${count} notes`,
          `${name}: ${count} Notizen`,
          `${name}: ${count} notas`,
          `${name}：${count}件のメモ`,
        );
  };
</script>

<div class="overview">
  <div class="page">
    <section
      aria-label={context.t(
        'Your notes at a glance',
        'Vos notes en un coup d’œil',
        'Deine Notizen auf einen Blick',
        'Tus notas de un vistazo',
        'メモの概要',
      )}
    >
      <p class="headline">
        <span class="count">{stats.total}</span>
        <span class="count-label">
          {stats.total === 1
            ? context.t('note', 'note', 'Notiz', 'nota', '件のメモ')
            : context.t('notes', 'notes', 'Notizen', 'notas', '件のメモ')}
        </span>
      </p>
      {#if stats.lastWeek > 0}
        <p class="week">
          {stats.lastWeek === 1
            ? context.t(
                `${stats.lastWeek} new this week`,
                `${stats.lastWeek} nouvelle cette semaine`,
                `${stats.lastWeek} neue diese Woche`,
                `${stats.lastWeek} nueva esta semana`,
                `今週${stats.lastWeek}件追加`,
              )
            : context.t(
                `${stats.lastWeek} new this week`,
                `${stats.lastWeek} nouvelles cette semaine`,
                `${stats.lastWeek} neue diese Woche`,
                `${stats.lastWeek} nuevas esta semana`,
                `今週${stats.lastWeek}件追加`,
              )}
        </p>
      {/if}
      {#if stats.perColor.length > 0}
        <ul class="colors">
          {#each stats.perColor as c (c.color)}
            {@const label = colorCount(c.color, c.count)}
            <li style={noteColorVars(c.color)} title={label} aria-label={label}>
              <span class="dot" aria-hidden="true"></span>
              {c.count}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section>
      {#if recent.length > 0}
        <h3 class="label">
          {context.t(
            'Recently edited',
            'Modifiées récemment',
            'Zuletzt bearbeitet',
            'Editadas recientemente',
            '最近編集したもの',
          )}
        </h3>
        <ul class="recent">
          {#each recent as note (note.id)}
            <li>
              <button class="recent-row" type="button" onclick={() => onSelect(note.id)}>
                <span class="recent-title">{note.title}</span>
                <span class="recent-when">{ago(note.updated_at)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty">
          {context.t(
            'Add a note on the left to get started.',
            'Ajoutez une note à gauche pour commencer.',
            'Füge links eine Notiz hinzu, um loszulegen.',
            'Añade una nota a la izquierda para empezar.',
            '左側でメモを追加して始めましょう。',
          )}
        </p>
      {/if}
    </section>
  </div>
</div>

<style>
  /*
   * The two columns are laid out by the PANE's width (a container query), not
   * the window's: the left panel is resizable, so the pane can be narrow in a
   * wide window.
   */
  .overview {
    container-type: inline-size;
  }
  .page {
    display: grid;
    grid-template-columns: minmax(0, 230px) minmax(0, 400px);
    gap: 18px 36px;
    padding: 2px 2px 0;
  }
  @container (max-width: 440px) {
    .page {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .headline {
    margin: 0;
    display: flex;
    align-items: baseline;
    gap: 10px;
    font-family: var(--font-serif);
  }
  .count {
    font-size: 3.6rem;
    line-height: 0.95;
    color: var(--heading);
  }
  .count-label {
    font-size: 1.3rem;
    font-style: italic;
    color: var(--muted);
  }
  .week {
    margin: 10px 0 0;
    font-size: 0.82rem;
    color: var(--muted);
  }
  .colors {
    list-style: none;
    margin: 7px 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    font-size: 0.82rem;
    color: var(--muted);
  }
  .colors li {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .dot {
    flex: 0 0 auto;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--note-bg);
    border: 1px solid rgba(0, 0, 0, 0.25);
  }
  .label {
    margin: 4px 0 6px;
    font-family: var(--font-serif);
    font-size: 1rem;
    font-style: italic;
    font-weight: 400;
    color: var(--muted);
  }
  .recent {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  /* A recent note: its title, its age at the end of the line, a dotted rule. */
  .recent-row {
    width: 100%;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 5px 0;
    font: inherit;
    text-align: left;
    color: var(--text);
    background: transparent;
    border: none;
    border-bottom: 1px dotted var(--border-strong);
    cursor: pointer;
  }
  .recent-row:hover .recent-title {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .recent-title {
    min-width: 0;
    font-family: var(--font-serif);
    font-size: 1rem;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-when {
    flex: 0 0 auto;
    font-size: 0.78rem;
    color: var(--muted);
  }
  .empty {
    margin: 0;
    font-size: 0.85rem;
    color: var(--muted);
  }
  @media (prefers-color-scheme: dark) {
    .dot {
      border-color: transparent;
    }
  }
</style>
