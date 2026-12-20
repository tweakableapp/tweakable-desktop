<script lang="ts">
  //============================================================================
  // AppHelp.svelte - the "App help" tab of the top pane: a short how-to for
  // THIS app's own features (notes, the board, zoom, its settings). Keep it in
  // step with the app: when a feature changes, change its line here too.
  // (Reshaping the app with the Assistant is TweakableHelp.svelte.)
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';

  const context = getAppContext();
</script>

<div class="ui-help">
  <section>
    <h3>{context.t('Notes', 'Notes')}</h3>
    <ul>
      <li>
        {context.t(
          'Add a note from the left panel. Click a note to highlight it in the list and on the board; double-click it, or click the pencil that shows on it, to edit its title, text and color.',
          'Ajoutez une note depuis le panneau de gauche. Cliquez sur une note pour la mettre en évidence dans la liste et sur le tableau ; double-cliquez dessus, ou cliquez sur le crayon qui apparaît dessus, pour modifier son titre, son texte et sa couleur.',
        )}
      </li>
      <li>
        {context.t(
          'Search your notes with the magnifier above the list (Escape closes the search).',
          'Recherchez dans vos notes avec la loupe au-dessus de la liste (Échap ferme la recherche).',
        )}
      </li>
      <li>
        {context.t(
          'Drag a note in the list to move it up or down (with the search box empty).',
          'Faites glisser une note dans la liste pour la monter ou la descendre (avec la recherche vide).',
        )}
      </li>
      <li>
        {context.t(
          'Right-click a note (in the list or on the board) to edit, duplicate or delete it.',
          'Faites un clic droit sur une note (dans la liste ou sur le tableau) pour la modifier, la dupliquer ou la supprimer.',
        )}
      </li>
      <li>
        {context.t(
          'Open a .txt or .md file with this app (your file manager’s “Open with”) to make it a note.',
          'Ouvrez un fichier .txt ou .md avec cette application (« Ouvrir avec » de votre gestionnaire de fichiers) pour en faire une note.',
        )}
      </li>
      <li>
        {context.t('Changes save on their own.', 'Les modifications s’enregistrent toutes seules.')}
      </li>
    </ul>
  </section>

  <section>
    <h3>{context.t('Board and zoom', 'Tableau et zoom')}</h3>
    <ul>
      <li>
        {context.t(
          'Drag a card to move it; drag its bottom-right corner to resize it (double-click the corner to fit the text).',
          'Faites glisser une carte pour la déplacer ; faites glisser son coin inférieur droit pour la redimensionner (double-cliquez sur le coin pour l’ajuster au texte).',
        )}
      </li>
      <li>
        {context.t(
          'Ctrl/Cmd + mouse wheel over the board zooms the board only.',
          'Ctrl/Cmd + molette sur le tableau zoome le tableau seulement.',
        )}
      </li>
      <li>
        {context.t(
          'Anywhere else, it zooms the whole app (also: the zoom buttons at the top).',
          'Ailleurs, il zoome toute l’application (aussi : les boutons de zoom en haut).',
        )}
      </li>
      <li>
        {context.t(
          "The gear at the top opens this app's settings: theme, language.",
          'L’engrenage en haut ouvre les paramètres de cette application : thème, langue.',
        )}
      </li>
    </ul>
  </section>
</div>
