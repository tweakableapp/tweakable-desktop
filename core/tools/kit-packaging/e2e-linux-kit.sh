#!/usr/bin/env bash
# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

#
# e2e-linux-kit.sh - the Linux Kit, end to end.
#
# Runs the whole verify -> install -> uninstall flow as ONE repeatable, self-checking run. It drives the
# REAL signed bundle + the REAL packaged core (not stand-ins):
#
#   verify OK  ->  tamper => fail-closed  ->  install (two-layer placement)  ->  idempotency  ->  uninstall
#   [ + optional --launch: boot the INSTALLED core headless and confirm it resolves + builds the app ]
#
# It never touches the real user profile: the install runs into a throwaway $HOME/$XDG_DATA_HOME under a
# temp dir, cleaned on exit. Prints PASS/FAIL per check and exits non-zero if any check fails.
#
#   npm run kit:linux:e2e              # against the bundle already in release/kit (build + sign it first)
#   npm run kit:linux:e2e -- --build   # (re)build + sign the bundle, then run the flow
#   npm run kit:linux:e2e -- --launch  # also boot the installed core under xvfb (heavier; needs xvfb)
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_ROOT="$(cd "$HERE/../.." && pwd)"
KIT_DIR="$CORE_ROOT/release/kit"
UNPACKED_CORE="$CORE_ROOT/release/linux-unpacked/tweakable"
source "$HERE/e2e-lib.sh"

do_build=0
do_launch=0
for a in "$@"; do
  case "$a" in
    --build) do_build=1 ;;
    --launch) do_launch=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

# The packaged core is an Electron binary: some harnesses export ELECTRON_RUN_AS_NODE=1 (which would make
# it run main.js as plain Node), so it is cleared; a run as root needs --no-sandbox.
core() { env -u ELECTRON_RUN_AS_NODE "$@"; }
# --verify-artifact runs + exits BEFORE whenReady (no GUI/font stack), but Electron still initializes its
# display PLATFORM in early C++ bootstrap, which needs a display. A real install has one; a headless test
# machine may not, so we point Ozone at the headless backend + disable the GPU process. These flags are a
# TEST accommodation only - a real on-device `tweakable --verify-artifact <file>` needs none of them.
HEADLESS="--no-sandbox --ozone-platform=headless --disable-gpu"

# ---------------------------------------------------------------------------------------------------
if [[ "$do_build" == 1 ]]; then
  section "Build + sign the bundle (--build)"
  ( cd "$CORE_ROOT" && npm run kit:linux && npm run kit:linux:sign ) || { echo "build/sign failed"; exit 1; }
fi

# Resolve the bundle + sidecar + identity from the freshly built artifacts. Newest first (`ls -1t`) so a
# version bump that leaves an older bundle in release/kit can't make us test the STALE artifact.
BUNDLE="$(ls -1t "$KIT_DIR"/*-linux-x64.tar.gz 2>/dev/null | head -n1 || true)"
if [[ -z "$BUNDLE" || ! -f "$BUNDLE" ]]; then
  echo "ERROR: no bundle in $KIT_DIR - run with --build (or \`npm run kit:linux && npm run kit:linux:sign\`)." >&2
  exit 1
fi
SIDECAR="$BUNDLE.tweakable-sig.json"
if [[ ! -f "$SIDECAR" ]]; then
  echo "ERROR: no signature sidecar $SIDECAR - run \`npm run kit:linux:sign\` (or --build)." >&2
  exit 1
fi
if [[ ! -x "$UNPACKED_CORE" ]]; then
  echo "ERROR: no packaged core at $UNPACKED_CORE - run with --build." >&2
  exit 1
fi
echo "bundle:  $BUNDLE"
echo "sidecar: $SIDECAR"
echo "core:    $UNPACKED_CORE"

WORK="$(mktemp -d /tmp/twkb-e2e.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

# ---------------------------------------------------------------------------------------------------
section "A. On-device verify: the signed bundle round-trips OK (exit 0)"
core "$UNPACKED_CORE" $HEADLESS --verify-artifact "$BUNDLE" >"$WORK/verify-ok.log" 2>&1
rc=$?
check "verify of the untouched bundle exits 0" "$([[ $rc -eq 0 ]] && echo 1)"
check "log reports OK against the embedded ring" "$(grep -q '\[verify\] OK' "$WORK/verify-ok.log" && echo 1)"

