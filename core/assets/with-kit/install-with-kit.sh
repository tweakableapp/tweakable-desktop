#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license
#
# Installs an app made with Tweakable Desktop TOGETHER WITH Tweakable Desktop itself, on this Linux
# machine. Per-user, no root. This download was made by the app's maker with Tweakable Desktop's own
# "Export" (see README.txt). It holds two files:
#
#   kit/<installer>   Tweakable Desktop's installer, EXACTLY as published and signed by Tweakable
#   app/<app file>    the app, as its maker exported it. It is NOT signed and was NOT reviewed by Tweakable.
#
# This script asks you to confirm, installs Tweakable Desktop when this machine does not have it yet (or
# has an older one), then hands the app file to Tweakable Desktop, which installs it, and offers to open
# the app. What each step printed is in install.log, beside this script.
#
#   bash install.sh                    ask, then install Tweakable Desktop and the app
#   bash install.sh --yes              do not ask (you already decided to trust this app)
#   bash install.sh --no-starter-app   install Tweakable Desktop WITHOUT its own starter app
#   bash install.sh --no-launch        do not offer to open the app at the end (headless / server installs)
#   bash install.sh --force            install Tweakable Desktop even if its checks find a problem
#
# UNINSTALL: see README.txt.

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

# What this download holds. Written by the export as quoted text: these lines only set variables.
app_name=@@APP_NAME@@
app_version=@@APP_VERSION@@
app_archive=@@APP_ARCHIVE@@
kit_name=@@KIT_NAME@@
kit_slug=@@KIT_SLUG@@
kit_archive=@@KIT_ARCHIVE@@
core_version=@@CORE_VERSION@@
core_major=@@CORE_MAJOR@@

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

yes=0
no_launch=0
kit_args=()
for a in "$@"; do
  case "$a" in
    --yes) yes=1 ;;
    --no-starter-app) kit_args+=(--no-app) ;;
    --no-launch) no_launch=1 ;;
    --force | --skip-checks) kit_args+=(--force) ;;
    *) echo "$(t "unknown option: $a" "option inconnue : $a" "unbekannte Option: $a" "opción desconocida: $a" "不明なオプション：$a")" >&2; exit 2 ;;
  esac
done

kit_file="$here/kit/$kit_archive"
app_file="$here/app/$app_archive"
for f in "$kit_file" "$app_file"; do
  if [[ ! -f "$f" ]]; then
    echo "$(t "Missing $f - extract the WHOLE download (keep its folder structure) and run this again." \
      "$f est absent - extrayez TOUT le téléchargement (en gardant ses dossiers) et relancez ce script." \
      "$f fehlt - entpacke den GANZEN Download (mit seiner Ordnerstruktur) und führe dies erneut aus." \
      "Falta $f: extrae TODA la descarga (con su estructura de carpetas) y vuelve a ejecutar esto." \
      "${f}が見つかりません。ダウンロードしたものをすべて（フォルダー構成のまま）展開してから、もう一度実行してください。")" >&2
    exit 1
  fi
done

# The one question. Asked FIRST, so that "no" leaves this machine untouched.
echo "$(t "\"$app_name\" $app_version was made with $kit_name by the person who gave it to you.
Tweakable did not review it. Like any program, it can read and change the files of your account.
Install it only if you trust who gave it to you." \
  "« $app_name » $app_version a été faite avec $kit_name par la personne qui vous l'a donnée.
Tweakable ne l'a pas examinée. Comme tout programme, elle peut lire et modifier les fichiers de votre compte.
Installez-la seulement si vous faites confiance à la personne qui vous l'a donnée." \
  "„${app_name}“ $app_version wurde von der Person, die sie dir gegeben hat, mit $kit_name erstellt.
Tweakable hat sie nicht geprüft. Wie jedes Programm kann sie die Dateien deines Kontos lesen und ändern.
Installiere sie nur, wenn du der Person vertraust, die sie dir gegeben hat." \
  "“${app_name}” $app_version la hizo con $kit_name la persona que te la dio.
Tweakable no la revisó. Como cualquier programa, puede leer y cambiar los archivos de tu cuenta.
Instálala solo si confías en quien te la dio." \
  "「${app_name}」${app_version}は、あなたにこれを渡した人が${kit_name}で作ったものです。
