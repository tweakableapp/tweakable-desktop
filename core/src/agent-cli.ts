// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// agent-cli.ts - what every terminal coding-agent CLI shares: the private npm
// install of a pinned version, the Linux, macOS and Windows cage scopes around
// the whole process, its cage env, the shape of a one-session-on-the-machine
// lock, the sign-in callback port, the Developer ID check of a downloaded
// macOS build, the Authenticode check of a downloaded Windows build, and TOML
// strings for config overrides. The per-vendor parts live in claude-code.ts
// (Anthropic's Claude Code), codex.ts (OpenAI's Codex CLI), grok.ts (xAI's
// Grok Build), antigravity.ts (Google's Antigravity) and vibe.ts (Mistral's
// Vibe), each with its own -install / -updates / -check files where it has
// them.
// Electron-free.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { nodeInvocation, type NodeRuntime } from './node-runtime';
import { scrubSecretEnv } from './env-scrub';
import { errorText } from './error-text';
import { copyFileAtomic } from './atomic-file';
import { translator, type Translate } from './i18n';
import type { ContainmentScope } from './containment';
import { windowsPowerShellPath, type HelperNetOpts } from './sandbox';

export interface InstallResult {
  ok: boolean;
  binary?: string;
  error?: string;
}

/**
 * Install one version of an agent CLI with the core's bundled npm (uncaged,
 * like the core's other installs; npm verifies the registry integrity hashes)
 * into `installDir`. Staged into <installDir>.partial-<pid> and renamed into
 * place only once the binary is there, so a cancelled / failed install never
 * looks installed. The staging folder is this process's own: every Tweakable
 * core process shares the tools folder, and a staging (or npm cache) folder
 * shared with another process gets removed under the other's running npm (npm
 * then fails with ENOENT, exit code 254). When another process put the same
 * version in place meanwhile, that install is kept and ours discarded. npm's
 * output is streamed to `onOutput` (the panel shows it) and its error lines end
 * up in the result. The download cache lives inside the staging folder and is
 * removed before the rename (it would otherwise keep a second copy of a few
 * hundred MB).
 */
