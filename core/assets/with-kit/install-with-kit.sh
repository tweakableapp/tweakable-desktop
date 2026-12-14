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
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

kit_file="$here/kit/$kit_archive"
app_file="$here/app/$app_archive"
for f in "$kit_file" "$app_file"; do
  if [[ ! -f "$f" ]]; then
    echo "Missing $f - extract the WHOLE download (keep its folder structure) and run this again." >&2
    exit 1
  fi
done

# The one question. Asked FIRST, so that "no" leaves this machine untouched.
echo "\"$app_name\" $app_version was made with $kit_name by the person who gave it to you."
echo "Tweakable did not review it. Like any program, it can read and change the files of your account."
echo "Install it only if you trust who gave it to you."
echo
if ((yes == 0)); then
  if [[ ! -t 0 ]]; then
    echo "Not installed: there is no terminal to ask you. Run 'bash install.sh --yes' to confirm." >&2
    exit 1
  fi
  read -r -p "Install \"$app_name\"? [y/N] " reply || reply=""
  case "$reply" in
    y | Y | yes | Yes | YES) ;;
    *)
      echo "Nothing was installed."
      exit 0
      ;;
  esac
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
  echo "failed."
  echo >&2
  echo "$1. What it said:" >&2
  tail -n 25 "$log" | sed 's/^/  /' >&2
  echo >&2
  echo "The whole log: $log" >&2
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
  echo "$kit_name $have is already installed: kept as it is."
else
  kit_dir="$here/kit/extracted"
  extract "$kit_file" "$kit_dir"
  printf '%s' "Installing $kit_name $core_version... "
  if ! run_kit_installer "$kit_dir"; then
    if ! userns_restricted; then
      failed "$kit_name could not be installed"
    fi
    # Without a terminal it could not ask for the AppArmor profile: ask here, in its own words, then
    # install again.
    echo
    if [[ ! -t 0 ]]; then
      echo "This system needs a one-time AppArmor permission for $kit_name, given with your password." >&2
      echo "Run 'bash install.sh' again from a terminal." >&2
      exit 1
    fi
    echo
    bash "$kit_dir/$(installer_entry "$kit_dir")" --add-apparmor-profile || exit 1
    echo
    printf '%s' "Installing $kit_name $core_version... "
    run_kit_installer "$kit_dir" || failed "$kit_name could not be installed"
  fi
  echo "done."
  rm -rf "$kit_dir"
  # What its checks found but did not stop on (a missing library, an old kernel...).
  grep '^  ! ' "$log" >&2 || true
fi

if [[ ! -x "$core_exe" ]]; then
  echo "Expected $kit_name at $core_exe, but it is not there." >&2
  echo "Its install did not complete - see the log: $log" >&2
  exit 1
fi

# Hand the app file to Tweakable Desktop, which places it (the original + your own copy + a launcher). The
# question above was the one it would ask in a window: --personal-confirmed says it was answered. A
# question it still has (this app is already installed: replace it?) comes as a window. It never opens
# the app: this script offers to, below.
printf '%s' "Installing \"$app_name\"... "
"$core_exe" --install-app "$app_file" --personal-confirmed --no-launch </dev/null >>"$log" 2>&1 ||
  failed "\"$app_name\" could not be installed"
# The name it was installed under: the last "[install-app] "<name>" installed / updated / already up to date"
# line it wrote. An extended regex (-E): a basic one has no portable "or".
installed_as="$(sed -n -E 's/^\[install-app\] "([a-z0-9][a-z0-9-]*)" (installed|updated|already up to date) \(version .*/\1/p' "$log" | tail -n 1)"
if [[ -z "$installed_as" ]]; then
  echo "not installed."
  echo "Nothing was changed. The log: $log"
  exit 0
fi
echo "done."
echo
echo "\"$app_name\" is installed, with $kit_name. Open it from your start menu any time."

# A running copy of the app takes the new version by itself: nothing to open.
if grep -q '^\[install-app\] the app is running' "$log"; then
  exit 0
fi
if ((no_launch == 0)) && [[ -t 0 ]]; then
  read -r -p "Open \"$app_name\" now? [Y/n] " reply || reply=""
  case "$reply" in
    n | N | no | No | NO) ;;
    *)
      echo "Opening \"$app_name\"... (its first launch builds it once, then it opens)"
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
