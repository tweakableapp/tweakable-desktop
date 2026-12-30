#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#
# Install "@@KIT_NAME@@" (@@VERSION@@) on this Linux machine, from the files unzipped beside this
# script. Per-user, no root - except on Ubuntu 23.10+ (and derivatives), where one AppArmor profile must
# be added with sudo or the core cannot start (ensure_userns_profile below; declining stops the install).
# It is a TWO-LAYER install:
#
#   - the shared CORE  -> <dataRoot>/@@KIT_SLUG@@/cores/@@CORE_MAJOR@@/                 (once per major; reused by every app)
#   - the STARTER APP  -> <dataRoot>/@@KIT_SLUG@@/apps/@@APP_SLUG@@/@@CORE_MAJOR@@/  as a template + clone (see below)
#
# The app is placed under the TEMPLATE + CLONE model: an immutable `template/` seed (overwritten in place
# by a version update, never launched) plus the initial malleable CLONE at `user-apps/@@INITIAL_SLUG@@/` (what the user launches + reshapes; NEVER clobbered on
# update). The Core is never launched on its own - only a clone is - so the installer materializes that
# first clone here so there is something to launch; the Core registers it (core.db) lazily on first launch.
#
# The layout is SLUG-FIRST (matches app-location.ts + the Windows installer): everything for one Kit
# lives under one <dataRoot>/@@KIT_SLUG@@/ folder, split into sibling `cores/` and `apps/` trees, so a
# core uninstall/upgrade (which touches only cores/<major>) never disturbs the user's apps + data.
#
# It also adds a start-menu launcher that runs the core pointed at the installed app. The core builds the
# app on first launch (a one-time "getting your app ready" wait), then runs it.
#
#   ./install.sh              install, or update the core in place
#   ./install.sh --uninstall  remove the core + launcher + icons + the starter app's immutable template +
#                             the App-file association (re-pointed to a surviving major if one is installed).
#                             Your apps (clones) + all their data are ALWAYS KEPT - the uninstaller never
#                             deletes a clone or a downloaded app (delete them manually if you want)
#   ./install.sh --no-app     install the core + launcher but skip the starter app (advanced)
#   ./install.sh --force       install even if the preflight environment check finds a problem
#   ./install.sh --add-apparmor-profile   (Ubuntu 23.10+) only (re)add this major's AppArmor profile, then exit -
#                             what the core's launcher tells the user to run when the profile is missing
#
# Install also places a copy of this script INSIDE this major's core dir at
# <kitRoot>/cores/<major>/uninstall.sh, so the core can be removed later WITHOUT the download: just run
# bash <kitRoot>/cores/<major>/uninstall.sh  (a bare run of the placed copy only uninstalls; it asks to
# confirm first). Each installed major carries its OWN uninstaller (it lives in the dir it removes), so
# ANY installed major is independently removable.
# Removing a core stops every app on THAT major until it is reinstalled; the uninstaller WARNS about
# that (more loudly when apps beyond the starter are installed) and removes the starter's regenerable
# template, but never deletes a user's app (clone) or its data. We deliberately add NO Start-menu
# "Uninstall" entry on Linux - it is not the platform norm and clutters the menu per-Kit.
#
# <dataRoot> = ${XDG_DATA_HOME:-~/.local/share}/tweakable

set -euo pipefail

# The user's language for the messages below (LANGUAGE, LC_ALL, LC_MESSAGES, LANG: the first one set): en, fr,
# de, es or ja, English for any other.
case "${LANGUAGE:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in
  fr*) ui_lang=fr ;;
  de*) ui_lang=de ;;
  es*) ui_lang=es ;;
  ja*) ui_lang=ja ;;
  *) ui_lang=en ;;
esac

# t EN FR DE ES JA: the text in the user's language, as the core's t() (every language is given).
t() {
  case "$ui_lang" in
    fr) printf '%s' "$2" ;;
    de) printf '%s' "$3" ;;
    es) printf '%s' "$4" ;;
    ja) printf '%s' "$5" ;;
    *) printf '%s' "$1" ;;
  esac
}

# Whether a terminal answer is "no" / "yes" in any of the languages (English's n / y always work), as the core's
# isNoAnswer / isYesAnswer (src/i18n.ts). In a subshell for nocasematch, not a lowercasing
# expansion: that is bash 4 only, and the tests run this script on the Mac's bash 3.2 too.
is_no() (
  shopt -s nocasematch
  case "$1" in n | no | non | nein | いいえ) exit 0 ;; esac
  exit 1
)
is_yes() (
  shopt -s nocasematch
  case "$1" in y | yes | o | oui | j | ja | s | si | sí | はい) exit 0 ;; esac
  exit 1
)

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

do_uninstall=0
do_aa_fix=0
want_app=1
force=0
for a in "$@"; do
  case "$a" in
    --uninstall) do_uninstall=1 ;;
    --no-app) want_app=0 ;;
    --force | --skip-checks) force=1 ;;
    --add-apparmor-profile) do_aa_fix=1 ;;
    *) echo "$(t "unknown option: $a" "option inconnue : $a" "unbekannte Option: $a" "opción desconocida: $a" "不明なオプション：$a")" >&2; exit 2 ;;
  esac
done

data_root="${XDG_DATA_HOME:-$HOME/.local/share}/tweakable"
kit_root="$data_root/@@KIT_SLUG@@"
core_dir="$kit_root/cores/@@CORE_MAJOR@@"
# The app-major root holds the template + clone tree:
#   app_major_dir/template/            the immutable seed (overwritten on update)
#   app_major_dir/user-apps/<slug>/    the malleable clones (never clobbered); the initial one below
app_major_dir="$kit_root/apps/@@APP_SLUG@@/@@CORE_MAJOR@@"
template_dir="$app_major_dir/template"
user_apps_root="$app_major_dir/user-apps"
initial_clone="$user_apps_root/@@INITIAL_SLUG@@"
core_exe="$core_dir/@@CORE_EXE@@"
# What every menu entry runs instead of the core itself (written below, see "The launcher"): on Ubuntu 23.10+
# it explains a missing AppArmor profile instead of letting the core abort silently.
core_launcher="$core_exe-launch"

# Ubuntu 23.10+ AppArmor profile (ensure_userns_profile): one per Kit major AND per user - two users
# installing the same Kit each get their own, since it is bound to a path in their home. Named from the
# brand-prefixed Kit slug (@@APP_EXT@@ always begins with `tweakable`), so every such file is recognisably ours.
aa_profile_name="@@APP_EXT@@-@@CORE_MAJOR@@-u$(id -u)"
aa_profile_file="/etc/apparmor.d/$aa_profile_name"

# The LICENSE the user must ACCEPT before the app opens. Placed CORE-OWNED at the Kit root's .tweakable/ -
# a SIBLING of the app source, OUTSIDE the agent's cage - so the malleable app can never rewrite the text
# being accepted. The Core reads it at first launch (license-actions.ts resolveLicenseFile) and requires
# acceptance before opening the app window.
license_dst="$kit_root/.tweakable/LICENSE"

# The core's PRIVATE store (change history + core.db + core-owned dist/scratch) lives under Electron's
# `userData`, which on Linux is $XDG_CONFIG_HOME (NOT $XDG_DATA_HOME), namespaced per Kit slug + major
# (app-location.ts packagedUserDataDirName -> <slug>-<major>; the slug carries the name, no `tweakable-`
# prefix). Each app's store sits at apps/<appSlug>/ inside it, keyed by the same on-disk APP_SLUG the app
# installs under (= its slug / identity), PER CLONE beneath that (apps/<appSlug>/user-apps/<slug>/). The
# uninstall below never deletes these stores.

apps_menu="$HOME/.local/share/applications"
icons_dir="$HOME/.local/share/icons/hicolor"
icon="@@ICON_NAME@@"
desktop_file="$apps_menu/$icon.desktop"
# GNOME's Dock (KDE's task manager alike) shows a running window with the icon of the menu entry whose
# StartupWMClass matches the window's class - never the icon the window sets on itself. So each kind of window
# gets a HIDDEN (NoDisplay) entry carrying its own icon, beside the visible Kit entry, which keeps the brand
# icon (like the Windows Start menu) and claims no window:
#   - the starter app's window: class = the app's manifest name (Electron's app.setName; build-linux-kit.mjs
#     starterWmClass), icon = the app's own. The core's launcher sync keeps both in step after a rename / a
#     new icon (it finds the entry by X-Tweakable-Window-Of - app-launchers.ts syncLinuxAppLauncher);
#   - the core's own windows (the assistant, the license gate, the splash): class = the core's package
#     name (build-linux-kit.mjs coreWmClass), icon = the brand with a transparent margin ($core_window_icon,
#     from window-icon.png), so the assistant's taskbar icon is no bigger than its app's.
wmclass="@@WMCLASS@@"
core_wmclass="@@CORE_WMCLASS@@"
app_window_desktop_file="$apps_menu/$icon-app-window.desktop"
core_window_desktop_file="$apps_menu/$icon-core-window.desktop"
app_window_icon="$icon-app"
core_window_icon="$icon-core"

# The App-file ASSOCIATION: the Kit registers a per-Kit MIME
# type  application/x-@@APP_EXT@@  (glob  *.@@APP_EXT@@ ) to a hidden handler that hands a
# downloaded App file to THIS Kit's Core (`--install-app`). The extension @@APP_EXT@@ always begins with
# `tweakable` (brand-prefixed Kit slug). "The file type IS the Kit", so the OS routes an App download to the
# RIGHT Core when several Kits of different technologies are installed. Declaring the type a
# sub-class-of application/gzip makes the glob beat gzip magic sniffing AND lets a machine WITHOUT the
# registration still open the file harmlessly as an archive.
# NOTE: no  @@APP_EXT@@://  URL scheme is registered: the file download, the in-app Import and the
# "With the Kit" bundle are the install paths, and the Core has no fetch for such a URL.
mime_dir="$HOME/.local/share/mime"
mime_pkg="$mime_dir/packages/@@KIT_SLUG@@-app.xml"
app_mime_type="application/x-@@APP_EXT@@"
app_handler_desktop="$apps_menu/@@KIT_SLUG@@-install-app.desktop"

# The installed UNINSTALLER: at install time a copy of this (fully-substituted) script is placed in the
# Kit - so the Kit can be removed WITHOUT keeping the download, just by running it. A standalone script is
# a separate process, so it can delete the Core's files (unlike the running Core deleting its own binary),
# needing no detached helper. No Start-menu entry is created for it.
# It lives INSIDE this major's core dir (cores/<major>/uninstall.sh), so each installed major carries its
# OWN uninstaller and removing the core (rm -rf "$core_dir") deletes it for free.
uninstall_script="$core_dir/uninstall.sh"
# Absolute path of THIS running script, to tell the DOWNLOAD's install.sh from the copy placed in the Kit.
self_resolved="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || echo "${BASH_SOURCE[0]}")"

# Refresh the desktop DB + icon caches so the entry/icon appear without a re-login. All best-effort:
# every tool is optional and absent on many setups. (KDE's ksycoca often misses a brand-new entry on
# an incremental rebuild, so force a full one.)
refresh() {
  update-desktop-database "$apps_menu" 2>/dev/null || true
  gtk-update-icon-cache -f -t "$icons_dir" 2>/dev/null || true
  rm -f "$HOME"/.cache/ksycoca6* 2>/dev/null || true
  kbuildsycoca6 --noincremental 2>/dev/null || kbuildsycoca5 --noincremental 2>/dev/null || true
  rm -f "$HOME/.cache/icon-cache.kcache" 2>/dev/null || true
}

