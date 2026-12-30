<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The assistant panel. @ai-sdk/svelte's Chat owns the message list +
  // streaming state; our IpcChatTransport routes the model call to the main
  // process. The panel itself never touches the network (CSP `connect-src
  // 'none'`).
  //============================================================================

  import { onMount, tick, untrack } from 'svelte';
  import { Chat } from '@ai-sdk/svelte';
  import { IpcChatTransport } from './transport';
  import TerminalPanel from './TerminalPanel.svelte';
  import ConnectAi from './ConnectAi.svelte';
  import Banners from './Banners.svelte';
  import Header from './Header.svelte';
  import Toolbar from './Toolbar.svelte';
  import Composer, { type Attachment } from './Composer.svelte';
  import ChatMessages, { type CheckPill, type GitOffer } from './ChatMessages.svelte';
  import VersionDiff from './VersionDiff.svelte';
  import Review from './Review.svelte';
  import ConversationHistory from './ConversationHistory.svelte';
  import ProDialog from './ProDialog.svelte';
  import ScreenshotDialog from './ScreenshotDialog.svelte';
  import {
    agentCompany,
    isLocalNoKey,
    providerLabel,
    TERMINAL_AGENT_FACTS,
    TERMINAL_AGENTS,
  } from './ai-text';
  import { terminalChoiceDefaults } from './agentModels';
  import ClaudeAdminDialog from './ClaudeAdminDialog.svelte';
  import Settings from './Settings.svelte';
  import ChatSettings from './ChatSettings.svelte';
  import AssistantSettings from './AssistantSettings.svelte';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import ContainmentSettings from './ContainmentSettings.svelte';
  import MalleabilitySettings from './MalleabilitySettings.svelte';
  import LicenseSettings from './LicenseSettings.svelte';
  import GlobalSettings from './GlobalSettings.svelte';
  import HistorySettings from './HistorySettings.svelte';
  import { versionLabel } from './history-text';
  import { isToolPart, stripAttachments, titleFrom, withUniqueMessageIds } from './chat-render';
  import {
    applyFixRequest,
    cleanupRequest,
    failingTestsRequest,
    typeCheckFixRequest,
    officialUpdateRequest,
    undoJustThisRequest,
    type RunResult,
  } from './assistant-requests';
  import AiSettings from './AiSettings.svelte';
  import { net, outsideGuard } from './containment.svelte';
  import { license, loadLicensing } from './license.svelte';
  import { apps, importFinished, loadApps } from './apps.svelte';
  import VcsSettings from './VcsSettings.svelte';
  import GitDialog from './GitDialog.svelte';
  import type { GitOrigin } from './git-dialog';
  import { loadLinkedFolder, vcs } from './linked-folder.svelte';
  import {
    closeToast,
    flashSaved,
    loadTypeCheckMode,
    panel,
    saveConfig,
    setZoom,
    ZOOM_STEP,
    guardLeave,
    leave,
    sectionPending,
    showToast,
    toastError,
    toastOk,
    type SettingsSection,
  } from './panel.svelte';
  import { getAssistantContext } from './context.svelte';
  import { claudeAdminFailure } from './claudeAdmin';
  import { ai, agentBridge, freeStartKind, refreshAgentStatus } from './ai.svelte';
  import type {
    ApplyMode,
    ApplyState,
    AssistantPublicConfig,
    HistoryVersion,
    NativeBuildFailure,
    RecoveryState,
    TerminalAgent,
    VersionLevel,
  } from '../../src/shell-bridge';

  /**
   * The active conversation (chat history). Null until the first message of a
   * fresh chat is sent, when we mint an id; the transport reads it so this
   * run's attachments stage into this conversation's folder. currentTitle is
   * derived from the first message (renameable).
   */
  let currentConversationId = $state<string | null>(null);
  let currentTitle = $state('');

  /**
   * A wait on the AI service's usage limit ("too many requests", e.g. a free
   * plan's per-minute limit): the core waits it out and retries
   * (src/rate-limit-wait.ts) and sends a TRANSIENT `data-rate-wait` chunk ({
   * seconds }, then { seconds: 0 } when it resumes) - never stored in the
   * conversation. rateWaitUntil = when the wait ends (0 = none); rateWaitNow
   * ticks for the countdown.
   */
  let rateWaitUntil = $state(0);
  let rateWaitNow = $state(Date.now());
  const chat = new Chat({
    transport: new IpcChatTransport(() => currentConversationId ?? undefined),
    onData: (part) => {
      if (part.type !== 'data-rate-wait') return;
      const seconds = Number((part.data as { seconds?: unknown })?.seconds) || 0;
      rateWaitNow = Date.now();
      rateWaitUntil = seconds > 0 ? rateWaitNow + seconds * 1000 : 0;
    },
  });
  /**
   * The built-in assistant is sending or receiving a turn.
   */
  const chatBusy = () => chat.status === 'submitted' || chat.status === 'streaming';
  $effect(() => {
    if (!rateWaitUntil) return;
    const t = setInterval(() => (rateWaitNow = Date.now()), 500);
    return () => clearInterval(t);
  });
  // The run ended (done / Stop / error) mid-wait: drop the countdown.
  $effect(() => {
    if (chat.status !== 'submitted' && chat.status !== 'streaming') rateWaitUntil = 0;
  });
  let rateWaitSeconds = $derived(
    rateWaitUntil ? Math.max(0, Math.ceil((rateWaitUntil - rateWaitNow) / 1000)) : 0,
  );

  /**
   * The assistant's Context: one object carrying the language and the
   * `context.t(en, fr, de, es, ja)` inline translation. Every label below goes
   * through it, and its language is the assistant's OWN setting - separate from
   * the app's language. Seeded in onMount.
   */
  const context = getAssistantContext();

  // The page's lang follows the assistant's language: it picks the right glyphs
  // (Japanese, not Chinese, forms of the same characters) and line breaking.
  $effect(() => {
    document.documentElement.lang = context.getCurrentLang();
  });

  let input = $state('');

  type TechLevel = AssistantPublicConfig['techLevel'];

  /**
   * The conversation on screen (ChatMessages.svelte): App re-arms its
   * stick-to-bottom on a send, collapses its tool chips on a conversation
   * switch, and hands it the Escape key last.
   */
  let chatList = $state<ReturnType<typeof ChatMessages>>();
  /**
   * The message box (Composer.svelte): App sets its text, focuses it, hands it
   * an app draft.
   */
  let composer = $state<ReturnType<typeof Composer>>();
  /**
   * The composer's input-row height (Composer.svelte drags it), seeded from the
   * config by refreshConfig.
   */
  let composeH = $state<number | null>(null);
  /**
   * The user's technical level (Settings > Assistant): besides the assistant's
   * wording, the panel follows it - tool chips, the review summary + code, the
   * error line.
   */
  const techLevel = $derived<TechLevel>(panel.config?.techLevel ?? 'standard');

  /**
   * Settings is laid out as a left column of section names + a content pane.
   * `panel.section` tracks which pane is shown.
   * Assistant comes first: how the assistant talks to the user (Technical
   * level) + what it is told (Instructions, a subsection there). Language is a
   * subsection of Appearance, not its own sidebar entry. Malleability holds the
   * edit-mode vs stable-mode runtime toggle, the Applying-changes (apply gate)
   * controls, the type-check cadence, "Clean up the code" and "Run tests".
   * `global: true` marks a section that applies to the whole Kit / Core rather
   * than to this app; the nav groups those LAST, below a divider.
   */
  const SECTIONS = $derived<{ id: SettingsSection; label: string; global?: boolean }[]>([
    { id: 'assistant', label: context.t('Assistant', 'Assistant', 'Assistent', 'Asistente', 'アシスタント') },
    { id: 'ai', label: context.t('AI', 'IA', 'KI', 'IA', 'AI') },
    { id: 'containment', label: context.t('Containment', 'Confinement', 'Isolierung', 'Aislamiento', '隔離') },
    { id: 'malleability', label: context.t('Malleability', 'Malléabilité', 'Formbarkeit', 'Maleabilidad', '可変性') },
    // License (trial / Tweakable Pro): always shown - even a free app is where
    // a Pro serial is entered for the Kit-wide Pro features.
    { id: 'license', label: context.t('License', 'Licence', 'Lizenz', 'Licencia', 'ライセンス') },
    { id: 'chat', label: context.t('Chat', 'Discussion', 'Chat', 'Chat', 'チャット') },
    { id: 'history', label: context.t('Changes history', 'Historique des modifications', 'Änderungsverlauf', 'Historial de cambios', '変更履歴') },
    { id: 'vcs', label: context.t('Version control', 'Gestion de versions', 'Versionsverwaltung', 'Control de versiones', 'バージョン管理') },
    { id: 'appearance', label: context.t('Appearance', 'Apparence', 'Darstellung', 'Apariencia', '外観') },
    // Global (Kit-wide options, below the divider). Its only subsection is
    // Apps, which needs an installed Core (a dev launch has no installed-apps
    // layout), so the whole section is gated on it.
    ...(apps.supported
      ? [{ id: 'global' as const, label: context.t('Global', 'Global', 'Global', 'Global', 'グローバル'), global: true }]
      : []),
  ]);

  // --- License (license.svelte.ts; Settings > License:
  //     LicenseSettings.svelte): the titlebar (Header.svelte) and the trial
  //     lock read it. --- Enforce the lock: while Settings is OPEN and locked,
  //     pin it to the License section (the nav is disabled, but this also snaps
  //     back if some code path set another section). We deliberately do NOT
  //     force the modal OPEN here - the block-launch flow already opens it on
  //     License (core `openLicenseInAssistant`); popping it open unbidden
  //     mid-session would be intrusive. Non-closability is handled by the
  //     hidden X + toggle guard.
  // The write is idempotent (same value = no further reaction), so this settles
  // rather than looping.
  $effect(() => {
    if (license.locked && panel.showSettings && panel.section !== 'license') panel.section = 'license';
  });

  /**
   * Open Settings on the Containment section (the titlebar warning pill's
   * action).
   */
  function openNetSettings() {
    selectSection('containment', () => (panel.showSettings = true));
  }

  /**
   * Open Settings on the License section (the titlebar trial pill's action).
   */
  function openLicenseSettings() {
    selectSection('license', () => (panel.showSettings = true));
  }

  /**
   * Open Settings because the app asked (a link in its help): on `requested`
   * when it names a real section, else on the first one. (A locked trial still
   * forces License - see the effect above.) 'connect' is not a section: it
   * opens the guided "Connect an AI" screen.
   */
  function openSettingsFromApp(requested: string | undefined) {
    if (requested === 'connect') {
      openGuidedSetup();
      return;
    }
    const id = SECTIONS.find((s) => s.id === requested)?.id ?? SECTIONS[0].id;
    selectSection(id, () => (panel.showSettings = true));
  }

  /**
   * Close Settings (its X and the titlebar gear), through the leave guard.
   */
  function closeSettings() {
    guardLeave(() => (panel.showSettings = false));
  }

  /**
   * --- Apply mode: the human approval gate. 'manual' (the safe default) holds
   *     the running backend on the last-applied code until the user clicks
   *     Apply; 'hot' auto-applies every edit. Shell-owned + per app, pushed
   *     live so the toolbar's pending button + Settings > Malleability stay in
   *     sync as the agent edits / the user applies.
   */
  let applyState = $state<ApplyState>({
    mode: 'manual',
    chosen: 'manual',
    held: false,
    pending: false,
    count: 0,
    applying: false,
    terminalBusy: false,
  });
  let applyBusy = $state(false);

  /**
   * Crash recovery: the app's crash / failed start, as the banner
   * (Banners.svelte) follows it; null = the app is fine. App reads it to keep
   * Connect an AI away.
   */
  let crashState = $state<RecoveryState | null>(null);

  /**
   * AI-not-configured guard: on open (and after any AI-config change) the panel
   * asks the core whether a provider + model + a working credential (an API
   * key, or a key-less local endpoint) are in place. When they are not, a
   * clearly-visible banner tells the user they must configure the AI first,
   * with a shortcut into Settings > AI. null = not checked yet (show nothing);
   * ready = configured (show nothing).
   */
  let aiReady = $state<boolean | null>(null);

  async function refreshAiReady() {
    try {
      const r = await window.assistant.checkAiReady();
      const wasReady = aiReady;
      aiReady = r.ready;
      // The AI was just set up (not-ready -> ready): drop a stale "not set up"
      // send-error left over from a message the user tried BEFORE configuring.
      // chat.error is sticky (it survives until the next send), so without this
      // it lingers after they add their key/model. Guarded to the transition so
      // a genuine mid-chat error (ready the whole time) is never wiped.
      if (r.ready && wasReady === false && chat.error) chat.clearError();
    } catch {
      // A failed check must not itself trigger the banner (that would be a
      // false alarm on a transient IPC hiccup) - leave the last known state in
      // place.
    }
  }

  /**
   * Open Settings on the AI section, so the banner's button lands the user
   * where they configure it.
   */
  function openAiSettings() {
    selectSection('ai', () => (panel.showSettings = true));
  }

  // Re-check readiness whenever a credential-relevant field changes (billing
  // switch, provider switch, key saved, base URL / model edited) so the banner
  // clears the moment the user finishes configuring - no need to wait for the
  // next open. (The check on every open, in the onFocusComposer listener, also
  // catches changes made outside this panel.)
  $effect(() => {
    void panel.config?.billing;
    void panel.config?.provider;
    void panel.config?.hasKey;
    void panel.config?.baseURL;
    void panel.config?.model;
    void refreshAiReady();
  });

  // Tell the core (and through it the app) whether an AI is connected: a chat
  // AI that works, or a terminal agent chosen (Claude Code / Codex - their
  // sign-in happens in the terminal). Only once both are known.
  $effect(() => {
    if (aiReady === null || !ai.terminalChecked) return;
    window.assistant.reportAiConnected(aiReady || ai.terminalMode);
  });

  async function setApplyMode(mode: ApplyMode) {
    if (applyBusy || mode === applyState.mode) return;
    applyBusy = true;
    try {
      // Optimistic: the push (onApplyState) will confirm/adjust (e.g. clear
      // pending if switching to hot applied the waiting changes).
      applyState = { ...applyState, mode, chosen: mode, held: false };
      await window.shell.setApplyMode(mode);
      flashSaved(context, 
        mode === 'hot'
          ? context.t(
              'Saved. Changes now apply automatically.',
              "Enregistré. Les changements s'appliquent maintenant automatiquement.",
              'Gespeichert. Änderungen werden jetzt automatisch übernommen.',
              'Guardado. Ahora los cambios se aplican automáticamente.',
              '保存しました。今後、変更は自動的に適用されます。',
            )
          : context.t(
              'Saved. Changes now wait for you to apply them.',
              'Enregistré. Les changements attendent maintenant que vous les appliquiez.',
              'Gespeichert. Änderungen warten jetzt darauf, dass du sie übernimmst.',
              'Guardado. Ahora los cambios esperan a que los apliques.',
              '保存しました。今後、変更はあなたが適用するまで待機します。',
            ),
      );
    } finally {
      applyBusy = false;
    }
  }

  /**
   * The chat "Run type check" pill (Ask mode) + its result. Tied to ONE
   * conversation so switching conversations hides it. 'offer' = the clickable
   * pill after a modification; 'running' = the check is executing; 'ok' = a
   * "Types OK" chip (it stays until the next turn / conversation switch);
   * 'none' = there was nothing to check (the app declares no check/lint
   * script) - shown so a click never just vanishes with no result; 'error' =
   * the check could not run (missing deps / runtime, or an IPC/core error).
   * Null = nothing.
   */
  let checkPill = $state<CheckPill | null>(null);

  function clearCheckPill() {
    checkPill = null;
  }
  /**
   * Loop safety for Automatic: cap how many times in a row the check may
   * auto-send a fix, so a fix that keeps re-introducing an error can't spiral.
   * Reset whenever the USER sends a message (a fresh, human-initiated line of
   * work).
   */
  const AUTO_FIX_MAX = 3;
  let autoFixBudget = AUTO_FIX_MAX;
  /**
   * Set when the user hits Stop, so the turn-finished handler does not
   * offer/run a check for a turn the user deliberately interrupted. Cleared
   * when the next turn starts.
   */
  let userStopped = false;

  /**
   * A small "done" tick shown briefly when an assistant turn finishes cleanly,
   * so a completed response is noticeable even from the corner of the eye.
   * Purely visual; auto-fades. Suppressed for a turn the user stopped (nothing
   * was completed) and for turns that end in an error. `doneTick` mounts the
   * row (once shown it stays mounted so its space is reserved forever and the
   * chat never shifts); `doneTickOn` fades it in and, after a beat, back out to
   * invisible - the row keeps its space either way. See flashDoneTick.
   */
  let doneTick = $state(false);
  let doneTickOn = $state(false);
  let doneTickTimer: ReturnType<typeof setTimeout> | null = null;

  function flashDoneTick() {
    if (doneTickTimer) clearTimeout(doneTickTimer);
    doneTick = true; // mount the row (starts invisible: it reserves its space without showing)
    doneTickOn = false;
    // Fade in on the next frame - an opacity transition only fires from an
    // already-painted start.
    requestAnimationFrame(() => {
      doneTickOn = true;
    });
    doneTickTimer = setTimeout(() => {
      // Fade out but KEEP the row mounted, so hiding the tick doesn't collapse
      // its space / move the chat.
      doneTickOn = false;
      doneTickTimer = null;
    }, 2800);
  }

  /**
   * Did the just-finished assistant turn actually modify the app? True iff its
   * last message carries a successful code-mutating file tool
   * (write/edit/delete) - the signal that a type-check is relevant. save_upload
   * (binary) and run (inspection) don't count; a failed tool call
   * (output-error) doesn't either. This is mode-independent and needs no core
   * round-trip.
   */
  const CODE_MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'delete_file']);

  function lastTurnModifiedApp(): boolean {
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== 'assistant') return false;
    return last.parts.some((p) => {
      const tp = p as { type?: string; toolName?: string; state?: string };
      if (!tp.type || !isToolPart(tp.type)) return false;
      const name = tp.toolName ?? tp.type.slice('tool-'.length);
      return CODE_MUTATING_TOOLS.has(name) && tp.state === 'output-available';
    });
  }

  /**
   * The shared check-and-fix routine. Runs the app's type-check + lint in the
   * core; if clean, shows a brief "Types OK"; if it finds errors, hands them to
   * the assistant to fix (one turn, through the normal approval gate). `auto` =
   * triggered by Automatic mode (vs a user pill click), which is what the
   * loop-safety budget applies to. Never throws.
   */
  async function runTypeCheckAndFix(auto: boolean) {
    const convId = currentConversationId;
    if (!convId) return;
    if (chatBusy()) return;
    checkPill = { convId, state: 'running' };
    let res: { ran: boolean; ok: boolean; output: string; reason?: string };
    try {
      res = await window.shell.checkApp();
    } catch {
      // The check itself could not run (IPC/core error) - tell the user instead
      // of the pill vanishing with no result. Skipped if the conversation moved
      // on meanwhile.
      if (currentConversationId === convId) checkPill = { convId, state: 'error' };
      else clearCheckPill();
      return;
    }
    // The conversation changed (or a turn started) while the check ran - drop
    // the stale result.
    if (currentConversationId !== convId || chatBusy()) {
      clearCheckPill();
      return;
    }
    if (!res.ran) {
      // Nothing ran - show WHY (never silently clear, or the link would vanish
      // with no result). 'no-script' = the app genuinely declares no check/lint
      // script ('none' chip); a missing runtime or deps is an environment
      // problem, not "nothing to check", so it reads as an error.
      checkPill = { convId, state: res.reason === 'no-script' ? 'none' : 'error' };
      return;
    }
    if (res.ok) {
      // Clean: leave a persistent "Types OK" note (it clears on the next turn /
      // conversation switch, not on a timer, so the user does not miss it). A
      // clean pass ends any auto-fix chain.
      autoFixBudget = AUTO_FIX_MAX;
      checkPill = { convId, state: 'ok' };
      return;
    }
    // Errors found. In Automatic, respect the loop budget so a fix that keeps
    // failing can't spiral; when the budget is spent, fall back to the Ask pill
    // (the user decides) instead of looping.
    if (auto && autoFixBudget <= 0) {
      checkPill = { convId, state: 'offer' };
      return;
    }
    if (auto) autoFixBudget -= 1;
    clearCheckPill();
    const req = typeCheckFixRequest(context, res.output);
    sendAssistantMessage(req.text, req.title);
  }

  /**
   * Offer or run the type-check cadence: 'ask' shows the pill, 'automatic' runs
   * the routine, 'never' does nothing. The check runs against the APPROVED dist
   * tree (checkApp), so callers only invoke this once the changes are actually
   * IN dist (after an apply) - never for a still-pending edit, which would just
   * check the old applied code. Skipped when the app declares no check/lint
   * script (appCheckable): an app without one is simply not asked, rather than
   * offered a check that can only say "nothing to type-check".
   */
  async function maybeOfferCheck() {
    if (panel.typeCheckMode === 'never') return;
    // The terminal agent (Claude Code / Codex) replaces the chat (where the
    // check pill lives), and an automatic run would paste a request into the
    // agent's prompt unasked: only explicit buttons hand off.
    if (ai.terminalMode) return;
    const convId = currentConversationId;
    if (!convId) return;
    // Probe cheaply whether there is anything to check; bail out silently if
    // not (no pill, no auto-run).
    let checkable = false;
    try {
      checkable = await window.shell.appCheckable();
    } catch {
      checkable = false;
    }
    // The turn/conversation may have moved on during the probe - only act if
    // still the same, idle turn.
    if (!checkable || currentConversationId !== convId) return;
    if (chatBusy()) return;
    if (panel.typeCheckMode === 'ask') {
      checkPill = { convId, state: 'offer' };
    } else if (panel.typeCheckMode === 'automatic') {
      void runTypeCheckAndFix(true);
    }
  }

  /**
   * Fired when an assistant turn finishes (chat.status busy -> ready). The
   * type-check reads the dist (applied) tree, so only fire it here in
   * AUTOMATIC-apply ('hot') mode, where the turn's edits were already applied
   * into dist. In MANUAL mode the edits are still pending (not in dist), so the
   * cadence instead fires after the user applies (see afterApply) - offering a
   * check for pending code would just re-check the old applied version. Skipped
   * when the user Stopped the turn or it modified nothing.
   */
  function onTurnFinished() {
    if (userStopped) return; // the user interrupted - do not nag with a check
    if (applyState.mode !== 'hot') return; // manual mode: wait for the apply (afterApply) instead
    if (!lastTurnModifiedApp()) return;
    void maybeOfferCheck();
  }

  /**
   * Fired after a MANUAL apply completes (Settings "Apply now" or the review
   * panel), so the just-applied changes are now in the dist tree the check
   * reads. This is the manual-mode counterpart to onTurnFinished's hot-mode
   * path.
   */
  function afterApply() {
    void maybeOfferCheck();
    void refreshGitOffer();
    // Applied from the Git dialog's "Review changes": the dialog comes back
    // with the next step.
    if (gitResume) {
      const origin = gitResume;
      gitResume = null;
      openGitDialog(origin === 'settings' && !panel.showSettings ? 'chat' : origin);
    }
  }

  /**
   * The chat "Git: …" link: while the linked folder is a Git repository with
   * something to commit (an approved change exported there, or the user's own
   * edits made outside the Core) or to import (the user's edits there,
   * committed or not, a pull), offer the Git dialog right there - like the "Run
   * type check" link, and as understated. Probed by refreshGitOffer (after an
   * approved change, and while the assistant is on screen). Off with Settings >
   * Version control > "Offer Git after each approved change". 'done' = the
   * result note after a commit started from it (stays until the next turn /
   * conversation switch, like "Types OK"). convId null = a new chat not saved
   * yet.
   */
  let gitOffer = $state<GitOffer | null>(null);

  function clearGitOffer() {
    gitOffer = null;
  }

  /**
   * Watch chat.status for the busy -> ready edge = a turn just finished.
   * prevStatus is tracked outside the effect so the effect only reacts to the
   * transition, not every re-render.
   */
  let prevStatus: string = chat.status;
  $effect(() => {
    const s = chat.status;
    if ((prevStatus === 'streaming' || prevStatus === 'submitted') && s === 'ready') {
      if (!userStopped) flashDoneTick();
      onTurnFinished();
    }
    // Any turn end (finished, stopped, failed): the chat's "Git: …" link,
    // cleared when the turn began, comes back if the linked Git folder holds
    // something to commit.
    if ((prevStatus === 'streaming' || prevStatus === 'submitted') && s !== 'streaming' && s !== 'submitted')
      untrack(() => void refreshGitOffer());
    prevStatus = s;
  });

  /**
   * The Apply action = restart the app (rebuild + restart the backend so the
   * new code runs).
   * Used by the settings "Apply now" button; logs the apply to the conversation
   * (like the review panel's Apply) and clears the pending state on completion.
   */
  async function applyChanges() {
    applyError = null;
    const wasPending = applyState.pending;
    const count = applyState.count;
    const result = await window.shell.restartApp();
    if (!result.ok) {
      surfaceApplyFailure(result); // don't log "applied" - the app is still on its old code
      return;
    }
    if (wasPending) {
      toastOk(
        context.t(
          'Changes applied. The app runs the new version.',
          "Changements appliqués. L'application utilise la nouvelle version.",
          'Änderungen übernommen. Die App läuft mit der neuen Version.',
          'Cambios aplicados. La app ejecuta la nueva versión.',
          '変更を適用しました。アプリは新しいバージョンで実行されています。',
        ),
      );
      logAppEvent('applied', count, result.restarted);
      // the changes are now in the dist tree the check reads - offer/run the
      // type-check
      afterApply();
    }
  }

  // --- Change review: a prominent panel listing the agent's pending edits so
  //     the user can inspect each diff before applying. In manual mode the
  //     running app is still on the last-applied code; Apply rebuilds +
  //     restarts, Discard resets to the baseline (the app never changed).
  //     Read-only list/diff; discard + apply are shell-gated in the main
  //     process.
  /**
   * Review.svelte
   */
  let reviewOpen = $state(false);
  /**
   * "Clean up the code" is running the core type-check + lint
   */
  let cleanupBusy = $state(false);
  /**
   * "Run tests" is running the app's unit tests in the core
   */
  let runTestsBusy = $state(false);

  /**
   * The assistant is mid-turn (still producing changes). While it is working,
   * its edits are in-flight/incomplete, so Review is disabled - the user
   * reviews once the run finishes, or after they Stop it (chat.status returns
   * to 'ready'). The terminal panel's coding agent counts too: the core tracks
   * its turns from its hooks (applyState.terminalBusy).
   */
  const agentBusy = $derived(
    chatBusy() || applyState.terminalBusy,
  );

  /**
   * Record an Apply/Discard as a message in the conversation, so the assistant
   * sees on its next turn what the user did with its pending edits (applied ->
   * now live, or discarded -> reverted). Rendered as a centered notice
   * (metadata.appEvent), and sent to the model as an ordinary turn (the
   * Anthropic provider merges it with the following user message). Persisted
   * right away so it survives a reload even if the user does not chat further.
   * Ids must be unique across SESSIONS, not just this one: a past conversation
   * continued from history carries its own app-event notes, and a repeated id
   * makes Svelte's keyed message list throw (each_key_duplicate) and wedge the
   * whole panel. Hence a random UUID, not a per-session counter.
   */
  const appEventId = (kind: string) => `appevent-${crypto.randomUUID()}-${kind}`;

  function logAppEvent(
    kind: 'applied' | 'discarded',
    count: number,
    restarted?: 'identity' | 'code',
  ) {
    const n = count || 0;
    const restartNote =
      restarted === 'identity'
        ? ' The app was restarted automatically so its new name / icon show at once - nothing is left for the user to restart.'
        : restarted === 'code'
          ? ' The app was restarted automatically to load the new main-process code.'
          : '';
    const text =
      kind === 'applied'
        ? `[System] The user reviewed and APPLIED your ${n} pending change${n === 1 ? '' : 's'}. They are now live in the running app.${restartNote}`
        : `[System] The user DISCARDED your ${n} pending change${n === 1 ? '' : 's'}. Those edits were reverted - the app is unchanged from before you made them.`;
    const msg = {
      id: appEventId(kind),
      role: 'user' as const,
      metadata: { appEvent: kind, count: n, ...(restarted ? { restarted } : {}) },
      parts: [{ type: 'text' as const, text }],
    };
    chat.messages = [...chat.messages, msg as (typeof chat.messages)[number]];
    void saveCurrentConversation();
  }

  /**
   * Log a restore-from-history into the conversation, so the assistant knows
   * the running code moved back to an earlier version (a non-destructive
   * restore = a new version on top). Same centered-notice rendering as
   * apply/discard.
   */
  function logRestoreEvent(title: string) {
    const text =
      `[System] The user RESTORED an earlier version of the app ("${title}"). The running app is ` +
      `now that version (a new entry on top of the history - nothing was lost). Treat this as the ` +
      `current state of the code from here on.`;
    const msg = {
      id: appEventId('restored'),
      role: 'user' as const,
      metadata: { appEvent: 'restored' as const, title },
      parts: [{ type: 'text' as const, text }],
    };
    chat.messages = [...chat.messages, msg as (typeof chat.messages)[number]];
    void saveCurrentConversation();
  }

  /**
   * The user clicked Stop. "Stop means stop now": chat.stop() aborts the model
   * request AND - via the core's abort signal - kills any tool child that was
   * running. We then drop a neutral marker into the conversation so the
   * transcript shows this turn was interrupted (not finished) and the assistant
   * sees, next turn, that the user stopped it. Only the composer Stop button
   * calls this; the defensive chat.stop() on new-chat / switch-conversation
   * leaves no marker.
   */
  function stopAgent() {
    const wasBusy = chatBusy();
    userStopped = true; // suppress the post-turn type-check for a turn the user interrupted
    clearCheckPill();
    chat.stop();
    if (!wasBusy) return;
    const msg = {
      id: appEventId('stopped'),
      role: 'user' as const,
      metadata: { appEvent: 'stopped' as const },
      parts: [
        { type: 'text' as const, text: '[System] The user stopped your response before it finished.' },
      ],
    };
    chat.messages = [...chat.messages, msg as (typeof chat.messages)[number]];
    void saveCurrentConversation();
  }

  function openReview() {
    reviewOpen = true;
    applyError = null;
  }
  /**
   * A failed Apply, surfaced to the user: without it a build failure is
   * silent - the Review button just reappears and nothing says why. `message`
   * is the short, plain cause; `detail` (may be empty) is the build error log,
   * handed to the assistant by askAssistantToFixApply. Null when the last Apply
   * succeeded.
   */
  let applyError = $state<{
    message: string;
    detail: string;
    nativeBuild?: NativeBuildFailure;
  } | null>(null);

  function surfaceApplyFailure(result: {
    message: string;
    detail?: string;
    nativeBuild?: NativeBuildFailure;
  }) {
    applyError = { message: result.message, detail: result.detail ?? '', nativeBuild: result.nativeBuild };
  }

  /**
   * The one-click self-heal for a non-techy user: hand the build error back to
   * the assistant so it repairs the code, instead of expecting the user to read
   * a build log. Closes the overlays and auto-sends the message (the assistant
   * is already open).
   */
  function askAssistantToFixApply() {
    const err = applyError;
    if (!err) return;
    const detail = err.detail || err.message;
    const req = applyFixRequest(context, detail);
    applyError = null;
    reviewOpen = false;
    panel.showSettings = false;
    sendAssistantMessage(req.text, req.title);
  }

  /**
   * Send a message to the assistant programmatically (the type-check fix, the
   * apply fix, "Clean up the code", the failing tests, "Undo just this" in
   * terminal mode): like a message sent from the composer (sendComposed) but
   * for a caller-supplied text - it does NOT touch the composer draft or the
   * up-arrow recall history. Mints the conversation id if this is the first
   * message, like sendComposed does.
   */
  function sendAssistantMessage(text: string, terminalTitle?: string) {
    // The terminal agent (Claude Code / Codex) replaces the chat: hand the
    // request to it instead. It is PASTED into its prompt, never submitted -
    // the user reads it and presses Enter (the core never drives the agent's
    // session on the user's behalf) - or held under the terminal while the
    // agent cannot take it yet (TerminalPanel paste). The overlays close so the
    // terminal shows. `terminalTitle` names the change it leads to in the
    // history (instead of the pasted text).
    if (ai.terminalMode) {
      panel.showSettings = false;
      reviewOpen = false;
      if (terminalTitle) void window.shell.terminal.handoff(text, terminalTitle);
      terminalPanel?.paste(text);
      return;
    }
    if (chatBusy()) return;
    if (!currentConversationId) {
      currentConversationId = crypto.randomUUID();
      if (!currentTitle)
        currentTitle = titleFrom(text) || context.t('New conversation', 'Nouvelle conversation', 'Neue Unterhaltung', 'Nueva conversación', '新しい会話');
    }
    // A new turn begins (a type-check fix, a cleanup, an apply-fix): retire any
    // pending pill and stop suppressing the check. The auto-fix budget is
    // deliberately NOT reset here - an Automatic fix chain routes through this,
    // and refilling would defeat the loop cap (sendComposed refills it).
    clearCheckPill();
    clearGitOffer();
    userStopped = false;
    chatList?.stickToBottom();
    void chat.sendMessage({ text, files: [] });
  }

  /**
   * "Clean up the code": the on-demand comprehensive tidy pass. The CORE runs
   * the app's own type-check + lint UNCAGED (window.shell.checkApp - the agent
   * cannot run `npm run` itself, there is no shell in its sandbox) and we hand
   * the captured errors to the assistant to FIX, plus a conservative dead-code
   * prune, through the NORMAL chat pipeline - so the existing tools + the
   * manual approval gate cover it like any other change. Closes Settings so the
   * user watches it work in the conversation. Inert mid-turn.
   */
  async function cleanupApp() {
    if (chatBusy()) return;
    panel.showSettings = false;
    cleanupBusy = true;
    // Run the type-check + lint in the core first, so the assistant gets the
    // real errors to fix (not an instruction to run tools it cannot).
    // Best-effort: on any failure we still send the tidy pass without a check
    // block.
    let check: RunResult | null = null;
    try {
      check = await window.shell.checkApp();
    } catch {
      /* ignore - fall back to a plain tidy pass */
    }
    // Keep cleanupBusy true (the thinking pill stays up) until the message is
    // actually sent, so the pill hands straight off to chat.status with no
    // flicker. Only drop it on the early-out below.
    if (chatBusy()) {
      cleanupBusy = false;
      return;
    }
    const req = cleanupRequest(context, check);
    sendAssistantMessage(req.text, req.title);
    // sendAssistantMessage set chat.status to 'submitted' in this same tick, so
    // the thinking pill carries over from cleanupBusy -> chat.status with no
    // visible gap.
    cleanupBusy = false;
  }

  /**
   * "Run tests": the peer of "Clean up the code" for tests. The CORE runs the
   * app's own UNIT tests (window.shell.testApp -> `npm test`, uncaged - the
   * agent cannot run them, no shell in its sandbox). If they PASS (or the app
   * has no test script) we just show a brief notice and stay in Settings. If
   * they FAIL we close Settings and hand the failing output to the assistant to
   * fix through the normal chat pipeline - so the fix lands as ordinary pending
   * changes under the manual approval gate, exactly like Cleanup. Inert
   * mid-turn. E2E/Playwright tests are NOT run here (they need a real
   * browser) - those are a terminal concern.
   */
  async function runAppTests() {
    if (chatBusy()) return;
    runTestsBusy = true;
    closeToast();
    let res: { ran: boolean; ok: boolean; output: string; reason?: string };
    try {
      res = await window.shell.testApp();
    } catch {
      runTestsBusy = false;
      toastError(context.t('Could not run the tests.', "Impossible de lancer les tests.", 'Die Tests konnten nicht ausgeführt werden.', 'No se pudieron ejecutar las pruebas.', 'テストを実行できませんでした。'));
      return;
    }

    // Nothing ran - say WHY. 'no-script' = the app genuinely has no unit tests;
    // a missing runtime/deps is an environment problem, not "no tests", so
    // report it as a failure to run rather than "no tests yet".
    if (!res.ran) {
      runTestsBusy = false;
      if (res.reason === 'no-script') {
        showToast(
          'info',
          context.t(
            'This app has no unit tests to run yet (no "test" script in package.json).',
            'Cette application n’a pas encore de tests unitaires à lancer (pas de script « test » dans package.json).',
            'Diese App hat noch keine Unit-Tests zum Ausführen (kein „test“-Skript in package.json).',
            'Esta app aún no tiene pruebas unitarias que ejecutar (no hay ningún script “test” en package.json).',
            'このアプリにはまだ実行するユニットテストがありません（package.jsonに「test」スクリプトがありません）。',
          ),
        );
      } else {
        toastError(
          context.t(
            'Could not run the tests - ask the assistant why.',
            'Impossible de lancer les tests - demandez à l’assistant pourquoi.',
            'Die Tests konnten nicht ausgeführt werden - frag den Assistenten nach dem Grund.',
            'No se pudieron ejecutar las pruebas - pregunta al asistente por qué.',
            'テストを実行できませんでした。理由をアシスタントに尋ねてください。',
          ),
        );
      }
      return;
    }

    // Passed: a quiet confirmation, no assistant turn.
    if (res.ok) {
      runTestsBusy = false;
      toastOk(context.t('All unit tests passed.', 'Tous les tests unitaires passent.', 'Alle Unit-Tests bestanden.', 'Se superaron todas las pruebas unitarias.', 'すべてのユニットテストに合格しました。'));
      return;
    }

    // Failed: hand the output to the assistant to fix (watch it work in the
    // conversation). If a turn somehow started meanwhile, bail rather than
    // interleave.
    if (chatBusy()) {
      runTestsBusy = false;
      return;
    }
    panel.showSettings = false;
    const req = failingTestsRequest(context, res.output);
    sendAssistantMessage(req.text, req.title);
    runTestsBusy = false;
  }

  /**
   * Apply from the review panel = the same rebuild + restart, of exactly the
   * commit it showed (`head`), raising the app's version at the `level` the
   * user picked. On success, log it to the conversation + close
   * (the apply-state push clears the pending state). On failure, keep Review
   * open (nothing is lost) and surface the cause + the "Ask the assistant to
   * fix it" action.
   */
  async function applyFromReview(
    head: string | null,
    count: number,
    level: VersionLevel,
  ): Promise<'applied' | 'stale' | 'failed'> {
    applyError = null;
    const result = await window.shell.restartApp(head ?? undefined, level);
    if (result.ok) {
      logAppEvent('applied', count, result.restarted);
      reviewOpen = false;
      // the changes are now in the dist tree the check reads - offer/run the
      // type-check
      afterApply();
      return 'applied';
    }
    if (result.stale) return 'stale'; // nothing applied: an edit landed after the list was loaded
    surfaceApplyFailure(result);
    return 'failed';
  }

  async function discardFromReview(count: number) {
    await window.shell.discardChanges();
    logAppEvent('discarded', count);
    reviewOpen = false;
    gitResume = null; // the Git dialog's import was discarded: nothing to come back to
  }

  /**
   * The toolbar's pending button: while changes are pending it opens the review
   * panel (inspect before applying); with nothing pending it is the plain
   * Restart-app action.
   * While the assistant is mid-turn the pending edits are incomplete, so Review
   * is inert.
   */
  function onPendingButton() {
    if (applyState.pending) {
      if (agentBusy || applyState.applying) return; // edits in-flight, or an apply is refreshing
      openReview();
    } else void window.shell.fullRestartApp();
  }

  /**
   * --- Change history: Settings > Changes history is HistorySettings.svelte;
   *     App keeps the "what changed" overlay and the chat side (Undo just this,
   *     the restore's log line). --- The version whose "what changed" overlay
   *     is open (VersionDiff.svelte).
   */
  let vDiffEntry = $state<HistoryVersion | null>(null);

  /**
   * "Undo just this change" - the recommended, non-destructive alternative to
   * restoring: instead of rolling the whole app back, hand the assistant a task
   * to reverse ONLY this one change and keep everything since. Prefill the
   * composer + close settings so the user can send/adjust it. In terminal mode
   * (no composer) it is pasted into the agent's prompt instead, like any
   * hand-off.
   */
  function undoJustThis(entry: HistoryVersion) {
    const req = undoJustThisRequest(context, entry);
    if (ai.terminalMode) {
      sendAssistantMessage(req.text, req.title);
      return;
    }
    input = req.text;
    panel.showSettings = false;
    focusComposer();
  }

  /**
   * The Git dialog (GitDialog.svelte): where it was opened (null = closed);
   * each open is a fresh one (keyed on gitOpenSeq).
   */
  let gitOrigin = $state<GitOrigin | null>(null);
  let gitOpenSeq = $state(0);
  let gitDialog = $state<ReturnType<typeof GitDialog>>();
  /**
   * "Review changes" closes the dialog (the review panel is under it); it opens
   * again after that apply.
   */
  let gitResume: GitOrigin | null = null;

  function openGitDialog(origin: GitOrigin = 'settings') {
    gitOrigin = origin;
    gitOpenSeq++;
  }

  /**
   * Closed: the last result goes back where the dialog was opened, and the chat
   * link / toolbar button re-checks what is left.
   */
  function gitDialogClosed(notice: string) {
    const origin = gitOrigin;
    gitOrigin = null;
    if (notice) {
      if (origin === 'chat' && gitOffer) gitOffer = { ...gitOffer, state: 'done', text: notice };
      else if (origin === 'bar') gitBarNote = notice;
      else if (origin === 'settings') toastOk(notice);
    }
    if (origin === 'settings') void loadLinkedFolder();
    void refreshGitOffer();
  }

  /**
   * "Review changes" (the dialog's import step): the review panel sits under
   * the dialog, so close it; it opens again after that apply (afterApply),
   * showing the next step.
   */
  function reviewFromGitDialog() {
    const origin = gitOrigin;
    guardLeave(() => {
      gitResume = origin;
      gitOrigin = null;
      panel.showSettings = false;
      openReview();
    });
  }

  /**
   * The terminal-mode counterpart of the chat link: the Claude Code / Codex
   * terminal replaces the chat, so a "Git" button sits in the toolbar above it
   * instead. Same toggle as the chat link (the config's offerCommit).
   */
  let gitBarOffer = $state<{ commit: boolean; import: boolean } | null>(null);
  /**
   * the result of a commit started from it, for a few seconds
   */
  let gitBarNote = $state('');
  $effect(() => {
    if (!gitBarNote) return;
    const timer = setTimeout(() => (gitBarNote = ''), 6000);
    return () => clearTimeout(timer);
  });

  /**
   * Show / hide the chat link or the toolbar button (whichever the mode has):
   * does the linked Git folder hold something to commit, or changes this app
   * doesn't have yet (to import)? Probed after every export to the folder (a
   * manual Apply or an automatic one) and after a commit, each time the
   * assistant comes back into view (a close -> reopen, a restore, a focus), and
   * every 30s while it is on screen (cheap read-only git runs - catches the
   * user's own edits made in the folder outside the Core, committed or not).
   */
  let gitProbe = 0;
  /**
   * one probe at a time: asks during one run a single fresh probe after it
   */
  let gitProbing = false;
  let gitProbeAgain = false;

  async function refreshGitOffer() {
    if (gitProbing) {
      gitProbeAgain = true;
      return;
    }
    gitProbing = true;
    try {
      do {
        gitProbeAgain = false;
        const n = ++gitProbe;
        const convId = currentConversationId;
        let has = { commit: false, import: false };
        try {
          has = await window.shell.getLinkedGitOffer(); // waits for an export in flight
        } catch {
          // no offer is better than a broken one
        }
        if (n !== gitProbe) continue; // only the latest probe wins
        const any = has.commit || has.import;
        if (ai.terminalMode) {
          gitBarOffer = any ? has : null;
          continue;
        }
        gitBarOffer = null;
        // The conversation may have moved on (or a new turn started) during the
        // probe; a turn's own result is offered when it ends.
        if (currentConversationId !== convId || chatBusy()) continue;
        if (any) {
          const g = gitOffer;
          if (
            g?.state !== 'offer' ||
            g.convId !== convId ||
            g.commit !== has.commit ||
            g.import !== has.import
          )
            gitOffer = { convId, state: 'offer', text: '', ...has };
        } else if (gitOffer?.state === 'offer') {
          clearGitOffer(); // committed / imported meanwhile (e.g. with the user's own Git tool)
        }
      } while (gitProbeAgain);
    } finally {
      gitProbing = false;
    }
  }
  // Re-probe when the mode changes (and at startup): the other mode's offer is
  // stale.
  $effect(() => {
    void ai.terminalMode;
    untrack(() => {
      gitProbe++; // a probe still running can't bring the old mode's offer back
      gitBarOffer = null;
      if (ai.terminalMode) clearGitOffer();
      void refreshGitOffer();
    });
  });
  /**
   * Is the assistant window on screen? (it starts shown; closing it only hides
   * it)
   */
  let assistantVisible = $state(true);
  $effect(() => {
    if (!assistantVisible) return;
    const timer = setInterval(() => void refreshGitOffer(), 30_000);
    return () => clearInterval(timer);
  });

  /**
   * (Re)load a section's live data so it reflects anything that changed while
   * Settings was closed - the agent may have edited AGENTS.md, applied changes,
   * or added new versions since.
   * Called both when switching sections AND when Settings is (re)opened on the
   * current section.
   */
  function refreshSection(id: SettingsSection) {
    panel.reload++; // a section component (Assistant...) reloads its own data on it
    // The Malleability pane hosts the runtime toggle + the Applying-changes
    // subsection. (Malleability loads its own modes; App's apply state is
    // re-read for it.)
    if (id === 'malleability') void window.shell.getApplyState().then((s) => (applyState = s));
  }

  /**
   * Switch settings section, then refresh its data - through the leave guard
   * when it is another section (re-selecting the current one refreshes it only
   * when it holds no unsaved change). `before` runs first on the way (e.g. open
   * Settings).
   */
  function selectSection(id: SettingsSection, before?: () => void) {
    if (panel.showSettings && id === panel.section) {
      before?.();
      if (sectionPending(id).length === 0) refreshSection(id);
      return;
    }
    guardLeave(() => {
      before?.();
      panel.section = id;
      refreshSection(id);
    });
  }

  /**
   * The titlebar Settings icon: toggle the panel, and on OPEN refresh whatever
   * section it lands on (History especially - reopening Settings must show the
   * up-to-date versions, not a stale list from the last time it was viewed).
   */
  function toggleSettings() {
    // Locked open while a paid item's trial is expired - the only way out is to
    // register or quit.
    if (panel.showSettings && license.locked) return;
    if (panel.showSettings) {
      closeSettings();
      return;
    }
    panel.showSettings = true;
    refreshSection(panel.section);
  }

  /**
   * The assistant panel's OWN theme (panel.theme), independent of the app's
   * theme. Shell-owned but applied LOCALLY here (a data-theme attribute on
   * <html>), never via nativeTheme - so theming the assistant never re-themes
   * the app. Seeded in onMount. 'system' resolves against the OS preference via
   * matchMedia.
   */
  let systemDark = $state(false);

  /**
   * The concrete light/dark the panel renders, from the chosen theme (or the OS
   * when 'system'). On document.documentElement: assistant.css turns it into
   * color-scheme, which every colour of the panel follows (light-dark() in
   * shared.css's palette and in the components).
   */
  const effectiveDark = $derived(panel.theme === 'dark' || (panel.theme === 'system' && systemDark));
  $effect(() => {
    document.documentElement.setAttribute('data-theme', effectiveDark ? 'dark' : 'light');
  });

  // The Settings toast (panel.svelte.ts) closes on a section change and when
  // Settings closes.
  $effect(() => {
    void panel.section;
    void panel.showSettings;
    untrack(() => closeToast());
  });

  /**
   * Put the caret in the composer, unless a settings/history overlay covers it.
   * Deferred a frame so it runs after the show that triggered it has settled.
   * In terminal mode the composer is hidden (display: none - focusing it does
   * nothing, so the keys typed before a click went nowhere): the terminal takes
   * the focus instead.
   */
  function focusComposer() {
    if (panel.showSettings || historyOpen) return;
    requestAnimationFrame(() => (ai.terminalMode ? terminalPanel?.focus() : composer?.focus()));
  }

  onMount(() => {
    // Every listener below is removed on unmount.
    const offs: (() => void)[] = [];
    void refreshConfig();
    void window.shell.terminal.available().then((ok) => {
      ai.terminalAvailable = ok;
      ai.terminalChecked = true;
      if (ok) {
        for (const agent of TERMINAL_AGENTS) void refreshAgentStatus(agent);
      }
    });
    for (const agent of TERMINAL_AGENTS) {
      offs.push(agentBridge(agent).onChanged(() => void refreshAgentStatus(agent)));
    }
    // Seed the installed-apps list so the Global section appears for an
    // installed app (hidden in dev).
    void loadApps();
    // Seed licensing: the titlebar's trial pill + licensee name and the trial
    // lock read it.
    void loadLicensing();
    // A serial check's verdict changed in the background (a license revoked, or
    // a revocation undone).
    offs.push(window.shell.onLicensing((info) => {
      license.info = info;
    }));
    // Focus is driven by the main process on every show (the view is warmed at
    // launch, so onMount runs long before the first real open - focusing here
    // would land on a hidden view).
    offs.push(window.shell.onFocusComposer(() => {
      focusComposer();
      // Re-read the config on every open: another app's assistant (its own
      // core, the same core.db) may have changed it since this view was
      // warmed - e.g. connected an AI, which must end the "Connect an AI"
      // screen here too. Not while Settings is open: its drafts compare against
      // the config they started from.
      if (!panel.showSettings) void refreshConfig();
      // Re-validate the AI setup on every open: it may have changed outside
      // this panel since the last check, without any config change seen here.
      void refreshAiReady();
    }));
    void window.shell.getAssistantLang().then((l) => context.setLang(l));
    void window.shell.getAssistantTheme().then((t) => (panel.theme = t));
    void window.shell.getAssistantZoomControl().then((v) => (panel.zoomControlVisible = v));
    void window.shell.getAssistantDevToolsButton().then((v) => (panel.devToolsButtonVisible = v));
    void window.shell.getAssistantZoom().then((z) => (panel.zoom = z));
    offs.push(window.shell.onAssistantVisible((visible) => {
      assistantVisible = visible;
      // Back into view (or focused again, e.g. alt-tab back from the user's
      // editor): the linked Git folder may have changed meanwhile.
      if (visible) {
        void refreshGitOffer(); // (Settings > Version control re-reads its folder itself)
      }
    }));
    // Apply gate: seed the mode/pending state + subscribe to live changes (an
    // edit landing in manual mode sets pending; an apply clears it) so the
    // toolbar's pending button stays current.
    void window.shell.getApplyState().then((s) => (applyState = s));
    offs.push(window.shell.onApplyState((s) => {
      applyState = s; // a block body: returning the $state proxy would make contextBridge throw
    }));
    // The linked folder's export outcome (after each Apply) updates the Version
    // control pane live.
    offs.push(window.shell.onLinkedFolderState((s) => {
      vcs.linked = s;
      // An export just ended (an approved change reached the folder): the chat
      // link / toolbar button re-checks.
      if (s.status !== 'exporting') void refreshGitOffer();
    }));
    // Type-check cadence: seed it on mount (not just when Settings opens) - the
    // post-turn trigger needs the current mode even if the user never visits
    // the Malleability pane.
    void loadTypeCheckMode();
    // The app titlebar's "Changes to review" pill asks the panel to open the
    // Review-changes view.
    offs.push(window.shell.onOpenReview(() => openReview()));
    // The app titlebar's trial pill asks the panel to open Settings > License.
    offs.push(window.shell.onOpenLicense(() => openLicenseSettings()));
    // A link in the app (e.g. its help) asks the panel to open Settings, maybe
    // on a given section.
    offs.push(window.shell.onOpenSettings((section) => openSettingsFromApp(section)));
    // The app asks to pre-fill the message box (a suggested request the user
    // clicked in the app).
    offs.push(window.shell.onDraft((text) => applyAppDraft(text)));
    // The app asks for the chat itself (e.g. its "Screenshot" button pointing
    // at the chat's camera button).
    offs.push(window.shell.onShowChat(() => showAppChat()));
    // An app import's receiver exited: refresh Settings > Global > Apps.
    offs.push(window.shell.onAppsImportDone((r) => void importFinished(context, r.code)));
    // Net-confinement: seed the titlebar warning pill (the agent's network
    // can't be fully confined) + subscribe to live changes (e.g. right after
    // the user approves it).
    void window.shell.getContainment().then((c) => (net.info = c.net));
    // The outside-text guard: what is held back right now (the titlebar mark).
    void window.shell.getOutsideGuard().then((g) => (outsideGuard.state = g));
    offs.push(window.shell.onOutsideGuard((g) => {
      outsideGuard.state = g;
    }));
    offs.push(window.shell.onNetConfinement((s) => {
      net.info = s;
    }));

    // Track the OS colour-scheme so a 'system' assistant theme follows it live.
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    systemDark = mq.matches;
    const onScheme = (e: MediaQueryListEvent) => (systemDark = e.matches);
    mq.addEventListener('change', onScheme);

    // Ctrl/Cmd + wheel zooms the whole assistant window.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      void setZoom(panel.zoom + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('wheel', onWheel);
      mq.removeEventListener('change', onScheme);
      for (const off of offs) off();
    };
  });

  async function refreshConfig() {
    panel.config = await window.assistant.getConfig();
    // Seed the composer split from the persisted value (default is a bit taller
    // than one line).
    composeH = panel.config.composeH;
  }

  /**
   * The composer sent a message (Composer.svelte has already cleared itself +
   * remembered it for recall).
   */
  function sendComposed(text: string, files: Attachment[]) {
    // First message of a fresh chat: mint the conversation id (before send, so
    // the transport stages this run's attachments into the right folder) and
    // seed the title.
    if (!currentConversationId) {
      currentConversationId = crypto.randomUUID();
      if (!currentTitle) currentTitle = titleFrom(text) || context.t('New conversation', 'Nouvelle conversation', 'Neue Unterhaltung', 'Nueva conversación', '新しい会話');
    }
    // A fresh, human-initiated turn: drop any pending type-check pill, stop
    // suppressing the check (this isn't a Stop), and refill the auto-fix budget
    // (a new line of work, not a fix loop).
    clearCheckPill();
    clearGitOffer();
    userStopped = false;
    autoFixBudget = AUTO_FIX_MAX;
    // Sending a message always jumps the log to the bottom, wherever the user
    // had scrolled: re-arm stick-to-bottom so the auto-scroll effect pins the
    // view as this message (and the reply) render.
    chatList?.stickToBottom();
    void chat.sendMessage({
      text,
      files: files.map((a) => ({
        type: 'file' as const,
        mediaType: a.mediaType,
        filename: a.name,
        url: a.url,
      })),
    });
  }

  /**
   * Pre-fill the composer with a draft the APP sent (e.g. a suggested request
   * clicked in the app). It is never sent on its own: the user reviews it and
   * presses Send. Text the user typed is kept (the draft goes after it); a
   * previous app draft left untouched is replaced, so clicking several
   * suggestions in a row doesn't pile them up. Closes the conversation-history
   * view and Settings so the draft is visible - Settings through the leave
   * guard, so a pending change there first gets its apply / discard /
   * keep-editing prompt (Keep editing leaves the draft waiting in the
   * composer). In the Claude Code / Codex terminal (no composer) the draft is
   * pasted into the agent's prompt instead - also never sent, and a pasted text
   * cannot be taken back, so each click adds to what is there. There too
   * Settings closes through the leave guard first (the request is held
   * meanwhile, and stays held on Keep editing); an agent not running yet (not
   * installed, stopped) or still on a first-run screen (trust, sign-in) holds
   * it under the terminal (TerminalPanel `ready`).
   */
  function applyAppDraft(text: string) {
    if (ai.terminalMode) {
      historyOpen = false;
      if (panel.showSettings) {
        terminalPanel?.hold(text);
        guardLeave(() => {
          panel.showSettings = false;
          terminalPanel?.pasteHeldIfReady();
        });
        return;
      }
      terminalPanel?.paste(text);
      return;
    }
    historyOpen = false;
    composer?.putAppDraft(text);
    if (panel.showSettings) {
      guardLeave(() => {
        panel.showSettings = false;
        composer?.focusEnd();
      });
      return;
    }
    composer?.focusEnd();
  }

  /**
   * Show the chat - the app asked for it (a summon with `"chat":true`, e.g. its
   * "Screenshot" button pointing at the chat's camera button). Closes the
   * conversation-history view and Settings, Settings through the leave guard
   * like applyAppDraft (Keep editing stays in Settings).
   */
  function showAppChat() {
    historyOpen = false;
    if (panel.showSettings) {
      guardLeave(() => {
        panel.showSettings = false;
        if (!ai.terminalMode) composer?.focusEnd();
      });
      return;
    }
    if (!ai.terminalMode) composer?.focusEnd();
  }

  /**
   * --- Pro-only AI choices (core src/ai-pro.ts): still listed, marked with a
   *     "Pro" pill; picking one without Tweakable Pro opens this dialog (naming
   *     the free options) instead of switching. The core is the authoritative
   *     check (it refuses the chat + the Claude Code terminal). --- `kind` =
   *     which Pro feature: 'ai' (an AI choice, named by `choice`) or 'extended'
   *     (the Containment level).
   */
  let proDialog = $state<
    { kind: 'ai'; choice: string; trialEnded?: boolean } | { kind: 'extended' } | null
  >(null);

  /**
   * Start a fresh conversation: save the current one first (so it lands in
   * history), then clear everything and drop the active conversation id.
   */
  function newConversation() {
    if (chatBusy()) chat.stop();
    void saveCurrentConversation();
    chat.messages = [];
    // Drop any sticky failure banner (e.g. a provider "insufficient balance"
    // error) - starting a fresh chat is a deliberate reset, so the old error
    // must not linger over the empty conversation.
    chat.clearError();
    chatList?.collapseTools();
    input = '';
    composer?.clearAttachments();
    currentConversationId = null;
    currentTitle = '';
    window.shell.outsideGuardConversationChanged();
    clearCheckPill();
    clearGitOffer();
    void refreshGitOffer(); // back right away when the folder has something to commit
    autoFixBudget = AUTO_FIX_MAX;
    userStopped = false;
  }

  /**
   * ---- Chat history ---------------------------------------------------------
   */
  let historyOpen = $state(false);
  // The terminal agents + what the AI choice makes of the panel
  // (terminalMode...): ai.svelte.ts.

  /**
   * The "Connect an AI" screen (ConnectAi.svelte): shown by itself while the
   * user never chose an AI (a fresh install, nothing typed yet - instead of the
   * bare setup banner), and on request from that banner or Settings > AI
   * ("Guided setup"). "Not now" hides it for this session; the banner stays.
   */
  let connectRequested = $state(false);
  let connectDismissed = $state(false);
  const connectShown = $derived(
    !!panel.config &&
      !crashState &&
      (connectRequested ||
        (aiReady === false &&
          !ai.terminalMode &&
          !panel.config.aiChosen &&
          !connectDismissed &&
          chat.messages.length === 0)),
  );
  /**
   * The free path on this computer (ai.svelte.ts freeStartKind). null = not
   * known yet.
   */
  const connectFreeKind = $derived(freeStartKind());
  const connectClaudeCode = $derived(ai.terminalAvailable && !!ai.statuses['claude-code']?.supported);
  const connectGrok = $derived(ai.terminalAvailable && !!ai.statuses['grok-build']?.supported);
  const connectAntigravity = $derived(ai.terminalAvailable && !!ai.statuses.antigravity?.supported);
  const connectVibe = $derived(ai.terminalAvailable && !!ai.statuses.vibe?.supported);

  /**
   * Choosing an AI anywhere (Settings > AI too, not only on that screen) ends a
   * guided setup that was asked for: closing Settings then shows the chosen AI
   * (e.g. the Claude Code terminal), not the screen again.
   */
  let lastAiChoice: string | null = null;
  $effect(() => {
    if (!panel.config) return;
    const choice = `${panel.config.provider}|${panel.config.billing}`;
    if (lastAiChoice !== null && choice !== lastAiChoice) connectRequested = false;
    lastAiChoice = choice;
  });

  function openGuidedSetup() {
    guardLeave(() => {
      panel.showSettings = false;
      connectDismissed = false;
      connectRequested = true;
    });
  }

  /**
   * A terminal path was picked: OpenAI's Codex (a ChatGPT account), xAI's Grok
   * Build (an X Subscription plan), Google's Antigravity (a Google account),
   * Mistral Vibe (a Mistral account) or Claude Code (a Claude plan, Pro). The
   * panel then shows that terminal, which runs its own sign-in.
   */
  async function connectPickTerminal(agent: TerminalAgent) {
    if (agent === 'claude-code' && !(await claudeAdminFirst(() => connectPickTerminal(agent)))) {
      return;
    }
    // Grok Build, Antigravity and Mistral Vibe start on their own default
    // model (Settings > AI setBilling says why).
    await saveConfig(
      context,
      {
        provider: TERMINAL_AGENT_FACTS[agent].provider,
        billing: agent,
        ...terminalChoiceDefaults(agent, panel.config?.effort),
      },
      false,
    );
    connectRequested = false;
    void refreshAiReady();
  }

  /**
   * A key path connected (the core tested and saved the key).
   */
  async function connectDone() {
    await refreshConfig();
    connectRequested = false;
    void refreshAiReady();
  }

  function connectOpenSettings(section: 'ai' | 'license') {
    connectRequested = false;
    selectSection(section, () => (panel.showSettings = true));
  }
  /**
   * Picking the Claude Code terminal (Settings > AI, Connect an AI) while the
   * permission is missing opens this dialog instead of switching: allowed (the
   * UAC prompt accepted), `then` re-runs the pick; cancelled, nothing changes.
   * Resolves true when nothing is needed (any other OS, unconfined).
   */
  let claudeAdminDialog = $state<{
    folders: string[];
    then: () => Promise<void>;
    busy: boolean;
    error: string;
  } | null>(null);

  async function claudeAdminFirst(then: () => Promise<void>): Promise<boolean> {
    if (!ai.terminalAvailable) return true;
    const st = await window.shell.claudeCode.adminStatus();
    if (!st.needed) return true;
    claudeAdminDialog = { folders: st.folders, then, busy: false, error: '' };
    return false;
  }

  async function claudeAdminDialogAllow(): Promise<void> {
    const dlg = claudeAdminDialog;
    if (!dlg || dlg.busy) return;
    dlg.busy = true;
    dlg.error = '';
    try {
      const res = await window.shell.claudeCode.adminGrant();
      if (!res.ok) {
        dlg.error = claudeAdminFailure(context, res);
        return;
      }
      claudeAdminDialog = null;
      await dlg.then();
    } finally {
      dlg.busy = false;
    }
  }
  /**
   * The mounted panel, so requests meant for the assistant (fix the build,
   * clean up, fix the tests) can be pasted into the terminal agent's prompt
   * (sendAssistantMessage).
   */
  let terminalPanel = $state<{
    paste: (text: string) => void;
    hold: (text: string) => void;
    pasteHeld: () => void;
    pasteHeldIfReady: () => void;
    newSession: () => void;
    resumePicker: () => void;
    focus: () => void;
    attachScreenshot: () => Promise<void>;
  } | null>(null);
  /**
   * The camera button (the composer's, or the toolbar's in terminal mode):
   * ScreenshotDialog takes a screenshot of the app and shows it; nothing goes
   * to the Assistant until the user accepts it.
   */
  let shotOpen = $state(false);
  /**
   * Who receives it: the terminal agent's company, or the chat's provider (null
   * = a local model).
   */
  const shotRecipient = $derived(
    ai.terminalMode
      ? agentCompany(ai.terminalAgent)
      : isLocalNoKey(panel.config?.provider)
        ? null
        : providerLabel(context, panel.config?.provider),
  );

  function attachShot(shot: { name: string; url: string }): void {
    shotOpen = false;
    if (ai.terminalMode) void terminalPanel?.attachScreenshot();
    else composer?.addAttachment({ name: shot.name, mediaType: 'image/png', url: shot.url });
  }

  /**
   * New chat / History in terminal mode: a fresh session / the agent's own
   * session picker.
   * Inert while the agent is mid-turn (a restart would kill it in the middle of
   * its edits).
   */
  function onNewChat(): void {
    if (ai.terminalMode) {
      if (!applyState.terminalBusy) terminalPanel?.newSession();
    } else newConversation();
  }

  function onHistory(): void {
    if (ai.terminalMode) {
      if (!applyState.terminalBusy) terminalPanel?.resumePicker();
    } else historyOpen = true;
  }
  /**
   * Back to the chat (another option picked): give the composer the focus.
   */
  let wasTerminalMode = false;
  $effect(() => {
    if (wasTerminalMode && !ai.terminalMode) void tick().then(() => focusComposer());
    wasTerminalMode = ai.terminalMode;
  });

  /**
   * Persist the active conversation (create-or-update). No-op with no id / no
   * messages.
   */
  async function saveCurrentConversation() {
    const id = currentConversationId;
    if (!id || chat.messages.length === 0) return;
    const title = currentTitle || context.t('New conversation', 'Nouvelle conversation', 'Neue Unterhaltung', 'Nueva conversación', '新しい会話');
    await window.assistant.saveConversation({
      id,
      title,
      messages: stripAttachments(JSON.parse(JSON.stringify(chat.messages))),
    });
  }

  /**
   * Auto-save when a reply settles (status back to 'ready' with messages
   * present).
   */
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const status = chat.status;
    const count = chat.messages.length;
    const id = currentConversationId;
    if (!id || count === 0 || status !== 'ready') return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void saveCurrentConversation(), 500);
  });

  /**
   * Open a past conversation: save the current one, load the selected messages
   * (attachments rehydrated from kept files by the core), and make it the
   * active conversation. False = it vanished (deleted elsewhere): the history
   * refreshes its list.
   */
  async function continueConversation(id: string): Promise<boolean> {
    if (chatBusy()) chat.stop();
    await saveCurrentConversation();
    const conv = await window.assistant.getConversation(id);
    if (!conv) return false;
    chat.messages = withUniqueMessageIds(conv.messages) as typeof chat.messages;
    // A past conversation's error state is not part of what we persist - clear
    // any leftover banner.
    chat.clearError();
    currentConversationId = conv.id;
    currentTitle = conv.title;
    window.shell.outsideGuardConversationChanged();
    chatList?.collapseTools();
    input = '';
    composer?.clearAttachments();
    historyOpen = false;
    clearCheckPill();
    clearGitOffer();
    void refreshGitOffer(); // back right away when the folder has something to commit
    autoFixBudget = AUTO_FIX_MAX;
    userStopped = false;
    return true;
  }

  /**
   * The conversation on screen was deleted (from the history): fall back to a
   * fresh chat.
   */
  function startFreshChat() {
    chat.messages = [];
    chat.clearError();
    currentConversationId = null;
    currentTitle = '';
    window.shell.outsideGuardConversationChanged();
  }

