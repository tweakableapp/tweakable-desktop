#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#
# e2e-linux-app.sh - the Linux APP-ALONE install, end to end. The App peer of e2e-linux-kit.sh.
# The App-alone download is a SINGLE per-Kit `.tweakable-<kitSlug>` file the ALREADY-INSTALLED Core RECEIVES
# via its `--install-app` argv mode (double-click / open-with / "Import an app..."); there is NO App-side
# install.sh. This drives the REAL built `.tweakable-<kitSlug>` payload (build-app.mjs output) through the
# REAL Core receiver and checks the verify, placement and uninstall rules:
#
#   no signature => fail-closed  ->  --force installs anyway  ->  verify by sibling sidecar AND by the
#   appended trailer (the website's single-file shape), fail-closed on tamper  ->  install (template +
#   initial copy + launcher)  ->  update keeps the user's copy  ->  a FOREIGN Kit is refused  ->  a
#   same-Kit OTHER major re-execs that major's Core (or fails closed when it is absent)  ->  --uninstall-app
#   removes the template + launcher, KEEPS the copy + the Core
#
# The receiver IS a real Electron Core, so a built core (release/linux-unpacked/tweakable) is REQUIRED - it
# is what verifies + places. Placement runs `--install-app --headless --no-launch` so nothing opens a GUI.
# It never touches the real user profile: everything runs under a temp $HOME, cleaned on exit. Prints
# PASS/FAIL per check and exits non-zero if any check fails.
#
#   npm run app:linux:e2e              # against the newest .tweakable-<kitSlug> payload in release/app
#   npm run app:linux:e2e -- --build   # (re)build the payload from the starter app, sign it, run the flow
#   npm run app:linux:e2e -- --build --app <folder>   # ... from another app folder (e.g. the React starter's repo)
#
# HEADLESS NOTE: `--install-app` boots the Core to app.whenReady (unlike `--verify-artifact`), so on a
# headless machine (root, no display) this exports ELECTRON_DISABLE_SANDBOX=1 when running as root and
# re-runs itself under `xvfb-run` when there is no $DISPLAY (e2e-lib.sh e2e_headless) - both are test-harness
# affordances, nothing the product relies on.
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_ROOT="$(cd "$HERE/../.." && pwd)"
source "$HERE/e2e-lib.sh"
# Headless harness: a display + no root sandbox check (see the headless note).
e2e_headless "$@"
APP_OUT="$CORE_ROOT/release/app"
REAL_CORE="$CORE_ROOT/release/linux-unpacked/tweakable"

# Dev stand-in app for a --build: the Kit's starter app (or the --app folder), COPIED to a temp dir with its
# manifest `slug` rewritten to a stand-in App slug (a listed App carries its own slug, never a starter's). The
# slug + targetKit are read from that manifest, as for a real App. The same copy, re-stamped `starter-app`,
# proves the builder refuses the reserved slug.
BUILD_APP="$CORE_ROOT/../starter-app"
BUILD_SLUG="standin"