export function installAgentPackage(opts: {
  installDir: string;
  version: string;
  runtime: NodeRuntime;
  /**
   * npm's argv (after the node / npm-cli prefix) installing into `prefix` with
   * `cacheDir`.
   */
  installArgs: (prefix: string, cacheDir: string) => string[];
  /**
   * The installed binary inside an install folder, or null when it is not
   * there.
   */
  findBinary: (dir: string) => string | null;
  /**
   * Names what is missing when npm succeeded without the binary (e.g.
   * "@scope/pkg-linux-x64").
   */
  missing: string;
  onOutput: (text: string) => void;
  /**
   * Words a failure (the panel's install card shows it); default: English.
   */
  tr?: Translate;
}): Promise<InstallResult> {
  const { installDir, runtime, onOutput } = opts;
  const tr = opts.tr ?? translator('en');
  const already = opts.findBinary(installDir);
  if (already) return Promise.resolve({ ok: true, binary: already });
  const npm = nodeInvocation(runtime, 'npm');
  if (!npm) {
    return Promise.resolve({
      ok: false,
      error: tr.t(
        'the bundled npm is unavailable',
        'le npm intégré est indisponible',
        'das mitgelieferte npm ist nicht verfügbar',
        'el npm incluido no está disponible',
        '同梱のnpmを使用できません',
      ),
    });
  }
  const staging = `${installDir}.partial-${process.pid}`;
  const cacheDir = path.join(staging, NPM_CACHE_DIR);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const env = { ...stringEnv(scrubSecretEnv(process.env)), ...npm.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    const child = spawn(npm.file, [...npm.prefixArgs, ...opts.installArgs(staging, cacheDir)], {
      cwd: staging,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // The tail of npm's output, for its error lines (a failed install prints
    // them last).
    let tail = '';
    const output = (b: Buffer) => {
      const text = b.toString();
      tail = (tail + text).slice(-NPM_OUTPUT_TAIL);
      onOutput(text);
    };
    child.stdout.on('data', output);
    child.stderr.on('data', output);
    const finish = (result: InstallResult) => {
      fs.rmSync(result.ok ? cacheDir : staging, { recursive: true, force: true });
      resolve(result);
    };
    child.on('error', (err) => finish({ ok: false, error: String(err) }));
    child.on('close', (code) => {
      if (code !== 0) {
        const why = npmErrorSummary(tail);
        const error = why
          ? tr.t(
              `npm exited with code ${code}: ${why}`,
              `npm s’est terminé avec le code ${code} : ${why}`,
              `npm wurde mit Code ${code} beendet: ${why}`,
              `npm terminó con el código ${code}: ${why}`,
              `npmが終了コード${code}で終了しました：${why}`,
            )
          : tr.t(
              `npm exited with code ${code}`,
              `npm s’est terminé avec le code ${code}`,
              `npm wurde mit Code ${code} beendet`,
              `npm terminó con el código ${code}`,
              `npmが終了コード${code}で終了しました`,
            );
        return finish({ ok: false, error });
      }
      if (!opts.findBinary(staging)) {
        const missing = opts.missing;
        return finish({
          ok: false,
          error: tr.t(
            `npm did not install ${missing}`,
            `npm n’a pas installé ${missing}`,
            `npm hat ${missing} nicht installiert`,
            `npm no instaló ${missing}`,
            `npmが${missing}をインストールしませんでした`,
          ),
        });
      }
      fs.rmSync(cacheDir, { recursive: true, force: true });
      resolve(commitStagedInstall(staging, installDir, opts.findBinary, opts.missing, tr));
    });
  });
}

/**
 * Move a finished install (`staging`, the binary in it) into `installDir`.
 * Several cores share the tools folder: when another one installed the same
 * version meanwhile, its install is kept and ours dropped - also when it
 * lands, or is already running (Windows refuses to remove it), between our
 * look and our move. A failure is worded by `tr` (the install card shows it).
 */
export function commitStagedInstall(
  staging: string,
  installDir: string,
  findBinary: (dir: string) => string | null,
  missing: string,
  tr: Translate,
): InstallResult {
  const installed = (): InstallResult | null => {
    const binary = findBinary(installDir);
    return binary ? { ok: true, binary } : null;
  };
  const other = installed();
  if (other) {
    fs.rmSync(staging, { recursive: true, force: true });
    return other;
  }
  try {
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.renameSync(staging, installDir);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    const why = errorText(err);
    return (
      installed() ?? {
        ok: false,
        error: tr.t(
          `could not move the install into place: ${why}`,
          `impossible de mettre l’installation en place : ${why}`,
          `die Installation konnte nicht an ihren Platz verschoben werden: ${why}`,
          `no se pudo mover la instalación a su lugar: ${why}`,
          `インストールを所定の場所に移動できませんでした：${why}`,
        ),
      }
    );
  }
  return (
    installed() ?? {
      ok: false,
      error: tr.t(
        `${missing} went missing`,
        `${missing} a disparu`,
        `${missing} ist verschwunden`,
        `${missing} desapareció`,
        `${missing}が見つからなくなりました`,
      ),
    }
  );
}

const NPM_CACHE_DIR = '.npm-cache';
const NPM_OUTPUT_TAIL = 16 * 1024;

/**
 * npm's error lines ("npm error code ENOENT", "npm error path ..."; "npm ERR!"
 * before npm 10) from the tail of its output, as one line for the result -
 * without the pointer to its debug log (that log is in the download cache,
 * removed with the failed install). '' when there are none.
 */
export function npmErrorSummary(output: string): string {
  const lines: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^npm (?:error|ERR!)\s+(.*\S)/.exec(line.trim());
    if (!m || /complete log of this run|[\\/]_logs[\\/]/i.test(m[1])) continue;
    if (!lines.includes(m[1])) lines.push(m[1]);
  }
  const text = lines.slice(0, 5).join(' / ');
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

// ---- One session on the machine ---------------------------------------------
/**
 * A core's hold on an agent that allows one session on the machine at a time
 * (Antigravity: antigravity.ts acquireAntigravitySessionLock): `refresh` it
 * every `refreshEveryMs` while the session runs, `release` it at its end. Both
 * touch the lock only while it is still this hold's: a lock taken over
 * meanwhile is left alone. Another app's user may ask for the session
 * (takeOverAntigravitySession): the holder reads `requestedBy` every
 * `requestCheckEveryMs` and, on an answer, stops its session - which releases
 * the lock.
 */
export interface AgentSessionLock {
  refreshEveryMs: number;
  refresh: (now?: number) => void;
  release: () => void;
  requestCheckEveryMs: number;
  /**
   * The app whose user asked for this session ('' = its name is unknown), or
   * null while nobody did.
   */
  requestedBy: (now?: number) => string | null;
}

/**
 * Taking an agent's session lock: the lock, or the app whose core holds it
 * ('' when that is unknown) and whether that core gives the session up on a
 * request (a core older than the request does not).
 */
export type AgentSessionLockResult =
  { lock: AgentSessionLock } | { heldBy: string; yields: boolean };

// ---- The Linux cage ---------------------------------------------------------
/**
 * An agent CLI runs INSIDE the per-OS cage as a whole process (its own sandbox,
 * if any, covers its shell commands only, and is off). The cage scope = the
 * app's ACTIVE containment scope (the app folder, the core install, the agent's
 * run scratch = its HOME/TMP, any read-only shared folders) PLUS what the
 * program needs to run at all.
 *
 * A vendor's native binary + its shell tool run the system shell and tools, so
 * the system software is readable: measured under our Landlock helper, Claude
 * Code aborts at startup without read access to /proc and /dev/urandom, needs
 * the system libraries + /etc, and writes /dev/null (Codex, a static musl
 * binary, runs in the same scope). That is system software, not user data: the
 * user's files stay unreadable, and nothing outside the app folder, the run
 * scratch and the agent's own config folder is writable.
 */
export const AGENT_LINUX_SYSTEM_READ = ['/usr', '/etc', '/proc', '/dev/urandom'];
/**
 * Top-level system folders that are REAL folders (not the merged-/usr symlinks)
 * on some distros.
 */
export const AGENT_LINUX_SYSTEM_READ_IF_DIR = [
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
];
export const AGENT_LINUX_SYSTEM_WRITE = ['/dev/null'];

/**
 * The Linux cage scope for an agent CLI: the active scope + the system software
 * (read), its install (read), its config folder (read + write), the core-owned
 * folders it must read (`extraRead`: the hook folder, pasted files), and
 * `hosts` = the egress allow-list (the scope's hosts + the vendor's).
 * `isRealDir` is injected so the merged-/usr check is unit-testable.
 */
export function linuxAgentCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    isRealDir: (p: string) => boolean;
    hosts: string[];
  },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  const system = [
    ...AGENT_LINUX_SYSTEM_READ,
    ...AGENT_LINUX_SYSTEM_READ_IF_DIR.filter((p) => extra.isRealDir(p)),
  ];
  return {
    ...base,
    read: dedupe([
      ...base.read,
      ...system,
      extra.installDir,
      extra.configDir,
      ...(extra.extraRead ?? []),
    ]),
    write: dedupe([...base.write, extra.configDir, ...AGENT_LINUX_SYSTEM_WRITE]),
    hosts: extra.hosts,
  };
}