# >>> keep_launcher_branding (test/kit-launcher-branding.test.ts runs this block)
# A reinstall rewrites the app's entries with the installed name / icon / comment, but the core's launcher
# sync makes them show the running copy's (app-launchers.ts syncLinuxAppLauncher). Without this they would
# stay reset until a copy launches - a Kit update installed without launching, or an "Open with" in
# between, would show the starter's name. So: given the entry as it was (`$1`, its text) and the freshly written one (`$2`, a
# file), when the old entry is this app's (`--app=$4`) and was customized (it carries the
# X-Tweakable-Original-* record), keep each field the copy changed - on its localized variants too - and
# record THIS install's values as the originals: the same text the core's sync writes on a fresh entry
# (launcher-sync.ts rewriteDesktopEntryBranding). `$3` = 1 for the app's hidden window entry, which also
# keeps its StartupWMClass (the copy's window class, setDesktopEntryWmClass). `$5` = the icons dir: a
# custom icon is kept only while its file is there. The visible entry of this app also keeps its MimeType (the
# file types the copy declares, setDesktopEntryMimeTypes), customized or not. Anything else leaves the fresh
# entry as written.
keep_launcher_branding() {
  local old_text="$1" file="$2" window_entry="$3" app_slug="$4" icons="$5"
  [[ -n "$old_text" && -f "$file" ]] || return 0
  local old_icon icon_ok=0 out
  old_icon="$(sed -n 's/^Icon=//p' <<<"$old_text" | head -n1)"
  if [[ -n "$old_icon" ]] && compgen -G "$icons/*/apps/$old_icon.*" >/dev/null 2>&1; then icon_ok=1; fi
  out="$(TW_OLD_ENTRY="$old_text" awk -v slug="$app_slug" -v window="$window_entry" -v icon_ok="$icon_ok" '
    function field(l, re) { return match(l, re) ? substr(l, 1, RLENGTH - 1) : "" }
    BEGIN {
      n = split(ENVIRON["TW_OLD_ENTRY"], ol, "\n"); g = 0
      for (i = 1; i <= n; i++) {
        l = ol[i]; sub(/\r$/, "", l)
        if (l ~ /^\[/) { g = (l == "[Desktop Entry]"); continue }
        if (!g) continue
        if ((k = field(l, "^(Name|Icon|Comment)(\\[[^]]*\\])?=")) != "") { if (!(k in cur)) cur[k] = substr(l, length(k) + 2) }
        else if ((k = field(l, "^X-Tweakable-Original-(Name|Icon|Comment)(\\[[^]]*\\])?=")) != "") { k = substr(k, 22); if (!(k in rec)) rec[k] = substr(l, length(k) + 23); nrec++ }
        else if (l ~ /^StartupWMClass=/ && oldwm == "") oldwm = substr(l, 16)
        else if (l ~ /^Exec=/ && oldexec == "") oldexec = l
        else if (l ~ /^MimeType=/ && oldmime == "") oldmime = substr(l, 10)
      }
      ours = nrec > 0 && index(oldexec " ", " --app=" slug " ") > 0
      mime = (window != 1 && index(oldexec " ", " --app=" slug " ") > 0 && oldmime ~ /^[A-Za-z0-9!#$&^_.+\/;-]+$/) ? oldmime : ""
      split("Name Icon Comment", bases, " ")
      for (b = 1; b <= 3; b++) {
        B = bases[b]
        if (ours && (B in cur) && (!(B in rec) || cur[B] != rec[B]) && (B != "Icon" || icon_ok == 1)) { want[B] = cur[B]; nwant++ }
      }
    }
    { line[NR] = $0 }
    END {
      s = 0; e = NR + 1
      for (i = 1; i <= NR; i++) { l = line[i]; sub(/\r$/, "", l); if (l ~ /^\[/) { if (s) { e = i; break } if (l == "[Desktop Entry]") s = i } }
      last = e - 1; while (last > s && line[last] ~ /^[ \t\r]*$/) last--
      for (i = 1; i <= NR; i++) {
        l = line[i]; sub(/\r$/, "", l)
        k = (nwant && s && i > s && i < e) ? field(l, "^(Name|Icon|Comment)(\\[[^]]*\\])?=") : ""
        if (k != "") {
          if (!(k in written)) {
            written[k] = 1; inst[++ninst] = k; instv[k] = substr(l, length(k) + 2)
            B = k; sub(/\[.*$/, "", B)
            print k "=" ((B in want) ? want[B] : instv[k])
          }
        } else if (nwant && window == 1 && oldwm != "" && s && i > s && i < e && l ~ /^StartupWMClass=/) {
          print "StartupWMClass=" oldwm
        } else print line[i]
        if (nwant && i == last) {
          for (b = 1; b <= 3; b++) if ((bases[b] in want) && !(bases[b] in written)) print bases[b] "=" want[bases[b]]
          for (j = 1; j <= ninst; j++) { k = inst[j]; B = k; sub(/\[.*$/, "", B); print "X-Tweakable-Original-" B substr(k, length(B) + 1) "=" instv[k] }
        }
        if (mime != "" && s && i == last) print "MimeType=" mime
      }
    }' "$file")" || return 0
  printf '%s\n' "$out" >"$file"
}
# <<< keep_launcher_branding

# Is this machine actually able to RUN the core? The .desktop launcher + XDG paths below are
# desktop-environment-neutral (GNOME, KDE, XFCE, ...), but the core's Electron runtime still needs a
# glibc desktop with a few well-known libraries and a recent-enough kernel for its Landlock security
# cage. We check what we can BEFORE copying anything and explain clearly if it will not run - far
# better than leaving a launcher that dies later with a cryptic dynamic-loader error. All checks are
# best-effort (a missing probe tool never blocks); `--force` installs regardless of any hard finding.
preflight() {
  local exe="$here/core/@@CORE_EXE@@"
  local -a hard=() warn=()
  local w

  # 0. The download must have been extracted WITH its Unix file modes + symlinks. A Windows-style
  #    archiver (7-Zip under Wine, some GUI tools) silently drops every exec bit and turns symlinks into
  #    empty files, so the core's bundled node runtime can never be spawned: the app "builds" fail later
  #    with a cryptic `spawn ... ld-musl-x86_64.so.1 EACCES`. Check the two files that matter (the core
  #    binary + the loader we exec node through) and one symlink. Not overridable by --force: nothing
  #    that gets installed from such a tree can work, so re-extracting is the only fix.
  local node_dir musl_arch
  case "@@KIT_ARCH@@" in
    arm64) node_dir="linux-arm64"; musl_arch="aarch64" ;;
    *) node_dir="linux-x86_64"; musl_arch="x86_64" ;;
  esac
  local node_bin="$here/core/resources/native/node/$node_dir/bin"
  local loader="$node_bin/ld-musl-$musl_arch.so.1" libc="$node_bin/libc.musl-$musl_arch.so.1"
  # (A stripped tree leaves the symlink MISSING - the junk it becomes is `libc.musl-...so.1?`.)
  if [[ -e "$exe" && -e "$loader" ]] &&
    [[ ! -x "$exe" || ! -x "$loader" || ! -x "$node_bin/node" || ! -L "$libc" ]]; then
    echo "$(t "The download was extracted WITHOUT its Unix file permissions (executable bits / symlinks),
so \"@@KIT_NAME@@\" cannot run from it. This happens with Windows-style archivers (7-Zip under
Wine, some GUI tools). Delete this folder and extract the .tar.gz with:
  tar -xzf <the downloaded .tar.gz>
then re-run install.sh from the extracted folder." \
      "Le téléchargement a été extrait SANS ses permissions de fichiers Unix (bits d'exécution / liens
symboliques), donc « @@KIT_NAME@@ » ne peut pas s'exécuter depuis ce dossier. Cela arrive avec les
archiveurs de style Windows (7-Zip sous Wine, certains outils graphiques). Supprimez ce dossier et
extrayez le .tar.gz avec :
  tar -xzf <le .tar.gz téléchargé>
puis relancez install.sh depuis le dossier extrait." \
      "Der Download wurde OHNE seine Unix-Dateirechte (Ausführungsbits / symbolische Links) entpackt,
daher kann „@@KIT_NAME@@“ daraus nicht laufen. Das passiert mit Packprogrammen im Windows-Stil
(7-Zip unter Wine, manche grafischen Werkzeuge). Lösche diesen Ordner und entpacke die .tar.gz mit:
  tar -xzf <die heruntergeladene .tar.gz>
und starte install.sh dann aus dem entpackten Ordner erneut." \
      "La descarga se extrajo SIN sus permisos de archivo Unix (bits de ejecución / enlaces simbólicos),
así que “@@KIT_NAME@@” no puede ejecutarse desde ella. Esto pasa con los archivadores al estilo de
Windows (7-Zip en Wine, algunas herramientas gráficas). Borra esta carpeta y extrae el .tar.gz con:
  tar -xzf <el .tar.gz descargado>
y vuelve a ejecutar install.sh desde la carpeta extraída." \
      "ダウンロードしたファイルがUnixのファイル権限（実行ビット／シンボリックリンク）なしで展開されたため、
「@@KIT_NAME@@」をここから実行できません。これはWindows風のアーカイバー（Wine上の7-Zip、一部のGUIツール）で
起こります。このフォルダーを削除し、次のコマンドで.tar.gzを展開してください：
  tar -xzf <ダウンロードした.tar.gz>
その後、展開したフォルダーからinstall.shをもう一度実行してください。")" >&2
    exit 1
  fi

  # 1. CPU architecture must match the build (a wrong-arch launcher cannot even be loaded).
  local want_arch m
  case "@@KIT_ARCH@@" in
    x64) want_arch='x86_64|amd64' ;;
    arm64) want_arch='aarch64|arm64' ;;
    *) want_arch='' ;;
  esac
  m="$(uname -m 2>/dev/null || echo unknown)"
  if [[ -n "$want_arch" ]] && ! grep -qE "^($want_arch)\$" <<<"$m"; then
    hard+=("$(t "This Kit is built for @@KIT_ARCH@@, but this machine's CPU is '$m'. Download the build that matches your CPU." \
      "Ce Kit est conçu pour @@KIT_ARCH@@, mais le processeur de cette machine est « $m ». Téléchargez la version qui correspond à votre processeur." \
      "Dieses Kit ist für @@KIT_ARCH@@ gebaut, aber der Prozessor dieses Computers ist „${m}“. Lade die Version herunter, die zu deinem Prozessor passt." \
      "Este Kit está hecho para @@KIT_ARCH@@, pero el procesador de este equipo es “${m}”. Descarga la versión que corresponde a tu procesador." \
      "このKitは@@KIT_ARCH@@向けですが、このマシンのCPUは「${m}」です。お使いのCPUに合ったビルドをダウンロードしてください。")")
  fi

  # 2. Libraries the core links against directly (and whether this is even a glibc system).
  if command -v ldd >/dev/null 2>&1 && [[ -e "$exe" ]]; then
    local ldd_out
    ldd_out="$(ldd "$exe" 2>&1 || true)"
    if grep -qiE 'not a dynamic executable|ld-musl|/lib/ld-musl' <<<"$ldd_out"; then
      hard+=("$(t "The core needs the GNU C library (glibc). This system looks musl-based (e.g. Alpine Linux), which Electron does not support." \
        "Le Core a besoin de la bibliothèque C GNU (glibc). Ce système semble basé sur musl (par exemple Alpine Linux), qu'Electron ne prend pas en charge." \
        "Der Kern braucht die GNU-C-Bibliothek (glibc). Dieses System scheint auf musl zu basieren (z. B. Alpine Linux), was Electron nicht unterstützt." \
        "El núcleo necesita la biblioteca C de GNU (glibc). Este sistema parece basado en musl (p. ej., Alpine Linux), que Electron no admite." \
        "コアにはGNU Cライブラリ（glibc）が必要です。このシステムはmuslベース（Alpine Linuxなど）のようですが、Electronはmuslに対応していません。")")
    fi
    local missing
    missing="$(grep -oE '[[:alnum:]._+-]+\.so[.0-9]* => not found' <<<"$ldd_out" | awk '{print $1}' | sort -u || true)"
    if [[ -n "$missing" ]]; then
      hard+=("$(t "Missing system libraries the core links against:" \
        "Bibliothèques système manquantes dont le Core dépend :" \
        "Fehlende Systembibliotheken, die der Kern braucht:" \
        "Faltan bibliotecas del sistema que usa el núcleo:" \
        "コアが使うシステムライブラリが見つかりません：")"$'\n'"$(sed 's/^/        - /' <<<"$missing")")
    fi
  fi

  # 2b. Libraries Electron loads at RUNTIME via dlopen - these do NOT appear in ldd, so probe the
  #     linker cache directly. GTK + NSS are hard requirements; without them no window ever opens.
  have_lib() {
    if command -v ldconfig >/dev/null 2>&1; then ldconfig -p 2>/dev/null | grep -qF "$1" && return 0; fi
    local d
    for d in /usr/lib /usr/lib64 /lib /lib64 /usr/lib/*-linux-gnu; do
      [[ -e "$d/$1" ]] && return 0
    done
    return 1
  }
  have_lib libgtk-3.so.0 || have_lib libgtk-4.so.1 ||
    hard+=("$(t "GTK is not installed (need libgtk-3 or libgtk-4) - the app window cannot open without it." \
      "GTK n'est pas installé (libgtk-3 ou libgtk-4 requis) - la fenêtre de l'application ne peut pas s'ouvrir sans lui." \
      "GTK ist nicht installiert (libgtk-3 oder libgtk-4 nötig) - ohne GTK kann sich das App-Fenster nicht öffnen." \
      "GTK no está instalado (se necesita libgtk-3 o libgtk-4): sin él, la ventana de la app no puede abrirse." \
      "GTKがインストールされていません（libgtk-3またはlibgtk-4が必要です）。GTKがないとアプリのウィンドウを開けません。")")
  have_lib libnss3.so ||
    hard+=("$(t "NSS is not installed (need libnss3) - Electron cannot start without it." \
      "NSS n'est pas installé (libnss3 requis) - Electron ne peut pas démarrer sans lui." \
      "NSS ist nicht installiert (libnss3 nötig) - ohne NSS kann Electron nicht starten." \
      "NSS no está instalado (se necesita libnss3): sin él, Electron no puede iniciarse." \
      "NSSがインストールされていません（libnss3が必要です）。NSSがないとElectronを起動できません。")")
  have_lib libgbm.so.1 ||
    warn+=("$(t "libgbm is missing - hardware-accelerated rendering is unavailable (the app still runs, in software)." \
      "libgbm est absent - le rendu accéléré par le matériel n'est pas disponible (l'application fonctionne quand même, en logiciel)." \
      "libgbm fehlt - hardwarebeschleunigtes Rendern ist nicht verfügbar (die App läuft trotzdem, per Software)." \
      "Falta libgbm: el renderizado acelerado por hardware no está disponible (la app funciona igual, por software)." \
      "libgbmがありません。ハードウェアアクセラレーションによる描画は使えません（アプリはソフトウェア描画で動作します）。")")

  # 3. Kernel new enough for the Landlock cage that confines the AI assistant (core security guarantee).
  local kr kmaj kmin
  kr="$(uname -r 2>/dev/null || echo 0.0)"
  kmaj="${kr%%.*}"
  kmin="${kr#*.}"
  kmin="${kmin%%[!0-9]*}"
  [[ "$kmaj" =~ ^[0-9]+$ ]] || kmaj=0
  [[ "$kmin" =~ ^[0-9]+$ ]] || kmin=0
  if ((kmaj < 5 || (kmaj == 5 && kmin < 13))); then
    warn+=("$(t "Linux kernel $kr is older than 5.13, so the Landlock security cage that confines the AI assistant is unavailable. The app still runs, but with weaker isolation." \
      "Le noyau Linux $kr est antérieur à 5.13 : la cage de sécurité Landlock qui confine l'assistant IA n'est donc pas disponible. L'application fonctionne quand même, mais avec une isolation plus faible." \
      "Der Linux-Kernel $kr ist älter als 5.13, daher ist der Landlock-Sicherheitskäfig, der den KI-Assistenten einschränkt, nicht verfügbar. Die App läuft trotzdem, aber mit schwächerer Isolierung." \
      "El kernel de Linux $kr es anterior a 5.13, así que la jaula de seguridad Landlock que confina al asistente de IA no está disponible. La app funciona igual, pero con un aislamiento más débil." \
      "Linuxカーネル${kr}は5.13より古いため、AIアシスタントを閉じ込めるLandlockのセキュリティケージを使えません。アプリは動作しますが、隔離は弱くなります。")")
  fi

  # 4. User namespaces switched OFF system-wide: Electron's Chromium sandbox then cannot start (it needs
  #    them, or a root-owned setuid chrome-sandbox this per-user install cannot set). Unlike Ubuntu's
  #    AppArmor restriction (ensure_userns_profile), no per-program profile can fix this.
  if [[ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" == 0 ]] ||
    [[ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" == 0 ]]; then
    hard+=("$(t "User namespaces are disabled on this system (user.max_user_namespaces=0 or kernel.unprivileged_userns_clone=0), so the app's security sandbox cannot start. Ask your administrator to enable them." \
      "Les espaces de noms utilisateur sont désactivés sur ce système (user.max_user_namespaces=0 ou kernel.unprivileged_userns_clone=0) : le bac à sable de sécurité de l'application ne peut donc pas démarrer. Demandez à votre administrateur de les activer." \
      "User-Namespaces sind auf diesem System deaktiviert (user.max_user_namespaces=0 oder kernel.unprivileged_userns_clone=0), daher kann die Sicherheits-Sandbox der App nicht starten. Bitte deinen Administrator, sie zu aktivieren." \
      "Los espacios de nombres de usuario están desactivados en este sistema (user.max_user_namespaces=0 o kernel.unprivileged_userns_clone=0), así que el sandbox de seguridad de la app no puede iniciarse. Pide a tu administrador que los active." \
      "このシステムではユーザー名前空間が無効になっている（user.max_user_namespaces=0またはkernel.unprivileged_userns_clone=0）ため、アプリのセキュリティサンドボックスを起動できません。管理者に有効にするよう依頼してください。")")
  fi

  # --- Report. Warnings are informational; hard findings abort unless --force. ---
  if ((${#warn[@]})); then
    for w in "${warn[@]}"; do printf '  ! %s\n' "$w" >&2; done
  fi
  if ((${#hard[@]})); then
    echo >&2
    echo "$(t "This machine cannot run \"@@KIT_NAME@@\" as-is:" \
      "Cette machine ne peut pas exécuter « @@KIT_NAME@@ » en l'état :" \
      "Dieser Computer kann „@@KIT_NAME@@“ so nicht ausführen:" \
      "Este equipo no puede ejecutar “@@KIT_NAME@@” tal como está:" \
      "このマシンは、このままでは「@@KIT_NAME@@」を実行できません：")" >&2
    for w in "${hard[@]}"; do printf '  x %s\n' "$w" >&2; done
    echo >&2
    if [[ "$force" == 1 ]]; then
      echo "$(t "  (--force given: installing anyway - the launcher may fail to start.)" \
        "  (--force donné : installation quand même - le lanceur risque de ne pas démarrer.)" \
        "  (--force angegeben: Es wird trotzdem installiert - das Startprogramm startet eventuell nicht.)" \
        "  (se indicó --force: se instala de todos modos; puede que el lanzador no se inicie.)" \
        "  （--forceが指定されたため、そのままインストールします。ランチャーが起動しない場合があります。）")" >&2
    else
      echo "$(t "Fix the above and re-run, or 'bash install.sh --force' to install regardless." \
        "Corrigez ce qui précède et relancez, ou lancez « bash install.sh --force » pour installer malgré tout." \
        "Behebe die Punkte oben und starte erneut, oder führe „bash install.sh --force“ aus, um trotzdem zu installieren." \
        "Corrige lo anterior y vuelve a ejecutarlo, o usa “bash install.sh --force” para instalar de todos modos." \
        "上記を解決してからもう一度実行するか、「bash install.sh --force」で強制的にインストールしてください。")" >&2
      exit 1
    fi
  fi
}

# --- Ubuntu 23.10+ (and derivatives on its kernel): user namespaces need an AppArmor profile. -------------
# kernel.apparmor_restrict_unprivileged_userns=1 (an Ubuntu kernel setting - absent on Debian, Fedora, Arch,
# ...) denies user namespaces to every program without an AppArmor profile granting `userns,`. Electron's
# Chromium sandbox needs them (or a root-owned setuid chrome-sandbox) and aborts at startup without them
# ("The SUID sandbox helper binary was found, but is not configured correctly"); our sandbox helper needs
# them for the AI agent's own empty network namespace. The fix is Ubuntu's own pattern for Chrome / VS Code
# (/etc/apparmor.d/chrome, code): an otherwise-unconfined profile adding `userns,`, bound to this major's
# core binary + helper paths. It needs root ONCE per Kit major; the uninstaller removes it. Catch: the
# paths sit in the user's home, so any process of this user could place a binary there and get user
# namespaces - the pre-23.10 default for every program. Applied ONLY when the restriction is active.
userns_restricted() {
  [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" == 1 ]] &&
    [[ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" == Y ]]
}

# The profile text. AppArmor matches the RESOLVED path, so a symlinked ~/.local/share is resolved first;
# AppArmor glob characters in the path are escaped (the quotes only cover spaces).
apparmor_profile_text() {
  local dir esc
  dir="$(realpath -m "$core_dir" 2>/dev/null || echo "$core_dir")"
  esc="$(printf '%s' "$dir" | sed 's/[][\\*?{}^"]/\\&/g')"
  cat <<EOF
# Added by the "@@KIT_NAME@@" installer for user $(id -un) - removed by its uninstaller.
# Ubuntu 23.10+ only lets programs with an AppArmor profile create user namespaces; this core's
# Chromium sandbox and its AI-agent sandbox helper need them. Grants nothing else (unconfined).
abi <abi/4.0>,
include <tunables/global>

profile $aa_profile_name "$esc/{@@CORE_EXE@@,resources/native/sandbox-helper/prebuilt/*/sandbox-helper}" flags=(unconfined) {
  userns,
}
EOF
}

# Run a command as root: sudo (asks in this terminal), else pkexec (asks in a desktop dialog).
as_root() {
  if command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  elif command -v pkexec >/dev/null 2>&1; then
    pkexec "$@"
  else
    echo "$(t "Neither sudo nor pkexec is available to run this as root." \
      "Ni sudo ni pkexec n'est disponible pour lancer ceci en tant que root." \
      "Weder sudo noch pkexec ist verfügbar, um dies als root auszuführen." \
      "No hay sudo ni pkexec para ejecutar esto como root." \
      "これをrootとして実行するためのsudoもpkexecも見つかりません。")" >&2
    return 127
  fi
}

# Before anything is placed: when the restriction is active and this major's profile is missing (or
# stale), explain, ask, and add it as root. Declining - or no terminal to ask in - STOPS the install with
# nothing installed (a Kit that cannot start must not be installed). --force skips it.
ensure_userns_profile() {
  userns_restricted || return 0
  local want
  want="$(apparmor_profile_text)"
  # Already in place (an update / reinstall of this major): nothing to ask. A repair run (--add-apparmor-profile)
  # always rewrites + reloads, since the file can be present but not loaded.
  if [[ "$do_aa_fix" != 1 && -f "$aa_profile_file" && "$(cat "$aa_profile_file" 2>/dev/null)" == "$want" ]]; then
    return 0
  fi

  local programs="  $core_exe
  $core_dir/resources/native/sandbox-helper/prebuilt/<cpu>/sandbox-helper"
  echo
  echo "$(t "This version of Ubuntu (23.10 or later) blocks a security feature \"@@KIT_NAME@@\" needs:
\"user namespaces\" (its sandboxes are built on them), which Ubuntu only allows for programs with an
AppArmor profile. Without one, the app cannot start.

The installer can add that profile for this Kit's two programs only:
$programs
It allows nothing else, it is saved as $aa_profile_file,
and the uninstaller removes it. Adding it needs your password once (administrator rights)." \
    "Cette version d'Ubuntu (23.10 ou plus récente) bloque une fonction de sécurité dont « @@KIT_NAME@@ » a
besoin : les « espaces de noms utilisateur » (ses bacs à sable reposent sur eux), qu'Ubuntu n'autorise que
pour les programmes dotés d'un profil AppArmor. Sans profil, l'application ne peut pas démarrer.

L'installateur peut ajouter ce profil pour les deux programmes de ce Kit seulement :
$programs
Il n'autorise rien d'autre, il est enregistré sous $aa_profile_file,
et le désinstallateur le retire. L'ajouter demande votre mot de passe une fois (droits d'administrateur)." \
    "Diese Ubuntu-Version (23.10 oder neuer) blockiert eine Sicherheitsfunktion, die „@@KIT_NAME@@“ braucht:
„User-Namespaces“ (seine Sandboxes bauen darauf auf), die Ubuntu nur Programmen mit einem
AppArmor-Profil erlaubt. Ohne Profil kann die App nicht starten.

Das Installationsprogramm kann dieses Profil nur für die zwei Programme dieses Kits hinzufügen:
$programs
Es erlaubt nichts anderes, wird als $aa_profile_file gespeichert,
und das Deinstallationsprogramm entfernt es wieder. Zum Hinzufügen wird einmal dein Passwort gebraucht
(Administratorrechte)." \
    "Esta versión de Ubuntu (23.10 o posterior) bloquea una función de seguridad que “@@KIT_NAME@@” necesita:
los “espacios de nombres de usuario” (sus sandboxes se basan en ellos), que Ubuntu solo permite a los
programas con un perfil de AppArmor. Sin él, la app no puede iniciarse.

El instalador puede añadir ese perfil solo para los dos programas de este Kit:
$programs
No permite nada más, se guarda como $aa_profile_file
y el desinstalador lo quita. Para añadirlo, se te pedirá la contraseña una vez (derechos de administrador)." \
    "このバージョンのUbuntu（23.10以降）は、「@@KIT_NAME@@」が必要とするセキュリティ機能
「ユーザー名前空間」（サンドボックスの基盤）を、AppArmorプロファイルを持つプログラムにしか許可しません。
プロファイルがないとアプリを起動できません。

インストーラーは、このKitの2つのプログラムに限ってこのプロファイルを追加できます：
$programs
ほかには何も許可しません。プロファイルは${aa_profile_file}として保存され、
アンインストーラーが削除します。追加には一度だけパスワード（管理者権限）が必要です。")"
  echo

  if [[ "$force" == 1 ]]; then
    echo "$(t "  (--force given: installing WITHOUT the profile - the app will not start until it is added.)" \
      "  (--force donné : installation SANS le profil - l'application ne démarrera pas tant qu'il n'est pas ajouté.)" \
      "  (--force angegeben: Installation OHNE das Profil - die App startet erst, wenn es hinzugefügt ist.)" \
      "  (se indicó --force: se instala SIN el perfil; la app no se iniciará hasta que se añada.)" \
      "  （--forceが指定されたため、プロファイルなしでインストールします。追加するまでアプリは起動しません。）")" >&2
    return 0
  fi
  if [[ ! -t 0 ]]; then
    if [[ "$do_aa_fix" == 1 ]]; then
      echo "$(t "Run this from a terminal (it asks for your password):" \
        "Lancez ceci depuis un terminal (votre mot de passe est demandé) :" \
        "Führe dies in einem Terminal aus (es fragt nach deinem Passwort):" \
        "Ejecuta esto desde una terminal (pide tu contraseña):" \
        "ターミナルから次を実行してください（パスワードを求められます）：")" >&2
      echo "  \"$core_launcher\" --add-apparmor-profile" >&2
    else
      echo "$(t "Installation stopped - nothing was installed. Run this installer from a terminal to allow it:" \
        "Installation arrêtée - rien n'a été installé. Lancez cet installateur depuis un terminal pour l'autoriser :" \
        "Installation abgebrochen - nichts wurde installiert. Führe dieses Installationsprogramm in einem Terminal aus, um es zu erlauben:" \
        "Instalación detenida: no se instaló nada. Ejecuta este instalador desde una terminal para permitirlo:" \
        "インストールを中止しました。何もインストールされていません。許可するには、ターミナルからこのインストーラーを実行してください：")" >&2
      echo "  bash \"$self_resolved\"" >&2
    fi
    exit 1
  fi

  local reply=""
  read -r -p "$(t "Add the AppArmor profile now? [Y/n] " \
    "Ajouter le profil AppArmor maintenant ? [O/n] " \
    "Das AppArmor-Profil jetzt hinzufügen? [J/n] " \
    "¿Añadir el perfil de AppArmor ahora? [S/n] " \
    "AppArmorプロファイルを今すぐ追加しますか？[Y/n] ")" reply || reply=""
  if is_no "$reply"; then
    if [[ "$do_aa_fix" == 1 ]]; then
      echo "$(t "Cancelled - no profile added (\"@@KIT_NAME@@\" cannot start on this system without it)." \
        "Annulé - aucun profil ajouté (« @@KIT_NAME@@ » ne peut pas démarrer sur ce système sans lui)." \
        "Abgebrochen - kein Profil hinzugefügt („@@KIT_NAME@@“ kann auf diesem System ohne Profil nicht starten)." \
        "Cancelado: no se añadió ningún perfil (“@@KIT_NAME@@” no puede iniciarse en este sistema sin él)." \
        "キャンセルしました。プロファイルは追加されていません（このシステムでは、プロファイルがないと「@@KIT_NAME@@」を起動できません）。")"
    else
      echo "$(t "Installation cancelled - nothing was installed (\"@@KIT_NAME@@\" cannot start on this system without the profile)." \
        "Installation annulée - rien n'a été installé (« @@KIT_NAME@@ » ne peut pas démarrer sur ce système sans le profil)." \
        "Installation abgebrochen - nichts wurde installiert („@@KIT_NAME@@“ kann auf diesem System ohne das Profil nicht starten)." \
        "Instalación cancelada: no se instaló nada (“@@KIT_NAME@@” no puede iniciarse en este sistema sin el perfil)." \
        "インストールをキャンセルしました。何もインストールされていません（このシステムでは、プロファイルがないと「@@KIT_NAME@@」を起動できません）。")"
    fi
    exit 1
  fi
  # Written + loaded in ONE root call, with the text on stdin (the password prompt reads the terminal, not
  # stdin). A profile that fails to load is removed again, so a stale file never passes the check above.
  # `cd /` first: the root shell inherits our cwd, which may be gone (re-extracted download folder).
  if ! as_root sh -c 'cd / && umask 022 && cat > "$1" && { apparmor_parser -r "$1" || { rm -f "$1"; exit 1; }; }' \
    sh "$aa_profile_file" <<<"$want"; then
    if [[ "$do_aa_fix" == 1 ]]; then
      echo "$(t "Could not add the AppArmor profile." \
        "Impossible d'ajouter le profil AppArmor." \
        "Das AppArmor-Profil konnte nicht hinzugefügt werden." \
        "No se pudo añadir el perfil de AppArmor." \
        "AppArmorプロファイルを追加できませんでした。")" >&2
    else
      echo "$(t "Could not add the AppArmor profile - installation stopped, nothing was installed." \
        "Impossible d'ajouter le profil AppArmor - installation arrêtée, rien n'a été installé." \
        "Das AppArmor-Profil konnte nicht hinzugefügt werden - Installation abgebrochen, nichts wurde installiert." \
        "No se pudo añadir el perfil de AppArmor: instalación detenida, no se instaló nada." \
        "AppArmorプロファイルを追加できませんでした。インストールを中止しました。何もインストールされていません。")" >&2
    fi
    exit 1
  fi
  echo "$(t "AppArmor profile added: $aa_profile_file" \
    "Profil AppArmor ajouté : $aa_profile_file" \
    "AppArmor-Profil hinzugefügt: $aa_profile_file" \
    "Perfil de AppArmor añadido: $aa_profile_file" \
    "AppArmorプロファイルを追加しました：$aa_profile_file")"
}

# Uninstall: remove this major's profile (root). Best-effort - a leftover profile is harmless (it only
# names paths that are gone after the uninstall), so failing here never blocks the rest of the uninstall.
remove_userns_profile() {
  [[ -f "$aa_profile_file" ]] || return 0
  echo "$(t "Removing the AppArmor profile $aa_profile_file (needs your password)..." \
    "Retrait du profil AppArmor $aa_profile_file (votre mot de passe est demandé)..." \
    "Das AppArmor-Profil $aa_profile_file wird entfernt (braucht dein Passwort)..." \
    "Quitando el perfil de AppArmor $aa_profile_file (pide tu contraseña)..." \
    "AppArmorプロファイル${aa_profile_file}を削除しています（パスワードが必要です）...")"
  if [[ -t 0 ]] &&
    as_root sh -c 'cd /; apparmor_parser -R "$1" 2>/dev/null; rm -f "$1"' sh "$aa_profile_file"; then
    echo "$(t "AppArmor profile removed." \
      "Profil AppArmor retiré." \
      "AppArmor-Profil entfernt." \
      "Perfil de AppArmor quitado." \
      "AppArmorプロファイルを削除しました。")"
  else
    echo "$(t "Could not remove it now. To remove it yourself:" \
      "Impossible de le retirer maintenant. Pour le retirer vous-même :" \
      "Es konnte jetzt nicht entfernt werden. So entfernst du es selbst:" \
      "No se pudo quitar ahora. Para quitarlo tú mismo:" \
      "今は削除できませんでした。自分で削除するには、次を実行してください：")" >&2
    echo "  sudo apparmor_parser -R \"$aa_profile_file\"; sudo rm -f \"$aa_profile_file\"" >&2
  fi
}

# The copy PLACED in the Kit (cores/<major>/uninstall.sh) has no payload to install from, so it can ONLY
# uninstall. A bare run of it (a manual terminal run) therefore MEANS "uninstall" and drops into the
# interactive confirmation below, rather than erroring about a missing flag. The DOWNLOAD's install.sh
# (outside kit_root) is unaffected: bare there still installs.
# --add-apparmor-profile (the fix the core's launcher shows when this major's Ubuntu profile is missing - an
# upgrade from Ubuntu 22.04 after the install, an --force install, a deleted profile): (re)add the profile
# and exit. Handled BEFORE the rule below, since it is normally run through the placed copy.
if [[ "$do_aa_fix" == 1 ]]; then
  if ! userns_restricted; then
    echo "$(t "Not needed: this system does not restrict user namespaces with AppArmor." \
      "Inutile : ce système ne restreint pas les espaces de noms utilisateur avec AppArmor." \
      "Nicht nötig: Dieses System schränkt User-Namespaces nicht mit AppArmor ein." \
      "No hace falta: este sistema no restringe los espacios de nombres de usuario con AppArmor." \
      "不要です。このシステムはAppArmorでユーザー名前空間を制限していません。")"
    exit 0
  fi
  ensure_userns_profile
  echo "$(t "Done - you can start \"@@KIT_NAME@@\" again." \
    "Terminé - vous pouvez relancer « @@KIT_NAME@@ »." \
    "Fertig - du kannst „@@KIT_NAME@@“ wieder starten." \
    "Listo: ya puedes volver a iniciar “@@KIT_NAME@@”." \
    "完了しました。「@@KIT_NAME@@」をもう一度起動できます。")"
  exit 0
