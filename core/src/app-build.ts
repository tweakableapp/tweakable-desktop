// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// app-build.ts - build the full-stack app payload.
//
// FRAMEWORK-NEUTRAL BUILD (the core <-> app contract, v1). This file does not
// know which framework the app uses. To run the app, the core (a) ensures the
// app's dependencies are installed and (b) runs the app's OWN declared build
// command (manifest `build.command`, e.g. "npm run build" -> the SvelteKit
// starter's package.json runs `svelte-kit sync && vite build`).
// The framework-specific steps (svelte-kit sync, the vite invocation, the
// adapter) live in the APP's build script, not here - so a React app that
// declares its own build command builds through exactly the same seam. The
// built server entry is the app's business too (declared as manifest
// `server.entry`, read on the run side by the app's electron/main.cjs).
// All of this runs on the CORE's bundled node (musl-linked on Linux;
// native/node/, node-runtime.ts), so the user needs no system node.
//
// THE BUILD RUNS IN THE DIST TREE, NOT THE WORK TREE. The dir we build in
// (buildDir) is the core-owned dist tree, whose source was materialized ONLY
// from an APPROVED commit + whose node_modules come ONLY from `npm ci` on that
// commit's lockfile (npmInstallArgs; a lockfile-less fresh template bootstraps
// once with `npm install`). `npm ci` is STRICT + fail-closed: it installs
// exactly the reviewed, integrity-pinned lockfile and errors on a
// package.json/lockfile mismatch, so a dep change whose lockfile was never
// updated/reviewed cannot silently resolve a fresh version from the registry at
// build time. So build-time code (vite.config / svelte.config / npm
// postinstall) can only ever be APPROVED code - a caged agent cannot get an
// unreviewed build hook to run here. Building in the work tree the agent writes
// to, or `npm install` (which reconciles unreviewed versions), would re-open
// exactly that hole.
//
// UNCONFINED, deliberately: this is the core provisioning the app to run (like
// `npm ci` + `build` on deploy), not the agent's tools. The agent's own edits +
// `run` tool stay caged (agent-run.ts); the app itself is unconfined by design,
// bounded by the human approval gate, not a sandbox.
//
// On Linux the bundled node is launched THROUGH its musl loader with an
// explicit --library-path (it links only the bundled libs). npm lifecycle
// scripts and vite's own `#!/usr/bin/env node` shebang, however, look up a bare
// `node` on PATH - which the bundled runtime is not. So we drop a tiny `node`
// shim (that re-execs the bundled node) into a scratch bin dir and put it first
// on PATH, making bare `node` work for every child process of the build.
//==============================================================================

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveNodeRuntime,
  nodeInvocation,
  NODE_PROGRAMS,
  execPathEnv,
  writeNodeShim,
  type NodeRuntime,
} from './node-runtime';
import { scrubSecretEnv } from './env-scrub';
import { quotedNames, type Translate, translator } from './i18n';
import {
  missingToolchainPieces,
  resolveBuildToolchain,
  writeToolchainShims,
} from './build-toolchain';
import {
  scanNativeAddons,
  glibcLinkedAmong,
  isForeignLibcPackage,
  type GlibcLinkedAddon,
} from './elf-needed';

export type BuildLogLevel = 'info' | 'warn' | 'error';
export interface BuildDeps {
  /**
   * The dir to build IN: the core-owned dist tree, holding the approved source
   * materialized from an approved commit. npm install + vite build run here,
   * with cwd = buildDir. NOT the work tree the agent edits.
   */
  buildDir: string;
  installDir: string;
  /**
   * A CORE-ONLY scratch dir OUTSIDE the app payload AND outside every cage
   * scope (core passes buildScratchDir). The node shim + npm/node caches live
   * here. It must NEVER be the agent's scratch (runScratchDir): this dir feeds
   * the UNCONFINED build's PATH, so a caged agent that could write it would get
   * a swapped `node` shim executed unconfined at the next build.
   */
  scratchDir: string;
  /**
   * Where zig keeps its build cache (musl + libc++ compiled from source on
   * first use - see build-toolchain.ts): a per-user, core-owned dir shared by
   * every app. Defaults to a dir under scratchDir (per app) when not given.
   */
  toolCacheDir?: string;
  onLog: (level: BuildLogLevel, message: string) => void;
  /**
   * The language of a failure's `reason` (shown to the user: the recovery
   * dialog, the crash banner); the log line of the same failure stays
   * English.
   */
  context: Translate;
  /**
   * The dev-server runtime (runtime-mode.ts 'dev'): when true, only ensure
   * dependencies are installed (npm ci if the lockfile changed) and SKIP
   * `svelte-kit sync` + `vite build`. The app then runs on a `vite dev` server
   * (which transforms on demand + regenerates .svelte-kit itself), so there is
   * no prod build to produce. Still runs entirely on approved `dist/` (the
   * airgap is unchanged - only the runtime differs). Default false = the
   * production built-server path.
   */
  provisionOnly?: boolean;
}

export interface BuildResult {
  ok: boolean;
  reason?: string;
  /**
   * Set when the dependency install failed because a package needed to COMPILE
   * native code on this machine (node-gyp) - the structured cause the shell
   * renders in the user's language (see explainNativeInstallFailure for the
   * text that goes into `reason`).
   */
  nativeBuild?: NativeBuildFailure;
}

// --- Native (node-gyp) dependency install failures: the "pre-flight message".
//     On Windows and macOS the app runs on the bundled node with NO C/C++
//     toolchain, so a user-added dependency that compiles at install (a
//     `binding.gyp` + an install script) fails `npm ci` at Apply on most
//     machines - which would otherwise surface as a raw exit code plus a
//     misleading "lockfile out of sync" hint. Here the core (1) recognizes the
//     failure from npm's output and the half-installed node_modules, (2) probes
//     the machine for a C compiler + Python, and (3) tells the user plainly
//     what happened and what their options are.
// On LINUX the Core goes further (build-toolchain.ts): the Apply build compiles
// with the Core's BUNDLED musl toolchain (zig + python + make + the node
// headers) and the host compiler is never consulted, so a compile failure there
// is a real build error, and the probe of the host's tools is irrelevant (it is
// still recorded, never shown). After a successful install the ELF NEEDED guard
// (elf-needed.ts) refuses any addon linked against glibc.

export interface BuildToolsProbe {
  /**
   * The compiler / python executable found on PATH (or via vswhere on Windows),
   * else null.
   */
  compiler: string | null;
  python: string | null;
}

export interface NativeBuildFailure {
  /**
   * The native package(s) whose build failed (best effort; may be empty when
   * only npm's generic node-gyp lines identified the failure).
   */
  packages: string[];
  platform: NodeJS.Platform;
  compiler: string | null;
  python: string | null;
  /**
   * Linux only. 'bundled' = the Core's own musl toolchain compiled it, so the
   * failure is a build error in the package (or a package that cannot build for
   * musl); 'missing' = this Core has no toolchain extracted (a dev checkout
   * whose native binaries are not fetched), so nothing could compile. Absent on
   * Windows/macOS, where node-gyp uses the host toolchain.
   */
  toolchain?: 'bundled' | 'missing';
  /**
   * Linux only: the install SUCCEEDED but installed/produced addon(s) linked
   * against glibc (a glibc-only prebuilt npm picked regardless of the musl
   * runtime, or a host-built one). Apply is refused: such an addon loads only
   * by accident in the musl node.
   */
  glibcLinked?: GlibcLinkedAddon[];
}

