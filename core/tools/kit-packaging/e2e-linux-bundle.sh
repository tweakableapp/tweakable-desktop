#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#
# e2e-linux-bundle.sh - the Linux "WITH THE KIT" install, end to end. The peer of e2e-linux-kit.sh /
# e2e-linux-app.sh for the COMBINED download: a real bundle the website composes out of the published Kit
# archive + the App's signed payload, wrapped with an orchestrating install.sh.
# This proves the wrapper does what the App page promises - ONE download, ONE command, and both the Kit
# (Core + starter app) and the App are installed, the App verified by the freshly installed Core:
#
#   extract with the documented command  ->  bash install.sh --no-launch  ->  Core placed + starter app
#   placed + the App placed (template + initial copy + launcher), the App's signature checked by the REAL
#   installed Core (`--install-app`)  ->  --no-starter-app skips only the starter  ->  a tampered App member
#   is refused (fail-closed) and the Kit is still installed
#
# The App member is the per-Kit `.tweakable-<kitSlug>` payload the Core RECEIVES (there is no App-side
# install.sh); the orchestrator installs the Kit, then hands that file to the freshly installed
# Core via `--install-app`. The e2e passes `--no-launch` so the Core places the App without opening a GUI.
#
# It never touches the real user profile: everything runs under a temp $HOME, cleaned on exit. Prints
# PASS/FAIL per check and exits non-zero if any check fails.
#
#   npm run bundle:linux:e2e -- --bundle <path/to/app-…-with-kit-…-linux-x64.tar.gz>
#   npm run bundle:linux:e2e                 # newest release/bundle/*.tar.gz
#
# Where to get a bundle: download it from a running website ("With the Kit" on an App page), or take the
# copy the website caches of each bundle it composed.
#
# HEADLESS NOTE: the orchestrator runs the INSTALLED core (`--install-app`), a real Electron binary that
# boots to app.whenReady. On a normal desktop that just works. On a headless machine (root, no display)
# this script exports ELECTRON_DISABLE_SANDBOX=1 when running as root and re-runs itself under `xvfb-run`
# when there is no $DISPLAY (e2e-lib.sh e2e_headless) - both are test-harness affordances, nothing the
# product relies on.
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_ROOT="$(cd "$HERE/../.." && pwd)"
BUNDLE_DIR="$CORE_ROOT/release/bundle"
source "$HERE/e2e-lib.sh"
# Headless harness: a display + no root sandbox check (see the headless note).
e2e_headless "$@"

BUNDLE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle) BUNDLE="${2:-}"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$BUNDLE" ]]; then
  BUNDLE="$(ls -1t "$BUNDLE_DIR"/*-with-kit-*-linux-*.tar.gz 2>/dev/null | head -n1 || true)"
fi
if [[ -z "$BUNDLE" || ! -f "$BUNDLE" ]]; then
  echo "ERROR: no bundle - pass --bundle <file> (or drop one in $BUNDLE_DIR)." >&2
  exit 1
fi
BUNDLE="$(cd "$(dirname "$BUNDLE")" && pwd)/$(basename "$BUNDLE")"
echo "bundle: $BUNDLE"

# The documented post-download command: `tar xzf <base>.tar.gz --one-top-level && bash <base>/install.sh`.
BASE="$(basename "$BUNDLE" .tar.gz)"

# Throwaway profile.
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T"
unset XDG_DATA_HOME XDG_CONFIG_HOME
DATA="$T/.local/share/tweakable"

section "Bundle layout"
# (a leading "./" is tolerated: some tar front-ends add one; the website's composer writes bare names)
listing="$(tar -tzf "$BUNDLE" | sed 's#^\./##')"
check "install.sh at the root" "$(grep -qx 'install.sh' <<<"$listing" && echo 1 || echo 0)"
check "README.txt at the root" "$(grep -qx 'README.txt' <<<"$listing" && echo 1 || echo 0)"
KIT_MEMBER="$(grep -E '^kit/[^/]+-linux-[^/]+\.tar\.gz$' <<<"$listing" | head -n1)"
# The App member is the per-Kit `.tweakable-<kitSlug>` payload the Core receives. Exclude the sidecar, whose name also ends in `.<ext>.tweakable-sig.json`.
APP_MEMBER="$(grep -E '^app/[^/]+-linux-[^/]+\.tweakable-[^/]+$' <<<"$listing" | grep -v '\.tweakable-sig\.json$\|\.minisig$' | head -n1)"
check "a Kit archive under kit/" "$([[ -n "$KIT_MEMBER" ]] && echo 1 || echo 0)"
check "an App payload (.tweakable-<kitSlug>) under app/" "$([[ -n "$APP_MEMBER" ]] && echo 1 || echo 0)"
check "the App's signature sidecar beside it" "$(grep -qx "$APP_MEMBER.tweakable-sig.json" <<<"$listing" && echo 1 || echo 0)"
if [[ -z "$KIT_MEMBER" || -z "$APP_MEMBER" ]]; then echo "cannot continue without both members"; exit 1; fi

