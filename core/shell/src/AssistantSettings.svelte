<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > Assistant: how it talks to you (the technical level, with an
  example reply), the summon shortcut (recording a new one), and its
  instructions - the built-in part (read-only) and this app's AGENTS.md, saved
  by a button: the leave guard asks about an unsaved edit (guardSection).
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { AssistantPublicConfig, AssistantShortcutState } from '../../src/shell-bridge';
  import { acceleratorFromKeyEvent, displayAccelerator } from '../../src/assistant-shortcut';
  import { getAssistantContext } from './context.svelte';
  import { labelParts } from '../../src/i18n';
  import { flashSaved, guardSection, panel, saveConfig } from './panel.svelte';
  import ToggleRow from './ToggleRow.svelte';

  const context = getAssistantContext();
  type TechLevel = AssistantPublicConfig['techLevel'];
  const techLevel = $derived<TechLevel>(panel.config?.techLevel ?? 'standard');

  /**
   * Assistant instructions: the immutable built-in contract + this app's
   * editable AGENTS.md. Loaded when the section opens. `instructionsDraft` is
   * the editable app copy; the agent can also change AGENTS.md via its own
   * tools, so we reload on open rather than caching for the whole session.
   */
  let builtInInstructions = $state('');
  let instructionsDraft = $state('');
  /**
   * The AGENTS.md text as last loaded / saved - what tells an unsaved edit (the
   * leave guard).
   */
  let instructionsSaved = $state('');
  let instructionsLoaded = $state(false);
  /**
   * The file holds a change the assistant is NOT told yet (its own edit, an
   * import): it gets the applied version until the change is applied, or
   * saved here (core app-instructions.ts).
   */
  let instructionsWaiting = $state(false);

  async function loadInstructions() {
    const i = await window.assistant.getInstructions();
    builtInInstructions = i.builtIn;
    instructionsDraft = i.app;
    instructionsSaved = i.app;
    instructionsWaiting = i.waiting;
    instructionsLoaded = true;
  }
  /**
   * Settings > Assistant > Summon shortcut: the global shortcut that opens the
   * assistant from anywhere (src/assistant-shortcut.ts; one setting for all the
   * apps of this Kit). "Change" records the next key combination; the core
   * releases the current shortcut meanwhile, so pressing it records it instead
   * of closing this panel.
   */
  let shortcut = $state<AssistantShortcutState | null>(null);
  let recordingShortcut = $state(false);
  let shortcutHint = $state('');

  async function saveShortcut(patch: { enabled?: boolean; accelerator?: string }) {
    shortcut = await window.assistant.shortcut.set(patch);
    if (!shortcut.error) flashSaved(context);
  }

  async function startShortcutRecording() {
    shortcutHint = '';
    recordingShortcut = true;
    shortcut = await window.assistant.shortcut.recording(true);
  }

  async function cancelShortcutRecording() {
    if (!recordingShortcut) return;
    recordingShortcut = false;
    shortcut = await window.assistant.shortcut.recording(false);
  }

  /**
   * Linux under Wayland: the desktop can hold the key itself, once the user
   * confirmed it in the system's own window (never shown unasked - this button
   * asks for it). Its answer comes back through shortcut.onChanged.
   */
  async function confirmShortcut() {
    shortcut = await window.assistant.shortcut.confirm();
  }

  /**
   * The key shown: the one the desktop really uses when it holds the shortcut
   * and names it (the user may have changed it there), else ours.
   */
  const shownShortcut = $derived(
    !shortcut
      ? ''
      : (shortcut.system?.status === 'ok' && shortcut.system.key) ||
          displayAccelerator(shortcut.accelerator, shortcut.platform),
  );

  async function onShortcutKey(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    const bare = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    if (e.key === 'Escape' && bare) return cancelShortcutRecording();
    const acc = acceleratorFromKeyEvent(e, shortcut?.platform ?? '');
    if (!acc) {
      // A modifier alone is the start of a combination; anything else is not a
      // usable shortcut.
      if (!/^(Shift|Control|Alt|Meta|OS)/.test(e.code)) {
        shortcutHint = context.t(
          'Hold Ctrl, Alt or Super (Cmd, Option or Control on macOS), then press a letter, a digit or an F-key.',
          'Maintenez Ctrl, Alt ou Super (Cmd, Option ou Control sur macOS), puis appuyez sur une lettre, un chiffre ou une touche F.',
          'Halte Ctrl, Alt oder Super gedrückt (Cmd, Option oder Control unter macOS) und drücke dann einen Buchstaben, eine Ziffer oder eine F-Taste.',
          'Mantén pulsada la tecla Ctrl, Alt o Super (Cmd, Option o Control en macOS) y luego pulsa una letra, un dígito o una tecla F.',
          'Ctrl、AltまたはSuper（macOSではCmd、OptionまたはControl）を押したまま、文字、数字、またはFキーを押してください。',
        );
      }
      return;
    }
    recordingShortcut = false;
    await saveShortcut({ accelerator: acc });
  }

  async function saveInstructions() {
    const i = await window.assistant.setInstructions(instructionsDraft);
    builtInInstructions = i.builtIn;
    instructionsDraft = i.app;
    instructionsSaved = i.app;
    instructionsWaiting = i.waiting;
    flashSaved(context);
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadInstructions();
      void window.assistant.shortcut.get().then((st) => (shortcut = st));
    });
  });

  onMount(() => {
    const offGuard = guardSection('assistant', {
      pending: () =>
        instructionsLoaded && instructionsDraft !== instructionsSaved
          ? [context.t("This app's instructions", 'Les instructions de cette application', 'Die Anweisungen dieser App', 'Instrucciones de esta app', 'このアプリの指示')]
          : [],
      discard: () => (instructionsDraft = instructionsSaved),
      save: async () => {
        if (instructionsLoaded && instructionsDraft !== instructionsSaved) await saveInstructions();
      },
    });
    // The summon shortcut changed in another app's assistant, this core took it
    // over, or the desktop answered about the key.
    const offShortcut = window.assistant.shortcut.onChanged(() => {
      if (!recordingShortcut) void window.assistant.shortcut.get().then((st) => (shortcut = st));
    });
    return () => {
      offGuard();
      offShortcut();
    };
  });