/**
 * Find the first of `names` that exists as an executable file in a PATH-like
 * list of dirs.
 * Pure fs (no spawning). Windows names should carry their extension (cl.exe,
 * python.exe).
 */
export function findOnPath(names: string[], pathEnv: string | undefined): string | null {
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * Windows: locate a Visual Studio C++ toolset through vswhere (installed with
 * any VS/Build Tools since 2017 at a fixed path). Resolves the installation
 * path, or null. Never rejects.
 */
function probeVswhere(): Promise<string | null> {
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const vswhere = path.join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) return Promise.resolve(null);
  const args = [
    '-latest',
    '-products',
    '*',
    '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property',
    'installationPath',
  ];
  return new Promise((resolve) => {
    execFile(vswhere, args, { timeout: 5000, windowsHide: true }, (err, stdout) => {
      const out = (stdout ?? '').toString().trim();
      resolve(!err && out ? out : null);
    });
  });
}

/**
 * Probe the machine for what node-gyp needs: a C/C++ compiler and Python 3.
 * `pathEnv` / `platform` are injectable for tests; production callers pass
 * nothing.
 */
export async function probeBuildTools(
  opts: {
    pathEnv?: string;
    platform?: NodeJS.Platform;
    vswhere?: () => Promise<string | null>;
  } = {},
): Promise<BuildToolsProbe> {
  const platform = opts.platform ?? process.platform;
  const pathEnv = opts.pathEnv ?? process.env.PATH;
  if (platform === 'win32') {
    const compiler =
      findOnPath(['cl.exe'], pathEnv) ?? (await (opts.vswhere ?? probeVswhere)()) ?? null;
    const python = findOnPath(['python3.exe', 'python.exe', 'py.exe'], pathEnv);
    return { compiler, python };
  }
  return {
    compiler: findOnPath(['cc', 'gcc', 'clang'], pathEnv),
    python: findOnPath(['python3', 'python'], pathEnv),
  };
}

/**
 * The install-output lines that mean "a native addon was being compiled". `gyp
 * ERR!` is node-gyp's own prefix; the others are the usual wrappers
 * (prebuild-install / node-pre-gyp fall back to node-gyp when no prebuilt
 * matches this OS/arch/libc).
 */
const NATIVE_BUILD_MARKERS =
  /gyp ERR!|node-gyp|node-pre-gyp|prebuild-install|binding\.gyp|cmake-js/i;
/**
 * The package whose lifecycle script failed - npm prints `npm error command
 * failed` + `... cwd <dir>/node_modules/<pkg>`; node-gyp prints `gyp ERR! cwd
 * <dir>/node_modules/<pkg>`.
 */
const CWD_LINE = /\bcwd\s+(.+?)[\r\n]*$/;

function packageNameFromDir(dir: string): string | null {
  const parts = dir.replace(/\\/g, '/').split('/node_modules/');
  if (parts.length < 2) return null;
  const rel = parts[parts.length - 1].replace(/\/+$/, '');
  return rel || null; // keeps @scope/name intact
}

/**
 * Resolve the package a build directory belongs to. A registry dependency
 * compiles under node_modules/<pkg>, so its name is in the path
 * (packageNameFromDir). A `file:`/linked dependency (or any package that
 * compiles in place) builds in its OWN source dir, OUTSIDE node_modules - the
 * path carries no package name, but node-gyp's cwd IS that package's root, so
 * its package.json `name` is right there. Without this a `#error`-at-compile
 * failure in such a package would be attributed to nobody and the panel would
 * fall back to the generic "A dependency ..." wording. Best effort: a
 * missing/unreadable/nameless package.json yields null.
 */
function packageNameFromBuildDir(dir: string): string | null {
  const viaPath = packageNameFromDir(dir);
  if (viaPath) return viaPath;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      name?: unknown;
    };
    return typeof pkg.name === 'string' && pkg.name ? pkg.name : null;
  } catch {
    return null;
  }
}

/**
 * Packages in node_modules (top level + one scope level) that carry a
 * `binding.gyp` AND declare an install-time script - i.e. would compile at
 * install. npm extracts the tree BEFORE running lifecycle scripts, so after a
 * failed `npm ci` the offending package is on disk to inspect.
 */
function nativePackagesInTree(nodeModules: string): string[] {
  const found: string[] = [];
  const inspect = (pkgDir: string, name: string) => {
    if (!fs.existsSync(path.join(pkgDir, 'binding.gyp'))) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      if (scripts.install || scripts.postinstall || scripts.preinstall) found.push(name);
    } catch {
      // unreadable package.json - skip
    }
  };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(nodeModules, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(nodeModules, e.name);
    if (e.name.startsWith('@')) {
      let scoped: fs.Dirent[];
      try {
        scoped = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of scoped)
        if (s.isDirectory()) inspect(path.join(dir, s.name), `${e.name}/${s.name}`);
    } else {
      inspect(dir, e.name);
    }
  }
  return found.sort();
}

/**
 * Decide whether a failed dependency install was a NATIVE build failure, from
 * npm's captured output + the (partially) installed tree. Returns the package
 * names it could attribute (possibly empty), or null when nothing points at a
 * native compile (an ordinary npm failure - lockfile mismatch, network, ...).
 */
export function detectNativeInstallFailure(buildDir: string, npmOutput: string): string[] | null {
  const fromOutput = new Set<string>();
  let sawMarker = false;
  for (const rawLine of npmOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (NATIVE_BUILD_MARKERS.test(line)) sawMarker = true;
    const m = CWD_LINE.exec(line);
    if (m) {
      const name = packageNameFromBuildDir(m[1].trim());
      if (name) fromOutput.add(name);
    }
  }
  if (!sawMarker) return null;
  const inTree = new Set(nativePackagesInTree(path.join(buildDir, 'node_modules')));
  // Prefer the packages npm/node-gyp itself named; the tree scan corroborates
  // and fills gaps (a cwd line pointing at a non-native package - e.g. a
  // wrapper script - is kept only if it also has a binding.gyp, unless it is
  // the only attribution we have).
  const named = [...fromOutput].filter((n) => inTree.size === 0 || inTree.has(n));
  const packages = named.length > 0 ? named : [...fromOutput, ...inTree];
  return [...new Set(packages)].sort();
}

/**
 * The plain-language explanation, in `context`'s language: the build `reason`
 * the recovery dialog shows (the user's language) and the build log reads
 * (English - buildAppServer logs it with translator('en'), and the assistant
 * receives the log on "Ask the assistant to fix it"); the shell renders the
 * same facts from the structured NativeBuildFailure.
 */