fi

if [[ "$self_resolved" == "$uninstall_script" ]]; then
  do_uninstall=1
fi

if [[ "$do_uninstall" == 1 ]]; then
  # Mirrors the Windows NSIS customUnInstall: remove the CORE + launcher + icons + the starter's
  # regenerable template, and ALWAYS KEEP every clone + all its data. The uninstaller NEVER deletes a
  # user's app - a clone or a downloaded app: deleting the Core (and the Kit-provided template) is
  # reversible (reinstall the Kit), deleting a user's reshaped app is not. Never touches another Kit /
  # major, and never core.db.

  # --- Enumerate the apps that DEPEND on the Core we are about to remove: every apps/<appSlug>/<major>/.
  #     Removing the Core stops ALL of them until the Kit is reinstalled. We list the ones BEYOND the
  #     starter (downloaded apps, or another app slug) so the warning below can be louder + itemized. ---
  other_app_dirs=()
  if [[ -d "$kit_root/apps" ]]; then
    for seg_dir in "$kit_root"/apps/*/; do
      [[ -d "${seg_dir}@@CORE_MAJOR@@" ]] || continue
      [[ "$(basename "$seg_dir")" == "@@APP_SLUG@@" ]] && continue
      other_app_dirs+=("${seg_dir}@@CORE_MAJOR@@")
    done
  fi
  other_count=${#other_app_dirs[@]}

  # --- Enumerate OTHER core majors of this Kit that are installed alongside this one. This uninstaller
  #     only ever removes ITS OWN major (cores/@@CORE_MAJOR@@); any sibling major keeps working. We list
  #     them so the confirm message can say precisely what stays vs goes. ---
  other_majors=()
  if [[ -d "$kit_root/cores" ]]; then
    for c in "$kit_root"/cores/*/; do
      m="$(basename "$c")"
      [[ "$m" == "@@CORE_MAJOR@@" ]] && continue
      [[ -x "${c}@@CORE_EXE@@" ]] && other_majors+=("$m")
    done
  fi
  # Their list, as each language writes it: ", " (Japanese: "、").
  majors_comma="" majors_ja=""
  for m in "${other_majors[@]}"; do
    majors_comma="${majors_comma:+$majors_comma, }$m"
    majors_ja="${majors_ja:+${majors_ja}、}$m"
  done

  # --- Confirm first (TTY only). The safety gate for a bare terminal run of the placed uninstaller;
  #     defaults to Yes because reaching here is an explicit uninstall intent. A piped run has no TTY and
  #     proceeds without asking (never blocks). A No cancels before anything is touched. ---
  if [[ -t 0 ]]; then
    echo "$(t "Uninstall core major @@CORE_MAJOR@@ of \"@@KIT_NAME@@\"?" \
      "Désinstaller la version majeure @@CORE_MAJOR@@ du Core de « @@KIT_NAME@@ » ?" \
      "Die Kern-Hauptversion @@CORE_MAJOR@@ von „@@KIT_NAME@@“ deinstallieren?" \
      "¿Desinstalar la versión principal @@CORE_MAJOR@@ del núcleo de “@@KIT_NAME@@”?" \
      "「@@KIT_NAME@@」のコアのメジャーバージョン@@CORE_MAJOR@@をアンインストールしますか？")"
    echo "$(t "  This removes ONLY this Kit's core major @@CORE_MAJOR@@ (cores/@@CORE_MAJOR@@) + its launcher and menu entries." \
      "  Ceci retire UNIQUEMENT la version majeure @@CORE_MAJOR@@ du Core de ce Kit (cores/@@CORE_MAJOR@@), avec son lanceur et ses entrées de menu." \
      "  Dies entfernt NUR die Kern-Hauptversion @@CORE_MAJOR@@ dieses Kits (cores/@@CORE_MAJOR@@) samt Startprogramm und Menüeinträgen." \
      "  Esto quita SOLO la versión principal @@CORE_MAJOR@@ del núcleo de este Kit (cores/@@CORE_MAJOR@@), con su lanzador y sus entradas de menú." \
      "  このKitのコアのメジャーバージョン@@CORE_MAJOR@@（cores/@@CORE_MAJOR@@）と、そのランチャーとメニュー項目だけを削除します。")"
    if [[ "${#other_majors[@]}" -gt 0 ]]; then
      echo "$(t "  Your other installed core major(s) STAY and keep working: $majors_comma." \
        "  Vos autres versions majeures du Core installées RESTENT et continuent de fonctionner : $majors_comma." \
        "  Deine anderen installierten Kern-Hauptversionen BLEIBEN und funktionieren weiter: $majors_comma." \
        "  Tus otras versiones principales del núcleo instaladas SE QUEDAN y siguen funcionando: $majors_comma." \
        "  インストール済みのほかのコアのメジャーバージョンは残り、引き続き動作します：${majors_ja}。")"
    fi
    echo "$(t "  Your apps and ALL their data are KEPT - this uninstaller never deletes them." \
      "  Vos applications et TOUTES leurs données sont GARDÉES - ce désinstallateur ne les supprime jamais." \
      "  Deine Apps und ALLE ihre Daten BLEIBEN ERHALTEN - dieses Deinstallationsprogramm löscht sie nie." \
      "  Tus apps y TODOS sus datos se CONSERVAN: este desinstalador nunca los borra." \
      "  アプリとそのすべてのデータは残ります。このアンインストーラーがそれらを削除することはありません。")"
    echo
    echo "$(t "  Note: removing this core stops every app that runs on major @@CORE_MAJOR@@ until you reinstall it." \
      "  Remarque : retirer ce Core arrête toutes les applications qui tournent sur la version majeure @@CORE_MAJOR@@, jusqu'à ce que vous le réinstalliez." \
      "  Hinweis: Das Entfernen dieses Kerns stoppt jede App, die auf der Hauptversion @@CORE_MAJOR@@ läuft, bis du ihn neu installierst." \
      "  Nota: quitar este núcleo detiene todas las apps que funcionan en la versión principal @@CORE_MAJOR@@ hasta que lo reinstales." \
      "  注意：このコアを削除すると、再インストールするまで、メジャーバージョン@@CORE_MAJOR@@で動くすべてのアプリが動かなくなります。")"
    if [[ "$other_count" == 1 ]]; then
      echo "$(t "  !!  WARNING: 1 app besides the starter runs on major @@CORE_MAJOR@@ and will stop working:" \
        "  !!  ATTENTION : 1 application en plus de l'application de départ tourne sur la version majeure @@CORE_MAJOR@@ et cessera de fonctionner :" \
        "  !!  WARNUNG: 1 App neben der Starter-App läuft auf der Hauptversion @@CORE_MAJOR@@ und funktioniert dann nicht mehr:" \
        "  !!  AVISO: 1 app además de la app inicial funciona en la versión principal @@CORE_MAJOR@@ y dejará de funcionar:" \
        "  !!  警告：スターターアプリ以外の1個のアプリがメジャーバージョン@@CORE_MAJOR@@で動いており、動かなくなります：")"
    elif [[ "$other_count" -gt 1 ]]; then
      echo "$(t "  !!  WARNING: $other_count apps besides the starter run on major @@CORE_MAJOR@@ and will stop working:" \
        "  !!  ATTENTION : $other_count applications en plus de l'application de départ tournent sur la version majeure @@CORE_MAJOR@@ et cesseront de fonctionner :" \
        "  !!  WARNUNG: $other_count Apps neben der Starter-App laufen auf der Hauptversion @@CORE_MAJOR@@ und funktionieren dann nicht mehr:" \
        "  !!  AVISO: $other_count apps además de la app inicial funcionan en la versión principal @@CORE_MAJOR@@ y dejarán de funcionar:" \
        "  !!  警告：スターターアプリ以外の${other_count}個のアプリがメジャーバージョン@@CORE_MAJOR@@で動いており、動かなくなります：")"
    fi
    if [[ "$other_count" -gt 0 ]]; then
      for d in "${other_app_dirs[@]}"; do echo "        $d"; done
    fi
    reply=""
    read -r -p "$(t "Uninstall core major @@CORE_MAJOR@@? [Y/n] " \
      "Désinstaller la version majeure @@CORE_MAJOR@@ du Core ? [O/n] " \
      "Die Kern-Hauptversion @@CORE_MAJOR@@ deinstallieren? [J/n] " \
      "¿Desinstalar la versión principal @@CORE_MAJOR@@ del núcleo? [S/n] " \
      "コアのメジャーバージョン@@CORE_MAJOR@@をアンインストールしますか？[Y/n] ")" reply || reply=""
    if is_no "$reply"; then
      echo "$(t "Cancelled - nothing was removed." \
        "Annulé - rien n'a été retiré." \
        "Abgebrochen - nichts wurde entfernt." \
        "Cancelado: no se quitó nada." \
        "キャンセルしました。何も削除されていません。")"
      exit 0
    fi
  fi

  # --- Launcher + icons. Remove the app launcher and the hidden window entries, plus any stale
  #     Start-menu "Uninstall <Kit>" entry (this script never creates one). ---
  rm -f "$desktop_file" "$app_window_desktop_file" "$core_window_desktop_file"
  # The MIME types the starter defined for its own file extensions (app-launchers.ts writeLinuxMimePackage).
  if [[ -f "$mime_dir/packages/tweakable-app-@@APP_SLUG@@-@@CORE_MAJOR@@.xml" ]]; then
    rm -f "$mime_dir/packages/tweakable-app-@@APP_SLUG@@-@@CORE_MAJOR@@.xml"
    command -v update-mime-database >/dev/null 2>&1 && update-mime-database "$mime_dir" 2>/dev/null || true
  fi
  find "$icons_dir" \( -name "$icon.png" -o -name "$app_window_icon.png" -o -name "$core_window_icon.png" \) -delete 2>/dev/null || true
  rm -f "$icons_dir/scalable/apps/$icon.svg" "$icons_dir/scalable/apps/$app_window_icon.svg" 2>/dev/null || true
  refresh

  # --- The CORE for this major (mirrors Windows wiping $INSTDIR = the cores dir). Only cores/<major>;
  #     prune the now-empty cores/ ONLY if empty, so other coexisting majors survive. ---
  rm -rf "$core_dir"
  rmdir "$kit_root/cores" 2>/dev/null || true
  # This major's Ubuntu AppArmor profile (if the install added one) goes with its core.
  remove_userns_profile
  # The core-owned license text + THIS major's kit.json marker (+ the now-empty dirs) are tied to the core.
  rm -f "$license_dst"
  for tr in "$license_dst".*; do
    if [[ -f "$tr" && "${tr##*.}" =~ ^[a-z]{2,3}$ ]]; then rm -f "$tr"; fi
  done
  rm -f "$kit_root/.tweakable/kit/@@CORE_MAJOR@@/kit.json"
  rmdir "$kit_root/.tweakable/kit/@@CORE_MAJOR@@" "$kit_root/.tweakable/kit" 2>/dev/null || true
  rmdir "$kit_root/.tweakable" 2>/dev/null || true

  # --- App-file association: if ANOTHER major of THIS Kit still has a Core, RE-POINT the hidden
  #     handler at it (a downloaded app keeps opening); otherwise REMOVE the association entirely. The
  #     per-Kit MIME type + handler are shared across this Kit's majors, so we only drop them when none is
  #     left. (xdg-mime default entries in mimeapps.list that name a removed handler are harmlessly ignored;
  #     we do not rewrite mimeapps.list.) ---
  surviving_core=""
  if [[ -d "$kit_root/cores" ]]; then
    for c in "$kit_root"/cores/*/@@CORE_EXE@@; do
      # Its launcher when that major has one, else its core.
      [[ -x "$c-launch" ]] && { surviving_core="$c-launch"; break; }
      [[ -x "$c" ]] && { surviving_core="$c"; break; }
    done
  fi
  if [[ -n "$surviving_core" && -f "$app_handler_desktop" ]]; then
    sed -i "s#^Exec=.*#Exec=\"$surviving_core\" --install-app %f#" "$app_handler_desktop" 2>/dev/null || true
  else
    rm -f "$mime_pkg" "$app_handler_desktop"
    command -v update-mime-database >/dev/null 2>&1 && update-mime-database "$mime_dir" 2>/dev/null || true
  fi

  # --- The STARTER app's immutable template. The template is
  #     Kit-provided content the installer laid down, NOT user data: the agent can never edit it, it is
  #     useless without a Core, and a Kit reinstall recreates it - so it belongs to the Core's lifecycle and
  #     is removed here alongside the Core. We delete ONLY the `template/` dir and leave the rest as-is: every
  #     clone under $app_major_dir/user-apps/ stays (a clone is a detached copy - it runs even with the
  #     template gone), the app segment/scaffold is NOT pruned, and no downloaded app's segment is touched. ---
  rm -rf "$template_dir"

  # NOTE: beyond the starter template above, we deliberately do NOT delete any app source or app data here.
  # Clones + downloaded apps live on under $kit_root/apps/ and their stores in the core's store; a
  # reinstall of the Kit makes them runnable again. To remove an app the user deletes its folder manually.

  # The placed uninstaller lives INSIDE $core_dir, so the "rm -rf $core_dir" above already deleted it
  # (on Linux bash keeps reading from its already-open fd after the file is unlinked, so the summary below
  # still runs). The explicit rm is a harmless belt-and-braces for the placed copy; a run from the
  # DOWNLOAD's install.sh (outside $core_dir) leaves the download in place.
  if [[ "$self_resolved" == "$uninstall_script" ]]; then rm -f "$uninstall_script"; fi

  # Prune the Kit root + data root ONLY if now empty (keeps things tidy without touching other Kits or a
  # surviving app/major). With apps kept, $kit_root/apps normally remains, so kit_root stays - by design.
  rmdir "$kit_root" 2>/dev/null || true
  rmdir "$data_root" 2>/dev/null || true

  echo
  echo "$(t "Uninstalled core major @@CORE_MAJOR@@ + its launcher for \"@@KIT_NAME@@\"." \
    "Version majeure @@CORE_MAJOR@@ du Core de « @@KIT_NAME@@ » et son lanceur désinstallés." \
    "Kern-Hauptversion @@CORE_MAJOR@@ von „@@KIT_NAME@@“ samt Startprogramm deinstalliert." \
    "Se desinstaló la versión principal @@CORE_MAJOR@@ del núcleo de “@@KIT_NAME@@” y su lanzador." \
    "「@@KIT_NAME@@」のコアのメジャーバージョン@@CORE_MAJOR@@とそのランチャーをアンインストールしました。")"
  if [[ "${#other_majors[@]}" -gt 0 ]]; then
    echo "$(t "Your other core major(s) are untouched and keep working: $majors_comma." \
      "Vos autres versions majeures du Core ne sont pas touchées et continuent de fonctionner : $majors_comma." \
      "Deine anderen Kern-Hauptversionen bleiben unberührt und funktionieren weiter: $majors_comma." \
      "Tus otras versiones principales del núcleo no se tocaron y siguen funcionando: $majors_comma." \
      "ほかのコアのメジャーバージョンはそのままで、引き続き動作します：${majors_ja}。")"
  fi
  echo "$(t "Your apps and all their data were KEPT (reinstalling this major makes its apps runnable again)." \
    "Vos applications et toutes leurs données ont été GARDÉES (réinstaller cette version majeure permet de relancer ses applications)." \
    "Deine Apps und alle ihre Daten sind ERHALTEN geblieben (eine Neuinstallation dieser Hauptversion macht ihre Apps wieder startbar)." \
    "Tus apps y todos sus datos se CONSERVARON (reinstalar esta versión principal hace que sus apps vuelvan a funcionar)." \
    "アプリとそのすべてのデータは残されています（このメジャーバージョンを再インストールすると、そのアプリをまた実行できます）。")"
  echo "$(t "  Your apps are here:  $kit_root/apps" \
    "  Vos applications sont ici :  $kit_root/apps" \
    "  Deine Apps liegen hier:  $kit_root/apps" \
    "  Tus apps están aquí:  $kit_root/apps" \
    "  アプリの場所：$kit_root/apps")"
  if [[ "$other_count" == 1 ]]; then
    echo "$(t "  (this includes 1 app besides the starter that ran on major @@CORE_MAJOR@@)" \
      "  (dont 1 application en plus de l'application de départ, qui tournait sur la version majeure @@CORE_MAJOR@@)" \
      "  (darunter 1 App neben der Starter-App, die auf der Hauptversion @@CORE_MAJOR@@ lief)" \
      "  (incluye 1 app además de la app inicial, que funcionaba en la versión principal @@CORE_MAJOR@@)" \
      "  （メジャーバージョン@@CORE_MAJOR@@で動いていた、スターターアプリ以外の1個のアプリを含みます）")"
  elif [[ "$other_count" -gt 1 ]]; then
    echo "$(t "  (this includes $other_count apps besides the starter that ran on major @@CORE_MAJOR@@)" \
      "  (dont $other_count applications en plus de l'application de départ, qui tournaient sur la version majeure @@CORE_MAJOR@@)" \
      "  (darunter $other_count Apps neben der Starter-App, die auf der Hauptversion @@CORE_MAJOR@@ liefen)" \
      "  (incluye $other_count apps además de la app inicial, que funcionaban en la versión principal @@CORE_MAJOR@@)" \
      "  （メジャーバージョン@@CORE_MAJOR@@で動いていた、スターターアプリ以外の${other_count}個のアプリを含みます）")"
  fi
  echo "$(t "  To remove an app, delete its folder above manually." \
    "  Pour retirer une application, supprimez son dossier ci-dessus à la main." \
    "  Um eine App zu entfernen, lösche ihren Ordner oben von Hand." \
    "  Para quitar una app, borra a mano su carpeta en la ruta de arriba." \
    "  アプリを削除するには、上のフォルダーの中にあるそのアプリのフォルダーを手動で削除してください。")"
  exit 0
fi

preflight
ensure_userns_profile

# --- 1. Core: install once per major; a re-install refreshes it to the shipped bytes. ---------------
# Atomic-ish: stage a full copy next to the target, then swap it in. An already-running old core keeps
# its own (now-unlinked) files until it exits, so updating while it is open is safe.
echo "$(t "==> [1/3] Installing the core  -> $core_dir" \
  "==> [1/3] Installation du Core  -> $core_dir" \
  "==> [1/3] Kern wird installiert  -> $core_dir" \
  "==> [1/3] Instalando el núcleo  -> $core_dir" \
  "==> [1/3] コアをインストールしています  -> $core_dir")"
mkdir -p "$(dirname "$core_dir")"
staging="$core_dir.new.$$"
rm -rf "$staging"
cp -a "$here/core" "$staging"
rm -rf "$core_dir"
mv "$staging" "$core_dir"
chmod +x "$core_exe" 2>/dev/null || true
# Electron's setuid chrome-sandbox would need to be root-owned mode 4755; this per-user install never sets
# that - Chromium uses its user-namespace sandbox instead (on Ubuntu 23.10+ through the AppArmor profile
# ensure_userns_profile added). Check that it now really works: the installed helper's probe creates a
# user + network namespace exactly like the core will. A warning only - the files are already placed.
if userns_restricted && [[ "$force" != 1 ]]; then
  case "@@KIT_ARCH@@" in arm64) helper_arch="linux-arm64" ;; *) helper_arch="linux-x86_64" ;; esac
  helper_probe="$core_dir/resources/native/sandbox-helper/prebuilt/$helper_arch/sandbox-helper"
  if [[ -x "$helper_probe" ]] && ! "$helper_probe" --probe-netns >/dev/null 2>&1; then
    echo "$(t "  ! The AppArmor profile is in place but user namespaces still fail for this Kit - the app may not start.
    Check: sudo apparmor_parser -r \"$aa_profile_file\"" \
      "  ! Le profil AppArmor est en place, mais les espaces de noms utilisateur échouent encore pour ce Kit - l'application risque de ne pas démarrer.
    Vérifiez : sudo apparmor_parser -r \"$aa_profile_file\"" \
      "  ! Das AppArmor-Profil ist vorhanden, aber User-Namespaces schlagen für dieses Kit weiterhin fehl - die App startet eventuell nicht.
    Prüfe: sudo apparmor_parser -r \"$aa_profile_file\"" \
      "  ! El perfil de AppArmor está instalado, pero los espacios de nombres de usuario siguen fallando para este Kit; puede que la app no se inicie.
    Comprueba: sudo apparmor_parser -r \"$aa_profile_file\"" \
      "  ! AppArmorプロファイルはありますが、このKitではユーザー名前空間がまだ使えません。アプリが起動しない場合があります。
    確認：sudo apparmor_parser -r \"$aa_profile_file\"")" >&2
  fi
fi

# The launcher: every menu entry (the Kit's, the App-file handler's, and those the core writes for installed
# apps) runs THIS instead of the core. Electron's Chromium sandbox aborts at startup - before any of the core's
# own code runs, so the core cannot explain anything - when it cannot create user namespaces: Ubuntu 23.10+
# without this major's AppArmor profile (an upgrade from 22.04 after the install, an --force install, a
# deleted or stale profile). From a menu that is a silent nothing. So where the restriction is active, the
# launcher first runs the helper's quick probe (the profile covers the helper and the core alike) and, if it
# fails, shows the one-command fix in a dialog instead. Everywhere else it is a plain exec of the core. Paths
# are resolved from its own location (nothing install-time is pasted into its quoting); the core knows it as
# itself (app-launchers.ts isThisCoreExe). Rewritten every install, inside the core dir, so it goes with the core.
cat > "$core_launcher" <<'LAUNCHER'
#!/bin/sh
# Starts the "@@KIT_NAME@@" core (written by its installer - see install.sh "The launcher").
dir="$(dirname "$(readlink -f "$0")")"
if [ "${1:-}" = "--add-apparmor-profile" ]; then
  # The installer copy finds this core from XDG_DATA_HOME (<it>/tweakable/<slug>/cores/<major>): pin it to
  # where this core really is, whatever the calling terminal has set.
  XDG_DATA_HOME="$(cd "$dir/../../../.." && pwd)"
  export XDG_DATA_HOME
  exec bash "$dir/uninstall.sh" --add-apparmor-profile
fi
case "@@KIT_ARCH@@" in arm64) arch="linux-arm64" ;; *) arch="linux-x86_64" ;; esac
helper="$dir/resources/native/sandbox-helper/prebuilt/$arch/sandbox-helper"
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] &&
  [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ] &&
  [ -x "$helper" ] && ! "$helper" --probe-netns >/dev/null 2>&1; then
  fix="\"$dir/@@CORE_EXE@@-launch\" --add-apparmor-profile"
  # The user's language (LANGUAGE, LC_ALL, LC_MESSAGES, LANG: the first one set), as install.sh's t().
  case "${LANGUAGE:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in
    fr*) ui_lang=fr ;;
    de*) ui_lang=de ;;
    es*) ui_lang=es ;;
    ja*) ui_lang=ja ;;
    *) ui_lang=en ;;
  esac
  t() {
    case "$ui_lang" in
      fr) printf '%s' "$2" ;;
      de) printf '%s' "$3" ;;
      es) printf '%s' "$4" ;;
      ja) printf '%s' "$5" ;;
      *) printf '%s' "$1" ;;
    esac
  }
  title="$(t "@@KIT_NAME@@ cannot start" \
    "@@KIT_NAME@@ ne peut pas démarrer" \
    "@@KIT_NAME@@ kann nicht starten" \
    "@@KIT_NAME@@ no puede iniciarse" \
    "@@KIT_NAME@@を起動できません")"
  text="$(t "Ubuntu blocks the \"user namespaces\" this app's security sandbox is built on, unless an AppArmor profile allows them - and this Kit's profile is missing (for example after an Ubuntu upgrade).

To add it, open a Terminal and run:

$fix

(It asks for your password once.)" \
    "Ubuntu bloque les « espaces de noms utilisateur » sur lesquels repose le bac à sable de sécurité de cette application, sauf si un profil AppArmor les autorise - et le profil de ce Kit est absent (par exemple après une mise à niveau d'Ubuntu).

Pour l'ajouter, ouvrez un Terminal et lancez :

$fix

(Votre mot de passe est demandé une fois.)" \
    "Ubuntu blockiert die „User-Namespaces“, auf denen die Sicherheits-Sandbox dieser App aufbaut, sofern kein AppArmor-Profil sie erlaubt - und das Profil dieses Kits fehlt (zum Beispiel nach einem Ubuntu-Upgrade).

Um es hinzuzufügen, öffne ein Terminal und führe aus:

$fix

(Es fragt einmal nach deinem Passwort.)" \
    "Ubuntu bloquea los “espacios de nombres de usuario” en los que se basa el sandbox de seguridad de esta app, salvo que un perfil de AppArmor los permita, y falta el perfil de este Kit (por ejemplo, después de actualizar Ubuntu).

Para añadirlo, abre una terminal y ejecuta:

$fix

(Pide tu contraseña una vez.)" \
    "Ubuntuは、このアプリのセキュリティサンドボックスの基盤である「ユーザー名前空間」を、AppArmorプロファイルで許可されない限りブロックします。このKitのプロファイルが見つかりません（Ubuntuのアップグレード後など）。

追加するには、ターミナルを開いて次を実行してください：

$fix

（パスワードを一度だけ求められます。）")"
  printf '%s\n\n%s\n' "$title" "$text" >&2
  # zenity, else kdialog, else a notification. zenity refuses non-ASCII text (exit 255, "This option is not
  # available") when LANG names a locale that is not installed - retry it in C.UTF-8 (always present), then
  # fall through to the next tool if it still fails, so a menu launch never ends in a silent nothing.
  rc=255
  if command -v zenity >/dev/null 2>&1; then
    zenity --error --no-markup --width=560 --title="$title" --text="$text" 2>/dev/null
    rc=$?
    if [ "$rc" = 255 ]; then
      LC_ALL=C.UTF-8 zenity --error --no-markup --width=560 --title="$title" --text="$text" 2>/dev/null
      rc=$?
    fi
  fi
  if [ "$rc" = 255 ] && command -v kdialog >/dev/null 2>&1; then
    kdialog --title "$title" --error "$text" 2>/dev/null && rc=0
  fi
  if [ "$rc" = 255 ] && command -v notify-send >/dev/null 2>&1; then
    notify-send "$title" "$text" 2>/dev/null
  fi
  exit 1
fi
# Electron runs natively on Wayland by default; the Kit stays on X11 (XWayland in a Wayland session) unless
# the caller chose a backend itself (src/display-platform.ts).
case " $* " in
  *" --ozone-platform"*) exec "$dir/@@CORE_EXE@@" "$@" ;;
esac
exec "$dir/@@CORE_EXE@@" --ozone-platform=x11 "$@"
LAUNCHER
chmod +x "$core_launcher"

# Place the license core-owned for the Core's first-launch acceptance gate (refreshed each install so a
# new license version is picked up). It is ONE file per language: LICENSE (English) + LICENSE.<lang>
# translations; the Core shows the one in the user's language. Translations this bundle does not ship
# are removed so a stale text never survives an update. Best-effort: a bundle without a LICENSE just
# leaves no gate.
if [[ -f "$here/.tweakable/LICENSE" ]]; then
  mkdir -p "$(dirname "$license_dst")"
  cp -f "$here/.tweakable/LICENSE" "$license_dst"
  for old in "$license_dst".*; do
    [[ -f "$old" && "${old##*.}" =~ ^[a-z]{2,3}$ ]] || continue
    [[ -f "$here/.tweakable/LICENSE.${old##*.}" ]] || rm -f "$old"
  done
  for tr in "$here/.tweakable/LICENSE".*; do
    [[ -f "$tr" && "${tr##*.}" =~ ^[a-z]{2,3}$ ]] || continue
    cp -f "$tr" "$license_dst.${tr##*.}"
  done
fi

# Place kit.json core-owned too: it carries the SIGNED `licensing:{paid,proSince?,signature}` marker the
# Kit build signed (licensing-marker.mjs). The Core verifies it from HERE (installed-licensing.ts
# kitMarkerPath), outside the agent's cage, so the agent cannot change what the Kit's licensing says. PER
# MAJOR (.tweakable/ is shared by every major of the Kit) so two coexisting majors never read each other's
# marker. Refreshed each install (a new release can change the marker).
if [[ -f "$here/.tweakable/kit.json" ]]; then
  mkdir -p "$kit_root/.tweakable/kit/@@CORE_MAJOR@@"
  cp -f "$here/.tweakable/kit.json" "$kit_root/.tweakable/kit/@@CORE_MAJOR@@/kit.json"
fi

# --- 2. Starter app: template + initial clone. ------------------------------------------------------
# The TEMPLATE is the immutable seed - overwritten in place every install so a version update refreshes
# it - and is NEVER launched or reshaped. The initial CLONE (a copy of the template) is what the user
# launches + reshapes; it is materialized ONCE and NEVER clobbered on a later update (the user's edits +
# data.db are safe). A reshaped clone does not auto-receive the new template; the user makes a fresh clone
# from the updated template to get it (that flow lives in the Core).
if [[ "$want_app" == 1 ]]; then
  echo "$(t "==> [2/3] Installing the app (template + initial clone)  -> $app_major_dir" \
    "==> [2/3] Installation de l'application (modèle + copie initiale)  -> $app_major_dir" \
    "==> [2/3] App wird installiert (Vorlage + erste Kopie)  -> $app_major_dir" \
    "==> [2/3] Instalando la app (plantilla + copia inicial)  -> $app_major_dir" \
    "==> [2/3] アプリをインストールしています（テンプレート＋最初のコピー）  -> $app_major_dir")"
  # (a) Template: overwrite in place, atomic-ish (stage a sibling copy, then swap).
  mkdir -p "$app_major_dir"
  tpl_staging="$template_dir.new.$$"
  rm -rf "$tpl_staging"
  cp -a "$here/starter-app" "$tpl_staging"
  rm -rf "$template_dir"
  mv "$tpl_staging" "$template_dir"
  echo "$(t "    template -> $template_dir" \
    "    modèle   -> $template_dir" \
    "    Vorlage  -> $template_dir" \
    "    plantilla -> $template_dir" \
    "    テンプレート -> $template_dir")"
  # (b) Initial clone: materialize ONCE from the template; never clobber an existing clone.
  if [[ -e "$initial_clone" ]]; then
    echo "$(t "    a copy already exists at $initial_clone - left untouched (your data + edits are safe)." \
      "    une copie existe déjà dans $initial_clone - laissée telle quelle (vos données et modifications sont en sécurité)." \
      "    unter $initial_clone gibt es schon eine Kopie - sie bleibt unberührt (deine Daten und Änderungen sind sicher)." \
      "    ya existe una copia en $initial_clone; se deja como está (tus datos y cambios están a salvo)." \
      "    ${initial_clone}にはすでにコピーがあります。そのまま残します（データと変更は安全です）。")"
  else
    mkdir -p "$user_apps_root"
    cp -a "$template_dir" "$initial_clone"
    echo "$(t "    copy     -> $initial_clone" \
      "    copie    -> $initial_clone" \
      "    Kopie    -> $initial_clone" \
      "    copia     -> $initial_clone" \
      "    コピー       -> $initial_clone")"
  fi
else
  echo "$(t "==> [2/3] Skipping the app (--no-app)" \
    "==> [2/3] Application ignorée (--no-app)" \
    "==> [2/3] App wird übersprungen (--no-app)" \
    "==> [2/3] Se omite la app (--no-app)" \
    "==> [2/3] アプリをスキップします（--no-app）")"
fi

# --- 3. Start-menu launcher + icons. ----------------------------------------------------------------
echo "$(t "==> [3/3] Start-menu entry + icons" \
  "==> [3/3] Entrée du menu des applications + icônes" \
  "==> [3/3] Eintrag im Anwendungsmenü + Symbole" \
  "==> [3/3] Entrada del menú de aplicaciones + iconos" \
  "==> [3/3] アプリケーションメニューの項目＋アイコン")"
mkdir -p "$apps_menu"
# Clear any icon this name had from a previous install FIRST (a scalable SVG or a PNG of another size). A
# lingering scalable SVG is preferred by desktops over a raster, so without this a reinstall could keep
# showing the old icon instead of the brand mark.
find "$icons_dir" \( -name "$icon.png" -o -name "$app_window_icon.png" -o -name "$core_window_icon.png" \) -delete 2>/dev/null || true
rm -f "$icons_dir/scalable/apps/$icon.svg" "$icons_dir/scalable/apps/$app_window_icon.svg" 2>/dev/null || true
# The brand mark ships as a 512x512 PNG - place it in the matching hicolor size dir (no SVG shipped:
# see build-linux-kit.mjs). The `.svg` copy stays, guarded, so a future colored brand SVG just works.
if [[ -f "$here/.tweakable/install/icons/icon.svg" ]]; then
  mkdir -p "$icons_dir/scalable/apps"
  cp -f "$here/.tweakable/install/icons/icon.svg" "$icons_dir/scalable/apps/$icon.svg"
fi
if [[ -f "$here/.tweakable/install/icons/icon.png" ]]; then
  mkdir -p "$icons_dir/512x512/apps"
  cp -f "$here/.tweakable/install/icons/icon.png" "$icons_dir/512x512/apps/$icon.png"
fi
# The core windows' icon (the assistant, the license gate, the splash): the brand with a transparent margin.
core_window_icon_name="$icon"
if [[ -f "$here/.tweakable/install/icons/window-icon.png" ]]; then
  mkdir -p "$icons_dir/512x512/apps"
  cp -f "$here/.tweakable/install/icons/window-icon.png" "$icons_dir/512x512/apps/$core_window_icon.png"
  core_window_icon_name="$core_window_icon"
fi
# The starter app's OWN icon, for its window's hidden entry (falls back to the brand icon when it has none).
app_icon_rel="@@APP_ICON_REL@@"
window_icon="$icon"
if [[ -n "$app_icon_rel" && -f "$here/starter-app/$app_icon_rel" ]]; then
  case "$app_icon_rel" in
    *.svg)
      mkdir -p "$icons_dir/scalable/apps"
      cp -f "$here/starter-app/$app_icon_rel" "$icons_dir/scalable/apps/$app_window_icon.svg"
      ;;
    *)
      mkdir -p "$icons_dir/512x512/apps"
      cp -f "$here/starter-app/$app_icon_rel" "$icons_dir/512x512/apps/$app_window_icon.png"
      ;;
  esac
  window_icon="$app_window_icon"
fi

# The launcher runs the CORE, IDENTITY-BOUND to this app (--app=<appSlug>, app-location.ts) rather than
# a fixed clone path: the Core resolves the app's one copy at launch (`main`; none -> re-created from the
# template), so the entry keeps working even if that copy folder is deleted by hand.
# %U lets the app be asked to open files later. Its StartupWMClass is the app SLUG, which no window carries:
# the windows belong to the hidden entries below.
# The entries as the core's launcher sync left them, so the running copy's name / icon survive (keep_launcher_branding).
old_desktop_entry="$(cat "$desktop_file" 2>/dev/null || true)"
old_window_entry="$(cat "$app_window_desktop_file" 2>/dev/null || true)"
cat > "$desktop_file" <<EOF
[Desktop Entry]
Type=Application
Name=@@KIT_NAME@@ v@@CORE_MAJOR@@
Comment=Malleable applications development
Comment[fr]=Développement d'applications malléables
Comment[de]=Entwicklung formbarer Apps
Comment[es]=Desarrollo de apps maleables
Comment[ja]=可変アプリの開発
Exec="$core_launcher" --app=@@APP_SLUG@@ %U
Icon=$icon
Terminal=false
Categories=Development;Utility;
StartupWMClass=@@APP_SLUG@@
EOF
chmod +x "$desktop_file"
# The hidden window entries (see app_window_desktop_file). Same Exec as the visible entry, so pinning a running
# window to the Dock gives a working launcher.
cat > "$app_window_desktop_file" <<EOF
[Desktop Entry]
Type=Application
Name=$wmclass
Exec="$core_launcher" --app=@@APP_SLUG@@ %U
Icon=$window_icon
Terminal=false
NoDisplay=true
StartupWMClass=$wmclass
X-Tweakable-Window-Of=@@APP_SLUG@@
EOF
cat > "$core_window_desktop_file" <<EOF
[Desktop Entry]
Type=Application
Name=@@KIT_NAME@@
Exec="$core_launcher" --app=@@APP_SLUG@@ %U
Icon=$core_window_icon_name
Terminal=false
NoDisplay=true
StartupWMClass=$core_wmclass
EOF
chmod +x "$app_window_desktop_file" "$core_window_desktop_file"
keep_launcher_branding "$old_desktop_entry" "$desktop_file" 0 "@@APP_SLUG@@" "$icons_dir"
keep_launcher_branding "$old_window_entry" "$app_window_desktop_file" 1 "@@APP_SLUG@@" "$icons_dir"

# --- App-file association: route a downloaded  *.@@APP_EXT@@  file to THIS Core's `--install-app`
#     receiver. Independent of the starter app (the Core is the receiver), so it is registered even with
#     --no-app. All tools are optional (a headless / server box without them just cannot double-click -
#     `tweakable --install-app <file>` still works). ---
mkdir -p "$(dirname "$mime_pkg")"
cat > "$mime_pkg" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="$app_mime_type">
    <comment>@@KIT_NAME@@ app</comment>
    <comment xml:lang="fr">Application @@KIT_NAME@@</comment>
    <comment xml:lang="de">@@KIT_NAME@@-App</comment>
    <comment xml:lang="es">App de @@KIT_NAME@@</comment>
    <comment xml:lang="ja">@@KIT_NAME@@アプリ</comment>
    <sub-class-of type="application/gzip"/>
    <glob pattern="*.@@APP_EXT@@"/>
    <icon name="$icon"/>
  </mime-type>
</mime-info>
EOF
command -v update-mime-database >/dev/null 2>&1 && update-mime-database "$mime_dir" 2>/dev/null || true

# The hidden handler (NoDisplay - never shown in the app menu) hands the file to the Core. --install-app
# takes a local file path (%f).
cat > "$app_handler_desktop" <<EOF
[Desktop Entry]
Type=Application
Name=@@KIT_NAME@@ (install an app)
Name[fr]=@@KIT_NAME@@ (installer une application)
Name[de]=@@KIT_NAME@@ (eine App installieren)
Name[es]=@@KIT_NAME@@ (instalar una app)
Name[ja]=@@KIT_NAME@@（アプリをインストール）
Comment=Install a Tweakable app into @@KIT_NAME@@
Comment[fr]=Installer une application Tweakable dans @@KIT_NAME@@
Comment[de]=Eine Tweakable-App in @@KIT_NAME@@ installieren
Comment[es]=Instalar una app de Tweakable en @@KIT_NAME@@
Comment[ja]=Tweakableアプリを@@KIT_NAME@@にインストール
Exec="$core_launcher" --install-app %f
Icon=$icon
Terminal=false
NoDisplay=true
StartupNotify=false
MimeType=$app_mime_type;
EOF
chmod +x "$app_handler_desktop"
if command -v xdg-mime >/dev/null 2>&1; then
  xdg-mime default "$(basename "$app_handler_desktop")" "$app_mime_type" 2>/dev/null || true
fi

# The UNINSTALLER: a copy of this fully-substituted script placed in THIS major's core dir, so the major
# is removable WITHOUT the download - just run  bash <kitRoot>/cores/<major>/uninstall.sh  (a bare run of
# the placed copy means "uninstall"; it can only uninstall, and only its own major). Each installed major
# carries its own, so any major is removable. We deliberately DO NOT add a Start-menu "Uninstall" entry on
# Linux: it is not the platform norm (tarball / AppImage / Flatpak apps do not) and it would clutter the
# menu with a per-Kit, rarely-used destructive item. Skipped only if this very run IS the placed copy (it
# never re-installs - the guard above forces uninstall mode) so it never self-copies.
if [[ "$self_resolved" != "$uninstall_script" ]]; then
  cp -f "$self_resolved" "$uninstall_script"
  chmod +x "$uninstall_script" 2>/dev/null || true
fi
refresh

echo
echo "$(t "Installed:" "Installé :" "Installiert:" "Instalado:" "インストールしました：")"
echo "$(t "  core       $core_dir" \
  "  Core          $core_dir" \
  "  Kern           $core_dir" \
  "  núcleo       $core_dir" \
  "  コア：$core_dir")"
if [[ "$want_app" == 1 ]]; then
  echo "$(t "  app        $initial_clone" \
    "  application   $initial_clone" \
    "  App            $initial_clone" \
    "  app          $initial_clone" \
    "  アプリ：$initial_clone")"
fi
echo "$(t "  menu       $desktop_file" \
  "  menu          $desktop_file" \
  "  Menü           $desktop_file" \
  "  menú         $desktop_file" \
  "  メニュー：$desktop_file")"
echo "$(t "  apps       downloaded *.@@APP_EXT@@ files now open in \"@@KIT_NAME@@\" (double-click, or: \"$core_launcher\" --install-app <file>)" \
  "  applications  les fichiers *.@@APP_EXT@@ téléchargés s'ouvrent maintenant dans « @@KIT_NAME@@ » (double-clic, ou : \"$core_launcher\" --install-app <file>)" \
  "  Apps           heruntergeladene *.@@APP_EXT@@-Dateien öffnen sich jetzt in „@@KIT_NAME@@“ (Doppelklick oder: \"$core_launcher\" --install-app <file>)" \
  "  apps         los archivos *.@@APP_EXT@@ descargados ahora se abren en “@@KIT_NAME@@” (doble clic, o: \"$core_launcher\" --install-app <file>)" \
  "  ファイル：ダウンロードした*.@@APP_EXT@@ファイルは「@@KIT_NAME@@」で開くようになりました（ダブルクリック、または\"$core_launcher\" --install-app <file>）")"
echo "$(t "  uninstall  $uninstall_script (run it to remove core major @@CORE_MAJOR@@ - no download needed)" \
  "  désinstaller  $uninstall_script (lancez-le pour retirer la version majeure @@CORE_MAJOR@@ du Core - aucun téléchargement requis)" \
  "  Deinstallieren $uninstall_script (ausführen, um die Kern-Hauptversion @@CORE_MAJOR@@ zu entfernen - kein Download nötig)" \
  "  desinstalar  $uninstall_script (ejecútalo para quitar la versión principal @@CORE_MAJOR@@ del núcleo; no hace falta descargar nada)" \
  "  アンインストール：${uninstall_script}（コアのメジャーバージョン@@CORE_MAJOR@@を削除するときに実行します。ダウンロードは不要です）")"
echo
echo "$(t "Search \"@@KIT_NAME@@\" in your start menu, or run it directly:" \
  "Cherchez « @@KIT_NAME@@ » dans le menu des applications, ou lancez-le directement :" \
  "Suche „@@KIT_NAME@@“ in deinem Anwendungsmenü oder starte es direkt:" \
  "Busca “@@KIT_NAME@@” en el menú de aplicaciones, o ejecútalo directamente:" \
  "アプリケーションメニューで「@@KIT_NAME@@」を検索するか、次のコマンドで直接実行してください：")"
echo "  \"$core_launcher\" --app=@@APP_SLUG@@"
echo
echo "$(t "First launch builds the app once (a short wait), then it opens." \
  "Le premier lancement compile l'application une fois (une courte attente), puis elle s'ouvre." \
  "Beim ersten Start wird die App einmal gebaut (kurze Wartezeit), dann öffnet sie sich." \
  "El primer inicio compila la app una vez (una espera corta) y luego se abre." \
  "初回の起動ではアプリを一度ビルドします（少しお待ちください）。その後アプリが開きます。")"
echo
echo "$(t "To uninstall core major @@CORE_MAJOR@@ of \"@@KIT_NAME@@\" later (no download needed), run:" \
  "Pour désinstaller plus tard la version majeure @@CORE_MAJOR@@ du Core de « @@KIT_NAME@@ » (aucun téléchargement requis), lancez :" \
  "Um die Kern-Hauptversion @@CORE_MAJOR@@ von „@@KIT_NAME@@“ später zu deinstallieren (kein Download nötig), führe aus:" \
  "Para desinstalar más adelante la versión principal @@CORE_MAJOR@@ del núcleo de “@@KIT_NAME@@” (no hace falta descargar nada), ejecuta:" \
  "あとで「@@KIT_NAME@@」のコアのメジャーバージョン@@CORE_MAJOR@@をアンインストールするには（ダウンロード不要）、次を実行してください：")"
echo "  bash \"$uninstall_script\""

# --- Offer to launch the app now. -------------------------------------------------------------------
# Only when there is a clone to open AND we are attached to a terminal: a non-interactive run (CI, a
# piped install, our e2e - no TTY on stdin) must never block on a prompt, so it just skips this.
if [[ -e "$initial_clone" && -t 0 ]]; then
  echo
  reply=""
  # Defaults to NO: only an explicit y / yes launches.
  read -r -p "$(t "Launch \"@@KIT_NAME@@\" now? [y/N] " \
    "Lancer « @@KIT_NAME@@ » maintenant ? [o/N] " \
    "„@@KIT_NAME@@“ jetzt starten? [j/N] " \
    "¿Iniciar “@@KIT_NAME@@” ahora? [s/N] " \
    "「@@KIT_NAME@@」を今すぐ起動しますか？[y/N] ")" reply || reply=""
  if is_yes "$reply"; then
    echo "$(t "Launching \"@@KIT_NAME@@\"... (the first launch builds the app once, then it opens)" \
      "Lancement de « @@KIT_NAME@@ »... (le premier lancement compile l'application une fois, puis elle s'ouvre)" \
      "„@@KIT_NAME@@“ wird gestartet... (beim ersten Start wird die App einmal gebaut, dann öffnet sie sich)" \
      "Iniciando “@@KIT_NAME@@”... (el primer inicio compila la app una vez y luego se abre)" \
      "「@@KIT_NAME@@」を起動しています...（初回の起動ではアプリを一度ビルドしてから開きます）")"
    # Detached + SIGHUP-proof so it keeps running after this terminal closes.
    nohup "$core_launcher" --app=@@APP_SLUG@@ >/dev/null 2>&1 &
    disown 2>/dev/null || true
  else
    echo "$(t "Not launching now - start it any time from your start menu." \
      "Pas de lancement maintenant - lancez-le quand vous voulez depuis le menu des applications." \
      "Wird jetzt nicht gestartet - du kannst es jederzeit über dein Anwendungsmenü starten." \
      "No se inicia ahora: puedes iniciarlo cuando quieras desde el menú de aplicaciones." \
      "今は起動しません。アプリケーションメニューからいつでも起動できます。")"
  fi
fi
