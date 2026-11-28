<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--
  Settings > License (trial / Tweakable Pro): the registered Pro licenses (and
  revoked ones), each paid item's state (free / trial / unlocked / ended),
  "Export this app" once its trial ended, and the serial entry. The license info
  is license.svelte.ts (the titlebar's pills and the trial lock read it too).
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { LicenseItemState } from '../../src/shell-bridge';
  // Why a registered Pro does not unlock a paid item (this section says it).
  import { proUnlockBlocker } from '../../src/pro-unlock-blocker';
  import { getAssistantContext } from './context.svelte';
  import { closeToast, panel, toastError, toastOk } from './panel.svelte';
  import { license, loadLicensing } from './license.svelte';
  import { apps, exportApp, loadApps } from './apps.svelte';

  let {
    onregistered,
  }: {
    /**
     * a serial was accepted: App.svelte re-reads the config + the AI readiness
     */
    onregistered: () => void;
  } = $props();

  const context = getAssistantContext();

  /**
   * the "enter a serial" input
   */
  let serialDraft = $state('');
  /**
   * an enterSerial round-trip is in flight
   */
  let serialBusy = $state(false);

  /**
   * Human label for an item's licensing state.
   */
  function licenseStateLabel(s: LicenseItemState, daysLeft?: number): string {
    if (s === 'unlocked-free') return context.t('Free', 'Gratuit');
    if (s === 'unlocked-serial') return context.t('Unlocked by Pro', 'Débloqué par Pro');
    if (s === 'trial') {
      const d = daysLeft ?? 0;
      return context.t(`Trial - ${d} day(s) left`, `Essai - ${d} jour(s) restant(s)`);
    }
    return context.t('Trial ended', 'Essai terminé');
  }

  async function submitSerial() {
    const token = serialDraft.trim();
    if (!token || serialBusy) return;
    serialBusy = true;
    closeToast();
    try {
      const res = await window.shell.enterSerial(token);
      license.info = res.info;
      if (!res.ok && res.reason === 'revoked') {
        toastError(context.t(
          'This Pro serial was revoked by Tweakable, so it unlocks nothing. If you think this is a mistake, contact us on tweakable.app.',
          "Ce numéro de série Pro a été révoqué par Tweakable : il ne débloque donc rien. Si vous pensez qu'il s'agit d'une erreur, contactez-nous sur tweakable.app.",
        ));
      } else if (!res.ok && res.reason === 'nameless') {
        toastError(context.t(
          'That serial carries no registered name, so it cannot be used.',
          "Ce numéro de série ne porte aucun nom enregistré et ne peut donc pas être utilisé.",
        ));
      } else if (!res.ok) {
        toastError(context.t(
          'That serial is not valid. Check you copied it whole.',
          "Ce numéro de série n'est pas valide. Vérifiez que vous l'avez copié en entier.",
        ));
      } else if (!res.matched) {
        toastError(context.t(
          'Your Pro serial is registered, but this version was released after its included updates ended. Renewing Pro unlocks it.',
          "Votre numéro de série Pro est enregistré, mais cette version est sortie après la fin de ses mises à jour incluses. Renouveler Pro la débloque.",
        ));
      } else {
        serialDraft = '';
        toastOk(context.t('Serial accepted - thank you!', 'Numéro de série accepté - merci !'));
        // Pro may unlock the current AI choice (ai-pro.ts): App.svelte re-reads
        // it + the banner. (Containment re-reads the Extended level when it
        // opens.)
        onregistered();
      }
    } catch {
      toastError(context.t('Could not register the serial.', "Impossible d'enregistrer le numéro de série."));
    } finally {
      serialBusy = false;
    }
  }

  // (Re)load on open and whenever App.svelte asks the open section to read its
  // data again.
  $effect(() => {
    void panel.reload;
    untrack(() => {
      void loadLicensing();
      void loadApps(); // the "Export this app" offer once a trial has ended
    });
  });
</script>

<p class="a-help">
  {context.t(
    'Tweakable Pro is one license for all of your own computers. It unlocks every paid app released during its included year of updates, for good, and the Pro features (the linked folder, "Commit and push", the Claude Code terminal, every other AI option beyond OpenAI, Claude with an API key and Google Gemini, and the Extended containment level). Without it, each paid app and the Claude Code terminal run as a free trial on each computer. Enter your Pro serial on each computer you use.',
    "Tweakable Pro est une seule licence pour tous vos ordinateurs. Elle débloque pour de bon chaque application payante sortie pendant son année de mises à jour incluses, ainsi que les fonctionnalités Pro (le dossier lié, « Valider et pousser », le terminal Claude Code, toutes les autres options d'IA au-delà d'OpenAI, de Claude avec une clé API et de Google Gemini, et le niveau de confinement Étendu). Sans elle, chaque application payante et le terminal Claude Code fonctionnent en essai gratuit sur chaque ordinateur. Saisissez votre numéro de série Pro sur chaque ordinateur que vous utilisez.",
  )}
</p>
{#if license.info}
  <div class="a-field">
    <span class="a-label">Tweakable Pro</span>
    <!-- One card per license, the licensee's name in large type: a serial that
         is not yours reads as someone else's at a glance. -->
    {#each license.info.licenses as l}
      <div class="a-status a-license-card" data-kind="ok">
        <span class="a-license-for">{context.t('Registered to', 'Enregistrée à')}</span>
        <span class="a-license-name">{l.registeredName}</span>
        <span class="a-license-detail">
          {context.t(
            `Tweakable Pro - includes everything released until ${l.updatesUntil}.`,
            `Tweakable Pro - inclut tout ce qui est sorti jusqu'au ${l.updatesUntil}.`,
          )}
        </span>
      </div>
    {:else}
      <div class="a-status" data-kind="info">
        {context.t('No Pro license on this computer.', 'Aucune licence Pro sur cet ordinateur.')}
      </div>
    {/each}
    {#each license.info.revoked as r}
      <div class="a-status a-license-card" data-kind="danger">
        <span class="a-license-for">{context.t('Revoked', 'Révoquée')}</span>
        <span class="a-license-name">{r.registeredName}</span>
        <span class="a-license-detail">
          {context.t(
            `This Pro license was revoked by Tweakable on ${r.since}, so it unlocks nothing. If you think this is a mistake, contact us on tweakable.app.`,
            `Cette licence Pro a été révoquée par Tweakable le ${r.since} : elle ne débloque donc rien. Si vous pensez qu'il s'agit d'une erreur, contactez-nous sur tweakable.app.`,
          )}
        </span>
      </div>
    {/each}
  </div>

  {#each license.info.items.filter((i) => i.paid) as it}
    {@const blocker = proUnlockBlocker(it, !!license.info.pro)}
    <div class="a-field">
      <span class="a-label">
        {it.itemType === 'kit'
          ? context.t('Kit', 'Kit')
          : context.t('App', 'Application')}: {it.itemName} (version {it.major})
      </span>
      <div
        class="a-status"
        data-kind={it.state === 'expired'
          ? 'danger'
          : it.state === 'trial'
            ? 'info'
            : 'ok'}>
        {licenseStateLabel(it.state, it.trialDaysLeft)}
      </div>
      {#if it.clockBehind}
        <p class="a-help">
          {context.t(
            "Your computer's date looks earlier than the last time this was used: the trial is on hold, not used up. Set the right date and time to resume it.",
            "La date de votre ordinateur semble antérieure à la dernière utilisation : l'essai est en pause, pas épuisé. Corrigez la date et l'heure pour le reprendre.",
          )}
        </p>
      {/if}
      {#if blocker === 'released-after-updates'}
        <p class="a-help">
          {context.t(
            `This version was released on ${it.proSince}, after your included updates ended: renewing Pro unlocks it.`,
            `Cette version est sortie le ${it.proSince}, après la fin de vos mises à jour incluses : renouveler Pro la débloque.`,
          )}
        </p>
      {:else if blocker === 'no-release-date'}
        <!-- Paid, but no VERIFIED release day: its signed licensing marker is
             missing or does not verify here (src/pro-unlock-blocker.ts), so Pro
             can never unlock this copy. -->
        <p class="a-help">
          {it.itemType === 'kit'
            ? context.t(
                "Tweakable Pro cannot unlock this Kit: its signed license information is missing or could not be verified on this computer. Install the Kit again from its file on tweakable.app.",
                "Tweakable Pro ne peut pas débloquer ce Kit : ses informations de licence signées sont absentes ou n'ont pas pu être vérifiées sur cet ordinateur. Installez de nouveau le Kit à partir de son fichier sur tweakable.app.",
              )
            : context.t(
                "Tweakable Pro cannot unlock this app: its signed license information is missing or could not be verified on this computer. Install the app again from its file on tweakable.app.",
                "Tweakable Pro ne peut pas débloquer cette application : ses informations de licence signées sont absentes ou n'ont pas pu être vérifiées sur cet ordinateur. Installez de nouveau l'application à partir de son fichier sur tweakable.app.",
              )}
        </p>
      {/if}
    </div>
  {/each}

  {#if license.info.items.some((i) => i.itemType === 'app' && i.state === 'expired')}
    {@const currentApp = apps.list.find((a) => a.current)}
    <!-- Kind expiry: an ended trial never holds the user's work hostage - the
         app + its data can always be exported. -->
    <div class="a-field">
      <span class="a-label">{context.t('Your data', 'Vos données')}</span>
      <p class="a-help">
        {context.t(
          'The trial has ended, but your work is yours: export this app with its data to keep it.',
          "L'essai est terminé, mais votre travail vous appartient : exportez cette application avec ses données pour la conserver.",
        )}
      </p>
      {#if currentApp}
        <div class="a-row">
          <button
            class="a-btn"
            type="button"
            disabled={apps.busy}
            onclick={() => void exportApp(context, currentApp.slug, true)}>
            {context.t('Export this app and its data…', 'Exporter cette application et ses données…')}
          </button>
        </div>
      {/if}
    </div>
  {/if}

  <div class="a-field">
    <span class="a-label">{context.t('Enter a Pro serial number', 'Saisir un numéro de série Pro')}</span>
    <input
      class="a-input"
      type="text"
      spellcheck="false"
      autocomplete="off"
      placeholder="twkb6..."
      bind:value={serialDraft}
      onkeydown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void submitSerial();
        }
      }} />
    <div class="a-row">
      <button
        class="a-btn"
        type="button"
        onclick={() => void submitSerial()}
        disabled={serialBusy || !serialDraft.trim()}>
        {serialBusy
          ? context.t('Checking…', 'Vérification…')
          : context.t('Register', 'Enregistrer')}
      </button>
    </div>
    <p class="a-help">
      {context.t(
        'About once a week, Tweakable checks with tweakable.app that your Pro license is still valid. It sends the license and a random number for this installation, nothing else. If tweakable.app cannot be reached, your license keeps working.',
        "Environ une fois par semaine, Tweakable vérifie auprès de tweakable.app que votre licence Pro est toujours valide. Il envoie la licence et un numéro aléatoire propre à cette installation, rien d'autre. Si tweakable.app est injoignable, votre licence continue de fonctionner.",
      )}
    </p>
  </div>

  {#if !license.info.pro}
    <p class="a-help">
      {context.t(
        'No Pro serial yet? Get Tweakable Pro on tweakable.app: a single payment, no subscription.',
        'Pas encore de numéro de série Pro ? Obtenez Tweakable Pro sur tweakable.app : un seul paiement, sans abonnement.',
      )}
    </p>
  {/if}
{/if}

<style>
  /*
   * Settings > License: one card per Pro license, the licensee's name in large
   * type (colors from .a-status).
   */
  .a-license-card {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 12px 14px;
  }
  .a-license-for {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    opacity: 0.8;
  }
  .a-license-name {
    font-size: 22px;
    font-weight: 700;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .a-license-detail {
    font-size: 12px;
  }
</style>