export function explainNativeInstallFailure(context: Translate, f: NativeBuildFailure): string {
  const alternative = context.t(
    'The usual fix: ask the assistant to replace it with a pure-JavaScript package (or a Node built-in) that does the same job - no compiler needed and the app stays portable.',
    "La solution habituelle : demander à l'assistant de le remplacer par un paquet en pur JavaScript (ou un module intégré de Node) qui fait la même chose - aucun compilateur n'est nécessaire et l'application reste portable.",
    'Die übliche Lösung: Bitte den Assistenten, es durch ein Paket in reinem JavaScript (oder ein eingebautes Node-Modul) zu ersetzen, das dasselbe leistet - kein Compiler nötig, und die App bleibt portabel.',
    'La solución habitual: pedirle al asistente que lo reemplace por un paquete en JavaScript puro (o un módulo integrado de Node) que haga lo mismo - no hace falta compilador y la app sigue siendo portable.',
    '通常の解決策：同じ機能を持つ純粋なJavaScriptのパッケージ（またはNodeの組み込みモジュール）に置き換えるよう、アシスタントに依頼してください。コンパイラーは不要で、アプリの移植性も保たれます。',
  );
  if (f.glibcLinked && f.glibcLinked.length > 0) {
    // The NEEDED guard (Linux): the install worked, the result is unusable by
    // design. The addons as each language lists them (its own quotes).
    const many = f.glibcLinked.length > 1;
    const list = {
      en: f.glibcLinked
        .map((g) => `"${g.package}" (${g.file}: ${g.sonames.join(', ')})`)
        .join(', '),
      fr: f.glibcLinked
        .map((g) => `« ${g.package} » (${g.file} : ${g.sonames.join(', ')})`)
        .join(', '),
      de: f.glibcLinked
        .map((g) => `„${g.package}“ (${g.file}: ${g.sonames.join(', ')})`)
        .join(', '),
      es: f.glibcLinked
        .map((g) => `“${g.package}” (${g.file}: ${g.sonames.join(', ')})`)
        .join(', '),
      ja: f.glibcLinked
        .map((g) => `「${g.package}」（${g.file}：${g.sonames.join('、')}）`)
        .join('、'),
    };
    return context.t(
      `The install succeeded, but it left native addon${many ? 's' : ''} linked against the system C library (glibc): ${list.en}. The app runs on the bundled Node, which is musl-linked, so such an addon loads only by accident and can crash - the change was not applied. ${alternative} A package that publishes musl prebuilds also works.`,
      `L'installation a réussi, mais elle a laissé ${many ? 'des modules natifs liés' : 'un module natif lié'} à la bibliothèque C du système (glibc) : ${list.fr}. L'application tourne sur le Node intégré, lié à musl, donc un tel module ne se charge que par accident et peut planter - le changement n'a pas été appliqué. ${alternative} Un paquet qui publie des versions précompilées pour musl fonctionne aussi.`,
      `Die Installation war erfolgreich, hat aber ${many ? 'native Addons hinterlassen, die' : 'ein natives Addon hinterlassen, das'} gegen die C-Bibliothek des Systems (glibc) gelinkt ${many ? 'sind' : 'ist'}: ${list.de}. Die App läuft auf dem mitgelieferten Node, das gegen musl gelinkt ist, daher lädt ein solches Addon nur zufällig und kann abstürzen - die Änderung wurde nicht übernommen. ${alternative} Ein Paket, das vorkompilierte musl-Builds veröffentlicht, funktioniert ebenfalls.`,
      `La instalación se completó, pero dejó ${many ? 'complementos nativos enlazados' : 'un complemento nativo enlazado'} con la biblioteca C del sistema (glibc): ${list.es}. La app se ejecuta en el Node incluido, que está enlazado con musl, así que un complemento así solo se carga por casualidad y puede fallar - el cambio no se aplicó. ${alternative} Un paquete que publique versiones precompiladas para musl también funciona.`,
      `インストールは成功しましたが、システムのCライブラリ（glibc）にリンクされた${many ? '複数の' : ''}ネイティブアドオンが残りました：${list.ja}。アプリは同梱のNode（muslリンク）で動作するため、このようなアドオンは偶然にしか読み込まれず、クラッシュする可能性があります。そのため、変更は適用されませんでした。${alternative}musl向けのビルド済みバイナリを公開しているパッケージも使えます。`,
    );
  }
  const names = quotedNames(f.packages);
  // What must be compiled: the sentence's start, which every case below goes
  // on from.
  const need =
    f.packages.length > 1
      ? context.t(
          `The packages ${names.en} need to be compiled on this machine (node-gyp)`,
          `Les paquets ${names.fr} doivent être compilés sur cet ordinateur (node-gyp)`,
          `Die Pakete ${names.de} müssen auf diesem Computer kompiliert werden (node-gyp)`,
          `Los paquetes ${names.es} deben compilarse en este equipo (node-gyp)`,
          `パッケージ${names.ja}はこのコンピューターでのコンパイル（node-gyp）が必要です`,
        )
      : f.packages.length === 1
        ? context.t(
            `The package ${names.en} needs to be compiled on this machine (node-gyp)`,
            `Le paquet ${names.fr} doit être compilé sur cet ordinateur (node-gyp)`,
            `Das Paket ${names.de} muss auf diesem Computer kompiliert werden (node-gyp)`,
            `El paquete ${names.es} debe compilarse en este equipo (node-gyp)`,
            `パッケージ${names.ja}はこのコンピューターでのコンパイル（node-gyp）が必要です`,
          )
        : context.t(
            'A dependency needs to be compiled on this machine (node-gyp)',
            'Une dépendance doit être compilée sur cet ordinateur (node-gyp)',
            'Eine Abhängigkeit muss auf diesem Computer kompiliert werden (node-gyp)',
            'Una dependencia debe compilarse en este equipo (node-gyp)',
            '依存関係の1つはこのコンピューターでのコンパイル（node-gyp）が必要です',
          );
  if (f.platform === 'linux' && f.toolchain === 'bundled') {
    return context.t(
      `${need}, and that compile failed. It was compiled with the bundled musl toolchain (zig + Python + make - nothing from this machine is used), so this is a build error in the package's C/C++ code, or a package that cannot build for musl - not a missing tool. ${alternative} Or ask the assistant to read the compiler output and fix the build.`,
      `${need}, et cette compilation a échoué. Elle a utilisé la chaîne d'outils musl intégrée (zig + Python + make - rien de cet ordinateur n'est utilisé) : c'est donc une erreur de compilation dans le code C/C++ du paquet, ou un paquet qui ne peut pas être compilé pour musl - pas un outil manquant. ${alternative} Ou demandez à l'assistant de lire la sortie du compilateur et de corriger la compilation.`,
      `${need}, und diese Kompilierung ist fehlgeschlagen. Sie lief mit der mitgelieferten musl-Toolchain (zig + Python + make - nichts von diesem Computer wird verwendet), also ist dies ein Build-Fehler im C/C++-Code des Pakets oder ein Paket, das sich nicht für musl bauen lässt - kein fehlendes Werkzeug. ${alternative} Oder bitte den Assistenten, die Compiler-Ausgabe zu lesen und den Build zu reparieren.`,
      `${need}, y esa compilación falló. Se usó la cadena de herramientas musl incluida (zig + Python + make - no se usa nada de este equipo), así que es un error de compilación en el código C/C++ del paquete, o un paquete que no se puede compilar para musl - no una herramienta que falte. ${alternative} O pide al asistente que lea la salida del compilador y arregle la compilación.`,
      `${need}が、そのコンパイルに失敗しました。コンパイルには同梱のmuslツールチェーン（zig + Python + make。このコンピューターのものは何も使われません）が使われたため、これはツールの不足ではなく、パッケージのC/C++コードのビルドエラーか、musl向けにビルドできないパッケージです。${alternative}または、アシスタントにコンパイラーの出力を読んでビルドを修正するよう依頼してください。`,
    );
  }
  if (f.platform === 'linux' && f.toolchain === 'missing') {
    return context.t(
      `${need}, and nothing could compile it: this Core has no bundled build toolchain extracted (a development checkout without fetched native binaries - "npm run native:fetch", see native/toolchain/BUILD.md), and the system compiler is never used for an app's native addons (the bundled Node is musl-linked). ${alternative}`,
      `${need}, et aucune compilation n'a été possible : ce Core n'a pas de chaîne d'outils de compilation intégrée extraite (une copie de développement sans les binaires natifs récupérés - « npm run native:fetch », voir native/toolchain/BUILD.md), et le compilateur du système n'est jamais utilisé pour les modules natifs d'une application (le Node intégré est lié à musl). ${alternative}`,
      `${need}, aber hier kann nichts kompiliert werden: In diesem Kern ist keine mitgelieferte Build-Toolchain entpackt (ein Entwicklungs-Checkout ohne abgerufene native Binärdateien - „npm run native:fetch“, siehe native/toolchain/BUILD.md), und der System-Compiler wird nie für die nativen Addons einer App verwendet (das mitgelieferte Node ist gegen musl gelinkt). ${alternative}`,
      `${need}, y nada pudo compilarlo: este núcleo no tiene extraída ninguna cadena de herramientas de compilación incluida (una copia de desarrollo sin los binarios nativos descargados - “npm run native:fetch”, consulta native/toolchain/BUILD.md), y el compilador del sistema nunca se usa para los complementos nativos de una app (el Node incluido está enlazado con musl). ${alternative}`,
      `${need}が、コンパイルできるものがありません：このコアには同梱のビルドツールチェーンが展開されておらず（ネイティブバイナリを取得していない開発用チェックアウト：「npm run native:fetch」、native/toolchain/BUILD.mdを参照）、アプリのネイティブアドオンにシステムのコンパイラーが使われることはありません（同梱のNodeはmuslリンクです）。${alternative}`,
    );
  }
  const found = (v: string | null): string =>
    v
      ? context.t(
          `found (${v})`,
          `trouvé (${v})`,
          `gefunden (${v})`,
          `encontrado (${v})`,
          `あり（${v}）`,
        )
      : context.t('not found', 'introuvable', 'nicht gefunden', 'no encontrado', 'なし');
  const compiler = found(f.compiler);
  const python = found(f.python);
  const probe = context.t(
    `On this machine: C compiler ${compiler}; Python ${python}.`,
    `Sur cet ordinateur : compilateur C ${compiler} ; Python ${python}.`,
    `Auf diesem Computer: C-Compiler ${compiler}; Python ${python}.`,
    `En este equipo: compilador de C ${compiler}; Python ${python}.`,
    `このコンピューターの検出結果（Cコンパイラー：${compiler}、Python：${python}）。`,
  );
  let install: string;
  switch (f.platform) {
    case 'linux':
      // Reached only when the toolchain state is unknown (the wired path always
      // sets it). NOT "cannot load": a host-compiled glibc addon does load in
      // the musl node - by accident (the musl loader aliases libc.so.6 to
      // itself and ignores glibc symbol versions), so it works while every
      // symbol + struct layout happens to match and segfaults when one does not
      // (verified). Hence "fragile", and hence the host compiler is never
      // consulted.
      install = context.t(
        'Installing a C/C++ compiler plus Python 3 does not help here: the app runs on the bundled Node, which is musl-linked, and an addon built with the system (glibc) compiler loads only by accident - it can crash at load or corrupt silently - so the system compiler is never used. The reliable fix is the pure-JavaScript alternative.',
        "Installer un compilateur C/C++ et Python 3 n'aide pas ici : l'application tourne sur le Node intégré, lié à musl, et un module compilé avec le compilateur du système (glibc) ne se charge que par accident - il peut planter au chargement ou corrompre des données sans le signaler - donc le compilateur du système n'est jamais utilisé. La solution fiable est l'alternative en pur JavaScript.",
        'Einen C/C++-Compiler und Python 3 zu installieren hilft hier nicht: Die App läuft auf dem mitgelieferten Node, das gegen musl gelinkt ist, und ein mit dem System-Compiler (glibc) gebautes Addon lädt nur zufällig - es kann beim Laden abstürzen oder unbemerkt Daten beschädigen - daher wird der System-Compiler nie verwendet. Die verlässliche Lösung ist die Alternative in reinem JavaScript.',
        'Instalar un compilador de C/C++ y Python 3 no ayuda aquí: la app se ejecuta en el Node incluido, que está enlazado con musl, y un complemento compilado con el compilador del sistema (glibc) solo se carga por casualidad - puede fallar al cargar o corromper datos sin avisar - así que el compilador del sistema nunca se usa. La solución fiable es la alternativa en JavaScript puro.',
        'C/C++コンパイラーとPython 3をインストールしても、ここでは解決しません：アプリは同梱のNode（muslリンク）で動作するため、システムのコンパイラー（glibc）でビルドしたアドオンはたまたま読み込めるだけで、読み込み時にクラッシュしたり、気づかないうちにデータを壊したりする可能性があります。そのため、システムのコンパイラーは使用されません。確実な解決策は、純粋なJavaScriptの代替手段です。',
      );
      break;
    case 'darwin':
      install = context.t(
        'Alternatively, install the Xcode Command Line Tools (run `xcode-select --install` in Terminal) plus Python 3, then apply the change again.',
        'Sinon, installez les Xcode Command Line Tools (lancez `xcode-select --install` dans le Terminal) et Python 3, puis appliquez de nouveau le changement.',
        'Alternativ installiere die Xcode Command Line Tools (führe `xcode-select --install` im Terminal aus) und Python 3 und übernimm die Änderung dann erneut.',
        'Como alternativa, instala las Xcode Command Line Tools (ejecuta `xcode-select --install` en Terminal) y Python 3, y luego vuelve a aplicar el cambio.',
        'または、Xcode Command Line Tools（ターミナルで`xcode-select --install`を実行）とPython 3をインストールしてから、もう一度変更を適用してください。',
      );
      break;
    case 'win32':
      install = context.t(
        'Alternatively, install Visual Studio Build Tools with the "Desktop development with C++" workload (e.g. `winget install Microsoft.VisualStudio.2022.BuildTools`) plus Python 3 (`winget install Python.Python.3.12`), then apply the change again.',
        'Sinon, installez Visual Studio Build Tools avec la charge de travail « Développement Desktop en C++ » (par ex. `winget install Microsoft.VisualStudio.2022.BuildTools`) et Python 3 (`winget install Python.Python.3.12`), puis appliquez de nouveau le changement.',
        'Alternativ installiere die Visual Studio Build Tools mit der Workload „Desktopentwicklung mit C++“ (z. B. `winget install Microsoft.VisualStudio.2022.BuildTools`) und Python 3 (`winget install Python.Python.3.12`) und übernimm die Änderung dann erneut.',
        'Como alternativa, instala Visual Studio Build Tools con la carga de trabajo “Desarrollo para el escritorio con C++” (por ejemplo, `winget install Microsoft.VisualStudio.2022.BuildTools`) y Python 3 (`winget install Python.Python.3.12`), y luego vuelve a aplicar el cambio.',
        'または、「C++によるデスクトップ開発」ワークロードを含むVisual Studio Build Tools（例：`winget install Microsoft.VisualStudio.2022.BuildTools`）とPython 3（`winget install Python.Python.3.12`）をインストールしてから、もう一度変更を適用してください。',
      );
      break;
    default:
      install = context.t(
        'Alternatively, install a C/C++ compiler plus Python 3, then apply the change again.',
        'Sinon, installez un compilateur C/C++ et Python 3, puis appliquez de nouveau le changement.',
        'Alternativ installiere einen C/C++-Compiler und Python 3 und übernimm die Änderung dann erneut.',
        'Como alternativa, instala un compilador de C/C++ y Python 3, y luego vuelve a aplicar el cambio.',
        'または、C/C++コンパイラーとPython 3をインストールしてから、もう一度変更を適用してください。',
      );
  }
  return context.t(
    `${need}, and that compile failed - the app has no C/C++ build toolchain of its own. ${probe} ${alternative} ${install}`,
    `${need}, et cette compilation a échoué - l'application n'a pas sa propre chaîne d'outils de compilation C/C++. ${probe} ${alternative} ${install}`,
    `${need}, und diese Kompilierung ist fehlgeschlagen - die App hat keine eigene C/C++-Build-Toolchain. ${probe} ${alternative} ${install}`,
    `${need}, y esa compilación falló - la app no tiene su propia cadena de herramientas de compilación de C/C++. ${probe} ${alternative} ${install}`,
    `${need}が、そのコンパイルに失敗しました（アプリには独自のC/C++ビルドツールチェーンがありません）。${probe}${alternative}${install}`,
  );
}