# ---------------------------------------------------------------------------------------------------
section "B. Tamper => FAIL-CLOSED (exit 1)"
TAMPERED="$WORK/tampered.tar.gz"
cp "$BUNDLE" "$TAMPERED"
# Flip one byte deep in the archive (not the gzip header) so the sha256 does not match the manifest.
node -e '
  const fs=require("fs"), p=process.argv[1], fd=fs.openSync(p,"r+"), b=Buffer.alloc(1);
  fs.readSync(fd,b,0,1,1000); b[0]^=0xff; fs.writeSync(fd,b,0,1,1000); fs.closeSync(fd);
' "$TAMPERED"
# Check the tampered BYTES against the REAL manifest sidecar (so the mismatch is the point).
core "$UNPACKED_CORE" $HEADLESS --verify-artifact "$TAMPERED" --sig "$SIDECAR" >"$WORK/verify-bad.log" 2>&1
rc=$?
check "verify of a 1-byte-tampered bundle exits 1" "$([[ $rc -eq 1 ]] && echo 1)"
check "log reports the fail-closed sha256 mismatch" "$(grep -Eq 'FAIL .*(sha256|mismatch)' "$WORK/verify-bad.log" && echo 1)"

# ---------------------------------------------------------------------------------------------------
section "C. Install: extract + install.sh into a throwaway HOME (two-layer placement)"
EXTRACT="$WORK/extract"; mkdir -p "$EXTRACT"
tar -xzf "$BUNDLE" -C "$EXTRACT"
check "archive carries the invariant .tweakable/kit.json envelope" "$([[ -f "$EXTRACT/.tweakable/kit.json" ]] && echo 1)"
check "archive carries a root install.sh entry" "$([[ -f "$EXTRACT/install.sh" ]] && echo 1)"

# A mode-stripped extraction (a Windows-style archiver drops exec bits + symlinks) must be REFUSED by the
# preflight with a re-extract hint, before anything is copied - otherwise every app build later dies with
# `spawn ... ld-musl EACCES`. Simulated by clearing the exec bit on the bundled node loader.
STRIPPED="$WORK/extract-stripped"; mkdir -p "$STRIPPED"
tar -xzf "$BUNDLE" -C "$STRIPPED"
chmod -x "$STRIPPED"/core/resources/native/node/linux-*/bin/ld-musl-*.so.1
STRIPPED_HOME="$WORK/home-stripped"; mkdir -p "$STRIPPED_HOME"
rc=0
( cd "$STRIPPED" && HOME="$STRIPPED_HOME" XDG_DATA_HOME="$STRIPPED_HOME/.local/share" bash install.sh --force </dev/null ) >"$WORK/install-stripped.log" 2>&1 || rc=$?
check "install.sh refuses a mode-stripped extraction (exit 1, even with --force)" "$([[ $rc -eq 1 ]] && echo 1)"
check "the refusal tells the user to re-extract with tar" "$(grep -q 'tar -xzf' "$WORK/install-stripped.log" && echo 1)"
check "nothing was installed from the stripped tree" "$([[ ! -e "$STRIPPED_HOME/.local/share/tweakable" ]] && echo 1)"

