# `open-with-launcher` - the per-app launcher behind Windows "Open with"

Windows only. A tiny native program ([`open-with-launcher.c`](open-with-launcher.c)) that lets every
installed app appear as its own entry in Windows' "Open with" list.

## Why a launcher

Windows' "Open with" list (and "Always use this app") names an app by a ProgID whose
`shell\open\command` runs an executable, and it **merges every ProgID whose command runs the same
executable path into one entry**: several apps pointing at the shared core exe show as ONE entry,
while the same exe reached through another path shows as its own. Every app of a Kit runs on the one
shared core exe, so each app gets its own COPY of this launcher, at its own path
([`../../src/open-with-register.ts`](../../src/open-with-register.ts) copies it,
[`../../src/open-with-win.ts`](../../src/open-with-win.ts) builds the registration).

The rest of the registration works like this:

- `shell\open\FriendlyAppName` is the name the chooser shows, `DefaultIcon` the icon.
- A ProgID listed under `HKCU\Software\Classes\*\OpenWithProgids` is offered for ANY file (also an
  extension nobody registered) - the catch-all.
- "Always" is stored per ProgID (Windows 11: `FileExts\<ext>\UserChoiceLatest\ProgId`), and a later
  double-click runs the command with the file; a second double-click while the app runs reaches the
  running copy through the core's single-instance lock.

## Contract

The ProgID's command is:

```
"<launcher copy>" "<core exe>" --app=<appSlug> "%1"
```

The launcher starts its first argument (as an exact path - no search) with the rest of its command line
passed through UNCHANGED (Explorer's quoting survives), hands the started core its foreground right
(`AllowSetForegroundWindow` - Explorer gave it to the launcher, not to the core), and exits without
waiting. It knows nothing about apps or files: the core does all of that
([`../../src/open-files.ts`](../../src/open-files.ts)). If the program is missing (for example a Kit
removed without its registrations) it shows a message box (English or French, by the UI language)
instead of failing silently. Exit codes: 0 started, 2 nothing to start, 3 program not found, 4 the
launch failed.

It is a GUI-subsystem program (no console window flashes) with a static CRT, so a copy runs anywhere
without a runtime.

## Build (MSVC, on Windows)

The same toolchain as the sandbox helper's Windows binaries: Visual Studio 2022 Build Tools, static
CRT, `/Brepro` (deterministic: a rebuild with the same toolchain is byte-identical). From this folder,
in a `vcvarsall.bat x64` prompt:

```bat
cl /nologo /W4 /WX /O1 /MT /Brepro /DUNICODE /D_UNICODE /Fe:prebuilt\win-x64\open-with-launcher.exe ^
   open-with-launcher.c /link /SUBSYSTEM:WINDOWS user32.lib shell32.lib /Brepro
```

and in a `vcvarsall.bat x64_arm64` prompt (cross-compile), the same with
`/Fe:prebuilt\win-arm64\open-with-launcher.exe`. Delete the `.obj` left beside the source. Then record
the hashes (lowercased, `<hash>  win-x64/open-with-launcher.exe`) in `prebuilt/SHA256SUMS`:

```bat
certutil -hashfile prebuilt\win-x64\open-with-launcher.exe SHA256
certutil -hashfile prebuilt\win-arm64\open-with-launcher.exe SHA256
```

[`../../tools/kit-packaging/reconstruct-native-windows.ps1`](../../tools/kit-packaging/reconstruct-native-windows.ps1)
`-Part open-with-launcher -Arch x64|arm64` runs the same compile.

Like every Windows binary of the Kit, the launcher needs **Authenticode signing** before distribution.
A copy the core makes locally can stay unsigned: a file the core writes itself carries no
Mark-of-the-Web, so SmartScreen does not prompt.

## Verify

The build is warning-free under `/W4 /WX`. To check that arguments pass through exactly, let the
bundled node write what it received to a file (the launcher returns at once, so give node a moment):

```powershell
$node = (Resolve-Path ..\node\win-x64\bin\node.exe).Path; $out = "$env:TEMP\owl-argv.json"
Start-Process -Wait .\prebuilt\win-x64\open-with-launcher.exe -ArgumentList "`"$node`" -e `"require('fs').writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(1)))`" `"$out`" --app=x `"C:\a dir\b (1).mp3`""
Start-Sleep 1; Get-Content $out   # [..., "--app=x", "C:\\a dir\\b (1).mp3"]
```

With no argument it exits 2 without starting anything.