/**
 * Write (once) a `node` shim into <scratchDir>/nodebin that re-execs the
 * bundled node, and return that dir so callers can put it first on PATH. This
 * makes a bare `node` (used by npm lifecycle scripts + vite's shebang) resolve
 * to the bundled runtime rather than a (possibly absent) system node.
 * Platform-specific: on Linux the shim re-execs THROUGH the musl loader (a
 * POSIX `node` script, node-runtime.ts writeNodeShim - also the execPath its
 * node children are started with, execPathEnv); on Windows it is a `node.cmd`
 * batch that execs the bundled node.exe directly (Windows resolves a bare
 * `node` via node.cmd/.exe on PATH).
 */
function ensureNodeShimDir(rt: NodeRuntime, scratchDir: string): string {
  const binDir = path.join(scratchDir, 'nodebin');
  fs.mkdirSync(binDir, { recursive: true });
  // Rewrite every build (cheap) so a moved install / changed paths can't leave
  // a stale shim.
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'node.cmd'), `@echo off\r\n"${rt.node}" %*\r\n`);
    return binDir;
  }
  writeNodeShim(rt, binDir);
  return binDir;
}

/**
 * Run one bundled-node program (node / npm / npx) to completion, streaming its
 * output to onLog. Resolves the exit code; never rejects. cwd = the app folder;
 * PATH carries the node shim so child `node` invocations work.
 */