# Identity straight from the envelope (kit.json), so the checks track whatever the build produced.
# The data-root segment is the Kit slug (read by the build from the root tweakable.json);
# the hicolor icon / .desktop name is the slug scoped by MAJOR (`<slug>-<major>`, so two majors coexist
# as two entries - build-linux-kit.mjs; no `tweakable-` prefix - kit-identity.mjs).
read -r FAMILY MAJOR ICON < <(node -e '
  const k = require(process.argv[1]);
  process.stdout.write([k.slug, k.coreMajor, k.slug + "-" + k.coreMajor].join(" "));
' "$EXTRACT/.tweakable/kit.json")
check "the envelope carries no appId (the app slug IS the identity)" \
  "$(node -e 'process.exit("appId" in require(process.argv[1]) ? 1 : 0)' "$EXTRACT/.tweakable/kit.json" && echo 1)"

HOME_DIR="$WORK/home"; mkdir -p "$HOME_DIR"
XDG="$HOME_DIR/.local/share"
DATA_ROOT="$XDG/tweakable"
# Slug-first layout (matches app-location.ts + install.sh): <dataRoot>/<slug>/{cores,apps}/... The
# bundled starter app installs under the reserved on-disk app slug `starter-app`, then <major>. Under the
# template + clone model that app-major dir holds an immutable `template/` seed + the initial malleable
# clone at `user-apps/main/` (what actually launches).
APP_SLUG="starter-app"
INITIAL_SLUG="main"
CORE_INSTALLED="$DATA_ROOT/$FAMILY/cores/$MAJOR/tweakable"
APP_MAJOR="$DATA_ROOT/$FAMILY/apps/$APP_SLUG/$MAJOR"
TEMPLATE_DIR="$APP_MAJOR/template"
CLONE_DIR="$APP_MAJOR/user-apps/$INITIAL_SLUG"
# The core's PRIVATE per-app store (change history + core-owned dist/scratch) lives under Electron
# userData (~/.config/<slug>-<major>, app-location.ts packagedUserDataDirName), keyed by the app's on-disk
# APP_SLUG (= its slug / identity). The uninstall keeps it (section H checks that).
CORE_STORE="$HOME_DIR/.config/$FAMILY-$MAJOR"
APP_STORE="$CORE_STORE/apps/$APP_SLUG"
# The license text the Core shows at first launch, placed core-owned at the Kit root's .tweakable/ - a
# sibling of cores/ + apps/, outside the cage.
LICENSE_INSTALLED="$DATA_ROOT/$FAMILY/.tweakable/LICENSE"
DESKTOP="$HOME_DIR/.local/share/applications/$ICON.desktop"
# The installed uninstaller: a copy of install.sh placed INSIDE this major's core dir
# (cores/<major>/uninstall.sh - each major carries its own so any major is removable), so the core removes
# WITHOUT the download. NO Start-menu "Uninstall" entry is generated on Linux; the UNINSTALL_DESKTOP path is
# checked only to assert it is ABSENT.
UNINSTALL_SCRIPT="$DATA_ROOT/$FAMILY/cores/$MAJOR/uninstall.sh"
UNINSTALL_DESKTOP="$HOME_DIR/.local/share/applications/$ICON-uninstall.desktop"

# stdin from /dev/null so the end-of-install "Launch now?" prompt is non-interactive here.
( cd "$EXTRACT" && HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" bash install.sh </dev/null ) >"$WORK/install.log" 2>&1
check "install.sh exits 0" "$([[ $? -eq 0 ]] && echo 1)"
check "core placed at <dataRoot>/$FAMILY/cores/$MAJOR/tweakable" "$([[ -x "$CORE_INSTALLED" ]] && echo 1)"
check "template seed placed at apps/$APP_SLUG/$MAJOR/template" "$([[ -f "$TEMPLATE_DIR/tweakable.json" ]] && echo 1)"
check "initial clone materialized at user-apps/$INITIAL_SLUG" "$([[ -f "$CLONE_DIR/tweakable.json" ]] && echo 1)"
check ".desktop launcher generated" "$([[ -f "$DESKTOP" ]] && echo 1)"
check ".desktop Exec runs the installed core identity-bound (--app=<appSlug>)" \
  "$(grep -Eq "Exec=.*$FAMILY/cores/$MAJOR/tweakable.* --app=$APP_SLUG( |\$)" "$DESKTOP" && echo 1)"
check ".desktop Name carries the major (v<major>, so coexisting majors are distinguishable)" \
  "$(grep -Eq "^Name=.* v$MAJOR\$" "$DESKTOP" && echo 1)"
check "brand icon installed (512x512 png or scalable svg)" \
  "$([[ -f "$XDG/icons/hicolor/512x512/apps/$ICON.png" || -f "$XDG/icons/hicolor/scalable/apps/$ICON.svg" ]] && echo 1)"
check "core-window entry uses its own margined icon ($ICON-core)" \
  "$([[ -f "$XDG/icons/hicolor/512x512/apps/$ICON-core.png" ]] && grep -q "^Icon=$ICON-core\$" "$HOME_DIR/.local/share/applications/$ICON-core-window.desktop" && echo 1)"
check "clone source shipped WITHOUT node_modules (built on device)" \
  "$([[ ! -e "$CLONE_DIR/node_modules" ]] && echo 1)"
# License gate: a bundle ships .tweakable/LICENSE; install.sh places it core-owned.
if [[ -f "$EXTRACT/.tweakable/LICENSE" ]]; then
  check "license placed core-owned at <dataRoot>/<slug>/.tweakable/LICENSE" \
    "$([[ -f "$LICENSE_INSTALLED" ]] && echo 1)"
  check "placed license matches the shipped .tweakable/LICENSE" \
    "$(cmp -s "$EXTRACT/.tweakable/LICENSE" "$LICENSE_INSTALLED" && echo 1)"
  # One file per language: the French translation travels with it (the Core shows the user's language).
  if [[ -f "$EXTRACT/.tweakable/LICENSE.fr" ]]; then
    check "placed LICENSE.fr matches the shipped .tweakable/LICENSE.fr" \
      "$(cmp -s "$EXTRACT/.tweakable/LICENSE.fr" "$LICENSE_INSTALLED.fr" && echo 1)"
  fi
else
  echo "  SKIP  bundle carries no .tweakable/LICENSE (older build) - license gate not exercised"
fi
# The installer places a standalone uninstaller in the Kit, so the Kit can be removed later without the
# download (section H exercises removal via THIS placed copy, run BARE). No Start-menu "Uninstall" entry is
# generated on Linux - assert it is NOT created.
check "install placed the standalone uninstaller (uninstall.sh) in the Kit" \
  "$([[ -x "$UNINSTALL_SCRIPT" ]] && echo 1)"
check "install output tells the user how to uninstall (before the launch prompt)" \
  "$(grep -qE 'To uninstall .* later' "$WORK/install.log" && grep -q "$UNINSTALL_SCRIPT" "$WORK/install.log" && echo 1)"
check "install did NOT generate a Start-menu \"Uninstall <Kit>\" entry (the Linux norm)" \
  "$([[ ! -e "$UNINSTALL_DESKTOP" ]] && echo 1)"

# ---------------------------------------------------------------------------------------------------
section "D. Idempotency: a re-install refreshes the template but never clobbers the user's CLONE + data"
# The marker lives in the CLONE (what the user reshapes). A re-install overwrites the template in place
# but must leave every user-apps/<slug>/ clone untouched.
MARKER="$CLONE_DIR/USER_EDIT_MARKER.txt"
echo "the user reshaped this" > "$MARKER"
( cd "$EXTRACT" && HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" bash install.sh </dev/null ) >"$WORK/install2.log" 2>&1
check "second install.sh exits 0" "$([[ $? -eq 0 ]] && echo 1)"
check "the user's edit marker in the clone SURVIVED the re-install" "$([[ -f "$MARKER" ]] && echo 1)"
check "install log says the existing copy was left untouched" \
  "$(grep -q 'left untouched' "$WORK/install2.log" && echo 1)"
check "the template does NOT carry the user's clone-only edit (it was refreshed)" \
  "$([[ ! -f "$TEMPLATE_DIR/USER_EDIT_MARKER.txt" ]] && echo 1)"
check "core still present after re-install" "$([[ -x "$CORE_INSTALLED" ]] && echo 1)"

# ---------------------------------------------------------------------------------------------------
# NB: uninstall runs LAST (section H) - like on Windows it REMOVES the core, so the launch/reset sections
# below (which drive the installed core) must run while it is still installed.
if [[ "$do_launch" == 1 ]]; then
  section "E. Launch the INSTALLED core headless: it resolves + boots the installed app (--launch)"
  # Drive the installed core directly (the app + core are still installed; uninstall is deferred to H).
  LAUNCH_LOG="$WORK/launch.log"
  # xvfb + --no-sandbox (root) + ELECTRON_RUN_AS_NODE unset (see core()). The core is the platform beside
  # the app and never self-quits, so cap it with `timeout` and read what it logged before we stop it.
  # TWEAKABLE_ACCEPT_LICENSE=1 auto-accepts the first-launch license gate (headless: no one can click),
  # so a placed license never blocks the launch. `core X=1 cmd` sets it via the env -u wrapper.
  # Drive it exactly as the generated .desktop entry does: IDENTITY-BOUND to the on-disk app APP_SLUG
  # (--app=<appSlug>), so the core resolves the clone itself. With one clone it must resolve user-apps/main
  # and report source=installed.
  # HOME + XDG_DATA_HOME point at the throwaway profile so --app=<appSlug> resolves the data root where
  # we installed (identity-bound needs the profile, unlike an absolute --app-dir), and the core's private
  # store lands in the throwaway too - never the real ~/.config.
  HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" \
    core TWEAKABLE_ACCEPT_LICENSE=1 timeout -k 5 90 xvfb-run -a "$CORE_INSTALLED" --no-sandbox --app="$APP_SLUG" \
    >"$LAUNCH_LOG" 2>&1 || true
  pkill -f "$CORE_INSTALLED" 2>/dev/null || true  # reap any core/app process the timeout left behind
  check "installed core resolved THIS app's clone via --app=<appSlug> (source=installed)" \
    "$(grep -Eq "app source \(installed\) = .*$FAMILY/apps/$APP_SLUG/$MAJOR/user-apps/$INITIAL_SLUG" "$LAUNCH_LOG" && echo 1)"
  check "core keyed its private store per clone (storeKey=<appSlug>/$INITIAL_SLUG)" \
    "$(grep -Eq "storeKey=$APP_SLUG/$INITIAL_SLUG" "$LAUNCH_LOG" && echo 1)"
  check "core opened its own store under the packaged namespace (not a dev collision)" \
    "$(grep -q 'core database opened' "$LAUNCH_LOG" && echo 1)"
  check "the containment cage initialized (Landlock)" \
    "$(grep -Eq 'containment .*cage|Landlock' "$LAUNCH_LOG" && echo 1)"
  check "the app build was attempted (dist tree)" \
    "$(grep -q 'building app in dist tree' "$LAUNCH_LOG" && echo 1)"
  # The load-bearing one: the packaged native paths must resolve, so this SPECIFIC failure must be ABSENT.
  # (Matching '[build]' alone is wrong - it also appears in the failure line.)
  check "native node runtime RESOLVED on device (no 'runtime is not installed' error)" \
    "$(! grep -q 'bundled node runtime is not installed' "$LAUNCH_LOG" && echo 1)"
  # The fused core binary must run the APP's main via --run-app-dist, not relaunch itself.
  check "app launched via run-app dispatch (fused binary runs the app, not the core)" \
    "$(grep -q 'run-app mode: loading app main' "$LAUNCH_LOG" && echo 1)"
  check "the app actually came up (backend listening / window shown)" \
    "$(grep -Eq 'backend listening|window shown|Listening on http' "$LAUNCH_LOG" && echo 1)"
  # The app's data: kept in the core's store, never in the folder the assistant edits.
  # The core logs the folder it uses (`[core] launch: dataDir=<folder> (<status>)`).
  DATA_DIR="$APP_STORE/user-apps/$INITIAL_SLUG/data"
  check "the core keeps the app's data in its store (user-apps/$INITIAL_SLUG/data)" \
    "$(grep -aFq "launch: dataDir=$DATA_DIR (" "$LAUNCH_LOG" && echo 1)"
  check "the app's data.db is there, and not in the app folder" \
    "$([[ -f "$DATA_DIR/data.db" && ! -e "$CLONE_DIR/data.db" ]] && echo 1)"
  # Guard against a packaged-spawn recursion: the core must build the app ONCE, not in a loop.
  check "NO core-spawn recursion (app builds once, not a runaway loop)" \
    "$([ "$(grep -ac 'building app in dist tree' "$LAUNCH_LOG")" -le 2 ] && echo 1)"
  if [[ $fail -gt 0 ]]; then echo "  (launch log tail:)"; tail -n 25 "$LAUNCH_LOG" | sed 's/^/    /'; fi
fi

# ---------------------------------------------------------------------------------------------------
section "F. Fresh-install reset: --reset-app discards one app's core-held approval state"
# Stand up a fake per-app state dir under the throwaway packaged namespace, then prove --reset-app removes
# it (and exits 0). A test run of a rebuilt packaged core calls it first, so the rebuild is adopted fresh
# instead of the last APPROVED baseline. HOME is the throwaway so the core's userData resolves under $WORK.
# The packaged userData namespace is <slug>-<major> (packagedUserDataDirName), so include $MAJOR.
RESET_STATE="$CORE_STORE/apps/$APP_SLUG"
mkdir -p "$RESET_STATE/history.git"; echo marker > "$RESET_STATE/history.git/MARKER"
HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" core "$UNPACKED_CORE" $HEADLESS --reset-app "$APP_SLUG" >"$WORK/reset.log" 2>&1
rc=$?
check "--reset-app exits 0" "$([[ $rc -eq 0 ]] && echo 1)"
check "log reports the reset" "$(grep -q '\[reset\] app' "$WORK/reset.log" && echo 1)"
check "the app's core-held state dir was removed" "$([[ ! -e "$RESET_STATE" ]] && echo 1)"
HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" core "$UNPACKED_CORE" $HEADLESS --reset-app >"$WORK/reset-usage.log" 2>&1
check "--reset-app with no app slug exits 2 (usage)" "$([[ $? -eq 2 ]] && echo 1)"
HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" core "$UNPACKED_CORE" $HEADLESS --reset-app "../evil" >"$WORK/reset-bad.log" 2>&1
check "--reset-app with a non-slug app slug exits 2 (never a path)" "$([[ $? -eq 2 ]] && echo 1)"

# ---------------------------------------------------------------------------------------------------
if [[ "$do_launch" == 1 ]]; then
  section "I. Installed-Core app modes (--uninstall-app, one copy per app)"
  # --uninstall-app FIRST (it asserts a clean exit code, so run it in the calm slot right after F, before the
  # heavy xvfb launch below): uninstall ONE downloaded app - remove its as-downloaded `template/` +
  # launchers/icons ONLY, and ALWAYS KEEP the user's copies + their data + private store, never the shared
  # Core. Fabricate a SEPARATE app (probe-app) so this
  # never disturbs the real app section H removes, and so we can also prove the scoping (the real app + core survive).
  FAKE_APP_SLUG="probe-app"
  FAKE_APPMAJOR="$DATA_ROOT/$FAMILY/apps/$FAKE_APP_SLUG/$MAJOR"
  mkdir -p "$FAKE_APPMAJOR/template" "$FAKE_APPMAJOR/user-apps/main" "$FAKE_APPMAJOR/.tweakable"
  echo '{"slug":"probe-app","targetKit":{"slug":"'"$FAMILY"'","majorVersion":"1"},"version":"1.0.0"}' > "$FAKE_APPMAJOR/template/tweakable.json"
  echo '{"slug":"probe-app","targetKit":{"slug":"'"$FAMILY"'","majorVersion":"1"},"version":"1.0.0"}' > "$FAKE_APPMAJOR/user-apps/main/tweakable.json"
  echo 'USER EDIT' > "$FAKE_APPMAJOR/user-apps/main/MY-EDIT.txt"   # proves the copy's edits are KEPT
  echo license > "$FAKE_APPMAJOR/.tweakable/LICENSE"
  FAKE_STORE="$CORE_STORE/apps/$FAKE_APP_SLUG"
  mkdir -p "$FAKE_STORE/history.git"; echo marker > "$FAKE_STORE/history.git/MARKER"
  mkdir -p "$XDG/applications" "$XDG/icons/hicolor/512x512/apps"
  FAKE_DESKTOP="$XDG/applications/probe-launcher.desktop"
  printf '[Desktop Entry]\nType=Application\nExec="%s" --app=%s\nIcon=probe-icon\n' "$UNPACKED_CORE" "$FAKE_APP_SLUG" > "$FAKE_DESKTOP"
  FAKE_ICON="$XDG/icons/hicolor/512x512/apps/probe-icon.png"; : > "$FAKE_ICON"
  HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" core "$UNPACKED_CORE" $HEADLESS --uninstall-app="$FAKE_APP_SLUG" >"$WORK/uninstall-app.log" 2>&1
  rc=$?
  check "--uninstall-app exits 0" "$([[ $rc -eq 0 ]] && echo 1)"
  [[ $rc -ne 0 ]] && { echo "  (uninstall-app rc=$rc; log:)"; sed 's/^/    /' "$WORK/uninstall-app.log"; }
  check "--uninstall-app removed the as-downloaded template" "$([[ ! -e "$FAKE_APPMAJOR/template" ]] && echo 1)"
  check "--uninstall-app KEPT the user's copies + edits" "$([[ -f "$FAKE_APPMAJOR/user-apps/main/MY-EDIT.txt" ]] && echo 1)"
  check "--uninstall-app KEPT the per-app private store" "$([[ -e "$FAKE_STORE/history.git/MARKER" ]] && echo 1)"
  check "--uninstall-app removed the app's launcher (.desktop)" "$([[ ! -e "$FAKE_DESKTOP" ]] && echo 1)"
  check "--uninstall-app removed the app's icon" "$([[ ! -e "$FAKE_ICON" ]] && echo 1)"
  check "--uninstall-app left the REAL app installed (scoped)" "$([[ -e "$APP_MAJOR" ]] && echo 1)"
  check "--uninstall-app left the REAL app's launcher intact (scoped)" "$([[ -f "$DESKTOP" ]] && echo 1)"
  check "--uninstall-app left the shared Core intact" "$([[ -e "$CORE_INSTALLED" ]] && echo 1)"
  HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" core "$UNPACKED_CORE" $HEADLESS --uninstall-app >"$WORK/uninstall-app-usage.log" 2>&1
  check "--uninstall-app with no app slug exits 2 (usage)" "$([[ $? -eq 2 ]] && echo 1)"

  # ONE copy per app, no picker: with a stray second copy folder present, an
  # identity-bound launch opens `main` straight away. Launched under a timeout (we only read the launch log,
  # written before the heavy app boot), then reaped.
  cp -r "$TEMPLATE_DIR" "$APP_MAJOR/user-apps/probe-copy"
  ONECOPY_LOG="$WORK/one-copy.log"
  HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" \
    core TWEAKABLE_ACCEPT_LICENSE=1 timeout -k 5 30 xvfb-run -a "$CORE_INSTALLED" --no-sandbox \
    --app="$APP_SLUG" >"$ONECOPY_LOG" 2>&1 || true
  pkill -f "$CORE_INSTALLED" 2>/dev/null || true
  check "an identity-bound launch opens the app's main copy (no picker, a stray copy folder ignored)" \
    "$(grep -q "\[core\] launch: app source (installed) = $APP_MAJOR/user-apps/main$" "$ONECOPY_LOG" && echo 1)"
  rm -rf "$APP_MAJOR/user-apps/probe-copy"  # back to the single initial copy for section H
fi

# ---------------------------------------------------------------------------------------------------
section "G. Packaged asar completeness (files not packed 404 / fail to resolve only when packaged)"
# A packaged core reads from inside resources/app.asar, so anything electron-builder didn't pack breaks
# ONLY in packaged builds (dev reads from disk). Guard two known cases: the assistant window's base
# stylesheet (shell asset) and zod (an AI SDK peer dep the collector skips unless it's a direct dep).
ASAR="$CORE_ROOT/release/linux-unpacked/resources/app.asar"
if command -v npx >/dev/null 2>&1 && npx --no-install asar list "$ASAR" >"$WORK/asar.list" 2>/dev/null; then
  check "asar packs the assistant base stylesheet (shell/assistant.css)" \
    "$(grep -q '/shell/assistant.css$' "$WORK/asar.list" && echo 1)"
  check "asar packs the AI SDK peer dep zod (node_modules/zod)" \
    "$(grep -q '/node_modules/zod/package.json$' "$WORK/asar.list" && echo 1)"
else
  echo "  SKIP  asar tooling unavailable - cannot introspect $ASAR"
fi
# The agent terminal: node-pty ships beside the asar (never packed into it), and the hook program the
# bundled plain node runs is unpacked (it cannot read inside the asar). Missing either = the terminal is
# hidden, or its turn hooks die, only in a packaged core.
check "node-pty ships beside the asar (resources/node-pty, its pty.node)" \
  "$([ -f "$CORE_ROOT/release/linux-unpacked/resources/node-pty/lib/index.js" ] &&
    [ -f "$CORE_ROOT/release/linux-unpacked/resources/node-pty/build/Release/pty.node" ] && echo 1)"
check "the terminal hook program is unpacked (app.asar.unpacked/dist/claude-hook.js)" \
  "$([ -f "$CORE_ROOT/release/linux-unpacked/resources/app.asar.unpacked/dist/claude-hook.js" ] && echo 1)"
check "the app copy's programs are unpacked (repro-cli.js, repro-tree-reader.js, tree-copy.js, error-text.js)" \
  "$(d="$CORE_ROOT/release/linux-unpacked/resources/app.asar.unpacked/dist"
    [ -f "$d/repro-cli.js" ] && [ -f "$d/repro-tree-reader.js" ] && [ -f "$d/tree-copy.js" ] &&
    [ -f "$d/error-text.js" ] && echo 1)"
check "the data request programs are unpacked (data-cli.js, data-change-runner.js)" \
  "$(d="$CORE_ROOT/release/linux-unpacked/resources/app.asar.unpacked/dist"
    [ -f "$d/data-cli.js" ] && [ -f "$d/data-change-runner.js" ] && echo 1)"
# The data request's runner, RUN as the core runs it: the packaged copy, on the bundled node (through its
# loader). The unit tests run it on the test's own node, so only this proves the pair that ships.
NODE_BIN="$CORE_ROOT/release/linux-unpacked/resources/native/node/linux-$(uname -m)/bin"
RUNNER="$CORE_ROOT/release/linux-unpacked/resources/app.asar.unpacked/dist/data-change-runner.js"
bundled_node() {
  OPENSSL_CONF="$NODE_BIN/openssl.cnf" "$NODE_BIN"/ld-musl-*.so.1 --library-path "$NODE_BIN" "$NODE_BIN/node" "$@"
}
RUN_DIR="$WORK/runner"; mkdir -p "$RUN_DIR"
bundled_node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT)");
  db.prepare("INSERT INTO notes (title) VALUES (?), (?)").run("one", "two");
  db.close();
