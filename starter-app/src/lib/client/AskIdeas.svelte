<script lang="ts">
  //============================================================================
  // AskIdeas.svelte - a few example requests for the Assistant, to show what
  // reshaping this app looks like. Clicking one opens the Assistant with the
  // request already in its message box
  // (window.tweakable.assistant.summon(text)); the user can edit it and must
  // press Send themselves.
  // The ideas stay listed after a click, so the user can come back to any of
  // them. They are listed in ideas.ts.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { IDEAS, type Idea } from './ideas';

  const context = getAppContext();
  const tw = () => (typeof window !== 'undefined' ? window.tweakable : undefined);

  function ask(idea: Idea) {
    void tw()?.assistant?.summon(context.t(idea.en, idea.fr, idea.de, idea.es, idea.ja));
  }
</script>

<div class="ideas">
  <p class="ideas-hint">
    {context.t(
      'Click an idea to open the Assistant with it, ready to send.',
      "Cliquez sur une idée pour l'ouvrir dans l'Assistant, prête à envoyer.",
      'Klicke auf eine Idee, um sie im Assistenten zu öffnen, bereit zum Senden.',
      'Haz clic en una idea para abrir el asistente con ella, lista para enviar.',
      'アイデアをクリックすると、それが入力された状態でアシスタントが開き、そのまま送信できます。',
    )}
  </p>
  <ul>
    {#each IDEAS as idea (idea.id)}
      <li>
        <button class="idea" type="button" onclick={() => ask(idea)}>
          {context.t(idea.en, idea.fr, idea.de, idea.es, idea.ja)}
        </button>
      </li>
    {/each}
  </ul>
</div>

<style>
  .ideas-hint {
    margin: 0 0 8px;
    font-size: 0.8rem;
    color: var(--muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 6px;
  }
  .idea {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    font: inherit;
    font-size: 0.85rem;
    text-align: left;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius);
    background: transparent;
    color: var(--text);
    cursor: pointer;
  }
  .idea:hover {
    border-style: solid;
    border-color: var(--accent);
    background: var(--hover);
  }
</style>