function runProgram(
  rt: NodeRuntime,
  program: string,
  args: string[],
  deps: Omit<BuildDeps, 'context'>,
  shimDir: string,
  // The bundled build-toolchain env (Linux: CC/CXX/... -> the shims; see
  // build-toolchain.ts).
  extraEnv: Record<string, string> = {},
): Promise<number> {
  const inv = nodeInvocation(rt, program);
  if (!inv) return Promise.resolve(1);
  const env: NodeJS.ProcessEnv = {
    // Scrub ambient secrets: this UNCONFINED build runs agent-authored
    // lifecycle/config hooks (npm ci postinstall, vite.config), which must
    // never receive the core's launch-env secrets (an exported
    // ANTHROPIC_API_KEY, cloud creds, *_TOKEN). See env-scrub.ts.
    ...scrubSecretEnv(process.env),
    ...inv.env,
    // Linux: the loader-launched node's own children (vitest's worker forks,
    // ...) start through the shim, not the bare loader
    // (native/node-execpath-preload.cjs).
    ...execPathEnv(rt, deps.installDir, path.join(shimDir, 'node'), process.env.NODE_OPTIONS),
    PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`,
    // Keep npm's cache + node's compile cache out of the movable app folder.
    npm_config_cache: path.join(deps.scratchDir, 'npm-cache'),
    // Linux only: the bundled node is ALWAYS musl-linked, but npm detects libc
    // from the host (usually glibc), so it would install glibc-native optional
    // deps (e.g. rollup's native binary) that the musl node then cannot load -
    // breaking vite build. Force musl so npm picks the matching binaries
    // (@rollup/rollup-linux-*-musl, ...). On Windows there is no libc concept -
    // npm selects win32 optional deps (@rollup/rollup-win32-*), so no override
    // (forcing musl there would break optional-dep selection).
    ...(process.platform === 'linux' ? { npm_config_libc: 'musl' } : {}),
    // devDeps (vite, adapters, ...) are needed for the build, so keep
    // NODE_ENV=development for the dependency install (`npm install` bootstrap
    // AND `npm ci`), which would otherwise omit them under a production env;
    // the vite build itself runs with NODE_ENV=production.
    NODE_ENV:
      program === 'npm' && (args[0] === 'install' || args[0] === 'ci')
        ? 'development'
        : 'production',
    ...extraEnv,
  };
  const child = spawn(inv.file, [...inv.prefixArgs, ...args], {
    cwd: deps.buildDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pipe = (level: BuildLogLevel) => (buf: Buffer) => {
    const text = buf.toString('utf8').trimEnd();
    if (text) deps.onLog(level, text);
  };
  child.stdout?.on('data', pipe('info'));
  child.stderr?.on('data', pipe('warn'));
  return new Promise((resolve) => {
    child.on('error', (e) => {
      deps.onLog('error', `build: could not run ${program}: ${e.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Where a successful install records the fingerprint of what it installed from
 * (installFingerprint) - inside node_modules, so a new install (npm ci empties
 * it) starts without one.
 */
const INSTALL_FINGERPRINT_FILE = '.tweakable-install-fingerprint';

/**
 * The fingerprint of what an install depends on: package.json and the lockfile
 * (or npm-shrinkwrap.json), each with the app's OWN version taken out - a
 * version bump (every Apply raises a copy's, copy-version.ts) changes nothing
 * that gets installed. Everything else counts: the dependencies, the install
 * scripts (npm ci runs them), every lockfile entry. A file that is not JSON
 * counts as its text. Null when package.json cannot be read.
 */
export function installFingerprint(appDir: string): string | null {
  const read = (rel: string): string | null => {
    try {
      return fs.readFileSync(path.join(appDir, rel), 'utf8');
    } catch {
      return null;
    }
  };
  const withoutOwnVersion = (text: string | null): unknown => {
    if (text === null) return null;
    try {
      const v: unknown = JSON.parse(text);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const o = v as { version?: unknown; packages?: Record<string, { version?: unknown }> };
        delete o.version;
        // A lockfile's root entry repeats the app's version.
        const root = o.packages?.[''];
        if (root && typeof root === 'object') delete root.version;
      }
      return v;
    } catch {
      return text;
    }
  };
  const pkg = read('package.json');
  if (pkg === null) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        withoutOwnVersion(pkg),
        withoutOwnVersion(read('package-lock.json')),
        withoutOwnVersion(read('npm-shrinkwrap.json')),
      ]),
    )
    .digest('hex');
}