</script>

<Header onsettings={toggleSettings} onlicense={openLicenseSettings} onnet={openNetSettings} />

<Toolbar
  {applyState}
  {agentBusy}
  {gitBarOffer}
  {gitBarNote}
  onnewchat={onNewChat}
  onhistory={onHistory}
  ongit={() => openGitDialog('bar')}
  onscreenshot={() => (shotOpen = true)}
  onpending={onPendingButton} />

<Banners
  bind:crashState
  {aiReady}
  {connectShown}
  hotHeld={applyState.held && applyState.pending}
  reviewBusy={agentBusy || applyState.applying}
  onreview={openReview}
  onaisettings={openAiSettings}
  onguidedsetup={openGuidedSetup}
  onassistupdate={(brief) => {
    const req = officialUpdateRequest(context, brief);
    sendAssistantMessage(req.text, req.title);
  }} />

{#if connectShown && panel.config}
  <ConnectAi
    config={panel.config}
    freeKind={connectFreeKind}
    claudeCodeAvailable={connectClaudeCode}
    grokAvailable={connectGrok}
    antigravityAvailable={connectAntigravity}
    vibeAvailable={connectVibe}
    onPickTerminal={connectPickTerminal}
    onConnected={connectDone}
    onOpenSettings={connectOpenSettings}
    onClose={() => {
      connectRequested = false;
      connectDismissed = true;
    }} />
{/if}

<ChatMessages
  bind:this={chatList}
  {chat}
  off={ai.terminalMode || connectShown}
  {techLevel}
  conversationId={currentConversationId}
  {checkPill}
  {gitOffer}
  {doneTick}
  {doneTickOn}
  {cleanupBusy}
  {rateWaitUntil}
  {rateWaitSeconds}
  onruncheck={() => runTypeCheckAndFix(false)}
  ongit={() => openGitDialog('chat')} />

{#if ai.terminalMode}
  <!-- Remounted when the agent changes (Claude Code, Codex, Grok Build,
       Antigravity, Mistral Vibe): a fresh panel for the other agent. Kept
       mounted (the session survives) but hidden while the "Connect an AI"
       screen is open over it. -->
  <div class="a-term-slot" class:a-off={connectShown}>
    {#key ai.terminalAgent}
      <TerminalPanel
        bind:this={terminalPanel}
        active={!panel.showSettings && !connectShown}
        agent={ai.terminalAgent} />
    {/key}
  </div>
{/if}

<Composer
  bind:this={composer}
  bind:input
  bind:composeH
  busy={chatBusy()}
  off={ai.terminalMode}
  onsend={sendComposed}
  onstop={() => stopAgent()}
  onscreenshot={() => (shotOpen = true)} />
{#if historyOpen}
  <ConversationHistory
    currentId={currentConversationId}
    onopen={continueConversation}
    onrenamed={(id, title) => {
      if (id === currentConversationId) currentTitle = title;
    }}
    ondeleted={(id) => {
      if (id === currentConversationId) startFreshChat();
    }}
    ondeletedall={startFreshChat}
    onclose={() => (historyOpen = false)} />
{/if}

{#if reviewOpen}
  <Review
    {techLevel}
    {agentBusy}
    {applyError}
    onapply={applyFromReview}
    ondiscard={discardFromReview}
    onfix={askAssistantToFixApply}
    onclose={() => (reviewOpen = false)} />
{/if}

{#if vDiffEntry}
  <!-- Read-only "what changed in this version" overlay, opened from Settings >
       Changes history. -->
  <VersionDiff
    version={vDiffEntry}
    label={versionLabel(context, vDiffEntry)}
    onclose={() => (vDiffEntry = null)} />
{/if}

{#if panel.showSettings}
  <Settings
    sections={SECTIONS}
    licenseLocked={license.locked}
    aiNeedsSetup={aiReady === false && !ai.terminalMode}
    aiLocked={ai.aiLocked}
    onselect={selectSection}
    onclose={closeSettings}>
    {#if panel.section === 'chat'}
      <ChatSettings
        onhistorymax={(max) => composer?.trimHistory(max)} />
    {:else if panel.section === 'assistant'}
      <AssistantSettings />
    {:else if panel.section === 'ai'}
      <AiSettings
        {aiReady}
        onguidedsetup={openGuidedSetup}
        onlicense={() => selectSection('license')}
        onpro={(choice, trialEnded) => (proDialog = { kind: 'ai', choice, trialEnded })}
        adminfirst={claudeAdminFirst} />
    {:else if panel.section === 'containment'}
      <ContainmentSettings
        terminalMode={ai.terminalMode}
        terminalAgentName={ai.terminalAgentName}
        onextendedpro={() => (proDialog = { kind: 'extended' })} />
    {:else if panel.section === 'malleability'}
      <MalleabilitySettings
        {applyState}
        {applyBusy}
        {applyError}
        {agentBusy}
        chatBusy={chatBusy()}
        {cleanupBusy}
        {runTestsBusy}
        onapplymode={setApplyMode}
        onapply={applyChanges}
        onfixapply={askAssistantToFixApply}
        oncleanup={cleanupApp}
        onruntests={runAppTests} />
    {:else if panel.section === 'license'}
      <LicenseSettings
        onregistered={() => {
          void refreshConfig();
          void refreshAiReady();
        }} />
    {:else if panel.section === 'global'}
      <GlobalSettings />
    {:else if panel.section === 'appearance'}
      <AppearanceSettings />
    {:else if panel.section === 'vcs'}
      <VcsSettings
        hot={applyState.mode === 'hot'}
        pending={applyState.pending}
        onlicense={() => selectSection('license')}
        ongit={() => openGitDialog('settings')}
        onreview={() =>
          guardLeave(() => {
            panel.showSettings = false;
            openReview();
          })}
        onoffergit={(on) => {
          if (!on) clearGitOffer();
          void refreshGitOffer();
        }} />
    {:else if panel.section === 'history'}
      <HistorySettings
        onviewchanges={(entry) => (vDiffEntry = entry)}
        onundo={undoJustThis}
        onrestored={logRestoreEvent} />
    {/if}
  </Settings>
{/if}

{#if gitOrigin}
  {#key gitOpenSeq}
    <GitDialog
      bind:this={gitDialog}
      origin={gitOrigin}
      hot={applyState.mode === 'hot'}
      onclose={gitDialogClosed}
      onreview={reviewFromGitDialog}
      onran={() => {
        if (gitOffer?.state === 'offer') clearGitOffer();
      }} />
  {/key}
{/if}

{#if shotOpen}
  <ScreenshotDialog
    terminalAgentName={ai.terminalMode ? ai.terminalAgentName : null}
    recipient={shotRecipient}
    onattach={attachShot}
    oncancel={() => (shotOpen = false)} />
{/if}

{#if proDialog}
  <!-- A Pro-only choice picked without Tweakable Pro: nothing switched. Above
       Settings. -->
  <ProDialog
    pro={proDialog}
    terminalAvailable={ai.terminalAvailable}
    grokAvailable={connectGrok}
    antigravityAvailable={connectAntigravity}
    vibeAvailable={connectVibe}
    onserial={() => {
      proDialog = null;
      selectSection('license');
    }}
    onclose={() => (proDialog = null)} />
{/if}

{#if claudeAdminDialog}
  <!-- The Claude Code terminal picked on Windows without its one-time admin
       permission. Above Settings. -->
  <ClaudeAdminDialog
    folders={claudeAdminDialog.folders}
    busy={claudeAdminDialog.busy}
    error={claudeAdminDialog.error}
    onallow={claudeAdminDialogAllow}
    oncancel={() => (claudeAdminDialog = null)} />
{/if}

<svelte:window
  onkeydown={(e) => {
    if (e.key !== 'Escape') return;
    if (shotOpen) {
      void window.shell.discardAppScreenshot();
      shotOpen = false;
    } else if (proDialog) proDialog = null;
    else if (claudeAdminDialog) {
      if (!claudeAdminDialog.busy) claudeAdminDialog = null;
    } else if (gitOrigin) gitDialog?.close();
    else if (leave.prompt && !leave.busy) leave.prompt = null;
    else chatList?.escape();
  }} />

<style>
  /*
   * The terminal's slot: no box of its own (the panel stays the column's flex
   * child), none at all while the "Connect an AI" screen covers it.
   */
  .a-term-slot {
    display: contents;
  }
  .a-term-slot.a-off {
    display: none;
  }
</style>