// ---- The macOS cage ---------------------------------------------------------
/**
 * Seatbelt (sandbox.ts macProfile) with the same shape as Linux: the system
 * software readable (the agent's shell tool runs /bin/zsh and the system tools;
 * shells read /etc), the user's files not.
 * Measured with Claude Code and Codex: both start with only /usr/lib, but their
 * shell tools need the rest. Still DENIED there (measured): the user's home +
 * ~/.ssh, the Keychain (system.sb grants none of its services: logins stay in
 * the config folder - like Linux), the clipboard (pbpaste / pbcopy /
 * osascript), `open` + LaunchServices, `launchctl submit`, the ssh-agent
 * socket, direct network (DNS and raw IPs). /private/var/select = the /bin/sh
 * choice.
 */
export const AGENT_MAC_SYSTEM_READ = [
  '/bin',
  '/sbin',
  '/usr',
  '/private/etc',
  '/private/var/select',
];

/**
 * The macOS cage scope for an agent CLI: the Linux shape with the macOS system
 * folders, plus the selected developer folder (`xcode-select -p`: the Command
 * Line Tools or Xcode's) so git & co run from there directly; `hosts` = the
 * egress allow-list (the scope's hosts + the vendor's).
 */
export function macAgentCageScope(
  base: ContainmentScope,
  extra: {
    installDir: string;
    configDir: string;
    extraRead?: string[];
    developerDir?: string | null;
    hosts: string[];
  },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  return {
    ...base,
    read: dedupe([
      ...base.read,
      ...AGENT_MAC_SYSTEM_READ,
      ...(extra.developerDir ? [extra.developerDir] : []),
      extra.installDir,
      extra.configDir,
      ...(extra.extraRead ?? []),
    ]),
    write: dedupe([...base.write, extra.configDir]),
    hosts: extra.hosts,
  };
}