/**
 * After a successful install: record what it installed from (needsInstall).
 * Best-effort - without it, the next build falls back to the files' dates.
 */
function recordInstallFingerprint(appDir: string): void {
  const fingerprint = installFingerprint(appDir);
  if (!fingerprint) return;
  try {
    fs.writeFileSync(path.join(appDir, 'node_modules', INSTALL_FINGERPRINT_FILE), fingerprint);
  } catch {
    // The next build compares the files' dates instead.
  }
}

/**
 * True if the app's dependencies need (re)installing: node_modules missing, or
 * what the install depends on changed since the last one - its fingerprint
 * (installFingerprint) differs from the one recorded. So a version-only bump
 * of package.json / package-lock.json reinstalls nothing (in edit-mode, a
 * reinstall stops and relaunches the whole app).
 * An install with no recorded fingerprint (made by an older Core) falls back to
 * the dates: package.json OR package-lock.json newer than the install marker
 * npm writes (node_modules/.package-lock.json). The lockfile counts because the
 * install is `npm ci` (lockfile-driven): a dep change that updated the lockfile
 * must trigger a reinstall even if package.json's own mtime did not move.
 */
export function needsInstall(appDir: string): boolean {
  const nodeModules = path.join(appDir, 'node_modules');
  if (!fs.existsSync(nodeModules)) return true;
  let recorded: string | null = null;
  try {
    recorded = fs.readFileSync(path.join(nodeModules, INSTALL_FINGERPRINT_FILE), 'utf8').trim();
  } catch {
    // None recorded: the dates below.
  }
  if (recorded) return recorded !== installFingerprint(appDir);
  const marker = path.join(nodeModules, '.package-lock.json');
  try {
    const markerMtime = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : 0;
    const mtime = (rel: string): number => {
      const p = path.join(appDir, rel);
      return fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0;
    };
    return mtime('package.json') > markerMtime || mtime('package-lock.json') > markerMtime;
  } catch {
    return true;
  }
}

/**
 * True if the build dir carries a committed lockfile npm ci can install from.
 */
function hasLockfile(buildDir: string): boolean {
  return (
    fs.existsSync(path.join(buildDir, 'package-lock.json')) ||
    fs.existsSync(path.join(buildDir, 'npm-shrinkwrap.json'))
  );
}

/**
 * Choose the npm install command for the airgapped build. With a committed
 * lockfile we use `npm ci`: a STRICT, fail-closed install of EXACTLY the
 * lockfile. It installs the reviewed dependency set pinned to the reviewed
 * integrity hashes, and it ERRORS if package.json and the lockfile disagree -
 * so a package.json dep change whose lockfile was never updated (never
 * reviewed) fails the build instead of silently resolving a fresh version from
 * the registry AT BUILD TIME (which `npm install` does, and which could pull a
 * version published after the review, running its unconfined build hooks with
 * only a one-line package.json diff reviewed).
 * This is the airgap's supply-chain guarantee - "node_modules come only from
 * npm ci on the approved lockfile". Only a fresh template with NO lockfile
 * falls back to `npm install` to bootstrap one.
 */
export function npmInstallArgs(buildDirHasLockfile: boolean): string[] {
  return [buildDirHasLockfile ? 'ci' : 'install', '--no-audit', '--no-fund'];
}

/**
 * Read the app's declared build command from its manifest (the core <-> app
 * contract, v1): `build.command` is a whitespace-delimited command whose FIRST
 * token must be one of the bundled programs (node/npm/npx - the only runtimes
 * the airgapped build has), e.g. "npm run build". Returns the split argv, or
 * null when the manifest is missing, unreadable or declares no build command
 * (the caller reports it). A declared-but-INVALID program (not node/npm/npx) is
 * also reported by the caller.
 */
export function readBuildCommand(buildDir: string): string[] | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(buildDir, 'tweakable.json'), 'utf8')) as {
      build?: { command?: unknown };
    };
    const cmd = manifest?.build?.command;
    if (typeof cmd === 'string' && cmd.trim()) return cmd.trim().split(/\s+/);
  } catch {
    // no / malformed manifest: reported by the caller
  }
  return null;
}

/**
 * Ensure dependencies are installed and build the app by running its OWN
 * declared build command (manifest `build.command`). Returns { ok } - a failure
 * is logged in detail through onLog and leaves any previous build output in
 * place (the supervisor reports the app as unavailable).
 */
