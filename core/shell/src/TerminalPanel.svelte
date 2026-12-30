<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The embedded agent terminal: an xterm.js view of a pty the core hosts
  // (terminal-preview.ts), in the app's work tree - how the user's own Claude,
  // ChatGPT or X Subscription plan, or their Google or Mistral account, drives
  // the assistant. It runs a coding-agent CLI and nothing else (never a plain
  // shell): Anthropic's unmodified Claude Code, OpenAI's unmodified Codex,
  // xAI's unmodified Grok Build, Google's unmodified Antigravity or Mistral's
  // unmodified Vibe (`agent` - a private copy the core installs on first use,
  // after the consent card below - claude-code.ts, codex.ts, grok.ts,
  // antigravity.ts, vibe.ts). Caged; the Unconfined level (or a dev launch on a
  // platform without a cage) runs it uncaged, which the panel then warns about.
  // Only bytes cross the shell bridge; the renderer stays caged.
  //
  // Shown while Settings > AI has "Claude Code terminal", "Codex terminal",
  // "Grok Build terminal", "Antigravity terminal" or "Mistral Vibe terminal"
  // selected (ai.svelte.ts terminalMode) - it replaces the chat until the user
  // picks another option there; unmounting it stops the agent (App.svelte
  // remounts it when the agent changes).
  // Exit: the panel stays, with the last output and a Start button over it (a
  // clean `/exit` too - the user leaves this mode in Settings, not by quitting
  // the agent), so a crash or a failed start stays readable. No Restart button:
  // the toolbar's New chat restarts it (newSession below).
  //
  // Rendering: the WebGL renderer, not xterm's default DOM renderer - the DOM
  // renderer injects "style" elements, which the assistant's `style-src 'self'`
  // CSP (rightly) refuses. xterm's other injected style element only colors the
  // scrollbar slider; that rule lives in this component instead.
  //============================================================================

  import { onMount } from 'svelte';
  import { Terminal } from '@xterm/xterm';
  import { FitAddon } from '@xterm/addon-fit';
  import { WebglAddon } from '@xterm/addon-webgl';
  import '@xterm/xterm/css/xterm.css';
  import { getAssistantContext } from './context.svelte';
  import { namesList } from '../../src/i18n';
  import { ai, agentBridge } from './ai.svelte';
  import {
    agentLabel,
    antigravityDownloadSize,
    vibeDownloadSize,
    antigravityMacWarning,
    frOf,
    frThat,
  } from './ai-text';
  import { isMac } from './platform';
  import { claudeAdminExplanation, claudeAdminFailure } from './claudeAdmin';
  import { panel } from './panel.svelte';
  import type { TerminalAgent, TerminalAttachResult } from '../../src/shell-bridge';

  /**
   * `active` = nothing covers the panel (Settings closed): it then re-measures
   * and takes the focus. `agent` = which coding-agent CLI it runs (fixed for
   * the panel's life).
   */
  let { active, agent }: { active: boolean; agent: TerminalAgent } = $props();

  const context = getAssistantContext();
  /**
   * The agent's name in the panel's messages (a product name: the same in every
   * language).
   */
  const agentName = $derived(agentLabel(agent));
  /**
   * Its install state + install, through the core (the agents' bridges answer
   * alike: ai.svelte.ts agentBridge).
   */
  const bridge = () => agentBridge(agent);
  const agentStatus = (): Promise<{ supported: boolean; installed: boolean; version: string }> =>
    bridge().status();
  const agentInstall = () => bridge().install();
  const onAgentInstallOutput = (cb: (text: string) => void) => bridge().onInstallOutput(cb);
  let hostEl: HTMLDivElement;
  let term: Terminal | null = null;
  let fit: FitAddon | null = null;
  let running = $state(false);
  /**
   * The agent stopped (exit, or a failed start): the Start button shows over
   * the terminal.
   */
  let stopped = $state(false);
  /**
   * The start was refused because another app on this computer runs the agent
   * (Antigravity: one session at a time) and that app's core gives it up when
   * asked: the app's name ('' = unknown), for the "Stop it there and start it
   * here" button beside Start. Also set when that app took the session from
   * this one. null = no such offer.
   */
  let takeOverFrom = $state<string | null>(null);
  /**
   * Whether the running agent is inside the sandbox (the core says so at
   * start); null = not started.
   */
  let caged = $state<boolean | null>(null);
  /**
   * The live session's id (from the core); events from any other (replaced)
   * session are ignored.
   */
  let sessionId = 0;
  /**
   * Output of a NEWER session that arrived before its start() reply told us its
   * id (the agent's first screen can race the reply); flushed once the id is
   * known.
   */
  let early: { id: number; data: string }[] = [];
  let renderError = $state('');
  /**
   * The agent's install state, for the consent / install card shown over the
   * terminal. ('admin': Windows - the one-time admin permission the caged
   * terminal needs, claudeAdmin.ts.)
   */
  type InstallPhase =
    | 'none'
    | 'checking'
    | 'needed'
    | 'installing'
    | 'failed'
    | 'unsupported'
    | 'admin';
  let installPhase = $state<InstallPhase>('none');
  let installLog = $state('');
  let installError = $state('');
  let agentVersion = $state('');
  let adminFolders = $state<string[]>([]);
  let adminBusy = $state(false);
  let adminError = $state('');
  /**
   * The largest OSC 52 clipboard write accepted (base64 chars, ~1 MB of text).
   */
  const OSC52_MAX = 1_400_000;
  /**
   * A short note under the terminal (files a paste / drop could not take),
   * cleared after a while.
   */
  let notice = $state('');
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * When the last key-driven paste ran: the paste EVENT the same key may also
   * raise is then skipped.
   */
  let lastKeyPaste = 0;
  /**
   * A request from the rest of the assistant (an app's "Ask the Assistant…")
   * that could not go into the agent's prompt yet: the agent is not installed /
   * not running / not past its first-run screens, or the assistant's Settings
   * was in front (App.svelte applyAppDraft). Held in a bar under the terminal -
   * never lost - and pasted by the user's click once the agent runs.
   */
  let heldRequest = $state('');
  /**
   * Whether the live session's agent can take a pasted request: the core says
   * so once it is past its first-run screens (trust this folder, sign-in,
   * theme), whose menus swallow a paste - main.ts `setReady`. Until then
   * requests are held, never auto-pasted.
   */
  let ready = $state(false);
  /**
   * A "ready" for a NEWER session that came before its start() reply told us
   * its id.
   */
  let earlyReady = 0;
  /**
   * The live session opened on the agent's picker of its past sessions
   * (History) and has not reached its prompt yet: ending now means the user
   * closed the picker (Esc), so a fresh session starts instead of "exited".
   */
  let inResumePicker = false;

  /**
   * Fit the grid to the panel and tell the pty, skipping while hidden (a
   * display:none host measures 0x0, which would shrink the pty to its minimum
   * and garble the agent's screen).
   */
  function refit(): void {
    if (!term || !fit || !hostEl || hostEl.clientWidth === 0 || hostEl.clientHeight === 0) return;
    fit.fit();
    if (running) window.shell.terminal.resize(term.cols, term.rows);
  }

  /**
   * Start the agent. Check the private install first: if it is missing, show
   * the consent card instead (nothing is downloaded without the user's click).
   */
  async function start(resume = false, takeOver = false): Promise<void> {
    if (!term) return;
    term.reset();
    stopped = false;
    const takenFrom = takeOver ? takeOverFrom : null;
    takeOverFrom = null;
    installPhase = 'checking';
    const st = await agentStatus();
    // The panel may have closed meanwhile (the choice left, or the Claude Code
    // trial ended as the session stopped): nothing to start into.
    if (!term) return;
    agentVersion = st.version;
    if (!st.supported) {
      installPhase = 'unsupported';
      return;
    }
    if (!st.installed) {
      installPhase = 'needed';
      return;
    }
    installPhase = 'none';
    // Taking the agent from the app that runs it: its core stops it there
    // first, which takes a moment.
    if (takenFrom !== null) {
      const where = whereText(takenFrom);
      term.writeln(
        `\x1b[2m${context.t(
          `Stopping ${agentName} ${where}...`,
          `Arrêt de ${agentName} ${where}...`,
          `${agentName} wird ${where} gestoppt...`,
          `Deteniendo ${agentName} ${where}...`,
          `${where}${agentName}を停止しています...`,
        )}\x1b[0m`,
      );
    }
    const res = await window.shell.terminal.start(term.cols, term.rows, agent, {
      resume,
      takeOver: takenFrom !== null,
    });
    if (!res.ok && res.error === 'not-installed') {
      installPhase = 'needed';
      return;
    }
    if (agent === 'claude-code') void refreshClaudeAccess();
    // Closed while the core started it: the cleanup's stop already ended that
    // session (main.ts shell:terminal-stop supersedes a start in flight).
    if (!term) return;
    if (!res.ok && res.error === 'pro-required') {
      // The Claude Code trial ended since the panel last read it: the fresh
      // state (above) locks the choice, and the panel shows why instead.
      stopped = true;
      return;
    }
    if (!res.ok && res.error === 'agent-busy') {
      // Antigravity runs in another app on this computer: one session at a
      // time (main.ts startTerminal). Its Start button tries again; the button
      // beside it asks that app's core to stop it (when it can).
      stopped = true;
      const where = whereText(res.heldBy ?? '');
      if (res.takeOverFailed) {
        term.writeln(
          `\x1b[33m${context.t(
            `${agentName} could not be stopped ${where} from here. Stop it there, then start it here.`,
            `Impossible d'arrêter ${agentName} ${where} à partir d'ici. Arrêtez-le là-bas, puis démarrez-le ici.`,
            `${agentName} konnte ${where} nicht von hier aus beendet werden. Beende es dort und starte es dann hier.`,
            `No se pudo detener ${agentName} ${where} desde aquí. Detenlo ahí y luego inícialo aquí.`,
            `${where}実行中の${agentName}をここから停止できませんでした。そちらで停止してから、ここで起動してください。`,
          )}\x1b[0m`,
        );
        return;
      }
      if (res.canTakeOver) takeOverFrom = res.heldBy ?? '';
      term.writeln(
        `\x1b[33m${context.t(
          `${agentName} is already open ${where} on this computer, and only one app at a time can use it. Stop it there, then start it here.`,
          `${agentName} est déjà ouvert ${where} sur cet ordinateur, et une seule application à la fois peut l'utiliser. Arrêtez-le là-bas, puis démarrez-le ici.`,
          `${agentName} ist bereits ${where} auf diesem Computer geöffnet, und nur eine App kann es gleichzeitig nutzen. Beende es dort und starte es dann hier.`,
          `${agentName} ya está abierto ${where} en este equipo, y solo una app a la vez puede usarlo. Detenlo ahí y luego inícialo aquí.`,
          `このコンピューターでは${agentName}がすでに${where}開かれており、一度に使えるアプリは1つだけです。そちらで停止してから、ここで起動してください。`,
        )}\x1b[0m`,
      );
      return;
    }
    if (!res.ok && res.error === 'needs-admin') {
      adminFolders = (await window.shell.claudeCode.adminStatus()).folders;
      installPhase = 'admin';
      return;
    }
    if (res.ok) {
      sessionId = res.id ?? 0;
      running = true;
      ready = earlyReady === sessionId;
      earlyReady = 0;
      inResumePicker = resume && !ready;
      caged = res.caged === true;
      for (const chunk of early) if (chunk.id === sessionId) term.write(chunk.data);
      early = [];
    } else {
      stopped = true;
      // 'unavailable' = the core's code for a system without the terminal.
      const why =
        res.error === 'unavailable'
          ? context.t(
          'the terminal is not available on this system',
          "le terminal n'est pas disponible sur ce système",
          'das Terminal ist auf diesem System nicht verfügbar',
          'la terminal no está disponible en este sistema',
          'このシステムではターミナルを使えません',
        )
          : (res.error ?? '');
      term.writeln(
        `\x1b[31m${context.t(
          `Could not start the terminal: ${why}`,
          `Impossible de démarrer le terminal : ${why}`,
          `Das Terminal konnte nicht gestartet werden: ${why}`,
          `No se pudo iniciar la terminal: ${why}`,
          `ターミナルを起動できませんでした：${why}`,
        )}\x1b[0m`,
      );
    }
  }

  /**
   * "in <app>" for the app on this computer that runs the agent (its name, ''
   * = unknown).
   */
  function whereText(app: string): string {
    return app
      ? context.t(`in ${app}`, `dans ${app}`, `in ${app}`, `en ${app}`, `${app}で`)
      : context.t('in another app', 'dans une autre application', 'in einer anderen App', 'en otra app', '別のアプリで');
  }

  /**
   * Re-read where the Claude Code trial stands after a start (the first one
   * starts it; a refused one means it is over), without reloading the whole
   * config under Settings' drafts.
   */
  async function refreshClaudeAccess(): Promise<void> {
    const fresh = await window.assistant.getConfig();
    if (panel.config) panel.config.claudeCode = fresh.claudeCode;
  }

  // A running Claude Code session keeps the panel in terminal mode even once
  // its trial ends meanwhile (ai.svelte.ts aiLocked).
  $effect(() => {
    ai.terminalSessionLive = agent === 'claude-code' && running;
  });

  function restart(resume = false, takeOver = false): void {
    // Our own stop, not a picker closed by the user.
    inResumePicker = false;
    void window.shell.terminal.stop().then(() => {
      running = false;
      sessionId = 0;
      void start(resume, takeOver).then(() => term?.focus());
    });
  }

  /**
   * The assistant toolbar's New chat / History in this mode: a fresh agent
   * session, or the agent's own picker of its past sessions here (Claude Code's
   * `--resume`, `codex resume`; Grok Build has none: its last conversation
   * here, `--resume <id>` - else `--continue` -, and its own /resume picker
   * inside, grok.ts grokLastPromptedSession; Antigravity: its last
   * conversation here, `--conversation <id>` - else `--continue`). Both
   * restart the agent (the current session stays in its history, so History
   * brings it back).
   */
  export function newSession(): void {
    restart(false);
  }

  export function resumePicker(): void {
    restart(true);
  }

  /**
   * The user's consent click: the core downloads the agent's pinned version
   * with its bundled npm, its output shown live in the card, then the terminal
   * starts it.
   */
  async function installAgent(): Promise<void> {
    installPhase = 'installing';
    installLog = '';
    installError = '';
    const off = onAgentInstallOutput((text) => (installLog += text));
    try {
      const res = await agentInstall();
      if (!res.ok) {
        installPhase = 'failed';
        installError = res.error ?? '';
        return;
      }
    } finally {
      off();
    }
    await start();
    term?.focus();
  }

  /**
   * Windows: the user allows the one-time admin permission (one UAC prompt),
   * then the terminal starts.
   * Declined: the card stays, with why and a Try again - the terminal never
   * runs without it.
   */
  async function allowAdmin(): Promise<void> {
    adminBusy = true;
    adminError = '';
    try {
      const res = await window.shell.claudeCode.adminGrant();
      if (!res.ok) {
        adminError = claudeAdminFailure(context, res);
        return;
      }
    } finally {
      adminBusy = false;
    }
    await start();
    term?.focus();
  }

  /**
   * Copy / paste keys. Ctrl+C must stay SIGINT for the agent, so: Ctrl+Shift+C
   * always copies (the Linux terminal convention), and a plain Ctrl+C copies
   * only while text is selected (then clears the selection, so the next Ctrl+C
   * interrupts again). Ctrl+V, Ctrl+Shift+V and Cmd+V all paste through the
   * core (pasteFromClipboard) - Claude Code's own Ctrl+V image paste cannot
   * reach the clipboard from the sandbox, and the core also takes files and
   * images.
   */
  function keyHandler(e: KeyboardEvent): boolean {
    if (e.type !== 'keydown' || !term) return true;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'c' && (e.shiftKey || term.hasSelection())) {
      if (term.hasSelection()) void window.shell.copyText(term.getSelection());
      term.clearSelection();
      e.preventDefault();
      return false;
    }
    if (mod && !e.altKey && key === 'v') {
      e.preventDefault();
      lastKeyPaste = Date.now();
      void pasteFromClipboard();
      return false;
    }
    return true;
  }

  /**
   * Put what the core answered for a paste / a drop into the agent's prompt (a
   * bracketed paste, not submitted), and say which files it did not take.
   */
  function pasteResult(res: TerminalAttachResult): void {
    if (!term || !running) return;
    if (res.kind === 'none') return;
    if (res.text) term.paste(res.text);
    if (res.kind === 'files' && res.skipped.length) {
      const names = namesList(res.skipped.map((s) => s.name));
      const big = res.skipped.some((s) => s.reason === 'too-large');
      showNotice(
        big
          ? context.t(
              `Not attached: ${names.comma} (files are limited to ${res.maxMB} MB, folders are not taken).`,
              `Non joint : ${names.comma} (les fichiers sont limités à ${res.maxMB} Mo, les dossiers ne sont pas pris).`,
              `Nicht angehängt: ${names.comma} (Dateien sind auf ${res.maxMB} MB begrenzt, Ordner werden nicht angenommen).`,
              `Sin adjuntar: ${names.comma} (los archivos tienen un límite de ${res.maxMB} MB; las carpetas no se admiten).`,
              `添付されませんでした：${names.ja}（ファイルは${res.maxMB} MBまでで、フォルダーは添付できません）。`,
            )
          : context.t(
              `Not attached: ${names.comma} (only files are taken, up to 20 at a time).`,
              `Non joint : ${names.comma} (seuls les fichiers sont pris, 20 au plus à la fois).`,
              `Nicht angehängt: ${names.comma} (nur Dateien werden angenommen, bis zu 20 auf einmal).`,
              `Sin adjuntar: ${names.comma} (solo se admiten archivos, hasta 20 a la vez).`,
              `添付されませんでした：${names.ja}（添付できるのはファイルのみで、一度に20個までです）。`,
            ),
      );
    }
    term.focus();
  }

  function showNotice(text: string): void {
    notice = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = ''), 8000);
  }

  async function pasteFromClipboard(): Promise<void> {
    if (!running) return;
    pasteResult(await window.shell.terminal.paste());
  }

  /**
   * The paste EVENT (the Edit menu's / context menu's Paste, Cmd+V through the
   * menu): handled here in the capture phase, before xterm's own text-only
   * paste.
   */
  function onPaste(e: ClipboardEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (Date.now() - lastKeyPaste < 500) return;
    void pasteFromClipboard();
  }

  /**
   * Files dragged onto the terminal: the core copies them for the agent (like a
   * terminal pasting a dropped file's path - but a copy the sandbox can read).
   */
  function onDragOver(e: DragEvent): void {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = running ? 'copy' : 'none';
  }

  async function onDrop(e: DragEvent): Promise<void> {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    if (!running) return;
    pasteResult(await window.shell.terminal.attachFiles(files));
  }

  onMount(() => {
    const t = new Terminal({
      fontFamily: 'ui-monospace, "Cascadia Mono", "DejaVu Sans Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      theme: {
        background: '#141a1a',
        foreground: '#e4e7e6',
        cursor: '#e4e7e6',
        selectionBackground: '#3b5552',
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(hostEl);
    try {
      const webgl = new WebglAddon();
      // A lost GPU context (driver reset, sleep) leaves a blank canvas; there
      // is no DOM-renderer fallback under our CSP, so say so instead of showing
      // a dead panel.
      webgl.onContextLoss(() => {
        webgl.dispose();
        renderError = context.t(
          'The terminal lost its graphics context. Close and reopen it.',
          'Le terminal a perdu son contexte graphique. Fermez-le et rouvrez-le.',
          'Das Terminal hat seinen Grafikkontext verloren. Schließe es und öffne es erneut.',
          'La terminal perdió su contexto gráfico. Ciérrala y vuelve a abrirla.',
          'ターミナルのグラフィックスコンテキストが失われました。閉じてから開き直してください。',
        );
      });
      t.loadAddon(webgl);
    } catch (err) {
      const why = String(err);
      renderError = context.t(
        `WebGL is unavailable: ${why}`,
        `WebGL est indisponible : ${why}`,
        `WebGL ist nicht verfügbar: ${why}`,
        `WebGL no está disponible: ${why}`,
        `WebGLを利用できません：${why}`,
      );
    }
    t.attachCustomKeyEventHandler(keyHandler);
    // OSC 52 clipboard WRITES from the agent ("c to copy" on Claude Code's
    // sign-in URL, its /copy): "<selection>;<base64>". Reads ("?") are
    // ignored - the agent never sees the user's clipboard.
    const osc52 = t.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(';') + 1);
      if (!b64 || b64 === '?' || b64.length > OSC52_MAX) return true;
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        void window.shell.copyText(new TextDecoder().decode(bytes));
      } catch {
        /* not base64: ignore */
      }
      return true;
    });
    term = t;
    fit = f;

    const offData = window.shell.terminal.onData((id, data) => {
      if (id === sessionId) t.write(data);
      else if (id > sessionId) early.push({ id, data });
    });
    const offReady = window.shell.terminal.onReady((id, r) => {
      if (id === sessionId) {
        ready = r;
        if (r) inResumePicker = false;
      } else if (id > sessionId) earlyReady = r ? id : 0;
    });
    const offExit = window.shell.terminal.onExit((id, code, error, movedTo) => {
      if (id !== sessionId) return;
      const closedPicker = inResumePicker && !error && movedTo === undefined;
      inResumePicker = false;
      running = false;
      ready = false;
      stopped = true;
      sessionId = 0;

      // History's picker closed without a pick (Esc ends Claude Code there):
      // back to a prompt, a fresh session - the last one stays in History.
      if (closedPicker) {
        void start(false).then(() => term?.focus());
        return;
      }
      t.writeln('');
      // Another app's user took the agent's one session on this computer
      // (main.ts startTerminal): the core stopped it here. That app's core
      // answers requests (it made one), so taking it back is offered at once.
      if (movedTo !== undefined) {
        takeOverFrom = movedTo;
        const where = whereText(movedTo);
        t.writeln(
          `\x1b[33m${context.t(
            `${agentName} was stopped here: it was started ${where}, and only one app at a time can use it on this computer.`,
            `${agentName} a été arrêté ici : il a été démarré ${where}, et une seule application à la fois peut l'utiliser sur cet ordinateur.`,
            `${agentName} wurde hier beendet: Es wurde ${where} gestartet, und nur eine App kann es auf diesem Computer gleichzeitig nutzen.`,
            `${agentName} se detuvo aquí: se inició ${where}, y solo una app a la vez puede usarlo en este equipo.`,
            `${agentName}はここで停止されました：${where}起動されたためです。このコンピューターで一度に使えるアプリは1つだけです。`,
          )}\x1b[0m`,
        );
        return;
      }
      if (code === 0 && !error) {
        t.writeln(
          `\x1b[2m[${context.t(
            `${agentName} exited - Start to run it again`,
            `${agentName} s'est arrêté - Démarrer pour le relancer`,
            `${agentName} wurde beendet - klicke auf „Starten“, um es erneut auszuführen`,
            `${agentName} se cerró - pulsa “Iniciar” para volver a ejecutarlo`,
            `${agentName}が終了しました：「開始」で再度実行できます`,
          )}]\x1b[0m`,
        );
        return;
      }
      // The terminal's own process (the pty host) died, not the agent: say so
      // (the core survived).
      if (error) {
        t.writeln(
          `\x1b[31m[${context.t(
            'The terminal stopped unexpectedly. Start it again to continue.',
            "Le terminal s'est arrêté de façon inattendue. Démarrez-le à nouveau pour continuer.",
            'Das Terminal wurde unerwartet beendet. Starte es erneut, um fortzufahren.',
            'La terminal se detuvo inesperadamente. Iníciala de nuevo para continuar.',
            'ターミナルが予期せず停止しました。続けるには、もう一度起動してください。',
          )}]\x1b[0m`,
        );
        return;
      }
      t.writeln(
        `\x1b[2m[${context.t(
          `Process exited with code ${code} - Start to run it again`,
          `Processus terminé avec le code ${code} - Démarrer pour le relancer`,
          `Prozess beendet mit Code ${code} - klicke auf „Starten“, um ihn erneut auszuführen`,
          `El proceso terminó con el código ${code} - pulsa “Iniciar” para volver a ejecutarlo`,
          `プロセスが終了しました（終了コード${code}）。「開始」で再実行できます`,
        )}]\x1b[0m`,
      );
    });
    const inputSub = t.onData((data) => {
      if (running) window.shell.terminal.input(data);
    });
    const ro = new ResizeObserver(() => refit());
    ro.observe(hostEl);
    hostEl.addEventListener('paste', onPaste, true);

    refit();
    void start().then(() => t.focus());

    return () => {
      ai.terminalSessionLive = false;
      hostEl.removeEventListener('paste', onPaste, true);
      if (noticeTimer) clearTimeout(noticeTimer);
      osc52.dispose();
      ro.disconnect();
      inputSub.dispose();
      offData();
      offExit();
      offReady();
      void window.shell.terminal.stop();
      t.dispose();
      term = null;
      fit = null;
    };
  });

  /**
   * Put a request from the rest of the assistant (fix the build, clean up, fix
   * the tests) into the agent's prompt, the way a user paste arrives: xterm's
   * paste() wraps it in bracketed-paste markers (Claude Code enables that mode,
   * so a multi-line text stays one prompt) and normalizes newlines. It is NOT
   * submitted - the user reads it and presses Enter themselves (the core never
   * drives the agent's session). With the agent not running or not past its
   * first-run screens, the request is held instead (heldRequest, `ready`).
   */
  export function paste(text: string): void {
    if (term && running && ready) {
      term.paste(text);
      queueMicrotask(() => term?.focus());
    } else {
      heldRequest = text;
    }
  }

  /**
   * The screenshot of the app the user accepted (App's ScreenshotDialog): the
   * core stages its file, whose path goes into the agent's prompt like a pasted
   * image (sent when the user presses Enter). With the agent not ready, the
   * path waits in the held-request bar.
   */
  export async function attachScreenshot(): Promise<void> {
    const res = await window.shell.terminal.attachScreenshot();
    if (res.kind !== 'files' || !res.text) {
      if (res.kind === 'files') pasteResult(res); // its "not attached" note
      return;
    }
    if (term && running && ready) {
      pasteResult(res);
      queueMicrotask(() => term?.focus());
    } else heldRequest = res.text;
  }

  /**
   * Hold a request without pasting it (the assistant's Settings is in front -
   * App.svelte), the latest wins.
   */
  export function hold(text: string): void {
    heldRequest = text;
  }

  /**
   * Paste the held request now, when the agent runs (the bar's button: the user
   * sees its screen).
   */
  export function pasteHeld(): void {
    if (!heldRequest || !term || !running) return;
    term.paste(heldRequest);
    heldRequest = '';
    queueMicrotask(() => term?.focus());
  }

  /**
   * Paste the held request only if the agent is past its first-run screens
   * (App.svelte once Settings closed).
   */
  export function pasteHeldIfReady(): void {
    if (ready) pasteHeld();
  }

  /**
   * The assistant was shown (App.svelte focusComposer): the keys go to the
   * agent.
   */
  export function focus(): void {
    term?.focus();
  }

  // Back from Settings: re-measure (the window may have been resized meanwhile)
  // and take the focus.
  $effect(() => {
    if (active) {
      queueMicrotask(() => {
        refit();
        term?.focus();
      });
    }
  });
</script>

<section
  class="a-term"
  data-running={running}
  data-ready={ready}
  aria-label={context.t('Terminal', 'Terminal', 'Terminal', 'Terminal', 'ターミナル')}>
  <!-- No bar while sandboxed (the normal state); an uncaged agent (the
       Unconfined containment level, or a dev launch on a platform without a
       cage) gets a warning strip. -->
  {#if caged === false}
    <p class="a-term-warn" role="status">
      {context.t(
        `Not sandboxed: ${agentName} can read and change any of your files and reach any host.`,
        `Non isolé : ${agentName} peut lire et modifier tous vos fichiers et joindre n'importe quel hôte.`,
        `Keine Sandbox: ${agentName} kann alle deine Dateien lesen und ändern und jeden Host erreichen.`,
        `Sin sandbox: ${agentName} puede leer y cambiar cualquiera de tus archivos y conectarse a cualquier host.`,
        `サンドボックスなし：${agentName}はすべてのファイルを読み取り、変更でき、どのホストにも接続できます。`,
      )}
    </p>
  {/if}
  {#if renderError}
    <p class="a-term-error">{renderError}</p>
  {/if}
  <div
    class="a-term-wrap"
    role="presentation"
    ondragover={onDragOver}
    ondrop={(e) => void onDrop(e)}>
    <div class="a-term-host" bind:this={hostEl}></div>
    {#if stopped && installPhase === 'none'}
      <div class="a-term-actions">
        {#if takeOverFrom !== null}
          <button class="a-term-takeover" type="button" onclick={() => restart(false, true)}>
            {takeOverFrom
              ? context.t(
                  `Stop it in ${takeOverFrom} and start it here`,
                  `L'arrêter dans ${takeOverFrom} et le démarrer ici`,
                  `In ${takeOverFrom} stoppen und hier starten`,
                  `Detenerlo en ${takeOverFrom} e iniciarlo aquí`,
                  `${takeOverFrom}で停止してここで開始`,
                )
              : context.t('Stop it there and start it here', "L'arrêter là-bas et le démarrer ici", 'Dort stoppen und hier starten', 'Detenerlo allí e iniciarlo aquí', 'あちらで停止してここで開始')}
          </button>
        {/if}
        <button class="a-term-start" type="button" onclick={() => restart()}>
          {context.t(`Start ${agentName}`, `Démarrer ${agentName}`, `${agentName} starten`, `Iniciar ${agentName}`, `${agentName}を開始`)}
        </button>
      </div>
    {/if}
    {#if installPhase !== 'none' && installPhase !== 'checking'}
      <!-- The agent is not installed yet (or cannot run here, or needs the
           Windows permission): the consent card over the terminal. Nothing is
           downloaded before the user clicks Install. -->
      <div class="a-term-card">
        {#if installPhase === 'unsupported'}
          <p>
            {agent !== 'claude-code'
              ? context.t(
                  `${agentName} is not available on this system yet.`,
                  `${agentName} n'est pas encore disponible sur ce système.`,
                  `${agentName} ist auf diesem System noch nicht verfügbar.`,
                  `${agentName} aún no está disponible en este sistema.`,
                  `${agentName}はこのシステムではまだ利用できません。`,
                )
              : context.t(
                  'Claude Code is not available on this platform.',
                  "Claude Code n'est pas disponible sur cette plateforme.",
                  'Claude Code ist auf dieser Plattform nicht verfügbar.',
                  'Claude Code no está disponible en esta plataforma.',
                  'Claude Codeはこのプラットフォームでは使用できません。',
                )}
          </p>
        {:else if installPhase === 'admin'}
          <h3>{context.t('One-time Windows permission', 'Permission Windows unique', 'Einmalige Windows-Berechtigung', 'Permiso único de Windows', '1回限りのWindowsの権限')}</h3>
          <p>{claudeAdminExplanation(context, adminFolders)}</p>
          {#if adminError}
            <p class="a-term-card-error">{adminError}</p>
          {/if}
          <button class="a-term-install" type="button" disabled={adminBusy} onclick={allowAdmin}>
            {adminBusy
              ? context.t('Waiting for Windows...', 'En attente de Windows...', 'Warten auf Windows...', 'Esperando a Windows...', 'Windowsを待っています...')
              : adminError
                ? context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')
                : context.t('Allow and start', 'Autoriser et démarrer', 'Erlauben und starten', 'Permitir e iniciar', '許可して開始')}
          </button>
        {:else if agent === 'codex'}
          <h3>
            {context.t('Use your ChatGPT plan', 'Utiliser votre forfait ChatGPT', 'Dein ChatGPT-Abo verwenden', 'Usa tu plan de ChatGPT', 'ChatGPTプランを使う')}
          </h3>
          <p>
            {context.t(
              `This runs Codex, OpenAI's own program. Tweakable will download Codex ${agentVersion} from OpenAI (npm, a few hundred MB) into its own folder: it is not added to your PATH and does not touch your own Codex settings.`,
              `Ceci exécute Codex, le programme d'OpenAI. Tweakable va télécharger Codex ${agentVersion} depuis OpenAI (npm, quelques centaines de Mo) dans son propre dossier : il n'est pas ajouté à votre PATH et ne touche pas à vos propres réglages Codex.`,
              `Dies führt Codex aus, das eigene Programm von OpenAI. Tweakable lädt Codex ${agentVersion} von OpenAI (npm, einige hundert MB) in seinen eigenen Ordner herunter: Es wird nicht zu deinem PATH hinzugefügt und lässt deine eigenen Codex-Einstellungen unberührt.`,
              `Esto ejecuta Codex, el propio programa de OpenAI. Tweakable descargará Codex ${agentVersion} de OpenAI (npm, unos cientos de MB) en su propia carpeta: no se añade a tu PATH y no toca tus propios ajustes de Codex.`,
              `OpenAI独自のプログラムであるCodexを実行します。TweakableはCodex ${agentVersion}をOpenAIから専用のフォルダーにダウンロード（npm、数百MB）します：PATHには追加されず、ご自身のCodexの設定にも影響しません。`,
            )}
          </p>
          <p>
            {context.t(
              "You then sign in with your own ChatGPT account (or an OpenAI API key) inside Codex. OpenAI's terms apply.",
              "Vous vous connectez ensuite avec votre propre compte ChatGPT (ou une clé API OpenAI) dans Codex. Les conditions d'OpenAI s'appliquent.",
              'Du meldest dich dann in Codex mit deinem eigenen ChatGPT-Konto (oder einem OpenAI-API-Schlüssel) an. Es gelten die Bedingungen von OpenAI.',
              'Luego inicias sesión con tu propia cuenta de ChatGPT (o una clave de API de OpenAI) dentro de Codex. Se aplican los términos de OpenAI.',
              'その後、Codex内で自分のChatGPTアカウント（またはOpenAIのAPIキー）でサインインします。OpenAIの規約が適用されます。',
            )}
          </p>
        {:else if agent === 'grok-build'}
          <h3>
            {context.t('Use your X Subscription', 'Utiliser votre abonnement X', 'Deine X Subscription verwenden', 'Usa tu X Subscription', 'X Subscriptionを使う')}
          </h3>
          <p>
            {context.t(
              `This runs Grok Build, xAI's own program. Tweakable will download Grok Build ${agentVersion} from xAI (about 60 MB, about 200 MB once unpacked) into its own folder and check it before using it: it is not added to your PATH and does not touch your own Grok settings. Tweakable then keeps it on xAI's stable version, testing each new version before using it.`,
              `Ceci exécute Grok Build, le programme de xAI. Tweakable va télécharger Grok Build ${agentVersion} depuis xAI (environ 60 Mo, environ 200 Mo une fois décompressé) dans son propre dossier et le vérifier avant de l'utiliser : il n'est pas ajouté à votre PATH et ne touche pas à vos propres réglages Grok. Tweakable le garde ensuite sur la version stable de xAI, en testant chaque nouvelle version avant de l'utiliser.`,
              `Dies führt Grok Build aus, das eigene Programm von xAI. Tweakable lädt Grok Build ${agentVersion} von xAI (etwa 60 MB, entpackt etwa 200 MB) in seinen eigenen Ordner herunter und prüft es vor der Verwendung: Es wird nicht zu deinem PATH hinzugefügt und lässt deine eigenen Grok-Einstellungen unberührt. Tweakable hält es danach auf der stabilen Version von xAI und testet jede neue Version, bevor es sie verwendet.`,
              `Esto ejecuta Grok Build, el propio programa de xAI. Tweakable descargará Grok Build ${agentVersion} de xAI (unos 60 MB, unos 200 MB una vez descomprimido) en su propia carpeta y lo comprobará antes de usarlo: no se añade a tu PATH y no toca tus propios ajustes de Grok. Después, Tweakable lo mantiene en la versión estable de xAI, y prueba cada nueva versión antes de usarla.`,
              `xAI独自のプログラムであるGrok Buildを実行します。TweakableはGrok Build ${agentVersion}をxAIから専用のフォルダーにダウンロード（約60 MB、展開後は約200 MB）し、使用前に検査します：PATHには追加されず、ご自身のGrokの設定にも影響しません。その後Tweakableは、Grok BuildをxAIの安定版に保ち、新しいバージョンを使う前にそれぞれテストします。`,
            )}
          </p>
          <p>
            {context.t(
              "You then sign in with your own xAI account inside Grok Build: every paid X Subscription plan includes it, the free plan allows limited use. xAI's terms apply.",
              "Vous vous connectez ensuite avec votre propre compte xAI dans Grok Build : chaque forfait payant de l'abonnement X l'inclut, le forfait gratuit permet un usage limité. Les conditions de xAI s'appliquent.",
              'Du meldest dich dann in Grok Build mit deinem eigenen xAI-Konto an: Jede kostenpflichtige X Subscription enthält es, der kostenlose Tarif erlaubt eine begrenzte Nutzung. Es gelten die Bedingungen von xAI.',
              'Luego inicias sesión con tu propia cuenta de xAI dentro de Grok Build: todos los planes de pago de X Subscription lo incluyen, y el plan gratuito permite un uso limitado. Se aplican los términos de xAI.',
              'その後、Grok Build内で自分のxAIアカウントでサインインします：有料のX Subscriptionプランにはすべて含まれており、無料プランでは利用が限られます。xAIの規約が適用されます。',
            )}
          </p>
          <p>
            {context.t(
              'Grok Build may ask whether to share your coding data with xAI to improve Grok (off unless you opt in); you can change it at any time inside Grok Build with /privacy.',
              "Grok Build peut vous demander si vous partagez vos données de code avec xAI pour améliorer Grok (désactivé sauf si vous acceptez) ; vous pouvez changer ce choix à tout moment dans Grok Build avec /privacy.",
              'Grok Build fragt dich eventuell, ob du deine Programmierdaten mit xAI teilen möchtest, um Grok zu verbessern (aus, sofern du nicht zustimmst); du kannst das jederzeit in Grok Build mit /privacy ändern.',
              'Grok Build puede preguntarte si quieres compartir tus datos de programación con xAI para mejorar Grok (desactivado salvo que aceptes); puedes cambiarlo en cualquier momento dentro de Grok Build con /privacy.',
              'Grok Buildは、Grokの改善のためにコーディングデータをxAIと共有するかどうかを尋ねることがあります（オプトインしない限りオフ）。Grok Build内で/privacyを使えば、いつでも変更できます。',
            )}
          </p>
        {:else if agent === 'antigravity'}
          {@const size = antigravityDownloadSize(context, window.shell.platform, window.shell.arch)}
          <!-- The download's size is its platform's (ai-text.ts
               antigravityDownloadSize: Windows gets a bare .exe, Linux and
               macOS an archive to unpack), already in the panel's language,
               computed once for the sentence's texts. The third paragraph names
               Google's pre-ticked box, the opposite default of Grok's; on
               macOS a last one says what its cage has to let through there
               (ai-text.ts antigravityMacWarning). -->
          <h3>
            {context.t('Use your Google account', 'Utiliser votre compte Google', 'Dein Google-Konto verwenden', 'Usa tu cuenta de Google', 'Googleアカウントを使う')}
          </h3>
          <p>
            {context.t(
              `This runs Antigravity, Google's own program. Tweakable will download Antigravity ${agentVersion} from Google (${size}) into its own folder and check it before using it: it is not added to your PATH and does not touch your own Antigravity settings. Tweakable then keeps it on Google's releases once they have been out for a week, testing each new version before using it.`,
              `Ceci exécute Antigravity, le programme de Google. Tweakable va télécharger Antigravity ${agentVersion} depuis Google (${size}) dans son propre dossier et le vérifier avant de l'utiliser : il n'est pas ajouté à votre PATH et ne touche pas à vos propres réglages Antigravity. Tweakable le garde ensuite sur les versions de Google publiées depuis au moins une semaine, en testant chaque nouvelle version avant de l'utiliser.`,
              `Dies führt Antigravity aus, das eigene Programm von Google. Tweakable lädt Antigravity ${agentVersion} von Google (${size}) in seinen eigenen Ordner herunter und prüft es vor der Verwendung: Es wird nicht zu deinem PATH hinzugefügt und lässt deine eigenen Antigravity-Einstellungen unberührt. Tweakable aktualisiert es danach auf die Releases von Google, sobald diese eine Woche alt sind, und testet jede neue Version, bevor es sie verwendet.`,
              `Esto ejecuta Antigravity, el propio programa de Google. Tweakable descargará Antigravity ${agentVersion} de Google (${size}) en su propia carpeta y lo comprobará antes de usarlo: no se añade a tu PATH y no toca tus propios ajustes de Antigravity. Después, Tweakable lo mantiene en las versiones de Google que llevan una semana publicadas, y prueba cada nueva versión antes de usarla.`,
              `Google独自のプログラムであるAntigravityを実行します。TweakableはAntigravity ${agentVersion}をGoogleから専用のフォルダーにダウンロード（${size}）し、使用前に検査します：PATHには追加されず、ご自身のAntigravityの設定にも影響しません。その後Tweakableは、公開から1週間経ったGoogleのリリースにAntigravityを保ち、新しいバージョンを使う前にそれぞれテストします。`,
            )}
          </p>
          <p>
            {context.t(
              "You then sign in with your own Google account inside Antigravity: your browser shows a code that you paste here. Any Google account works, with a weekly limit on the free tier. Google may ask you to verify your account once. Google's terms apply.",
              "Vous vous connectez ensuite avec votre propre compte Google dans Antigravity : votre navigateur affiche un code que vous collez ici. Tout compte Google fonctionne, avec une limite hebdomadaire pour l'offre gratuite. Google peut vous demander de vérifier votre compte une fois. Les conditions de Google s'appliquent.",
              'Du meldest dich dann in Antigravity mit deinem eigenen Google-Konto an: Dein Browser zeigt einen Code, den du hier einfügst. Jedes Google-Konto funktioniert, im kostenlosen Tarif mit einem wöchentlichen Limit. Google bittet dich eventuell einmal, dein Konto zu bestätigen. Es gelten die Bedingungen von Google.',
              'Luego inicias sesión con tu propia cuenta de Google dentro de Antigravity: tu navegador muestra un código que pegas aquí. Sirve cualquier cuenta de Google, con un límite semanal en el nivel gratuito. Es posible que Google te pida verificar tu cuenta una vez. Se aplican los términos de Google.',
              'その後、Antigravity内で自分のGoogleアカウントでサインインします：ブラウザーに表示されるコードをここに貼り付けます。どのGoogleアカウントでも使えますが、無料枠には週ごとの上限があります。Googleからアカウントの確認を一度求められることがあります。Googleの規約が適用されます。',
            )}
          </p>
          <p>
            {context.t(
              "On its first start, Antigravity shows Google's terms with a box, ticked by default, that lets Google use your interactions to improve its products. Untick it there if you prefer; Google says you can change this later in your settings.",
              "Au premier démarrage, Antigravity affiche les conditions de Google avec une case, cochée par défaut, qui permet à Google d'utiliser vos interactions pour améliorer ses produits. Décochez-la à ce moment si vous préférez ; selon Google, ce choix peut être changé plus tard dans vos paramètres.",
              'Beim ersten Start zeigt Antigravity die Bedingungen von Google mit einem standardmäßig angehakten Kästchen, das Google erlaubt, deine Interaktionen zur Verbesserung seiner Produkte zu nutzen. Entferne dort den Haken, wenn du möchtest; laut Google kannst du das später in deinen Einstellungen ändern.',
              'En su primer inicio, Antigravity muestra las condiciones de Google con una casilla, marcada por defecto, que permite a Google usar tus interacciones para mejorar sus productos. Desmárcala ahí si lo prefieres; Google indica que puedes cambiarlo más tarde en tus ajustes.',
              'Antigravityは初回起動時にGoogleの規約を表示します。そこには、Googleがあなたのやり取りを製品の改善に使うことを許可するチェックボックスがあり、既定でオンになっています。望まない場合はそこでチェックを外してください。Googleによると、この設定は後で設定画面から変更できます。',
            )}
          </p>
          {#if isMac}
            <p class="a-term-card-warn" role="note">{antigravityMacWarning(context)}</p>
          {/if}
        {:else if agent === 'vibe'}
          {@const size = vibeDownloadSize(context, window.shell.platform, window.shell.arch)}
          <!-- Both of its programs are downloaded (ai-text.ts
               vibeDownloadSize, already in the panel's language). -->
          <h3>
            {context.t('Use your Mistral account', 'Utiliser votre compte Mistral', 'Dein Mistral-Konto verwenden', 'Usa tu cuenta de Mistral', 'Mistralアカウントを使う')}
          </h3>
          <p>
            {context.t(
              `This runs Mistral Vibe, Mistral's own program. Tweakable will download Mistral Vibe ${agentVersion} from Mistral's releases on GitHub (${size}) into its own folder and check it before using it: it is not added to your PATH and does not touch your own Vibe settings. Tweakable then keeps it on Mistral's releases once they have been out for a week, testing each new version before using it.`,
              `Ceci exécute Mistral Vibe, le programme de Mistral. Tweakable va télécharger Mistral Vibe ${agentVersion} depuis les versions de Mistral sur GitHub (${size}) dans son propre dossier et le vérifier avant de l'utiliser : il n'est pas ajouté à votre PATH et ne touche pas à vos propres réglages Vibe. Tweakable le garde ensuite sur les versions de Mistral publiées depuis au moins une semaine, en testant chaque nouvelle version avant de l'utiliser.`,
              `Dies führt Mistral Vibe aus, das eigene Programm von Mistral. Tweakable lädt Mistral Vibe ${agentVersion} aus den Releases von Mistral auf GitHub (${size}) in seinen eigenen Ordner herunter und prüft es vor der Verwendung: Es wird nicht zu deinem PATH hinzugefügt und lässt deine eigenen Vibe-Einstellungen unberührt. Tweakable aktualisiert es danach auf die Releases von Mistral, sobald diese eine Woche alt sind, und testet jede neue Version, bevor es sie verwendet.`,
              `Esto ejecuta Mistral Vibe, el propio programa de Mistral. Tweakable descargará Mistral Vibe ${agentVersion} desde las versiones de Mistral en GitHub (${size}) en su propia carpeta y lo comprobará antes de usarlo: no se añade a tu PATH y no toca tus propios ajustes de Vibe. Después, Tweakable lo mantiene en las versiones de Mistral que llevan una semana publicadas, y prueba cada nueva versión antes de usarla.`,
              `Mistral独自のプログラムであるMistral Vibeを実行します。TweakableはMistral Vibe ${agentVersion}をGitHub上のMistralのリリースから専用のフォルダーにダウンロード（${size}）し、使用前に検査します：PATHには追加されず、ご自身のVibeの設定にも影響しません。その後Tweakableは、公開から1週間経ったMistralのリリースにMistral Vibeを保ち、新しいバージョンを使う前にそれぞれテストします。`,
            )}
          </p>
          <p>
            {context.t(
              "You then sign in with your own Mistral account inside Mistral Vibe: Tweakable opens Mistral's page in your browser, where you confirm the code it shows. A free account allows limited use; a Vibe Pro or Team plan allows more. Mistral's terms apply.",
              "Vous vous connectez ensuite avec votre propre compte Mistral dans Mistral Vibe : Tweakable ouvre la page de Mistral dans votre navigateur, où vous confirmez le code qu'il affiche. Un compte gratuit permet un usage limité ; un forfait Vibe Pro ou Team en permet davantage. Les conditions de Mistral s'appliquent.",
              'Du meldest dich dann in Mistral Vibe mit deinem eigenen Mistral-Konto an: Tweakable öffnet die Seite von Mistral in deinem Browser, wo du den angezeigten Code bestätigst. Ein kostenloses Konto erlaubt eine begrenzte Nutzung, ein Vibe-Pro- oder Team-Abo erlaubt mehr. Es gelten die Bedingungen von Mistral.',
              'Luego inicias sesión con tu propia cuenta de Mistral dentro de Mistral Vibe: Tweakable abre la página de Mistral en tu navegador, donde confirmas el código que muestra. Una cuenta gratuita permite un uso limitado; un plan Vibe Pro o Team permite más. Se aplican los términos de Mistral.',
              'その後、Mistral Vibe内で自分のMistralアカウントでサインインします：TweakableがブラウザーでMistralのページを開くので、そこで表示されるコードを確認します。無料アカウントでは利用が限られ、Vibe ProまたはTeamプランではより多く使えます。Mistralの規約が適用されます。',
            )}
          </p>
        {:else}
          <h3>
            {context.t('Use your Claude subscription', 'Utiliser votre abonnement Claude', 'Dein Claude-Abo verwenden', 'Usa tu suscripción de Claude', 'Claudeサブスクリプションを使う')}
          </h3>
          <p>
            {context.t(
              `This runs Claude Code, Anthropic's own program. Tweakable will download Claude Code ${agentVersion} from Anthropic (npm, about 240 MB) into its own folder: it is not added to your PATH and does not touch your own Claude Code settings. Tweakable then keeps it on Anthropic's stable version, testing each new version before using it.`,
              `Ceci exécute Claude Code, le programme d'Anthropic. Tweakable va télécharger Claude Code ${agentVersion} depuis Anthropic (npm, environ 240 Mo) dans son propre dossier : il n'est pas ajouté à votre PATH et ne touche pas à vos propres réglages Claude Code. Tweakable le garde ensuite sur la version stable d'Anthropic, en testant chaque nouvelle version avant de l'utiliser.`,
              `Dies führt Claude Code aus, das eigene Programm von Anthropic. Tweakable lädt Claude Code ${agentVersion} von Anthropic (npm, etwa 240 MB) in seinen eigenen Ordner herunter: Es wird nicht zu deinem PATH hinzugefügt und lässt deine eigenen Claude-Code-Einstellungen unberührt. Tweakable hält es danach auf der stabilen Version von Anthropic und testet jede neue Version, bevor es sie verwendet.`,
              `Esto ejecuta Claude Code, el propio programa de Anthropic. Tweakable descargará Claude Code ${agentVersion} de Anthropic (npm, unos 240 MB) en su propia carpeta: no se añade a tu PATH y no toca tus propios ajustes de Claude Code. Después, Tweakable lo mantiene en la versión estable de Anthropic, y prueba cada nueva versión antes de usarla.`,
              `Anthropic独自のプログラムであるClaude Codeを実行します。TweakableはClaude Code ${agentVersion}をAnthropicから専用のフォルダーにダウンロード（npm、約240 MB）します：PATHには追加されず、ご自身のClaude Codeの設定にも影響しません。その後Tweakableは、Claude CodeをAnthropicの安定版に保ち、新しいバージョンを使う前にそれぞれテストします。`,
            )}
          </p>
          <p>
            {context.t(
              "You then sign in with your own Claude account (Pro or Max) inside Claude Code. Anthropic's terms apply.",
              "Vous vous connectez ensuite avec votre propre compte Claude (Pro ou Max) dans Claude Code. Les conditions d'Anthropic s'appliquent.",
              'Du meldest dich dann in Claude Code mit deinem eigenen Claude-Konto (Pro oder Max) an. Es gelten die Bedingungen von Anthropic.',
              'Luego inicias sesión con tu propia cuenta de Claude (Pro o Max) dentro de Claude Code. Se aplican los términos de Anthropic.',
              'その後、Claude Code内で自分のClaudeアカウント（ProまたはMax）でサインインします。Anthropicの規約が適用されます。',
            )}
          </p>
        {/if}
        {#if installPhase !== 'unsupported' && installPhase !== 'admin'}
          {#if installPhase === 'failed'}
            <p class="a-term-card-error">
              {context.t(
                `The installation failed: ${installError}`,
                `L'installation a échoué : ${installError}`,
                `Die Installation ist fehlgeschlagen: ${installError}`,
                `La instalación falló: ${installError}`,
                `インストールに失敗しました：${installError}`,
              )}
            </p>
          {/if}
          <button
            class="a-term-install"
            type="button"
            disabled={installPhase === 'installing'}
            onclick={installAgent}>
            {installPhase === 'installing'
              ? context.t(
                  `Installing ${agentName}...`,
                  `Installation ${frOf(agentName)}...`,
                  `${agentName} wird installiert...`,
                  `Instalando ${agentName}...`,
                  `${agentName}をインストールしています...`,
                )
              : installPhase === 'failed'
                ? context.t('Try again', 'Réessayer', 'Erneut versuchen', 'Reintentar', '再試行')
                : context.t(
                    `Download and install ${agentName}`,
                    `Télécharger et installer ${agentName}`,
                    `${agentName} herunterladen und installieren`,
                    `Descargar e instalar ${agentName}`,
                    `${agentName}をダウンロードしてインストール`,
                  )}
          </button>
          {#if installLog}
            <pre class="a-term-log">{installLog}</pre>
          {/if}
        {/if}
      </div>
    {/if}
  </div>
  {#if heldRequest}
    <div class="a-term-held" role="status">
      <p class="a-term-held-text">
        {running
          ? context.t(
              `Your request, to paste once ${agentName} shows its prompt:`,
              `Votre demande, à coller quand ${agentName} affiche son invite :`,
              `Deine Anfrage - füge sie ein, sobald ${agentName} seine Eingabeaufforderung zeigt:`,
              `Tu solicitud, para pegar cuando ${agentName} muestre su prompt:`,
              `${agentName}がプロンプトを表示したら貼り付けるリクエスト：`,
            )
          : context.t(
              `Your request waits until ${agentName} runs:`,
              `Votre demande attend ${frThat(agentName)} soit lancé :`,
              `Deine Anfrage wartet, bis ${agentName} läuft:`,
              `Tu solicitud espera hasta que ${agentName} se ejecute:`,
              `リクエストは${agentName}が起動するまで待機します：`,
            )}
        <span class="a-term-held-quote">{heldRequest}</span>
      </p>
      <button class="a-term-held-paste" type="button" disabled={!running} onclick={pasteHeld}>
        {context.t(`Paste into ${agentName}`, `Coller dans ${agentName}`, `In ${agentName} einfügen`, `Pegar en ${agentName}`, `${agentName}に貼り付け`)}
      </button>
      <button
        class="a-term-held-x"
        type="button"
        title={context.t('Forget this request', 'Oublier cette demande', 'Diese Anfrage vergessen', 'Olvidar esta solicitud', 'このリクエストを削除')}
        aria-label={context.t('Forget this request', 'Oublier cette demande', 'Diese Anfrage vergessen', 'Olvidar esta solicitud', 'このリクエストを削除')}
        onclick={() => (heldRequest = '')}>×</button>
    </div>
  {/if}
  {#if notice}
    <p class="a-term-warn a-term-notice" role="status">{notice}</p>
  {/if}
</section>

<style>
  .a-term {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: #141a1a;
  }
  .a-term-warn {
    flex: 0 0 auto;
    margin: 0;
    padding: 5px 10px;
    font-size: 11.5px;
    line-height: 1.35;
    color: #e8b04a;
    background: #2a2416;
    border-bottom: 1px solid #4a3d1e;
  }
  .a-term-notice {
    border-top: 1px solid #4a3d1e;
    border-bottom: 0;
  }
  /*
   * The held request (an app's "Ask the Assistant…" that could not be pasted
   * yet), under the terminal.
   */
  .a-term-held {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    font-size: 12px;
    color: #e6ecec;
    background: #1f2a2a;
    border-top: 1px solid #34494a;
  }
  .a-term-held-text {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .a-term-held-quote {
    font-style: italic;
    color: #b9c7c7;
  }
  .a-term-held-paste {
    flex: 0 0 auto;
    padding: 4px 10px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    color: #fff;
    background: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 6px;
    cursor: pointer;
  }
  .a-term-held-paste:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .a-term-held-x {
    flex: 0 0 auto;
    padding: 0 4px;
    font: inherit;
    font-size: 16px;
    line-height: 1;
    color: #b9c7c7;
    background: none;
    border: 0;
    cursor: pointer;
  }
  /*
   * Over the stopped agent's last output, bottom-right; above xterm's stacked
   * layers (see the card).
   */
  .a-term-actions {
    position: absolute;
    right: 16px;
    bottom: 14px;
    left: 16px;
    z-index: 10;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: flex-end;
    pointer-events: none;
  }
  .a-term-start,
  .a-term-takeover {
    padding: 6px 14px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    color: #fff;
    background: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 6px;
    cursor: pointer;
    pointer-events: auto;
  }
  .a-term-start:hover {
    background: #a8461f;
  }
  /*
   * The second choice beside Start (take the agent from the app that runs it):
   * outlined, on the terminal's background.
   */
  .a-term-takeover {
    color: #e6eded;
    background: #1b2121;
    border-color: #5a6b6b;
  }
  .a-term-takeover:hover {
    background: #2a3333;
  }
  .a-term-error {
    margin: 0;
    padding: 6px 10px;
    font-size: 12px;
    color: #ffb4a8;
  }
  /*
   * The xterm viewport fills the rest. The host is absolutely positioned inside
   * the flex wrapper so its size never depends on its content: FitAddon sizes
   * the grid from the host (no padding on it, the inset is the margin), and an
   * in-flow host that the grid can push would loop resize -> fit -> resize.
   */
  .a-term-wrap {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
  }
  .a-term-host {
    position: absolute;
    inset: 6px 4px 4px 10px;
    overflow: hidden;
  }
  /* The agent's consent / install card, laid over the (empty) terminal. */
  .a-term-card {
    position: absolute;
    inset: 0;
    /*
     * Above xterm's own stacked layers (its link / helper layers carry a
     * z-index and would otherwise take the clicks meant for the Install
     * button).
     */
    z-index: 10;
    overflow: auto;
    padding: 18px 20px;
    font-size: 13px;
    line-height: 1.45;
    color: #dfe4e3;
    background: #141a1a;
  }
  .a-term-card h3 {
    margin: 0 0 8px;
    font-size: 15px;
    color: #fff;
  }
  .a-term-card p {
    margin: 0 0 10px;
    max-width: 60ch;
  }
  .a-term-card-error {
    color: #ffb4a8;
  }
  /*
   * What the user should weigh before the download: the amber of the
   * "not sandboxed" strip (.a-term-warn).
   */
  .a-term-card-warn {
    color: #e8b04a;
  }
  .a-term-install {
    margin-top: 4px;
    padding: 6px 14px;
    font: inherit;
    font-weight: 600;
    color: #fff;
    background: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 6px;
    cursor: pointer;
  }
  .a-term-install:hover:not(:disabled) {
    background: #a8461f;
  }
  .a-term-install:disabled {
    opacity: 0.6;
    cursor: progress;
  }
  .a-term-log {
    margin: 12px 0 0;
    max-height: 40%;
    overflow: auto;
    padding: 8px 10px;
    font: 11.5px/1.4 ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, monospace;
    white-space: pre-wrap;
    color: #b9c2c0;
    background: #0e1313;
    border-radius: 5px;
  }
  /*
   * xterm normally injects these scrollbar-slider colors in a <style> element
   * our CSP refuses.
   */
  .a-term-host :global(.xterm .xterm-scrollable-element > .scrollbar > .slider) {
    background: rgba(228, 231, 230, 0.22);
  }
  .a-term-host :global(.xterm .xterm-scrollable-element > .scrollbar > .slider:hover) {
    background: rgba(228, 231, 230, 0.36);
  }
  .a-term-host :global(.xterm .xterm-scrollable-element > .scrollbar > .slider.active) {
    background: rgba(228, 231, 230, 0.48);
  }
</style>