Tweakableはこのアプリを確認していません。ほかのプログラムと同じように、あなたのアカウントのファイルを読み取り、変更できます。
これを渡してくれた人を信頼できる場合にだけインストールしてください。")"
echo
if ((yes == 0)); then
  if [[ ! -t 0 ]]; then
    echo "$(t "Not installed: there is no terminal to ask you. Run 'bash install.sh --yes' to confirm." \
      "Non installée : aucun terminal pour vous le demander. Lancez « bash install.sh --yes » pour confirmer." \
      "Nicht installiert: Es gibt kein Terminal, um dich zu fragen. Führe „bash install.sh --yes“ aus, um zu bestätigen." \
      "No se instaló: no hay ninguna terminal para preguntarte. Ejecuta “bash install.sh --yes” para confirmar." \
      "インストールしていません：確認するためのターミナルがありません。確認するには「bash install.sh --yes」を実行してください。")" >&2
    exit 1
  fi
  read -r -p "$(t "Install \"$app_name\"? [y/N] " \
    "Installer « $app_name » ? [o/N] " \
    "„${app_name}“ installieren? [j/N] " \
    "¿Instalar “${app_name}”? [s/N] " \
    "「${app_name}」をインストールしますか？[y/N] ")" reply || reply=""
  if ! is_yes "$reply"; then
    echo "$(t "Nothing was installed." \
      "Rien n'a été installé." \
      "Nichts wurde installiert." \
      "No se instaló nada." \
      "何もインストールされていません。")"
    exit 0
  fi
fi

data_root="${XDG_DATA_HOME:-$HOME/.local/share}/tweakable"
kit_root="$data_root/$kit_slug"
# The Linux executable Tweakable Desktop's installer places at <dataRoot>/<kitSlug>/cores/<major>/.
core_exe="$kit_root/cores/$core_major/tweakable"

# The version of Tweakable Desktop installed here, from the marker its installer places; empty when there
# is none (or it cannot be read).
installed_version() {
  local f="$kit_root/.tweakable/kit/$core_major/kit.json" v=""
  if [[ -x "$core_exe" && -f "$f" ]]; then
    v="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)".*/\1/p' "$f" | head -n 1)"
  fi
  echo "$v"
}