export async function buildAppServer(deps: BuildDeps): Promise<BuildResult> {
  // A failure: its text logged in English (the build log, which the assistant
  // receives), returned in the user's language.
  const fail = (
    text: (context: Translate) => string,
    nativeBuild?: NativeBuildFailure,
  ): BuildResult => {
    deps.onLog('error', text(translator('en')));
    return { ok: false, reason: text(deps.context), ...(nativeBuild ? { nativeBuild } : {}) };
  };
  const rt = resolveNodeRuntime(deps.installDir);
  if (!rt) {
    const reason =
      'The bundled node runtime is not installed for this machine/arch (see native/node/BUILD.md), so the app cannot be built or run.';
    deps.onLog('error', reason);
    return { ok: false, reason };
  }
  const shimDir = ensureNodeShimDir(rt, deps.scratchDir);
  // Linux: route every compiler name + node-gyp's tools to the Core's bundled
  // musl toolchain (or to a fail-with-explanation shim when this Core has
  // none) - the host gcc is never used.
  const toolchain = resolveBuildToolchain(deps.installDir);
  const toolchainEnv = writeToolchainShims({
    toolchain,
    runtime: rt,
    shimDir,
    cacheDir: deps.toolCacheDir ?? path.join(deps.scratchDir, 'toolchain-cache'),
  });
  const toolchainState: NativeBuildFailure['toolchain'] =
    process.platform === 'linux' ? (toolchain ? 'bundled' : 'missing') : undefined;
  if (toolchainState === 'missing')
    deps.onLog(
      'warn',
      `No bundled build toolchain in this Core (native/toolchain not extracted) - a dependency that compiles native code cannot be installed. ` +
        `installDir=${deps.installDir}; missing: ${missingToolchainPieces(deps.installDir).join(', ')}`,
    );

  if (needsInstall(deps.buildDir)) {
    const lockfile = hasLockfile(deps.buildDir);
    const args = npmInstallArgs(lockfile);
    deps.onLog('info', `Installing app dependencies (npm ${args[0]})...`);
    // Keep the install's output tail so a failure can be attributed (a native
    // build? see detectNativeInstallFailure) - onLog still streams every line
    // to the caller.
    const installOut: string[] = [];
    const installDeps: BuildDeps = {
      ...deps,
      onLog: (level, message) => {
        installOut.push(message);
        if (installOut.length > 200) installOut.shift();
        deps.onLog(level, message);
      },
    };
    const code = await runProgram(rt, 'npm', args, installDeps, shimDir, toolchainEnv);
    if (code !== 0) {
      const nativePackages = detectNativeInstallFailure(deps.buildDir, installOut.join('\n'));
      if (nativePackages) {
        // A user-added dependency tried to COMPILE at install - the pre-flight
        // message: what happened, what this machine has, and the options.
        const probe = await probeBuildTools();
        const nativeBuild: NativeBuildFailure = {
          packages: nativePackages,
          platform: process.platform,
          ...probe,
          ...(toolchainState ? { toolchain: toolchainState } : {}),
        };
        return fail((context) => explainNativeInstallFailure(context, nativeBuild), nativeBuild);
      }
      // npm ci fails CLOSED when package.json and the lockfile disagree - the
      // secure outcome, but surface it as an actionable message rather than a
      // bare exit code.
      return fail((context) =>
        lockfile
          ? context.t(
              `npm ci failed (exit ${code}). If the app's package.json and package-lock.json are out of sync, the assistant must update the lockfile (run npm install for the app) so the dependency change is reviewed before it can be applied.`,
              `npm ci a échoué (code ${code}). Si les fichiers package.json et package-lock.json de l'application ne sont plus synchronisés, l'assistant doit mettre à jour le fichier de verrouillage (lancer npm install pour l'application) afin que le changement de dépendances soit examiné avant de pouvoir être appliqué.`,
              `npm ci ist fehlgeschlagen (Exit-Code ${code}). Wenn package.json und package-lock.json der App nicht übereinstimmen, muss der Assistent die Lock-Datei aktualisieren (npm install für die App ausführen), damit die Änderung der Abhängigkeiten geprüft wird, bevor sie übernommen werden kann.`,
              `npm ci falló (código de salida ${code}). Si package.json y package-lock.json de la app no están sincronizados, el asistente debe actualizar el lockfile (ejecutar npm install para la app) para que el cambio de dependencias se revise antes de poder aplicarse.`,
              `npm ciに失敗しました（終了コード${code}）。アプリのpackage.jsonとpackage-lock.jsonが一致していない場合は、依存関係の変更が適用前に確認されるよう、アシスタントがロックファイルを更新する（アプリに対してnpm installを実行する）必要があります。`,
            )
          : context.t(
              `npm install failed (exit ${code}).`,
              `npm install a échoué (code ${code}).`,
              `npm install ist fehlgeschlagen (Exit-Code ${code}).`,
              `npm install falló (código de salida ${code}).`,
              `npm installに失敗しました（終了コード${code}）。`,
            ),
      );
    }
    if (process.platform === 'linux') {
      // The NEEDED guard: no addon linked against glibc may reach the musl
      // runtime.
      const addons = scanNativeAddons(path.join(deps.buildDir, 'node_modules'));
      const glibcLinked = glibcLinkedAmong(addons);
      if (glibcLinked.length > 0) {
        const nativeBuild: NativeBuildFailure = {
          packages: [...new Set(glibcLinked.map((g) => g.package))],
          platform: process.platform,
          compiler: null,
          python: null,
          ...(toolchainState ? { toolchain: toolchainState } : {}),
          glibcLinked,
        };
        return fail((context) => explainNativeInstallFailure(context, nativeBuild), nativeBuild);
      }
      const own = addons.filter((a) => !isForeignLibcPackage(a));
      const foreign = addons.filter(isForeignLibcPackage);
      if (own.length > 0)
        deps.onLog(
          'info',
          `Native addons verified musl-only (${own.length}): ${[...new Set(own.map((a) => a.package))].join(', ')}`,
        );
      if (foreign.length > 0)
        deps.onLog(
          'info',
          `Ignored ${foreign.length} platform package file(s) declared for another libc (never loaded by the musl runtime): ${[...new Set(foreign.map((a) => a.package))].join(', ')}`,
        );
    }
    recordInstallFingerprint(deps.buildDir);
  }

  // Dev-server runtime: dependencies are enough - `vite dev` builds nothing
  // ahead of time (it transforms on demand and regenerates .svelte-kit on
  // start), so stop after the install.
  if (deps.provisionOnly) {
    deps.onLog('info', 'App dependencies ready (dev-server runtime - no prod build).');
    return { ok: true };
  }

  // Run the app's OWN declared build command (contract v1). The
  // framework-specific steps live in that command (the starter's `npm run
  // build` runs `svelte-kit sync && vite build --logLevel warn`), so the core
  // stays framework-neutral.
  const argv = readBuildCommand(deps.buildDir);
  if (!argv) {
    return fail((context) =>
      context.t(
        'The app\'s tweakable.json declares no build command (build.command, e.g. "npm run build").',
        "Le fichier tweakable.json de l'application ne déclare aucune commande de compilation (build.command, par ex. « npm run build »).",
        'Die tweakable.json der App deklariert keinen Build-Befehl (build.command, z. B. „npm run build“).',
        'El tweakable.json de la app no declara ningún comando de compilación (build.command, por ejemplo, “npm run build”).',
        'アプリのtweakable.jsonにビルドコマンド（build.command、例：「npm run build」）が宣言されていません。',
      ),
    );
  }

  const program = argv[0];
  const command = argv.join(' ');
  if (!NODE_PROGRAMS.has(program)) {
    return fail((context) =>
      context.t(
        `The app's build command must start with node, npm, or npx (the bundled build runtimes); got "${command}". Fix build.command in the app's tweakable.json.`,
        `La commande de compilation de l'application doit commencer par node, npm ou npx (les environnements de compilation intégrés) ; valeur actuelle : « ${command} ». Corrigez build.command dans le tweakable.json de l'application.`,
        `Der Build-Befehl der App muss mit node, npm oder npx beginnen (die mitgelieferten Build-Laufzeiten); angegeben ist „${command}“. Korrigiere build.command in der tweakable.json der App.`,
        `El comando de compilación de la app debe empezar por node, npm o npx (los entornos de compilación incluidos); se recibió “${command}”. Corrige build.command en el tweakable.json de la app.`,
        `アプリのビルドコマンドは、node、npm、npx（同梱のビルド用ランタイム）のいずれかで始まる必要がありますが、「${command}」が指定されています。アプリのtweakable.jsonのbuild.commandを修正してください。`,
      ),
    );
  }
  deps.onLog('info', `Building app (${command})...`);
  const t0 = Date.now();
  const code = await runProgram(rt, program, argv.slice(1), deps, shimDir, toolchainEnv);
  if (code !== 0) {
    return fail((context) =>
      context.t(
        `The app build failed: \`${command}\` exited with code ${code}.`,
        `La compilation de l'application a échoué : \`${command}\` s'est terminé avec le code ${code}.`,
        `Der Build der App ist fehlgeschlagen: \`${command}\` wurde mit Code ${code} beendet.`,
        `La compilación de la app falló: \`${command}\` terminó con el código ${code}.`,
        `アプリのビルドに失敗しました：\`${command}\`が終了コード${code}で終了しました。`,
      ),
    );
  }
  deps.onLog('info', `App built in ${Date.now() - t0}ms.`);
  return { ok: true };
}

// --- The app's type-check + lint, run UNCAGED by the core. The agent CANNOT
//     run these itself: the cage has no shell (agent-run.ts) and `npm run
//     <script>` spawns the script through a shell, so it fails for the caged
//     agent. So the agent never runs them - the CORE runs the app's own `check`
//     / `lint` scripts here, unconfined on the bundled node (exactly how
//     `buildAppServer` runs `npm run build`), in the approved dist tree (see
//     checkApp), and hands the captured errors back to the assistant to FIX.
//     The Cleanup button and the per-edit routine (typecheck-mode.ts: never /
//     ask / automatic) both reuse it.

/**
 * keep the tail of a noisy check under this so it can't flood context
 */
const CHECK_OUTPUT_CAP = 16 * 1024;

