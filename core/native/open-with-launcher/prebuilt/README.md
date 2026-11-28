# Prebuilt `open-with-launcher` binaries

Windows only (the launcher exists because of how Windows' "Open with" merges entries - see
[`../BUILD.md`](../BUILD.md)). One folder per architecture, picked at runtime from `process.arch`:

```
prebuilt/
  win-x64/open-with-launcher.exe      # win32, process.arch === 'x64'
  win-arm64/open-with-launcher.exe    # win32, process.arch === 'arm64'
  SHA256SUMS
```

Both are built from [`../open-with-launcher.c`](../open-with-launcher.c) with MSVC (cl 19.44.35207, VS
2022 Build Tools 17.14, static CRT, `/Brepro` deterministic, so a rebuild with the same toolchain is
byte-identical). `win-arm64` is cross-compiled (`x64_arm64`) and is a native ARM64 PE. Both stay
unsigned here (pinned by `SHA256SUMS`); a release Kit installer Authenticode-signs the copies it packs
(`tools/kit-packaging/win-sign-hook.mjs`).
