# Core packaging + signing

The generic tools that sign a built download (a Kit bundle, an App-alone payload) with the Ed25519 key
ring, and prove it verifies with the exact fail-closed check the shipped core runs on the device. The Kit
and App signers in `../kit-packaging/` (`sign-kit.mjs`, `sign-app.mjs`) drive these three steps for you;
they can also be run by hand.

## The steps

The steps are split so **the build never holds a signing key**: a hijacked build can emit a bad binary + its
sha256, but it cannot sign it.

1. **Package** (`npm run kit:linux` / `kit:mac` / `kit:win`, `npm run app:linux` / `app:win`, one OS + arch
   per run) - builds the download (see `../kit-packaging/`). **No ring signing happens here.**

2. **Manifest** (`generate-manifest.mjs`, keyless - runs on the build machine) - records
   `{kind, slug, version, os, arch, file, sha256, size}` for each artifact into a manifest JSON (default
   `release/core-artifacts.manifest.json`, or `--out`). Every field but `file` is what the ring signature
   covers. `--kind` is `kit-artifact` (the default) or `app-installer` (which also needs `--kit-slug`, the
   Kit the App targets).

   ```
   node tools/core-packaging/generate-manifest.mjs \
     --slug tweakable-desktop --version 2.0.0 \
     release/kit/tweakable-desktop-2.0.0-linux-x64.tar.gz:linux:x64 \
     release/kit/tweakable-desktop-2.0.0-linux-arm64.tar.gz:linux:arm64
   ```

3. **Sign** (`sign-artifacts.mjs`, the key in memory only - run it away from the build) - signs each
   canonical manifest and writes a detached sidecar `<artifact>.tweakable-sig.json` = `{ manifest, signature }`,
   plus `<artifact>.minisig` (stock minisign format, the same key: anyone can check a download with the
   `minisign` tool and the published public key). The key comes from `TWKB_SIGNING_KEY` (base64 PKCS8 DER),
   lives only in process memory, and is never written or printed; it must be in the core's embedded ring or
   signing is refused. `--dev` uses the dev kit-signing key instead (`.dev-keys/kit-signing.json`, gitignored;
   `TWEAKABLE_DEV_KIT_SIGNING_KEY` points at another file).

   ```
   TWKB_SIGNING_KEY='<key>' node tools/core-packaging/sign-artifacts.mjs [--manifest <path>]
   # dev: node tools/core-packaging/sign-artifacts.mjs --dev
   ```

4. **Verify** (`verify-artifacts.mjs`, the round trip) - runs the SAME fail-closed verifier the shipped core
   uses (`src/artifact-verifier.ts`, from `dist/`) over every artifact + sidecar against the **embedded
   ring**. It exits non-zero on any failure, so it can gate a release in CI.

   ```
   node tools/core-packaging/verify-artifacts.mjs [--manifest <path>]
   ```

Steps 3 + 4 import from `dist/`, so run `npm run build` first. `minisign.mjs` is the minisign encoder
`sign-artifacts.mjs` uses.

## On the device

The website serves each download with its `.tweakable-sig.json` and `.minisig`. An installed, trusted core
checks a download before using it (`tweakable --verify-artifact <file> [--sig <sidecar.json>]`, and the same
verifier when it receives an App), refusing anything that does not verify.

## Not done here

- Apple's Developer ID codesign + notarization (macOS: `../kit-packaging/mac-codesign.mjs`,
  `make-mac-dmg.mjs`) and Windows Authenticode (`../kit-packaging/authenticode.mjs`, driven by
  `win-sign-hook.mjs` + `finalize-windows-kit.mjs`) - separate from the ring signature above, and done
  before it (see [`../kit-packaging/README.md`](../kit-packaging/README.md)).