</script>

<h2>{context.t('How it talks to you', 'Sa façon de vous parler', 'Wie er mit dir spricht', 'Cómo te habla', '話し方')}</h2>
<!-- Per machine, saved at once; it reaches the model on the next message (the
     system prompt is built per run). -->
<div class="a-field">
  <span class="a-label">{context.t('Technical level', 'Niveau technique', 'Technisches Niveau', 'Nivel técnico', '技術レベル')}</span>
  <select
    class="a-input"
    value={techLevel}
    onchange={(e) => saveConfig(context, { techLevel: e.currentTarget.value as TechLevel })}>
    <option value="beginner">{context.t('Non-technical', 'Non technique', 'Nicht technisch', 'No técnico', '技術に詳しくない')}</option>
    <option value="standard">{context.t('Standard (default)', 'Standard (défaut)', 'Normal (Standard)', 'Estándar (predeterminado)', '標準（既定）')}</option>
    <option value="developer">{context.t('Developer', 'Développeur', 'Entwickler', 'Desarrollador', '開発者')}</option>
    <option value="developer-details"
      >{context.t('Developer (+ technical details)', 'Développeur (+ détails techniques)', 'Entwickler (+ technische Details)', 'Desarrollador (+ detalles técnicos)', '開発者（＋技術的な詳細）')}</option>
  </select>
  <span class="a-help"
    >{context.t(
      'How the assistant talks to you: the words it uses and how much technical detail it gives. It does not change the quality of its work. Applies to all your apps on this computer, from your next message.',
      "La façon dont l'assistant vous parle : les mots qu'il utilise et le niveau de détail technique qu'il donne. Cela ne change pas la qualité de son travail. S'applique à toutes vos applications sur cet ordinateur, dès votre prochain message.",
      'Wie der Assistent mit dir spricht: die Wörter, die er verwendet, und wie viele technische Details er nennt. Die Qualität seiner Arbeit ändert sich dadurch nicht. Gilt für alle deine Apps auf diesem Computer, ab deiner nächsten Nachricht.',
      'Cómo te habla el asistente: las palabras que usa y cuánto detalle técnico da. No cambia la calidad de su trabajo. Se aplica a todas tus apps en este equipo, a partir de tu próximo mensaje.',
      'アシスタントの話し方：使う言葉と、どの程度技術的な詳細を伝えるかを設定します。作業の質は変わりません。このコンピューター上のすべてのアプリに、次のメッセージから適用されます。',
    )}</span>
  <!-- The same change reported at the selected level, so the choice is
       concrete. -->
  <div class="a-techlevel-sample">
    <span class="a-label">{context.t('Example reply', 'Exemple de réponse', 'Beispielantwort', 'Ejemplo de respuesta', '返信の例')}</span>
    <p>
      {#if techLevel === 'beginner'}
        {context.t(
          'Done! The Save button is now green, so it is easier to spot.',
          "C'est fait ! Le bouton Enregistrer est maintenant vert, il est donc plus facile à repérer.",
          'Erledigt! Die Schaltfläche „Speichern“ ist jetzt grün und damit leichter zu finden.',
          '¡Listo! El botón Guardar ahora es verde, así que es más fácil de ver.',
          '完了しました！保存ボタンが緑色になり、見つけやすくなりました。',
        )}
      {:else if techLevel === 'standard'}
        {context.t(
          "I made the Save button green by changing the main page's style (its CSS - the rules that control how the page looks).",
          "J'ai rendu le bouton Enregistrer vert en modifiant le style de la page principale (son CSS - les règles qui définissent l'apparence de la page).",
          'Ich habe die Schaltfläche „Speichern“ grün gemacht, indem ich den Stil der Hauptseite geändert habe (ihr CSS - die Regeln, die festlegen, wie die Seite aussieht).',
          'Hice verde el botón Guardar cambiando el estilo de la página principal (su CSS: las reglas que controlan el aspecto de la página).',
          'メインページのスタイル（CSS：ページの見た目を決めるルール）を変更して、保存ボタンを緑色にしました。',
        )}
      {:else if techLevel === 'developer'}
        {context.t(
          'Made the Save button green with a CSS rule in the main page component.',
          'Bouton Enregistrer passé au vert avec une règle CSS dans le composant de la page principale.',
          'Den Speichern-Button mit einer CSS-Regel in der Komponente der Hauptseite grün gemacht.',
          'Hice verde el botón Guardar con una regla CSS en el componente de la página principal.',
          'メインページのコンポーネントにCSSルールを追加して、保存ボタンを緑色にしました。',
        )}
      {:else}
        {#each labelParts(
          context.t(
            'Set {css} on {selector} in {file}.',
            'Ajouté {css} sur {selector} dans {file}.',
            'Gesetzt: {css} auf {selector} in {file}.',
            'Añadido {css} a {selector} en {file}.',
            '{file}の{selector}に{css}を設定しました。',
          ),
        ) as part, i (i)}{#if part.slot === 'css'}<code>background: #2a7</code>{:else if part.slot === 'selector'}<code
              >.save-btn</code
            >{:else if part.slot === 'file'}<code>src/routes/+page.svelte</code>{:else}{part.text}{/if}{/each}
      {/if}
    </p>
  </div>
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Summon shortcut', "Raccourci d'appel", 'Tastenkürzel zum Aufrufen', 'Atajo de invocación', '呼び出しショートカット')}</h2>
<div class="a-field">
  <ToggleRow
    label={context.t( 'Open the assistant with a keyboard shortcut', "Ouvrir l'assistant avec un raccourci clavier", 'Assistenten per Tastenkürzel öffnen', 'Abrir el asistente con un atajo de teclado', 'キーボードショートカットでアシスタントを開く', )}
    help={context.t(
        'Works from any program, for all your apps on this computer. The Assistant button in each app always works too.',
        "Fonctionne depuis n'importe quel programme, pour toutes vos applications sur cet ordinateur. Le bouton Assistant de chaque application fonctionne toujours aussi.",
        'Funktioniert aus jedem Programm, für alle deine Apps auf diesem Computer. Die Schaltfläche „Assistent“ in jeder App funktioniert ebenfalls immer.',
        'Funciona desde cualquier programa, para todas tus apps de este equipo. El botón Asistente de cada app también funciona siempre.',
        'どのプログラムからでも、このコンピューター上のすべてのアプリで使えます。各アプリのアシスタントボタンも常に使えます。',
      )}
    checked={shortcut?.enabled ?? true}
    onchange={(on) => saveShortcut({ enabled: on })} />
  {#if shortcut?.enabled}
    <div class="a-shortcut-row">
      {#if recordingShortcut}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="a-input a-shortcut-rec"
          readonly
          autofocus
          aria-label={context.t('New shortcut', 'Nouveau raccourci', 'Neues Tastenkürzel', 'Nuevo atajo', '新しいショートカット')}
          value={context.t('Press the new keys... (Esc to cancel)', 'Appuyez sur les nouvelles touches... (Échap pour annuler)', 'Drücke die neuen Tasten... (Esc zum Abbrechen)', 'Pulsa las nuevas teclas... (Esc para cancelar)', '新しいキーを押してください...（Escでキャンセル）')}
          onkeydown={onShortcutKey}
          onblur={cancelShortcutRecording} />
      {:else}
        <kbd class="a-kbd">{shownShortcut}</kbd>
        <button class="a-btn a-btn-ghost" type="button" onclick={startShortcutRecording}
          >{context.t('Change', 'Modifier', 'Ändern', 'Cambiar', '変更')}</button>
        {#if shortcut.accelerator !== shortcut.defaultAccelerator}
          {@const keys = displayAccelerator(shortcut.defaultAccelerator, shortcut.platform)}
          <button
            class="a-btn a-btn-ghost"
            type="button"
            onclick={() => saveShortcut({ accelerator: shortcut?.defaultAccelerator })}
            >{context.t(`Back to ${keys}`, `Revenir à ${keys}`, `Zurück zu ${keys}`, `Volver a ${keys}`, `既定に戻す：${keys}`)}</button>
        {/if}
      {/if}
    </div>
    {#if recordingShortcut && shortcutHint}<span class="a-help">{shortcutHint}</span>{/if}
    {#if !recordingShortcut && !shortcut.registered && shortcut.heldElsewhere}
      <p class="a-help a-shortcut-elsewhere">
        {context.t(
          'Another of your open apps has it right now: the shortcut opens that app\'s assistant. This one takes it over when that app closes.',
          "Une autre de vos applications ouvertes l'a pour le moment : le raccourci ouvre l'assistant de cette application. Celle-ci le reprend quand l'autre se ferme.",
          'Eine andere deiner geöffneten Apps belegt dieses Tastenkürzel gerade: Es öffnet den Assistenten jener App. Diese App übernimmt es, wenn die andere geschlossen wird.',
          'Otra de tus apps abiertas lo tiene ahora mismo: el atajo abre el asistente de esa app. Esta lo toma cuando esa app se cierre.',
          '現在、開いているほかのアプリがこのショートカットを使っています。ショートカットではそのアプリのアシスタントが開きます。そのアプリが閉じると、このアプリが引き継ぎます。',
        )}
      </p>
    {:else if !recordingShortcut && !shortcut.registered}
      <p class="a-error">
        {context.t(
          'Not active right now: another program already uses this combination. If it never works, pick another one.',
          "Pas actif pour le moment : un autre programme utilise déjà cette combinaison. S'il ne fonctionne jamais, choisissez-en un autre.",
          'Gerade nicht aktiv: Ein anderes Programm nutzt diese Kombination bereits. Wenn es nie funktioniert, wähle eine andere.',
          'No está activo ahora mismo: otro programa ya usa esta combinación. Si nunca funciona, elige otra.',
          '現在は無効です：別のプログラムがすでにこの組み合わせを使っています。まったく動かない場合は、別の組み合わせを選んでください。',
        )}
      </p>
    {/if}
    {#if !recordingShortcut && shortcut.system}
      {#if shortcut.system.status === 'unset'}
        <p class="a-error">
          {context.t(
            "No key is set for it in the system's keyboard settings.",
            'Aucune touche ne lui est attribuée dans les réglages de clavier du système.',
            'Diesem Tastenkürzel ist in den Tastatureinstellungen des Systems keine Taste zugewiesen.',
            'No tiene ninguna tecla asignada en los ajustes de teclado del sistema.',
            'システムのキーボード設定でキーが割り当てられていません。',
          )}
        </p>
      {:else}
        <p class="a-help">
          {#if shortcut.system.status === 'shared'}
            {context.t(
              'Not confirmed by the system. On this desktop the system can hold this shortcut, so that nothing else reacts to it. Until it has confirmed it, the keys may also act in the program in front, or not come through at all. The system will show its own window to confirm it.',
              "Non confirmé par le système. Sur ce bureau, le système peut détenir ce raccourci, pour que rien d'autre n'y réagisse. Tant qu'il ne l'a pas confirmé, les touches peuvent aussi agir dans le programme au premier plan, ou ne pas passer du tout. Le système affichera sa propre fenêtre pour le confirmer.",
              'Nicht vom System bestätigt. Auf diesem Desktop kann das System dieses Tastenkürzel reservieren, damit nichts anderes darauf reagiert. Bis es das bestätigt hat, können die Tasten auch im Programm im Vordergrund wirken oder gar nicht ankommen. Das System zeigt zur Bestätigung ein eigenes Fenster an.',
              'No confirmado por el sistema. En este escritorio, el sistema puede reservar este atajo para que nada más reaccione a él. Hasta que lo confirme, las teclas pueden actuar también en el programa en primer plano, o no llegar en absoluto. El sistema mostrará su propia ventana para confirmarlo.',
              'システムで確認されていません。このデスクトップでは、システムがこのショートカットを確保して、ほかのものが反応しないようにできます。システムが確認するまでは、キーが手前のプログラムでも動作したり、まったく届かなかったりすることがあります。システムが独自のウィンドウを表示して確認します。',
            )}
          {:else if shortcut.system.status === 'pending'}
            {context.t(
              'Waiting for the system to confirm this shortcut...',
              'En attente de la confirmation de ce raccourci par le système...',
              'Warten, bis das System dieses Tastenkürzel bestätigt...',
              'Esperando a que el sistema confirme este atajo...',
              'システムがこのショートカットを確認するのを待っています...',
            )}
          {:else}
            {context.t(
              'On this desktop the system holds this shortcut: it asks you to confirm a new one, and it can also be changed in its own keyboard settings.',
              "Sur ce bureau, c'est le système qui détient ce raccourci : il vous demande d'en confirmer un nouveau, et il peut aussi être changé dans ses propres réglages de clavier.",
              'Auf diesem Desktop verwaltet das System dieses Tastenkürzel: Es bittet dich, ein neues zu bestätigen, und es lässt sich auch in seinen eigenen Tastatureinstellungen ändern.',
              'En este escritorio, el sistema reserva este atajo: te pide confirmar uno nuevo, y también se puede cambiar en sus propios ajustes de teclado.',
              'このデスクトップでは、システムがこのショートカットを管理しています：新しいショートカットを設定すると確認を求められます。また、システム自体のキーボード設定でも変更できます。',
            )}
          {/if}
        </p>
      {/if}
      {#if shortcut.system.status === 'shared' || shortcut.system.canConfigure}
        <div class="a-shortcut-row">
          {#if shortcut.system.status === 'shared'}
            <button class="a-btn" type="button" onclick={confirmShortcut}
              >{context.t('Confirm with the system', 'Confirmer avec le système', 'Mit dem System bestätigen', 'Confirmar con el sistema', 'システムで確認')}</button>
          {/if}
          {#if shortcut.system.canConfigure}
            <button
              class="a-btn a-btn-ghost"
              type="button"
              onclick={() => window.assistant.shortcut.configure()}
              >{context.t(
                "Open the system's keyboard settings",
                'Ouvrir les réglages de clavier du système',
                'Tastatureinstellungen des Systems öffnen',
                'Abrir los ajustes de teclado del sistema',
                'システムのキーボード設定を開く',
              )}</button>
          {/if}
        </div>
      {/if}
    {/if}
    {#if !recordingShortcut && shortcut.waylandFallback}
      <p class="a-help a-shortcut-fallback">
        {context.t(
          'On this desktop, this shortcut may not work while another program is in front.',
          "Sur ce bureau, ce raccourci peut ne pas fonctionner lorsqu'un autre programme est au premier plan.",
          'Auf diesem Desktop funktioniert dieses Tastenkürzel möglicherweise nicht, solange ein anderes Programm im Vordergrund ist.',
          'En este escritorio, puede que este atajo no funcione mientras otro programa esté en primer plano.',
          'このデスクトップでは、別のプログラムが手前にあるとき、このショートカットが動作しないことがあります。',
        )}
      </p>
    {/if}
  {/if}
</div>

<hr class="a-set-div" />
<h2 class="a-subhead">{context.t('Instructions', 'Instructions', 'Anweisungen', 'Instrucciones', '指示')}</h2>
<p class="a-help">
  {context.t(
    "What the assistant is told at the start of every conversation. The built-in part ships with the core and cannot be changed. This app's instructions are yours to edit - the assistant can change them too, when you ask it to: its change takes effect once you have applied it.",
    "Ce qui est dit à l'assistant au début de chaque conversation. La partie intégrée est fournie avec le core et ne peut pas être modifiée. Les instructions de cette application vous appartiennent - l'assistant peut aussi les modifier, si vous le lui demandez : sa modification prend effet une fois que vous l'avez appliquée.",
    'Was dem Assistenten zu Beginn jeder Unterhaltung gesagt wird. Der eingebaute Teil wird mit dem Tweakable-Kern geliefert und kann nicht geändert werden. Die Anweisungen dieser App kannst du bearbeiten - auch der Assistent kann sie ändern, wenn du ihn darum bittest: Seine Änderung wirkt, sobald du sie übernommen hast.',
    'Lo que se le dice al asistente al inicio de cada conversación. La parte integrada viene con el núcleo de Tweakable y no se puede cambiar. Las instrucciones de esta app las puedes editar tú - el asistente también puede cambiarlas, cuando se lo pidas: su cambio surte efecto una vez que lo hayas aplicado.',
    '毎回の会話の始めにアシスタントに伝えられる内容です。組み込みの部分はTweakableコアに含まれており、変更できません。このアプリの指示は自由に編集できます。頼めばアシスタントが変更することもでき、その変更は適用した時点で有効になります。',
  )}
</p>

<div class="a-field">
  <span class="a-label"
    >{context.t("This app's instructions (AGENTS.md)", "Instructions de cette application (AGENTS.md)", 'Anweisungen dieser App (AGENTS.md)', 'Instrucciones de esta app (AGENTS.md)', 'このアプリの指示（AGENTS.md）')}</span>
  <textarea
    class="a-input a-instructions"
    rows="14"
    placeholder={context.t(
      'Tell the assistant about this app - its stack, structure, and your conventions.',
      "Décrivez cette application à l'assistant - sa pile technique, sa structure et vos conventions.",
      'Beschreibe dem Assistenten diese App - ihren Stack, ihre Struktur und deine Konventionen.',
      'Háblale al asistente de esta app - sus tecnologías, su estructura y tus convenciones.',
      'このアプリについてアシスタントに伝えてください：スタック、構成、あなたの規約など。',
    )}
    bind:value={instructionsDraft}></textarea>
  {#if instructionsWaiting}
    <p class="a-help a-instructions-waiting" role="status">
      {context.t(
        'These instructions hold a change that is not applied yet: the assistant still follows the applied version. Read it before you accept it - apply the pending changes, or save here to accept this text now.',
        "Ces instructions contiennent une modification qui n'est pas encore appliquée : l'assistant suit toujours la version appliquée. Lisez-la avant de l'accepter - appliquez les changements en attente, ou enregistrez ici pour accepter ce texte maintenant.",
        'Diese Anweisungen enthalten eine Änderung, die noch nicht übernommen ist: Der Assistent folgt weiterhin der übernommenen Version. Lies sie, bevor du sie akzeptierst - übernimm die ausstehenden Änderungen oder speichere hier, um diesen Text jetzt zu akzeptieren.',
        'Estas instrucciones contienen un cambio que aún no se ha aplicado: el asistente sigue la versión aplicada. Léelo antes de aceptarlo - aplica los cambios pendientes, o guarda aquí para aceptar este texto ahora.',
        'この指示には、まだ適用されていない変更が含まれています：アシスタントは引き続き適用済みのバージョンに従います。受け入れる前に読んでください：保留中の変更を適用するか、ここで保存してこのテキストを今すぐ受け入れてください。',
      )}
    </p>
  {/if}
  <button class="a-btn" type="button" onclick={saveInstructions}
    >{context.t('Save instructions', 'Enregistrer les instructions', 'Anweisungen speichern', 'Guardar instrucciones', '指示を保存')}</button>
</div>

<details class="a-field">
  <summary class="a-label"
    >{context.t('Built-in instructions (read-only)', 'Instructions intégrées (lecture seule)', 'Integrierte Anweisungen (schreibgeschützt)', 'Instrucciones integradas (de solo lectura)', '組み込みの指示（読み取り専用）')}</summary>
  <pre class="a-instructions-builtin">{instructionsLoaded
      ? builtInInstructions
      : context.t('Loading...', 'Chargement...', 'Wird geladen...', 'Cargando...', '読み込んでいます...')}</pre>
</details>

<style>
  .a-instructions {
    resize: vertical;
    min-height: 8em;
    line-height: 1.45;
  }
  .a-instructions-builtin {
    margin: 6px 0 0;
    padding: 9px;
    border: 1px solid var(--code-border);
    border-radius: 6px;
    background: var(--surface-alt);
    color: var(--code-text);
    font-size: 12px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-x: auto;
  }
  /*
   * Settings > Assistant: the example reply under the Technical level choice.
   */
  .a-techlevel-sample {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
    padding: 9px 11px;
    border-left: 3px solid var(--accent);
    border-radius: 0 6px 6px 0;
    background: var(--surface-alt);
  }
  .a-techlevel-sample p {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.45;
  }
  .a-techlevel-sample code {
    font-size: 11.5px;
  }
  /*
   * Settings > Assistant > Summon shortcut: the current combination as a key
   * cap, or the recording field.
   */
  .a-shortcut-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .a-kbd {
    padding: 4px 10px;
    font-family: ui-monospace, monospace;
    font-size: 13px;
    border: 1px solid light-dark(#cfcfcf, #3a3a40);
    border-bottom-width: 2px;
    border-radius: 6px;
  }
  .a-shortcut-rec {
    min-width: 300px;
    border-color: light-dark(#c2410c, #45454d);
    outline: 2px solid rgba(194, 65, 12, 0.25);
  }
</style>