' "$RUN_DIR/data.db" >"$RUN_DIR/make.log" 2>&1
cp "$RUN_DIR/data.db" "$RUN_DIR/before.db"
printf '{"dbPath":"%s","beforePath":"%s","statements":["UPDATE notes SET title = '"'"'uno'"'"' WHERE id = 1","DELETE FROM notes WHERE id = 2"]}' \
  "$RUN_DIR/data.db" "$RUN_DIR/before.db" | bundled_node "$RUNNER" >"$RUN_DIR/change.json" 2>"$RUN_DIR/change.err"
check "the packaged runner changes a database on the bundled node (1 row changed, 1 deleted)" \
  "$(node -e '
    const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const t = o.ok && o.tables.length === 1 ? o.tables[0] : null;
    process.exit(t && t.table === "notes" && t.changed === 1 && t.deleted === 1 && t.added === 0 ? 0 : 1);
  ' "$RUN_DIR/change.json" 2>/dev/null && echo 1)"
printf '{"kind":"read","dbPath":"%s","sql":"SELECT title FROM notes","maxRows":200,"maxBytes":262144,"maxText":2000,"countUpTo":10000}' \
  "$RUN_DIR/before.db" | bundled_node "$RUNNER" >"$RUN_DIR/read.json" 2>"$RUN_DIR/read.err"