# Whether version $1 is older than version $2 (a.b.c, compared number by number).
version_older() {
  local IFS=. i
  local -a x=($1) y=($2)
  for ((i = 0; i < 3; i++)); do
    if ((10#${x[i]:-0} < 10#${y[i]:-0})); then return 0; fi
    if ((10#${x[i]:-0} > 10#${y[i]:-0})); then return 1; fi
  done
  return 1
}

# Extract an archive into a folder BESIDE it.
extract() { # <archive> <dir>
  rm -rf "$2"
  mkdir -p "$2"
  tar -xzf "$1" -C "$2"
}

# The installer entry Tweakable Desktop declares in its envelope (.tweakable/kit.json, "installerEntry");
# install.sh when undeclared. Read with sed: no jq dependency on a fresh machine.
installer_entry() { # <extracted dir>
  local f="$1/.tweakable/kit.json" entry=""
  if [[ -f "$f" ]]; then
    entry="$(sed -n 's/.*"installerEntry"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$f" | head -n 1)"
  fi
  echo "${entry:-install.sh}"
}

# Every step's own output goes to this log, kept beside install.sh: the terminal shows one line per
# step, and the log's end when a step fails.
log="$here/install.log"
if ! : >"$log" 2>/dev/null; then
  log="$(mktemp "${TMPDIR:-/tmp}/tweakable-install.XXXXXX")"
fi

# Ends the install after a failed step: the end of the log, and where the whole log is.
failed() { # <what failed>
  echo "$(t "failed." \
    "échec." \
    "fehlgeschlagen." \
    "error." \
    "失敗しました。")"
  echo >&2
  echo "$(t "$1. What it said:" \
    "$1. Sortie de l'étape :" \
    "$1. Die Ausgabe:" \
    "$1. Su salida:" \
    "$1。出力された内容：")" >&2
  tail -n 25 "$log" | sed 's/^/  /' >&2
  echo >&2
  echo "$(t "The whole log: $log" \
    "Le journal complet : $log" \
    "Das ganze Protokoll: $log" \
    "El registro completo: $log" \
    "ログ全体：$log")" >&2
  exit 1
}

# Ubuntu 23.10 and later only let a program create user namespaces when an AppArmor profile allows it:
# Tweakable Desktop's installer then adds one, with your password, and needs a terminal to ask. (The
# variable only moves where these two settings are read from, for this script's own tests.)
sys_root="${TWEAKABLE_BUNDLE_SYS_ROOT:-}"
userns_restricted() {
  [[ "$(cat "${sys_root:-}/proc/sys/kernel/apparmor_restrict_unprivileged_userns" 2>/dev/null)" == 1 ]] &&
    [[ "$(cat "${sys_root:-}/sys/module/apparmor/parameters/enabled" 2>/dev/null)" == Y ]]
}

# Runs Tweakable Desktop's installer quietly (its output in the log). Its stdin is detached: it then
# skips the question it ends with (whether to open its own starter app), which is not what you came for.
run_kit_installer() { # <extracted dir>
  bash "$1/$(installer_entry "$1")" ${kit_args[@]+"${kit_args[@]}"} </dev/null >>"$log" 2>&1
}

have="$(installed_version)"
if [[ -n "$have" ]] && ! version_older "$have" "$core_version"; then
  # Never replaced by an older (or the same) one: what is installed stays as it is.
  echo "$(t "$kit_name $have is already installed: kept as it is." \
    "$kit_name $have est déjà installé : il est gardé tel quel." \
    "$kit_name $have ist bereits installiert: Es bleibt, wie es ist." \
    "$kit_name $have ya está instalado: se mantiene tal como está." \
    "$kit_name ${have}はすでにインストールされています。そのまま残します。")"
else
  kit_dir="$here/kit/extracted"
  extract "$kit_file" "$kit_dir"
  installing_kit="$(t "Installing $kit_name $core_version... " \
    "Installation de $kit_name $core_version... " \
    "$kit_name $core_version wird installiert... " \
    "Instalando $kit_name $core_version... " \
    "$kit_name ${core_version}をインストールしています... ")"
  kit_failed="$(t "$kit_name could not be installed" \
    "$kit_name n'a pas pu être installé" \
    "$kit_name konnte nicht installiert werden" \
    "No se pudo instalar $kit_name" \
    "${kit_name}をインストールできませんでした")"
  printf '%s' "$installing_kit"
  if ! run_kit_installer "$kit_dir"; then
    if ! userns_restricted; then
      failed "$kit_failed"
    fi
    # Without a terminal it could not ask for the AppArmor profile: ask here, in its own words, then
    # install again.
    echo
    if [[ ! -t 0 ]]; then
      echo "$(t "This system needs a one-time AppArmor permission for $kit_name, given with your password.
Run 'bash install.sh' again from a terminal." \
        "Ce système a besoin d'une autorisation AppArmor pour $kit_name, à donner une seule fois avec votre mot de passe.
Relancez « bash install.sh » depuis un terminal." \
        "Dieses System braucht einmalig eine AppArmor-Erlaubnis für $kit_name, die du mit deinem Passwort gibst.
Führe „bash install.sh“ erneut in einem Terminal aus." \
        "Este sistema necesita un permiso único de AppArmor para $kit_name, que se da con tu contraseña.
Vuelve a ejecutar “bash install.sh” desde una terminal." \
        "このシステムでは、${kit_name}に一度だけAppArmorの許可が必要です。許可にはパスワードを使います。
ターミナルから「bash install.sh」をもう一度実行してください。")" >&2
      exit 1
    fi
    echo
    bash "$kit_dir/$(installer_entry "$kit_dir")" --add-apparmor-profile || exit 1
    echo
    printf '%s' "$installing_kit"
    run_kit_installer "$kit_dir" || failed "$kit_failed"
  fi
  echo "$(t "done." \
    "terminé." \
    "fertig." \
    "listo." \
    "完了しました。")"
  rm -rf "$kit_dir"
  # What its checks found but did not stop on (a missing library, an old kernel...).
  grep '^  ! ' "$log" >&2 || true
fi

if [[ ! -x "$core_exe" ]]; then
  echo "$(t "Expected $kit_name at $core_exe, but it is not there.
Its install did not complete - see the log: $log" \
    "$kit_name devrait se trouver dans $core_exe, mais il n'y est pas.
Son installation n'a pas abouti - voir le journal : $log" \
    "$kit_name sollte unter $core_exe liegen, ist aber nicht da.
Seine Installation wurde nicht abgeschlossen - siehe das Protokoll: $log" \
    "$kit_name debería estar en $core_exe, pero no está.
Su instalación no terminó; consulta el registro: $log" \
    "${kit_name}は${core_exe}にあるはずですが、見つかりません。
インストールが完了していません。ログを確認してください：$log")" >&2
  exit 1
fi

# Hand the app file to Tweakable Desktop, which places it (the original + your own copy + a launcher). The
# question above was the one it would ask in a window: --personal-confirmed says it was answered. A
# question it still has (this app is already installed: replace it?) comes as a window. It never opens
# the app: this script offers to, below.
printf '%s' "$(t "Installing \"$app_name\"... " \
  "Installation de « $app_name »... " \
  "„${app_name}“ wird installiert... " \
  "Instalando “${app_name}”... " \
  "「${app_name}」をインストールしています... ")"
"$core_exe" --install-app "$app_file" --personal-confirmed --no-launch </dev/null >>"$log" 2>&1 ||
  failed "$(t "\"$app_name\" could not be installed" \
    "« $app_name » n'a pas pu être installée" \
    "„${app_name}“ konnte nicht installiert werden" \
    "No se pudo instalar “${app_name}”" \
    "「${app_name}」をインストールできませんでした")"
# The name it was installed under: the last "[install-app] "<name>" installed / updated / already up to date"
# line it wrote. An extended regex (-E): a basic one has no portable "or".
installed_as="$(sed -n -E 's/^\[install-app\] "([a-z0-9][a-z0-9-]*)" (installed|updated|already up to date) \(version .*/\1/p' "$log" | tail -n 1)"
if [[ -z "$installed_as" ]]; then
  echo "$(t "not installed." \
    "non installée." \
    "nicht installiert." \
    "no se instaló." \
    "インストールされませんでした。")"
  echo "$(t "Nothing was changed. The log: $log" \
    "Rien n'a été changé. Le journal : $log" \
    "Nichts wurde geändert. Das Protokoll: $log" \
    "No se cambió nada. El registro: $log" \
    "何も変更されていません。ログ：$log")"
  exit 0
fi
echo "$(t "done." \
  "terminé." \
  "fertig." \
  "listo." \
  "完了しました。")"
echo
echo "$(t "\"$app_name\" is installed, with $kit_name. Open it from your start menu any time." \
  "« $app_name » est installée, avec $kit_name. Ouvrez-la quand vous voulez depuis le menu des applications." \
  "„${app_name}“ ist installiert, zusammen mit $kit_name. Öffne sie jederzeit über dein Anwendungsmenü." \
  "“${app_name}” está instalada, con $kit_name. Ábrela cuando quieras desde el menú de aplicaciones." \
  "「${app_name}」を${kit_name}と一緒にインストールしました。アプリケーションメニューからいつでも開けます。")"