/**
 * An agent's egress allow-list: the active scope's hosts + the vendor's own.
 */
export function withVendorHosts(
  scopeHosts: readonly string[],
  vendorHosts: readonly string[],
): string[] {
  return [...new Set([...scopeHosts, ...vendorHosts])];
}

/**
 * `file` when it is there as a plain file (an agent's installed binary), else
 * null.
 */
export function fileOrNull(file: string): string | null {
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/**
 * The Windows cage scope (the AppContainer) for an agent CLI: the active scope
 * + its install (read; read-only, which also keeps a self-update out), its
 * config folder (read + write: its login and settings) and the core-owned
 * folders it must read (the hook folder, pasted files); `hosts` = the egress
 * allow-list (the scope's hosts + the vendor's). No system folders to add:
 * an AppContainer reads them already.
 */
export function winAgentCageScope(
  base: ContainmentScope,
  extra: { installDir: string; configDir: string; extraRead?: string[]; hosts: string[] },
): ContainmentScope {
  const dedupe = (a: string[]) => [...new Set(a)];
  return {
    ...base,
    read: dedupe([...base.read, extra.installDir, extra.configDir, ...(extra.extraRead ?? [])]),
    write: dedupe([...base.write, extra.configDir]),
    hosts: extra.hosts,
  };
}

/**
 * macOS: the Seatbelt options (sandbox.ts macProfile) of every caged agent
 * CLI, session or self-test: no network but `port` (its egress broker, or the
 * self-test's fake API) and the core's own sockets' folders (`allowUnix`),
 * and its processes may signal each other - an agent must stop the commands
 * it started (Esc, a timeout, its own end), which the profile's `(target
 * self)` alone refuses, in or out of the command's own process group.
 * `allowLoopbackListen`: the two cases sandbox.ts HelperNetOpts
 * names, nobody else.
 */
export function macAgentProfileOpts(
  port: number,
  allowUnix: string[],
  allowLoopbackListen = false,
): HelperNetOpts {
  return {
    denyTcp: true,
    allowTcpPorts: [port],
    allowUnix,
    allowLoopbackListen,
    signalSameSandbox: true,
  };
}

/**
 * macOS: the folder to put FIRST on a caged agent's PATH - the developer
 * folder's usr/bin. /usr/bin/git & co are xcrun stubs that write a cache into
 * the user's own temp folder (outside the cage: "couldn't create cache file" on
 * every call, measured); the real tools work caged.
 */
export function macAgentDeveloperBin(developerDir: string | null | undefined): string | null {
  return developerDir ? path.join(developerDir, 'usr', 'bin') : null;
}

// ---- Who signed a downloaded build (macOS) ----------------------------------
/**
 * The code requirement a vendor's downloaded macOS build must satisfy: signed
 * through Apple's Developer ID chain (its CA + a Developer ID Application
 * leaf) by the vendor's team - an unsigned, tampered or other-team file
 * fails.
 */
export function macDeveloperIdRequirement(teamId: string): string {
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error(`not an Apple team id: ${teamId}`);
  return (
    'anchor apple generic' +
    ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
    ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
    ` and certificate leaf[subject.OU] = "${teamId}"`
  );
}

/**
 * The argv of `codesign` checking `file` against macDeveloperIdRequirement.
 */
export function macSignerArgs(file: string, teamId: string): string[] {
  return ['--verify', '--strict', `-R=${macDeveloperIdRequirement(teamId)}`, file];
}

const CODESIGN = '/usr/bin/codesign';

/**
 * macOS: is `file` signed by `vendor`'s team (codesign, well under a second)?
 * Null = it is, else why not (worded by `tr`).
 */
export function checkMacSigner(
  file: string,
  teamId: string,
  vendor: string,
  tr: Translate,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(CODESIGN, macSignerArgs(file, teamId), { timeout: 60_000 }, (err, _out, stderr) => {
      if (!err) return resolve(null);
      const said = String(stderr || err.message)
        .trim()
        .split('\n')
        .pop();
      resolve(
        tr.t(
          `it is not signed by ${vendor} (Developer ID ${teamId}): ${said}`,
          `le fichier n’est pas signé par ${vendor} (Developer ID ${teamId}) : ${said}`,
          `die Datei ist nicht von ${vendor} signiert (Developer ID ${teamId}): ${said}`,
          `no está firmado por ${vendor} (Developer ID ${teamId}): ${said}`,
          `${vendor}による署名がありません（Developer ID ${teamId}）：${said}`,
        ),
      );
    });
  });
}