do_build=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) do_build=1 ;;
    --app)
      [[ $# -ge 2 ]] || { echo "--app needs a folder" >&2; exit 2; }
      BUILD_APP="$(cd "$2" && pwd)" || exit 2
      shift
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

# ---------------------------------------------------------------------------------------------------
if [[ "$do_build" == 1 ]]; then
  section "Build + sign the App payload (--build)"
  BUILD_SRC="$(mktemp -d)"
  tar -C "$BUILD_APP" --exclude=./node_modules --exclude=./build --exclude=./.react-router --exclude=./.svelte-kit \
    --exclude=./.git --exclude=./test-results --exclude='./data.db*' --exclude=./window-state.json \
    --exclude=./app-prefs.json -cf - . | tar -xf - -C "$BUILD_SRC"
  node -e '
    const fs = require("fs"); const p = process.argv[1];
    const m = JSON.parse(fs.readFileSync(p, "utf8")); m.slug = process.argv[2];
    fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
  ' "$BUILD_SRC/tweakable.json" "$BUILD_SLUG"
  # The reserved starter slug must be refused (an App-alone download can never claim a bundled app slug).
  RESERVED_SRC="$(mktemp -d)"
  cp -r "$BUILD_SRC/." "$RESERVED_SRC/"
  node -e '
    const fs = require("fs"); const p = process.argv[1];
    const m = JSON.parse(fs.readFileSync(p, "utf8")); m.slug = "starter-app";
    fs.writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
  ' "$RESERVED_SRC/tweakable.json"
  if ( cd "$CORE_ROOT" && node tools/kit-packaging/build-app.mjs --os linux --app "$RESERVED_SRC" --out "$(mktemp -d)" >/dev/null 2>&1 ); then
    echo "  FAIL  builder accepted the reserved starter slug"; rm -rf "$RESERVED_SRC"; exit 1
  else
    echo "  PASS  builder refuses the reserved starter slug (starter-app)"
  fi
  rm -rf "$RESERVED_SRC"
  ( cd "$CORE_ROOT" && node tools/kit-packaging/build-app.mjs --os linux --app "$BUILD_SRC" --name "Standin" ) \
    || { echo "build failed"; rm -rf "$BUILD_SRC"; exit 1; }
  rm -rf "$BUILD_SRC"
  # Sign it (dev key). REQUIRED: the receiver verifies fail-closed, so the signed sidecar is what the
  # verify-OK + tamper + trailer sections exercise. A signing failure aborts (the flow can't be tested).
  ( cd "$CORE_ROOT" && node tools/kit-packaging/sign-app.mjs ) || { echo "signing failed"; exit 1; }
fi

# A built Core is REQUIRED: it is the receiver that verifies + places.
if [[ ! -x "$REAL_CORE" ]]; then
  echo "ERROR: no built Core at $REAL_CORE - build it first (npm run kit:linux)." >&2
  exit 1
fi

# Newest payload first so a version bump can't make us test a stale one. Exclude the sidecar files, whose
# names also start with the payload name (`<payload>.tweakable-sig.json`).
PAYLOAD="$(ls -1t "$APP_OUT"/*-linux-x64.tweakable-* 2>/dev/null | grep -v '\.tweakable-sig\.json$\|\.minisig$' | head -n1 || true)"
if [[ -z "$PAYLOAD" || ! -f "$PAYLOAD" ]]; then
  echo "ERROR: no App payload (*-linux-x64.tweakable-*) in $APP_OUT - run with --build." >&2
  exit 1
fi
SIDECAR="$PAYLOAD.tweakable-sig.json"
if [[ ! -f "$SIDECAR" ]]; then
  echo "ERROR: payload has no signature sidecar $SIDECAR - run with --build (which signs it)." >&2
  exit 1
fi
echo "payload: $PAYLOAD"

# Read slug + coreMajor + targetKitSlug + os/arch out of the payload's app.json so the assertions match.
tmpjson="$(mktemp)"
e2e_envelope_json "$PAYLOAD" app.json > "$tmpjson"
field() { json_field "$tmpjson" "$1"; }
SLUG="$(field slug)"
MAJOR="$(field coreMajor)"
TARGET_KIT="$(field targetKitSlug)"
ENV_OS="$(field os)"
ENV_ARCH="$(field arch)"
HAS_APPID="$(node -e "console.log('appId' in JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')) ? 1 : 0)" "$tmpjson")"
rm -f "$tmpjson"
ICON="tweakable-app-$SLUG-$MAJOR"  # one entry + icon per Kit major (install-app.ts linuxAppLauncherName)
# The branded App extension for TARGET_KIT: a slug already starting with `tweakable-` is used as-is, else
# `tweakable-` is prefixed (mirrors kit-identity.mjs brandedKitExtension / the Core's install-app.ts).
case "$TARGET_KIT" in tweakable-*) APP_EXT="$TARGET_KIT";; *) APP_EXT="tweakable-$TARGET_KIT";; esac
echo "slug=$SLUG coreMajor=$MAJOR targetKit=$TARGET_KIT appExt=$APP_EXT"

section "Envelope identity"
check "app.json carries slug + targetKitSlug from the manifest" "$([[ -n "$SLUG" && -n "$TARGET_KIT" && "$TARGET_KIT" != undefined ]] && echo 1 || echo 0)"
check "app.json carries no appId (the slug IS the identity)" "$([[ "$HAS_APPID" == 0 ]] && echo 1 || echo 0)"
check "app.json carries os + arch (the website hard-matches them against the staged target)" "$([[ "$ENV_OS" == linux && ( "$ENV_ARCH" == x64 || "$ENV_ARCH" == arm64 ) ]] && echo 1 || echo 0)"
check "the download's extension IS the Kit (.tweakable-<...>)" "$([[ "$PAYLOAD" == *".$APP_EXT" ]] && echo 1 || echo 0)"

# Throwaway profile.
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T"
unset XDG_DATA_HOME XDG_CONFIG_HOME
DATA="$T/.local/share/tweakable"
KITROOT="$DATA/$TARGET_KIT"
APPDIR="$KITROOT/apps/$SLUG/$MAJOR"
DESKTOP="$HOME/.local/share/applications/$ICON.desktop"
ICONPNG="$HOME/.local/share/icons/hicolor/512x512/apps/$ICON.png"

# Invoke the REAL Core receiver, headless (no GUI, no error dialog) and --no-launch (do not open the app).
# Extra args (e.g. --force / --skip-verify / --uninstall-app=...) are appended. The Chromium flags keep
# Electron happy without a display (see the headless note); they are inert to the app logic.
# Deadline-guarded: a receiver that never exits (a lingering receiver) must FAIL a check, not hang the
# whole run; every invocation here finishes in seconds.
run_core() { # <args...>
  timeout 120 "$REAL_CORE" --no-sandbox --ozone-platform=headless --disable-gpu "$@"
}
install_app() { # <file> [extra args...]
  local f="$1"; shift
  run_core --install-app "$f" --headless --no-launch "$@"
}

# A fresh "download" dir holding ONLY the payload (no sidecar) - the Core then finds no signature.
bare_dl() { # <dir>
  rm -rf "$1"; mkdir -p "$1"; cp "$PAYLOAD" "$1/"
  echo "$1/$(basename "$PAYLOAD")"
}
# A fresh "download" dir holding the payload + its sibling sidecar (the "manually signed" / bundle shape).
sidecar_dl() { # <dir>
  local f; f="$(bare_dl "$1")"; cp "$SIDECAR" "$1/"; echo "$f"
}

section "No signature -> fail closed"
BARE="$(bare_dl "$T/bare")"
install_app "$BARE" >"$T/ns.out" 2>&1; rc=$?
check "install exits non-zero with no signature" "$([[ $rc -ne 0 ]] && echo 1 || echo 0)"
check "prints the no-signature refusal" "$(grep -q 'signature check failed' "$T/ns.out" && echo 1 || echo 0)"
check "places nothing (no template)" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"

section "--force installs even without a signature"
install_app "$BARE" --force >"$T/nf.out" 2>&1; rc=$?
check "--force exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "--force places the template" "$([[ -d "$APPDIR/template" ]] && echo 1 || echo 0)"
rm -rf "$KITROOT"

section "Install (signature via a sibling sidecar)"
SDL="$(sidecar_dl "$T/download")"
install_app "$SDL" >"$T/i.out" 2>&1; rc=$?
check "install exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "verified the download's signature (OK)" "$(grep -q 'signature OK' "$T/i.out" && echo 1 || echo 0)"
check "immutable template placed" "$([[ -d "$APPDIR/template" ]] && echo 1 || echo 0)"
check "initial 'main' copy materialized" "$([[ -d "$APPDIR/user-apps/main" ]] && echo 1 || echo 0)"
check "Start-menu launcher created" "$([[ -f "$DESKTOP" ]] && echo 1 || echo 0)"
check "app icon placed (hicolor 512)" "$([[ -f "$ICONPNG" ]] && echo 1 || echo 0)"
check "launcher is identity-bound (--app=$SLUG)" "$(grep -q "Exec=.*--app=$SLUG" "$DESKTOP" && echo 1 || echo 0)"
check "launcher Exec runs a Tweakable Core" "$(grep -q 'Exec=.*tweakable' "$DESKTOP" && echo 1 || echo 0)"

section "Install (signature via the appended trailer - the marketplace single-file shape)"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
TRAILER="$T/trailer/$(basename "$PAYLOAD")"; mkdir -p "$T/trailer"
# Append the sidecar as a MAGIC-framed trailer, exactly as the website's download endpoint does:
# [MAGIC 16B][uint32LE len][sidecar JSON][uint32LE len][MAGIC 16B]. No sibling
# sidecar is placed, so the ONLY signature is the trailer.
node -e '
  const fs = require("fs");
  const MAGIC = Buffer.from("5f2ac1e07d9b4e3a8c6f1b0d34e9a7c2", "hex");
  const head = fs.readFileSync(process.argv[1]);
  const json = fs.readFileSync(process.argv[2]);
  const len = Buffer.alloc(4); len.writeUInt32LE(json.length, 0);
  fs.writeFileSync(process.argv[3], Buffer.concat([head, MAGIC, len, json, len, MAGIC]));
' "$PAYLOAD" "$SIDECAR" "$TRAILER"
install_app "$TRAILER" >"$T/tr.out" 2>&1; rc=$?
check "install exits 0 from a single trailered file" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "verified the trailer signature (OK)" "$(grep -q 'signature OK' "$T/tr.out" && echo 1 || echo 0)"
check "template placed" "$([[ -d "$APPDIR/template" ]] && echo 1 || echo 0)"

section "Tampered download -> fail closed"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
TDL="$(sidecar_dl "$T/tampered")"
# Flip a byte in the gzip HEADER (offset 5): the archive still extracts, but its sha256 does not match the
# signed manifest - the tamper only the signature catches.
printf '\xff' | dd of="$TDL" bs=1 seek=5 count=1 conv=notrunc 2>/dev/null
install_app "$TDL" >"$T/t.out" 2>&1; rc=$?
check "tampered -> install exits non-zero (fail-closed)" "$([[ $rc -ne 0 ]] && echo 1 || echo 0)"
check "tampered -> prints the signature refusal" "$(grep -q 'signature check failed' "$T/t.out" && echo 1 || echo 0)"
check "tampered -> template NOT placed" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"
install_app "$TDL" --force >"$T/tf.out" 2>&1; rc=$?
check "tampered + --force -> installs anyway" "$([[ $rc -eq 0 && -d "$APPDIR/template" ]] && echo 1 || echo 0)"

section "Update refreshes the template but keeps the user's copy + idempotency"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
install_app "$SDL" >"$T/i2.out" 2>&1
echo "USER EDIT" > "$APPDIR/user-apps/main/MY-EDIT.txt"
install_app "$SDL" >"$T/u.out" 2>&1; rc=$?
check "reinstall exits 0 (idempotent)" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "user's copy edit survived the update" "$([[ -f "$APPDIR/user-apps/main/MY-EDIT.txt" ]] && echo 1 || echo 0)"

# Craft a payload with an edited .tweakable/app.json (routing tests; --skip-verify since the bytes change).
craft_payload() { # <out> <node-edit-expr over m>
  local out="$1" edit="$2" d; d="$(mktemp -d)"
  tar -xzf "$PAYLOAD" -C "$d"
  node -e "
    const fs=require('fs'); const p='$d/.tweakable/app.json';
    const m=JSON.parse(fs.readFileSync(p,'utf8')); ($edit)(m);
    fs.writeFileSync(p, JSON.stringify(m,null,2)+'\n');
  "
  tar -czf "$out" -C "$d" .
  rm -rf "$d"
}

section "A FOREIGN Kit is refused (never driven by our Core)"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
FOREIGN="$T/foreign.tweakable-some-other-kit"
craft_payload "$FOREIGN" "(m)=>{m.targetKitSlug='some-other-kit'}"
install_app "$FOREIGN" --skip-verify >"$T/fk.out" 2>&1; rc=$?
check "foreign Kit -> install exits non-zero" "$([[ $rc -ne 0 ]] && echo 1 || echo 0)"
check "foreign Kit -> prints the targeting refusal" "$(grep -q 'targets Kit' "$T/fk.out" && echo 1 || echo 0)"
check "foreign Kit -> nothing placed for us" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"

section "Same Kit, OTHER major -> re-exec that major's Core"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
OTHER=$((MAJOR + 1))
OTHER_PAYLOAD="$T/other-major.$APP_EXT"
craft_payload "$OTHER_PAYLOAD" "(m)=>{m.coreMajor=$OTHER}"
# A stub Core for the other major: records that it was re-exec'd (proving the routing), then exits 0.
OTHER_CORE_DIR="$KITROOT/cores/$OTHER"; mkdir -p "$OTHER_CORE_DIR"
MARKER="$T/other-core-invoked"
cat > "$OTHER_CORE_DIR/tweakable" <<EOF
#!/bin/sh
echo "stub core major $OTHER received: \$*" > "$MARKER"
exit 0
EOF
chmod +x "$OTHER_CORE_DIR/tweakable"
install_app "$OTHER_PAYLOAD" --skip-verify >"$T/mm.out" 2>&1; rc=$?
check "re-exec exits 0 (the other Core handled it)" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "our Core announced the re-exec to major $OTHER" "$(grep -q "re-executing that Core" "$T/mm.out" && echo 1 || echo 0)"
check "the other-major Core was actually invoked with --install-app" "$([[ -f "$MARKER" ]] && grep -q -- '--install-app' "$MARKER" && echo 1 || echo 0)"

section "Same Kit, OTHER major ABSENT -> fail closed"
rm -f "$OTHER_CORE_DIR/tweakable"; rmdir "$OTHER_CORE_DIR" 2>/dev/null || true
install_app "$OTHER_PAYLOAD" --skip-verify >"$T/mm2.out" 2>&1; rc=$?
check "absent other major -> exits non-zero" "$([[ $rc -ne 0 ]] && echo 1 || echo 0)"
check "absent other major -> prints 'not installed' guidance" "$(grep -q 'not installed' "$T/mm2.out" && echo 1 || echo 0)"

section "At a terminal it OFFERS to launch (TTY-gated); 'n' skips launch, the app stays installed"
# A pseudo-terminal (util-linux `script`) so the Core sees stdin.isTTY and prompts; answer "n". The GUI
# double-click path (no TTY) never prompts - it just launches - so this is the only place the offer appears.
if command -v script >/dev/null 2>&1; then
  rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
  # NB: no --headless / --no-launch here, so the launch offer fires; the timeout guards against a wedge.
  TTYCMD="'$REAL_CORE' --no-sandbox --ozone-platform=headless --disable-gpu --install-app '$SDL'"
  printf 'n\n' | timeout 120 script -qec "$TTYCMD" /dev/null >"$T/tty.out" 2>&1; rc=$?
  check "TTY install exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
  check "it printed the launch offer" "$(grep -qiE 'Launch .* now\?' "$T/tty.out" && echo 1 || echo 0)"
  check "answering 'n' did NOT launch" "$(grep -q 'not launching now' "$T/tty.out" && echo 1 || echo 0)"
  check "the app was still installed (template placed)" "$([[ -d "$APPDIR/template" ]] && echo 1 || echo 0)"

  # A tampered download at a TTY (no --headless) must fail-closed to STDERR, NOT pop a modal error dialog
  # that would hang a terminal / headless install (the "With the Kit" bundle path). timeout catches a wedge.
  rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
  TT="$(sidecar_dl "$T/ttytamper")"
  printf '\xff' | dd of="$TT" bs=1 seek=5 count=1 conv=notrunc 2>/dev/null
  TTYTCMD="'$REAL_CORE' --no-sandbox --ozone-platform=headless --disable-gpu --install-app '$TT'"
  printf '\n' | timeout 120 script -qec "$TTYTCMD" /dev/null >"$T/ttyt.out" 2>&1; rc=$?
  check "tampered at a TTY exits non-zero (no dialog hang)" "$([[ $rc -ne 0 && $rc -ne 124 ]] && echo 1 || echo 0)"
  check "tampered at a TTY printed the refusal to the terminal" "$(grep -q 'signature check failed' "$T/ttyt.out" && echo 1 || echo 0)"
  check "tampered at a TTY placed nothing" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"
else
  echo "  (skipped: no 'script' utility to fake a terminal)"
fi

section "Uninstall keeps the copy + the Core"
rm -rf "$KITROOT" "$HOME/.local/share/applications" "$HOME/.local/share/icons"
install_app "$SDL" >/dev/null 2>&1
echo "USER EDIT" > "$APPDIR/user-apps/main/MY-EDIT.txt"
run_core --uninstall-app="$SLUG" >"$T/d.out" 2>&1; rc=$?
check "uninstall exits 0" "$([[ $rc -eq 0 ]] && echo 1 || echo 0)"
check "as-downloaded template removed" "$([[ ! -d "$APPDIR/template" ]] && echo 1 || echo 0)"
check "the user's copy + its edit are KEPT" "$([[ -f "$APPDIR/user-apps/main/MY-EDIT.txt" ]] && echo 1 || echo 0)"
check "Start-menu launcher removed" "$([[ ! -f "$DESKTOP" ]] && echo 1 || echo 0)"
check "the shared Core is untouched" "$([[ -x "$REAL_CORE" ]] && echo 1 || echo 0)"

e2e_result "Linux App end-to-end"
