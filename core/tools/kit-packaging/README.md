# Kit packaging

Builds + signs the **downloadable Kit** (the Core + its bundled starter app) and the **App-alone payload**
(an app for an already-installed Core), for Linux, macOS and Windows. Every tool reads the Kit identity
(`slug` + `name`) from the Kit root's `tweakable.json` beside `core/` (`kit-identity.mjs`): no slug is baked
into a tool. These are build-time tools; none of them ships in the Core.

## The Linux Kit

```
npm run kit:linux        # build the core JS -> electron-builder (linux dir, x64) -> assemble the .tar.gz
npm run kit:linux:sign   # sign the .tar.gz (dev key, or TWKB_SIGNING_KEY) + verify the round trip
npm run kit:linux:e2e    # end-to-end checks over the built + signed bundle (add -- --build / -- --launch)
```

`kit:linux:arm64` / `kit:linux:arm64:sign` do the same for arm64.

1. **Assemble** (`build-linux-kit.mjs`) - takes the electron-builder `dir` tree + the starter app SOURCE
   and writes `release/kit/<slug>-<version>-linux-<arch>.tar.gz` with this layout: root
   `install.sh` / `README.txt`, `.tweakable/{kit.json, LICENSE, install/icons/}`, `core/` (`native/` trimmed
   to `linux-x86_64` or `linux-arm64`), `starter-app/` (source only - no database, no local dev state such as
   `app-prefs.json`: `app-source.mjs` holds the one skip list every Kit builder and `build-app.mjs` share).
   It prints the archive `sha256` + size. The root files come from `templates/` (substituted per build).

2. **Sign** (`sign-kit.mjs --os linux`) - a SEPARATE step that needs no build tools. It drives the generic
   `../core-packaging/{generate-manifest,sign-artifacts,verify-artifacts}.mjs` over the bundle as a
   **kit-artifact** (the whole `.tar.gz` is the signed unit): records `sha256` + `size`, signs with the dev key
   (`--dev`) or `TWKB_SIGNING_KEY`, writes the detached `<bundle>.tweakable-sig.json` + `<bundle>.minisig`, and
   round-trips the signature through the shipped verifier + embedded key ring. The build itself never holds a
   key. With a `prod-*` key it refuses a core built with the dev license-store secret (`assertKitSignable` in
   `licensing-marker.mjs`; the Kit builders and the Windows Authenticode step apply the same gate).

## The macOS Kit

```
npm run kit:mac          # build-mac-kit.mjs: the self-contained .app + its .tar.gz (arm64; kit:mac:x64, kit:mac:universal)
npm run kit:mac:dmg      # make-mac-dmg.mjs: wrap that .app into the drag-to-Applications .dmg
npm run kit:mac:dmg:sign # sign-kit.mjs --os mac --dmg: ring-sign the .dmg (the download; kit:mac:universal:dmg:sign)
npm run kit:mac:sign     # sign-kit.mjs --os mac: ring-sign the .tar.gz (the local install-and-verify loop)
```