// ---- Who signed a downloaded Windows build ----------------------------------
// Authenticode, read by the system's Windows PowerShell: the signature must be
// Valid (Windows checks the chain up to a trusted root and the file's hash),
// and its signer's subject must name the vendor - exactly one CN and one O,
// both equal to the expected name. The names, not a thumbprint: a renewed
// certificate keeps them. The issuing CA is not pinned (a renewal may come
// from another one). Used by grok-install.ts (X Corp.) and
// antigravity-install.ts (Google LLC).

/**
 * The PowerShell that reads a file's Authenticode signature: its status, then
 * its signer's subject, one per line. The file comes in through
 * TWEAKABLE_SIGNED_FILE (no quoting); plain strings only, so it also runs in
 * PowerShell's Constrained Language Mode.
 */
const WIN_SIGNATURE_SCRIPT =
  '$s = Get-AuthenticodeSignature -LiteralPath $env:TWEAKABLE_SIGNED_FILE; ' +
  '[string]$s.Status; [string]$s.SignerCertificate.Subject';

/**
 * The attributes of a distinguished name ("CN=X Corp., O=X Corp., C=US"), a
 * quoted value kept whole (quotes removed); an attribute given twice keeps
 * every value.
 */
export function parseDistinguishedName(dn: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const parts: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of dn) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    out.set(key, [...(out.get(key) ?? []), value]);
  }
  return out;
}

/**
 * Judge WIN_SIGNATURE_SCRIPT's output (pure, for the tests): null = a valid
 * signature by `signer` (its CN and O), else why not, naming `vendor`
 * (worded by `tr`).
 */
export function judgeWinSignature(
  output: string,
  signer: string,
  vendor: string,
  tr: Translate,
): string | null {
  const [status = '', subject = ''] = output
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  if (status.trim() !== 'Valid') {
    const said =
      status.trim() ||
      tr.t('no answer', 'aucune réponse', 'keine Antwort', 'sin respuesta', '応答なし');
    return tr.t(
      `its signature is not valid (${said})`,
      `la signature du fichier n’est pas valide (${said})`,
      `die Signatur der Datei ist ungültig (${said})`,
      `su firma no es válida (${said})`,
      `署名が有効ではありません（${said}）`,
    );
  }
  const dn = parseDistinguishedName(subject.trim());
  const only = (key: string) => {
    const v = dn.get(key);
    return v?.length === 1 ? v[0] : null;
  };
  if (only('CN') !== signer || only('O') !== signer) {
    const said =
      subject.trim() ||
      tr.t('no signer', 'aucun signataire', 'kein Signierer', 'sin firmante', '署名者なし');
    return tr.t(
      `it is not signed by ${vendor} (${signer}): ${said}`,
      `le fichier n’est pas signé par ${vendor} (${signer}) : ${said}`,
      `die Datei ist nicht von ${vendor} signiert (${signer}): ${said}`,
      `no está firmado por ${vendor} (${signer}): ${said}`,
      `${vendor}による署名がありません（${signer}）：${said}`,
    );
  }
  return null;
}