# A running copy of the app takes the new version by itself: nothing to open.
if grep -q '^\[install-app\] the app is running' "$log"; then
  exit 0
fi
if ((no_launch == 0)) && [[ -t 0 ]]; then
  read -r -p "$(t "Open \"$app_name\" now? [Y/n] " \
    "Ouvrir « $app_name » maintenant ? [O/n] " \
    "„${app_name}“ jetzt öffnen? [J/n] " \
    "¿Abrir “${app_name}” ahora? [S/n] " \
    "「${app_name}」を今すぐ開きますか？[Y/n] ")" reply || reply=""
  case "$(is_no "$reply" && echo no)" in
    no) ;;
    *)
      echo "$(t "Opening \"$app_name\"... (its first launch builds it once, then it opens)" \
        "Ouverture de « $app_name »... (son premier lancement la compile une fois, puis elle s'ouvre)" \
        "„${app_name}“ wird geöffnet... (beim ersten Start wird sie einmal gebaut, dann öffnet sie sich)" \
        "Abriendo “${app_name}”... (su primer inicio la compila una vez y luego se abre)" \
        "「${app_name}」を開いています...（初回の起動では一度ビルドしてから開きます）")"
      # Through the launcher every menu entry runs (it explains a missing AppArmor profile), else the core.
      launcher="$core_exe-launch"
      [[ -x "$launcher" ]] || launcher="$core_exe"
      # In a session of its own, so that it keeps running when this terminal closes, even right away.
      if command -v setsid >/dev/null 2>&1; then
        setsid -f "$launcher" --app="$installed_as" </dev/null >/dev/null 2>&1
      else
        nohup "$launcher" --app="$installed_as" </dev/null >/dev/null 2>&1 &
        disown 2>/dev/null || true
      fi
      ;;
  esac
fi