# Read the identities out of the members' envelopes so the assertions match what was bundled.
DL="$T/download"; mkdir -p "$DL"
( cd "$DL" && tar -xzf "$BUNDLE" --one-top-level="$BASE" )
X="$DL/$BASE"
tmpjson="$(mktemp)"
e2e_envelope_json "$X/$KIT_MEMBER" kit.json > "$tmpjson"
field() { json_field "$tmpjson" "$1"; }
KIT_SLUG="$(field slug)"; KIT_MAJOR="$(field coreMajor)"
e2e_envelope_json "$X/$APP_MEMBER" app.json > "$tmpjson"
APP_SLUG="$(field slug)"; APP_MAJOR="$(field coreMajor)"; APP_KIT="$(field targetKitSlug)"
rm -f "$tmpjson"
echo "kit=$KIT_SLUG (major $KIT_MAJOR)  app=$APP_SLUG (targets $APP_KIT major $APP_MAJOR)"
check "the App targets the bundled Kit" "$([[ "$APP_KIT" == "$KIT_SLUG" && "$APP_MAJOR" == "$KIT_MAJOR" ]] && echo 1 || echo 0)"

KITROOT="$DATA/$KIT_SLUG"
COREEXE="$KITROOT/cores/$KIT_MAJOR/tweakable"
STARTER="$KITROOT/apps/starter-app/$KIT_MAJOR"
APPDIR="$KITROOT/apps/$APP_SLUG/$APP_MAJOR"
APP_DESKTOP="$HOME/.local/share/applications/tweakable-app-$APP_SLUG-$APP_MAJOR.desktop"

section "One command installs the Kit, then the App"
( cd "$X" && bash install.sh --no-launch </dev/null >"$T/i.out" 2>&1 ); rc=$?
check "install.sh exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "Core placed at cores/$KIT_MAJOR (executable)" "$([[ -x "$COREEXE" ]] && echo 1 || echo 0)"
check "starter app placed (template + initial copy)" "$([[ -d "$STARTER/template" && -d "$STARTER/user-apps/main" ]] && echo 1 || echo 0)"
check "the App placed (template + initial copy)" "$([[ -d "$APPDIR/template" && -d "$APPDIR/user-apps/main" ]] && echo 1 || echo 0)"
check "the App's launcher created" "$([[ -f "$APP_DESKTOP" ]] && echo 1 || echo 0)"
check "the App's launcher runs the Kit's Core, identity-bound" "$(grep -q "cores/$KIT_MAJOR/tweakable.*--app=$APP_SLUG" "$APP_DESKTOP" 2>/dev/null && echo 1 || echo 0)"
check "the Kit's uninstaller placed" "$([[ -f "$KITROOT/cores/$KIT_MAJOR/uninstall.sh" ]] && echo 1 || echo 0)"
check "the App can be uninstalled via the Core (--uninstall-app keeps copies)" "$( "$COREEXE" --no-sandbox --ozone-platform=headless --disable-gpu --uninstall-app="$APP_SLUG" >/dev/null 2>&1 && [[ ! -d "$APPDIR/template" && -d "$APPDIR/user-apps/main" ]] && echo 1 || echo 0)"
check "the App's signature was verified by the installed Core (signature OK)" "$(grep -q 'signature OK' "$T/i.out" && echo 1 || echo 0)"
check "the orchestrator ran both steps in order" "$(grep -q '\[1/2\] Installing the Kit' "$T/i.out" && grep -q '\[2/2\] Installing the App' "$T/i.out" && echo 1 || echo 0)"
check "the Kit step did NOT open the starter app (its launch offer skipped)" "$(grep -q 'Launching' "$T/i.out" && echo 0 || echo 1)"
if [[ $rc -ne 0 ]]; then echo "--- install output (tail) ---"; tail -n 30 "$T/i.out"; fi

section "--no-starter-app installs the Kit's Core + the App only"
rm -rf "$KITROOT" "$HOME/.local/share/applications"
( cd "$X" && bash install.sh --no-starter-app --no-launch </dev/null >"$T/n.out" 2>&1 ); rc=$?
check "exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "Core placed" "$([[ -x "$COREEXE" ]] && echo 1 || echo 0)"
check "starter app NOT placed" "$([[ ! -d "$STARTER" ]] && echo 1 || echo 0)"
check "the App placed" "$([[ -d "$APPDIR/template" ]] && echo 1 || echo 0)"

section "A tampered App member is refused (fail-closed), the Kit still installs"
rm -rf "$KITROOT" "$HOME/.local/share/applications"
XT="$DL/tampered"; rm -rf "$XT"; cp -r "$X" "$XT"
# Flip a byte in the gzip HEADER's mtime field (offset 5): the archive still extracts (mtime is ignored)
# but its sha256 does not match the signed manifest - the dangerous kind of tamper, the one only the
# signature check catches. (A flip inside the deflate stream would just fail extraction earlier.)
printf '\xff' | dd of="$XT/$APP_MEMBER" bs=1 seek=5 count=1 conv=notrunc 2>/dev/null
( cd "$XT" && bash install.sh --no-launch </dev/null >"$T/t.out" 2>&1 ); rc=$?
check "install.sh exits non-zero" "$([[ $rc -ne 0 ]] && echo 1 || echo 0)"
check "the Kit (Core) was still installed" "$([[ -x "$COREEXE" ]] && echo 1 || echo 0)"
check "the App was NOT placed" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"
check "prints the fail-closed refusal" "$(grep -q 'signature check failed' "$T/t.out" && echo 1 || echo 0)"

section "Unknown option is rejected"
( cd "$X" && bash install.sh --bogus </dev/null >/dev/null 2>&1 ); rc=$?
check "exit code 2" "$([[ $rc -eq 2 ]] && echo 1 || echo 0)"

e2e_result "Linux Kit + App bundle end-to-end"
