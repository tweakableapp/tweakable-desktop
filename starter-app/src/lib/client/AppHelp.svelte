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
    <h3>{context.t('Notes', 'Notes', 'Notizen', 'Notas', 'メモ')}</h3>
    <ul>
      <li>
        {context.t(
          'Add a note from the left panel. Click a note to highlight it in the list and on the board; double-click it, or click the pencil that shows on it, to edit its title, text and color.',
          'Ajoutez une note depuis le panneau de gauche. Cliquez sur une note pour la mettre en évidence dans la liste et sur le tableau ; double-cliquez dessus, ou cliquez sur le crayon qui apparaît dessus, pour modifier son titre, son texte et sa couleur.',
          'Füge im linken Bereich eine Notiz hinzu. Klicke auf eine Notiz, um sie in der Liste und auf der Pinnwand hervorzuheben; doppelklicke darauf oder klicke auf den Stift, der darauf erscheint, um Titel, Text und Farbe zu bearbeiten.',
          'Añade una nota desde el panel izquierdo. Haz clic en una nota para resaltarla en la lista y en el tablero; haz doble clic en ella, o haz clic en el lápiz que aparece sobre ella, para editar su título, texto y color.',
          '左のパネルからメモを追加します。メモをクリックすると、リストとボード上で強調表示されます。ダブルクリックするか、メモに表示される鉛筆をクリックすると、タイトル、テキスト、色を編集できます。',
        )}
      </li>
      <li>
        {context.t(
          'Search your notes with the magnifier above the list (Escape closes the search).',
          'Recherchez dans vos notes avec la loupe au-dessus de la liste (Échap ferme la recherche).',
          'Durchsuche deine Notizen mit der Lupe über der Liste (Escape schließt die Suche).',
          'Busca en tus notas con la lupa sobre la lista (Escape cierra la búsqueda).',
          '一覧の上の虫眼鏡でメモを検索できます（Escapeで検索を閉じます）。',
        )}
      </li>
      <li>
        {context.t(
          'Drag a note in the list to move it up or down (with the search box empty).',
          'Faites glisser une note dans la liste pour la monter ou la descendre (avec la recherche vide).',
          'Ziehe eine Notiz in der Liste nach oben oder unten, um sie zu verschieben (bei leerem Suchfeld).',
          'Arrastra una nota de la lista para subirla o bajarla (con el cuadro de búsqueda vacío).',
          'リストのメモをドラッグして上下に移動します（検索ボックスが空のとき）。',
        )}
      </li>
      <li>
        {context.t(
          'Right-click a note (in the list or on the board) to edit, duplicate or delete it.',
          'Faites un clic droit sur une note (dans la liste ou sur le tableau) pour la modifier, la dupliquer ou la supprimer.',
          'Klicke mit der rechten Maustaste auf eine Notiz (in der Liste oder auf der Pinnwand), um sie zu bearbeiten, zu duplizieren oder zu löschen.',
          'Haz clic derecho en una nota (en la lista o en el tablero) para editarla, duplicarla o eliminarla.',
          'メモ（一覧またはボード上）を右クリックすると、編集、複製、削除ができます。',
        )}
      </li>
      <li>
        {context.t(
          'Open a .txt or .md file with this app (your file manager’s “Open with”) to make it a note.',
          'Ouvrez un fichier .txt ou .md avec cette application (« Ouvrir avec » de votre gestionnaire de fichiers) pour en faire une note.',
          'Öffne eine .txt- oder .md-Datei mit dieser App („Öffnen mit“ deines Dateimanagers), um eine Notiz daraus zu machen.',
          'Abre un archivo .txt o .md con esta app (“Abrir con” de tu gestor de archivos) para convertirlo en una nota.',
          '.txtまたは.mdファイルをこのアプリで開くと（ファイルマネージャーの「プログラムから開く」）、メモになります。',
        )}
      </li>
      <li>
        {context.t(
          'Changes save on their own.',
          'Les modifications s’enregistrent toutes seules.',
          'Änderungen werden automatisch gespeichert.',
          'Los cambios se guardan solos.',
          '変更は自動的に保存されます。',
        )}
      </li>
    </ul>
  </section>

  <section>
    <h3>
      {context.t(
        'Board and zoom',
        'Tableau et zoom',
        'Pinnwand und Zoom',
        'Tablero y zoom',
        'ボードとズーム',
      )}
    </h3>
    <ul>
      <li>
        {context.t(
          'Drag a card to move it; drag its bottom-right corner to resize it (double-click the corner to fit the text).',
          'Faites glisser une carte pour la déplacer ; faites glisser son coin inférieur droit pour la redimensionner (double-cliquez sur le coin pour l’ajuster au texte).',
          'Ziehe eine Karte, um sie zu verschieben; ziehe ihre rechte untere Ecke, um die Größe zu ändern (ein Doppelklick auf die Ecke passt sie an den Text an).',
          'Arrastra una tarjeta para moverla; arrastra su esquina inferior derecha para cambiar su tamaño (haz doble clic en la esquina para ajustarla al texto).',
          'カードをドラッグして移動し、右下の角をドラッグしてサイズを変更します（角をダブルクリックするとテキストに合わせます）。',
        )}
      </li>
      <li>
        {context.t(
          'Ctrl/Cmd + mouse wheel over the board zooms the board only.',
          'Ctrl/Cmd + molette sur le tableau zoome le tableau seulement.',
          'Ctrl/Cmd + Mausrad über der Pinnwand zoomt nur die Pinnwand.',
          'Ctrl/Cmd + rueda sobre el tablero hace zoom solo en el tablero.',
          'ボード上でCtrl/Cmd+マウスホイールを使うと、ボードだけを拡大縮小します。',
        )}
      </li>
      <li>
        {context.t(
          'Anywhere else, it zooms the whole app (also: the zoom buttons at the top).',
          'Ailleurs, il zoome toute l’application (aussi : les boutons de zoom en haut).',
          'Überall sonst zoomt es die ganze App (auch: die Zoom-Schaltflächen oben).',
          'En cualquier otro lugar, hace zoom en toda la app (también: los botones de zoom de arriba).',
          'それ以外の場所では、アプリ全体を拡大縮小します（上部のズームボタンでも可能）。',
        )}
      </li>
      <li>
        {context.t(
          "The gear at the top opens this app's settings: theme, language.",
          'L’engrenage en haut ouvre les paramètres de cette application : thème, langue.',
          'Das Zahnrad oben öffnet die Einstellungen dieser App: Design, Sprache.',
          'El engranaje de arriba abre los ajustes de esta app: tema, idioma.',
          '上部の歯車で、このアプリの設定（テーマ、言語）を開きます。',
        )}
      </li>
    </ul>
  </section>
</div>
