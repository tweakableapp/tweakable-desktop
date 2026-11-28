# SPDX-License-Identifier: LicenseRef-Tweakable
# Copyright (c) Tweakable - https://tweakable.app/license

# e2e-lib.sh - sourced by the e2e-linux-*.sh scripts: the PASS / FAIL tally, section headings, the headless
# harness, and reading an envelope's JSON.
#
#   source "$(dirname "${BASH_SOURCE[0]}")/e2e-lib.sh"

pass=0
fail=0

# check "<description>" <1 = pass>: the caller evaluates the condition (`$([[ ... ]] && echo 1 || echo 0)`).
check() {
  local desc="$1" ok="$2"
  if [[ "$ok" == 1 ]]; then
    echo "  PASS  $desc"
    pass=$((pass + 1))
  else
    echo "  FAIL  $desc"
    fail=$((fail + 1))
  fi
}

section() {
  echo
  echo "== $1 =="
}

# e2e_result "<what was tested>": print the tally and exit (non-zero when any check failed).
e2e_result() {
  section "Result"
  echo "  $pass passed, $fail failed"
  if [[ "$fail" -eq 0 ]]; then
    echo "  $1: GREEN"
    exit 0
  fi
  echo "  $1: RED"
  exit 1
}

# e2e_headless "$@" (the script's own arguments): for a script that boots a real Electron core to
# app.whenReady. Without a display (a headless machine) it re-runs the script under `xvfb-run`; as root it
# drops Chromium's sandbox check; it clears ELECTRON_RUN_AS_NODE (set in some harnesses, it would make the
# Electron binary run as plain Node). Test-harness affordances only - nothing the product relies on.
e2e_headless() {
  if [[ -z "${DISPLAY:-}" && -z "${E2E_XVFB:-}" ]] && command -v xvfb-run >/dev/null 2>&1; then
    export E2E_XVFB=1
    exec xvfb-run -a bash "${BASH_SOURCE[${#BASH_SOURCE[@]}-1]}" "$@" # not [-1]: macOS bash 3.2
  fi
  if [[ "$(id -u)" == 0 ]]; then export ELECTRON_DISABLE_SANDBOX=1; fi
  unset ELECTRON_RUN_AS_NODE
}

# e2e_envelope_json <archive> <kit.json | app.json>: print the archive's `.tweakable/<name>` (with or without a
# leading `./` - some tar front-ends add one).
e2e_envelope_json() {
  tar -xzOf "$1" ".tweakable/$2" 2>/dev/null || tar -xzOf "$1" "./.tweakable/$2"
}

# json_field <file> <key>: print one top-level field of a JSON file.
json_field() {
  node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))[process.argv[2]])" "$1" "$2"
}
