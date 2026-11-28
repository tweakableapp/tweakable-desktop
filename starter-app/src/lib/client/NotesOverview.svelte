<script lang="ts">
  //============================================================================
  // NotesOverview.svelte - the "Notes overview" tab of the top pane: the notes
  // at a glance (how many, how many this week, how many of each color - counted
  // by the database, see getStats in lib/server/notes/notesService.ts) and the
  // most recently edited notes (click one to open it), as two compact cards
  // side by side (they wrap on a narrow pane).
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
    if (s > -45) return context.t('just now', "à l'instant");
    const m = Math.round(s / 60);
    if (m > -60) return rtf.format(m, 'minute');
    const h = Math.round(m / 60);
    if (h > -24) return rtf.format(h, 'hour');
    return rtf.format(Math.round(h / 24), 'day');
  }

  const colorName = (id: string) => {
    const c = NOTE_COLORS.find((x) => x.id === id);
    return c ? context.t(c.en, c.fr) : id;
  };
</script>

<div class="overview">
  <section
    class="glance"
    aria-label={context.t('Your notes at a glance', 'Vos notes en un coup d’œil')}
  >
    <h3 class="label">{context.t('Your notes', 'Vos notes')}</h3>
    <div class="headline">
      <span class="count">{stats.total}</span>
      <span class="count-label">
        {stats.total === 1 ? context.t('note', 'note') : context.t('notes', 'notes')}
      </span>
      {#if stats.lastWeek > 0}
        <span class="week">
          {context.t(`+${stats.lastWeek} this week`, `+${stats.lastWeek} cette semaine`)}
        </span>
      {/if}
    </div>

    {#if stats.perColor.length > 0}
      <ul class="chips">
        {#each stats.perColor as c (c.color)}
          <li class="chip" style={noteColorVars(c.color)}>
            <span class="dot" aria-hidden="true"></span>
            {colorName(c.color)}
            <strong>{c.count}</strong>
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="glance recent-card">
    {#if recent.length > 0}
      <h3 class="label">{context.t('Recently edited', 'Modifiées récemment')}</h3>
      <ul class="recent">
        {#each recent as note (note.id)}
          <li>
            <button class="recent-row" type="button" onclick={() => onSelect(note.id)}>
              <span class="dot" style={noteColorVars(note.color)} aria-hidden="true"></span>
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
        )}
      </p>
    {/if}
  </section>
</div>

<style>
  .overview {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    align-items: stretch;
  }
  /*
   * A card: compact (capped, never stretched to the pane's width), on the
   * surface color. It shrinks a little before wrapping, so the two stay side by
   * side in a narrower window.
   */
  .glance {
    box-sizing: border-box;
    flex: 1 1 220px;
    max-width: 270px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .glance.recent-card {
    flex-basis: 260px;
    max-width: 340px;
  }
  .headline {
    display: flex;
    align-items: baseline;
    gap: 6px;
    flex-wrap: wrap;
  }
  .count {
    font-size: 2rem;
    font-weight: 700;
    line-height: 1;
    color: var(--heading);
    font-variant-numeric: tabular-nums;
  }
  .count-label {
    font-size: 0.95rem;
    color: var(--text);
  }
  .week {
    margin-left: 6px;
    padding: 1px 8px;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--ok);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
    border-radius: 999px;
  }
  .chips {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip strong {
    font-weight: 600;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px 2px 6px;
    font-size: 0.8rem;
    font-variant-numeric: tabular-nums;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 999px;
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
    margin: 0;
    font-size: 0.7rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .recent {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .recent-row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 6px;
    font: inherit;
    font-size: 0.86rem;
    text-align: left;
    color: var(--text);
    background: transparent;
    border: none;
    border-radius: var(--radius);
    cursor: pointer;
  }
  .recent-row:hover {
    background: var(--hover);
  }
  .recent-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-when {
    flex: 0 0 auto;
    font-size: 0.75rem;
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