/**
 * A code signature check of a downloaded binary: null when it passed, else
 * why not (worded by `tr`: the install card shows it).
 */
export type SignerCheck = (file: string, tr: Translate) => Promise<string | null>;

/**
 * The signature check a download for `buildFor` gets by default: the system's
 * own check, run only on that system (macOS: `codesign`; Windows:
 * Authenticode), none for a build of another system or for Linux (whose
 * builds carry no signature).
 */
export function defaultSignerCheck(
  buildFor: 'darwin' | 'win32' | 'linux',
  checks: { mac: SignerCheck; win: SignerCheck },
): SignerCheck | null {
  if (buildFor !== process.platform) return null;
  return buildFor === 'darwin' ? checks.mac : buildFor === 'win32' ? checks.win : null;
}

/**
 * Windows: is `file` signed by `signer` (Get-AuthenticodeSignature through
 * the system's Windows PowerShell, ~1 s; a 268 MB file a little more)? Null
 * = it is, else why not (worded by `tr`).
 */
export function checkWinSigner(
  file: string,
  signer: string,
  vendor: string,
  tr: Translate,
): Promise<string | null> {
  const powershell = windowsPowerShellPath();
  const encoded = Buffer.from(WIN_SIGNATURE_SCRIPT, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        timeout: 60_000,
        windowsHide: true,
        env: { ...process.env, TWEAKABLE_SIGNED_FILE: file },
      },
      (err, stdout) => {
        if (err) {
          const why = errorText(err);
          return resolve(
            tr.t(
              `its signature could not be read: ${why}`,
              `la signature du fichier n’a pas pu être lue : ${why}`,
              `die Signatur der Datei konnte nicht gelesen werden: ${why}`,
              `no se pudo leer su firma: ${why}`,
              `署名を読み取れませんでした：${why}`,
            ),
          );
        }
        resolve(judgeWinSignature(String(stdout), signer, vendor, tr));
      },
    );
  });
}

// ---- Signing in OUTSIDE the cage (macOS) ------------------------------------
// Codex and Grok open the browser themselves through LaunchServices, which
// crashes them inside the cage (SIGSEGV - measured with both). So a caged agent
// that is signed out first runs its OWN sign-in command UNCAGED, in a fresh
// core-owned folder (<dataRoot>/<prefix>*: nothing the agent could have written
// is read), and the core then MOVES the login file it wrote into the agent's
// config folder (never reading it). codex.ts / grok.ts hold each one's command.

/**
 * Remove the sign-in folders (<dataRoot>/<prefix>*) a core left behind when it
 * quit during a sign-in - only past `maxAgeMs`, so another core's (sharing the
 * data root) running sign-in is never touched. Returns the folders removed.
 */
export function removeStaleLoginDirs(
  dataRoot: string,
  prefix: string,
  now: number = Date.now(),
  maxAgeMs: number = 60 * 60 * 1000,
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dataRoot);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const dir = path.join(dataRoot, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      /* gone meanwhile */
    }
  }
  return removed;
}

/**
 * Move a finished sign-in's login file (`fileName` in `loginHome`) into the
 * agent's config folder: true when there was one (a plain file - a symlink or
 * nothing = no move). The core never reads it; an older login there is
 * replaced; owner-only. `loginHome` is removed either way.
 */
export function moveLoginFile(loginHome: string, configDir: string, fileName: string): boolean {
  const from = path.join(loginHome, fileName);
  try {
    if (!fs.lstatSync(from).isFile()) return false;
    fs.mkdirSync(configDir, { recursive: true });
    const to = path.join(configDir, fileName);
    try {
      fs.renameSync(from, to);
    } catch {
      // Another volume: copy (in one step, a link at `to` replaced, never
      // written through), then drop the original.
      copyFileAtomic(from, to);
    }
    fs.chmodSync(to, 0o600);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(loginHome, { recursive: true, force: true });
  }
}