export interface AppCheckResult {
  /**
   * A `check`/`lint` (or `test`) script existed and was run. False = the app
   * declares none (nothing to do), or the bundled node / the app's node_modules
   * are unavailable, so nothing could run.
   */
  ran: boolean;
  /**
   * Every script that ran exited 0. Meaningful only when `ran` is true
   * (defaults true otherwise).
   */
  ok: boolean;
  /**
   * The combined, tail-capped output of the failing script(s) - the type/lint
   * errors to hand the agent. Empty when clean or nothing ran.
   */
  output: string;
  /**
   * WHY nothing ran (only set when ran=false), so the UI can say something
   * accurate instead of a catch-all: 'no-runtime' = the bundled node is
   * missing; 'no-deps' = node_modules could not be made available; 'no-script'
   * = the app declares no check/lint (or test) script; 'not-offered' = "Run
   * tests" is refused on a packaged core (appTestsOffered).
   */
  reason?: 'no-runtime' | 'no-deps' | 'no-script' | 'not-offered';
}

/**
 * Is the "Run tests" button offered? Only on a dev launch (an unpackaged core,
 * the developer's own machine): running an app's unit tests is a developer
 * affordance, not something an installed Kit shows its users. main.ts both
 * hides the button (shell:app-testable) and refuses shell:test-app with it.
 */
export function appTestsOffered(o: { packaged: boolean }): boolean {
  return !o.packaged;
}

/**
 * Read a named script (e.g. "check") from the app's package.json. Returns
 * undefined if the file is missing/unreadable/malformed or the script is
 * absent - the caller then skips that step.
 */
function readPackageScript(dir: string, name: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const cmd = pkg?.scripts?.[name];
    return typeof cmd === 'string' && cmd.trim() ? cmd : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cheap probe (reads package.json only, runs nothing): does the app declare a
 * `check` or `lint` script?
 * The UI uses it to decide whether to OFFER a type-check at all - an app with
 * neither should never be asked to "Run type check", only to have it silently
 * vanish.
 */
export function appDeclaresCheck(appDir: string): boolean {
  return !!readPackageScript(appDir, 'check') || !!readPackageScript(appDir, 'lint');
}

/**
 * Run the app's own `check` (type-check) and `lint` scripts, UNCONFINED, on the
 * bundled node, in the APPROVED DIST TREE - capturing their combined output and
 * exit status. Skips a script the app does not declare, and returns { ran:false
 * } when neither exists or the runtime/deps are missing (so the caller can
 * quietly fall back). Deliberately uncaged, like `buildAppServer`.
 *
 * WHY THE DIST TREE, NOT THE WORK TREE. The dist tree is where the app is
 * built + `npm ci`-installed, so it is the ONLY tree that carries
 * `node_modules` (under the template/clone model the work tree is source only).
 * It is also APPROVED code, so running its check/lint scripts + configs uncaged
 * never executes an un-reviewed build hook - the same airgap guarantee
 * buildAppServer relies on. (Running in the work tree would need node_modules
 * symlinked in, and a work-tree symlink collides with the approval airgap,
 * which refuses git mode 120000 - see agent-git.ts.) The consequence is that
 * the check reflects the APPLIED code, so the caller offers it AFTER an apply,
 * not for a still-pending edit.
 */
export async function checkApp(deps: {
  /**
   * The approved dist tree to run in (carries node_modules + approved
   * source/configs).
   */
  dir: string;
  installDir: string;
  scratchDir: string;
}): Promise<AppCheckResult> {
  const rt = resolveNodeRuntime(deps.installDir);
  if (!rt) return { ran: false, ok: true, output: '', reason: 'no-runtime' };
  if (!fs.existsSync(path.join(deps.dir, 'node_modules'))) {
    return { ran: false, ok: true, output: '', reason: 'no-deps' };
  }
  const scripts = ['check', 'lint'].filter((name) => readPackageScript(deps.dir, name));
  if (scripts.length === 0) return { ran: false, ok: true, output: '', reason: 'no-script' };

  const shimDir = ensureNodeShimDir(rt, deps.scratchDir);

  let ok = true;
  const chunks: string[] = [];
  for (const name of scripts) {
    const lines: string[] = [];
    const runDeps: Omit<BuildDeps, 'context'> = {
      buildDir: deps.dir, // cwd = the approved dist tree (where node_modules + configs live)
      installDir: deps.installDir,
      scratchDir: deps.scratchDir,
      onLog: (_level, message) => lines.push(message),
    };
    const code = await runProgram(rt, 'npm', ['run', name], runDeps, shimDir);
    if (code !== 0) {
      ok = false;
      chunks.push(`$ npm run ${name}  (exit ${code})\n${lines.join('\n').trim()}`);
    }
  }

  let output = chunks.join('\n\n').trim();
  if (output.length > CHECK_OUTPUT_CAP) {
    output = `… (earlier output trimmed)\n${output.slice(output.length - CHECK_OUTPUT_CAP)}`;
  }
  return { ran: true, ok, output };
}

/**
 * Run the app's own `test` script (its UNIT tests), UNCONFINED, on the bundled
 * node, in the APPROVED DIST TREE - capturing the output only when it FAILS.
 * The exact peer of `checkApp` above (the "Run tests" button reuses it the way
 * Cleanup reuses `checkApp`): the agent has no shell, so it never runs `npm
 * test` itself - the core runs it and hands any failures back to the agent to
 * fix. Runs in the dist tree for the same reasons as checkApp (deps + approved
 * code + airgap; see its note).
 *
 * Deliberately the `test` script only (unit tests - fast, headless,
 * in-process): an app's e2e script (`test:e2e`, Playwright) needs a real
 * browser the bundled runtime does not provide, so it is a terminal / user
 * concern, never run here. Returns { ran:false } when the app declares no
 * `test` script or the runtime/deps are missing, so the caller can quietly fall
 * back.
 */
export async function runAppTests(deps: {
  /**
   * The approved dist tree to run in (carries node_modules + approved
   * source/configs).
   */
  dir: string;
  installDir: string;
  scratchDir: string;
}): Promise<AppCheckResult> {
  const rt = resolveNodeRuntime(deps.installDir);
  if (!rt) return { ran: false, ok: true, output: '', reason: 'no-runtime' };
  if (!fs.existsSync(path.join(deps.dir, 'node_modules'))) {
    return { ran: false, ok: true, output: '', reason: 'no-deps' };
  }
  if (!readPackageScript(deps.dir, 'test'))
    return { ran: false, ok: true, output: '', reason: 'no-script' };

  const shimDir = ensureNodeShimDir(rt, deps.scratchDir);
  const lines: string[] = [];
  const runDeps: Omit<BuildDeps, 'context'> = {
    buildDir: deps.dir, // cwd = the approved dist tree (where node_modules + configs live)
    installDir: deps.installDir,
    scratchDir: deps.scratchDir,
    onLog: (_level, message) => lines.push(message),
  };
  const code = await runProgram(rt, 'npm', ['run', 'test'], runDeps, shimDir);
  if (code === 0) return { ran: true, ok: true, output: '' };

  let output = `$ npm run test  (exit ${code})\n${lines.join('\n').trim()}`.trim();
  if (output.length > CHECK_OUTPUT_CAP) {
    output = `… (earlier output trimmed)\n${output.slice(output.length - CHECK_OUTPUT_CAP)}`;
  }
  return { ran: true, ok: false, output };
}