check "the packaged runner reads a database on the bundled node (the 2 rows of the copy)" \
  "$(node -e '
    const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.exit(o.ok && o.total === 2 && o.rows.length === 2 && o.rows[0][0] === "one" ? 0 : 1);
  ' "$RUN_DIR/read.json" 2>/dev/null && echo 1)"
if [[ $fail -gt 0 ]]; then head -c 600 "$RUN_DIR"/*.json "$RUN_DIR"/*.err "$RUN_DIR"/make.log 2>/dev/null | sed 's/^/    /'; fi

# ---------------------------------------------------------------------------------------------------
section "H. Uninstall via the PLACED uninstaller (no download needed): core + launchers + starter template gone, clones ALWAYS KEPT"
# The Kit removes itself WITHOUT the retained download, via the copy install.sh placed in the
# Kit. Run the PLACED uninstall.sh (NOT the download's): it must remove the core (cores/<major>) + both
# launchers + the starter's regenerable template/, DELETE ITSELF, and ALWAYS KEEP every clone + all its data
# (the uninstaller never deletes a user's app or a copy, only the Kit-provided template a reinstall
# recreates). Run it BARE (no --uninstall): the placed copy can only uninstall, so a bare run MEANS
# uninstall. Stdin from /dev/null so it is non-interactive -
# the "Uninstall the Kit?" confirm is TTY-gated and skipped, proceeding without touching any app.
# Seed the core-owned per-app store so we can assert it is KEPT.
mkdir -p "$APP_STORE/history.git"; echo marker > "$APP_STORE/history.git/MARKER"
HOME="$HOME_DIR" XDG_DATA_HOME="$XDG" bash "$UNINSTALL_SCRIPT" </dev/null >"$WORK/uninstall.log" 2>&1
rc=$?
check "placed uninstaller exits 0 (removed the Kit with NO download involved)" "$([[ $rc -eq 0 ]] && echo 1)"
check "app .desktop launcher removed" "$([[ ! -f "$DESKTOP" ]] && echo 1)"
check "no stray \"Uninstall <Kit>\" .desktop entry left behind" "$([[ ! -f "$UNINSTALL_DESKTOP" ]] && echo 1)"
check "the placed uninstall.sh REMOVED ITSELF" "$([[ ! -e "$UNINSTALL_SCRIPT" ]] && echo 1)"
check "core REMOVED (cores/<major> gone - full Windows parity)" "$([[ ! -e "$CORE_INSTALLED" ]] && echo 1)"
[[ -f "$EXTRACT/.tweakable/LICENSE" ]] && check "core-owned license removed with the core" "$([[ ! -e "$LICENSE_INSTALLED" && ! -e "$LICENSE_INSTALLED.fr" ]] && echo 1)"
check "app source (clone) KEPT (uninstaller never deletes apps)" "$([[ -f "$MARKER" ]] && echo 1)"
check "starter template REMOVED (Kit-provided, regenerated on reinstall)" "$([[ ! -e "$TEMPLATE_DIR" ]] && echo 1)"
check "app segment KEPT (clones survive; only template/ removed)" "$([[ -e "$APP_MAJOR" && -d "$APP_MAJOR/user-apps" ]] && echo 1)"
check "app data store KEPT" "$([[ -e "$APP_STORE" ]] && echo 1)"
check "uninstall message points at the kept apps path" "$(grep -q 'Your apps are here:' "$WORK/uninstall.log" && echo 1)"

# ---------------------------------------------------------------------------------------------------
e2e_result "Linux Kit end-to-end"