/**
 * `raw` as a URL when it may be an agent's sign-in page for the user's
 * browser at all: plain https, no user or password in it, the default port,
 * of a sane length; else null. Each agent's own check then wants its
 * vendor's host and path (isClaudeSignInUrl, isCodexSignInUrl, ...).
 */
export function plainHttpsUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || raw.length > 4000) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port !== '') return null;
  return u;
}

/**
 * The core opens at most one agent sign-in page in this long (an agent - or a
 * screen redrawn - asking again and again opens no flood of browser tabs).
 */
export const SIGN_IN_OPEN_INTERVAL_MS = 3000;

/**
 * What a keystroke means at the panel's "Press Enter to sign in" prompt (the
 * sign-in opens the browser at once, so the panel asks first): 'go' (Enter),
 * 'cancel' (Ctrl+C), else null (ignored).
 */
export function signInPromptKey(data: string): 'go' | 'cancel' | null {
  if (data.includes('\x03')) return 'cancel';
  if (/[\r\n]/.test(data)) return 'go';
  return null;
}

/**
 * The env additions for a caged agent CLI: the egress broker's proxy vars (its
 * only network path), the agent's run scratch as HOME / TMP (the user's home is
 * outside the cage), and npm lifecycle scripts off for the commands it runs -
 * the same rule as the `run` tool (agent-run.ts childEnv): unreviewed install
 * scripts do not run in the agent's cage; the full install runs at Apply.
 */
export function agentCageEnv(
  proxyEnv: Record<string, string>,
  scratchDir: string,
): Record<string, string> {
  return {
    ...proxyEnv,
    HOME: scratchDir,
    TMPDIR: scratchDir,
    npm_config_ignore_scripts: 'true',
  };
}

/**
 * Windows: the temp folder a program in the AppContainer falls back to - the
 * system temp folder, which in an AppContainer is
 * %LOCALAPPDATA%\Packages\<profile>\AC\Temp - and the cage points
 * LOCALAPPDATA into the run scratch, where it does not exist. Grok 1.0.97,
 * for one: its per-session folder is a hard-coded /tmp\sessions\<id> (the
 * drive root: denied in the cage), so it falls back there, and without the
 * folder EVERY tool call fails ("workspace session not found"). The core
 * creates it before each start of a caged agent (Grok, Antigravity;
 * `profile` = sandbox.ts winProfileName of the cage scope).
 */
export function agentWinTempDir(scratchDir: string, profile: string): string {
  return path.join(scratchDir, 'AppData', 'Local', 'Packages', profile, 'AC', 'Temp');
}

/**
 * The local port a sign-in URL sends the browser back to (the agent's OAuth
 * callback listener: redirect_uri=http://localhost:<port>/... or
 * http://127.0.0.1:<port>/...), or null when the URL has no loopback http
 * redirect (e.g. the vendor's own paste-the-code page). The caller first checks
 * that the URL is the vendor's sign-in page. In the empty-netns cage the core
 * relays that port into the namespace (callback-relay.ts).
 */
export function loopbackRedirectPort(signInUrl: string): number | null {
  let redirect: string | null;
  try {
    redirect = new URL(signInUrl).searchParams.get('redirect_uri');
  } catch {
    return null;
  }
  if (!redirect) return null;
  let r: URL;
  try {
    r = new URL(redirect);
  } catch {
    return null;
  }
  if (r.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(r.hostname)) return null;
  const port = Number(r.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * A TOML basic string ("...") holding `s` exactly, for a config override on an
 * agent's command line (Codex's `-c key=value` parses the value as TOML).
 * JSON's string escapes are valid TOML, except that TOML also forbids a raw DEL
 * (U+007F), which JSON leaves as is.
 */
export function tomlString(s: string): string {
  return JSON.stringify(s).replace(/\u007f/g, '\\u007F');
}

/**
 * The terminal agents' contract (assets/agent-cli-instructions.md) for one
 * agent: `terminal` = the mode's name in Settings > AI, `vendor` = whose hosts
 * its network reaches.
 */
export function agentCliInstructions(
  template: string,
  agent: { terminal: string; vendor: string },
): string {
  return template
    .replace(/\{\{terminal\}\}/g, agent.terminal)
    .replace(/\{\{vendor\}\}/g, agent.vendor);
}