On macOS the starter app and the `.tweakable/` envelope travel INSIDE the `.app`
(`Contents/Resources/`), because dragging a `.app` out of a `.dmg` carries nothing beside it. These steps run
on a Mac. The `.dmg` is named `<slug>-<version>-macos-<arch>.dmg` (the website's OS token) and has a copy of the
bundle's `kit.json` beside it (`<dmg>.kit.json`), which the website reads instead of opening the image.

**Apple code signing** (`mac-codesign.mjs`) is separate from the ring signature and comes before it.
`build-mac-kit.mjs` signs every Mach-O inside the `.app`, inside-out (the loose programs under `Resources/` too,
then each nested bundle, the `.app` last); electron-builder signs nothing (`mac.identity: null`), since the
bundle is edited after it. A program that already carries another publisher's Developer ID signature with the
hardened runtime (the official node) keeps it. The setup comes from the environment:

- nothing set: ad-hoc signatures, no hardened runtime - a local build;
- `TWEAKABLE_MAC_SIGN_IDENTITY`: a code-signing identity of the keychain (its name or SHA-1 hash). The hardened
  runtime + per-role entitlements (`MAC_ENTITLEMENTS`: `allow-jit` for the core and its helpers, Electron's pair
  for the plugin helper, none elsewhere). A "Developer ID Application" identity adds a secure timestamp and signs
  a release build only (the production kit signing key); any other identity is a test setup (no timestamp,
  library validation off in the core, since it has no Team ID);
- `TWEAKABLE_MAC_NOTARY_PROFILE`: the profile saved by `xcrun notarytool store-credentials` - `make-mac-dmg.mjs`
  then signs the `.dmg`, has Apple notarize it and staples the ticket. Ring-sign the `.dmg` after that
  (`kit:mac:dmg:sign`): stapling changes its bytes.

## The Windows Kit

```
npm run kit:win          # x64; kit:win:arm64 for arm64
```

This chains `build-windows-kit.mjs` (stages the starter app, generates the electron-builder config + the NSIS
include + the installer's license pages under `build/`), electron-builder (the NSIS `.exe`), then
`finalize-windows-kit.mjs`: it checks the installer payload is decodable by the installer (`nsis-payload.mjs`),
appends the `.tweakable/kit.json` envelope trailer (`kit-envelope.mjs`) and Authenticode-signs the final bytes.
The output is `release/<slug>-<version>-win-<arch>.exe`. `npm run kit:win:sign` (`kit:win:arm64:sign`) then
writes its Ed25519 ring sidecar + `.minisig` (`sign-kit.mjs --os win`, the dev key or `TWKB_SIGNING_KEY`), over
these final bytes.

**Authenticode** (`authenticode.mjs`) is off until a signing setup is configured in the environment, and then
signs a release build only (the production kit signing key). electron-builder's sign hook (`win-sign-hook.mjs`)
signs every program and library inside the installer (a file that is already validly signed, like the official
`node.exe`, keeps its signature); `finalize-windows-kit.mjs` signs the installer after the trailer. The setups:

- **Azure Artifact Signing**: `TWEAKABLE_WIN_AZURE_ENDPOINT` (the account's region endpoint),
  `TWEAKABLE_WIN_AZURE_ACCOUNT`, `TWEAKABLE_WIN_AZURE_PROFILE` (the certificate profile) and
  `TWEAKABLE_WIN_AZURE_DLIB` (the x64 `Azure.CodeSigning.Dlib.dll`). Install Microsoft's client tools
  (`winget install -e --id Microsoft.Azure.ArtifactSigningClientTools`) and the Azure CLI, then `az login`
  before the build: the signing uses that session only. Timestamps come from Microsoft's server.
- **A certificate file** (`TWEAKABLE_WIN_CERT_FILE`, `TWEAKABLE_WIN_CERT_PASSWORD`) or **a certificate in the
  Windows store** (`TWEAKABLE_WIN_CERT_SUBJECT`), each with `TWEAKABLE_WIN_TIMESTAMP_URL` (an RFC 3161 server).

`TWEAKABLE_WIN_SIGNTOOL` picks `signtool.exe` (default: the newest x64 one in the Windows SDK). The prebuilt
binaries under `native/` stay unsigned in the repo (they are reproducible and pinned by `SHA256SUMS`): only the
copies packed into a release installer are signed.

## The App-alone payload

```
npm run app:linux -- --app <appSrcDir>   # build-app.mjs --os linux (also app:win, app:linux:arm64, app:win:arm64)
npm run app:sign                         # sign-app.mjs: sign + verify the newest payload in release/app
npm run app:linux:e2e                    # end-to-end checks of the Core receiving it (app:win:e2e on Windows)
```

`build-app.mjs` reads the app's identity and target Kit from the app's own `tweakable.json` and writes
`release/app/<slug>-<version>-<os>-<arch>.<ext>`, where `<ext>` is the Kit's branded extension
(`brandedKitExtension`, e.g. `tweakable-desktop`). It carries no Core: the installed Core of the target Kit
receives it (`tweakable --install-app <file>`, a double-click, or "Import an app...").

## The public source zip

`npm run kit:source` (`source-snapshot.mjs`) writes `release/kit/<slug>-<version>-source.zip`: the Kit root
files, `core/` and the starter app, as git sees the working tree, minus the prebuilt binaries under
`core/native/`.

## On-device verify

The signature covers the whole download, so it is checked **before extraction** - by the round trip above,
or on the device by an already-installed, trusted core:

```
tweakable --verify-artifact <bundle.tar.gz> [--sig <sidecar.json>]   # exit 0 ok / 1 refused / 2 usage
```

`install.sh` does the placement after extraction; it is not the verify point. The first install relies on
HTTPS + the signature (no trusted core is installed yet, and Linux has no OS code signing); every later core
or app download is verified on the device, fail-closed.

## End-to-end checks of the Linux Kit

`e2e-linux-kit.sh` (`npm run kit:linux:e2e`) runs the whole flow in one self-checking script over the REAL
bundle + the REAL packaged core, into a throwaway `$HOME` / `$XDG_DATA_HOME` (never the real profile): verify
OK -> tamper => fail-closed -> `install.sh` placement -> idempotency (a re-install never clobbers the user's
copy of the app) -> `--reset-app` -> packaged asar completeness -> uninstall through the placed uninstaller
(the core, launchers and starter template go; the user's apps are always kept). `-- --build` (re)builds +
signs first; `-- --launch` also checks `--uninstall-app` and boots the installed core under xvfb to check it
resolves + builds the app. It exits non-zero on any failed check. The verify steps pass
`--ozone-platform=headless --disable-gpu` because Electron needs a display backend to start; a real machine
with a display needs neither flag.
