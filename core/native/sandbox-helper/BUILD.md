# `sandbox-helper` - build & verify

This folder holds the source of the agent's **cage** on Linux and Windows: small native programs that
confine a command (and every process it starts) to the folders the core hands them, then run it. The
core uses them for the assistant's `run` tool, the terminal agents and the throwaway app copy
([`../../src/sandbox.ts`](../../src/sandbox.ts) is the caller; the policy - which folders, which
network - comes from [`../../src/containment.ts`](../../src/containment.ts) `computeScope`). They are
standalone binaries on purpose: no coupling to Electron's Node ABI, and "restrict, then launch" is
exactly the shape the cage needs.

- **Linux (Landlock):** [`sandbox-helper.c`](sandbox-helper.c) -> `prebuilt/linux-x86_64/sandbox-helper`
  and `prebuilt/linux-arm64/sandbox-helper`.
- **Windows (AppContainer):** [`sandbox-helper-win.c`](sandbox-helper-win.c) +
  [`detours-launch.cpp`](detours-launch.cpp) -> `prebuilt/win-x64/sandbox-helper.exe` and
  `prebuilt/win-arm64/sandbox-helper.exe`.
- **Windows (the DLL the helper injects):**
  [`../cage-pipe-shim/cage-pipe-shim.cpp`](../cage-pipe-shim/cage-pipe-shim.cpp) ->
  `prebuilt/win-<arch>/cage-pipe-shim.dll`.

macOS needs no helper of its own: `src/sandbox.ts` generates a Seatbelt profile (SBPL) from the scope
and runs the command under the OS-provided `/usr/bin/sandbox-exec`.

> **The user never needs a compiler.** The Kit ships the prebuilt binaries and the core runs the one
> matching the machine. This document is for rebuilding them, for verifying them (supply-chain trust),
> and for porting to an architecture that is not prebuilt.

## How the core finds the binaries

`src/sandbox.ts` looks them up under the core install dir, by `process.platform` + `process.arch`:
`native/sandbox-helper/prebuilt/<os-arch>/` (`linuxHelperPath`, `winHelperPath`, `winShimPath`; the
layout is in [`prebuilt/README.md`](prebuilt/README.md)). A packaged core keeps `native/` outside the
asar (`electron-builder.yml` `extraResources`), so the install dir is the app's `resources` folder. The
Kit builds keep only the target arch's folder (`tools/kit-packaging/build-linux-kit.mjs`,
`build-mac-kit.mjs`), and the Windows Kit build refuses a Core whose `sandbox-helper.exe` or
`cage-pipe-shim.dll` is missing or built for another CPU (`tools/kit-packaging/finalize-windows-kit.mjs`).

Every shipped binary's sha256 is in [`prebuilt/SHA256SUMS`](prebuilt/SHA256SUMS) (paths relative to
`prebuilt/`).

---

# Linux: `sandbox-helper` (Landlock)

The helper restricts **itself** with **Landlock** (the Linux kernel's built-in sandbox), then `exec`s
the target command. The restriction is inherited across `execve` and by every child process, and it is
strictly **one-way** (it can only narrow), so the confined program - and any dev tool it spawns
(prettier, eslint, npm...) - can never widen back out.

## Runtime contract (what the shell calls)

```
sandbox-helper [--ro DIR]... [--rw DIR]... [--allow-unix DIR]... [--deny-tcp]
               [--allow-tcp-connect PORT]... [--allow-tcp-bind PORT]... -- PROGRAM [ARG...]
  --ro DIR     grant read (+ execute) under DIR              (repeatable)
  --rw DIR     grant read + write + execute under DIR        (repeatable)
  --allow-unix DIR
               allow connecting to unix sockets under DIR (or to the one socket
               file DIR) that were created OUTSIDE the cage (repeatable). The shell
               passes only its own sockets' folders (the egress broker's, the
               terminal agent's hook socket). Landlock ABI >= 9; a no-op below.
  --deny-tcp   also deny all TCP bind/connect (Landlock ABI >= 4 / kernel 6.7+)
  --allow-tcp-connect PORT
               with --deny-tcp, allow TCP connect to this destination port only
               (repeatable). The shell passes the egress broker's loopback port,
               so the confined tree can reach the broker (its sole web path) but
               nothing else. Landlock net rules are port-granular, so this allows
               that one port on any host; the port is a random per-session
               ephemeral and DNS is unreachable under the cage, so the residual
               surface is negligible. Needs Landlock ABI >= 4.
  --allow-tcp-bind PORT
               with --deny-tcp, allow TCP bind to this local port (repeatable).
               0 = only an ephemeral port the kernel picks; every fixed port stays
               denied. The shell passes 0 for the terminal agent (Claude Code's
               sign-in listens there for the browser's OAuth callback). ABI >= 4.
  --netns      run in a NEW, EMPTY network namespace (own user namespace, the
               caller's uid / gid mapped to themselves, loopback up): no route to
               any host, no UDP. Exit 6 if it cannot be created.
  --netns-proxy PORT:SOCKET
               with --netns: a forwarder (forked BEFORE the cage applies) listens
               on 127.0.0.1:PORT inside the namespace and relays each connection
               to the unix SOCKET (the egress broker's).
  --netns-inbound SOCKET
               with --netns: the forwarder also listens on the unix SOCKET (0600)
               and relays each connection to 127.0.0.1:<port> inside the
               namespace, <port> being the first line the client writes (the
               shell's way to the agent's OAuth callback).
  --pidns      run in a NEW PID namespace (own user namespace): the helper forks
               an init (pid 1 inside) that runs the program as its child and reaps
               orphans; when the program ends the init exits and the kernel kills
               EVERY process left in the namespace (also one that called setsid).
               The helper stays outside, forwards SIGTERM / SIGHUP / SIGUSR1 /
               SIGUSR2 to the program, and ends the way it did (its exit code, or
               its signal re-raised). SIGKILL of the helper kills the namespace.
  --private-proc
               with --pidns: also a new mount namespace with a FRESH /proc, mounted
               before the cage: only the namespace's own processes are visible.
  --           end of options; the rest is the command to run confined
```

The forwarder of `--netns-proxy` / `--netns-inbound` forks one process per connection and one per
direction (blocking copies, no deadlock), dies with the confined program (`PR_SET_PDEATHSIG`), and drops
the inherited stdio.

Probe and self-test modes (the full usage is in the source header):

- `sandbox-helper --check` prints `landlock abi N` and exits 0 when Landlock is usable, else exits 3.
  The core uses it as the authoritative availability probe.
- `sandbox-helper --probe-netns` exits 0 ("netns ok") when `--netns` works here (unprivileged user
  namespaces), else 6.
- `sandbox-helper --probe-pidns` exits 0 when `--pidns` works here, printing `pidns ok private-proc`
  when `--private-proc` works too, else `pidns ok shared-proc` (a container's masked `/proc` refuses a
  new procfs); exit 7 when `--pidns` cannot work. The core turns both flags on only on `private-proc`
  (`src/sandbox.ts` `helperPrivateProcAvailable`): a PID namespace over the host's `/proc` would not
  match the caged programs' own pids (a lookup of `/proc/<own pid>`, which Chromium does, would read
  another process).
- `sandbox-helper [--ro DIR]... [--rw DIR]... --try-write PATH` applies the cage, then tries to write
  `PATH`: it prints `ALLOWED PATH` (exit 0) or `DENIED PATH: reason` (exit 5).

Always on, no flag: on Landlock ABI >= 9 every pathname unix socket created outside the cage is denied
except under `--allow-unix` (`LANDLOCK_ACCESS_FS_RESOLVE_UNIX`), and on ABI >= 6 every abstract one
(`LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`). Neither the file rules nor the TCP rules cover these sockets
otherwise: without this, the cage could reach the user's session D-Bus, ssh-agent or X11 / Wayland.
Sockets the confined tree creates itself stay usable.

The scope comes from the containment level (`src/containment.ts` `computeScope`): at **Confined** the
core passes `--ro <install dir> --rw <App location>` (plus the agent's scratch folder), and for the
`run` tool `--deny-tcp --allow-tcp-connect <broker port>`. The helper enforces only the scope it is
handed; it decides no policy.

Exit codes: `0` never returns (it execs); `2` usage error; **`3` Landlock unavailable on this kernel**
(the core then reports the cage as unavailable and never runs the agent's commands unconfined); `4`
failed to build/apply the ruleset; `5` `--try-write` denied; `6` the network namespace could not be set
up; `7` the PID namespace or its `/proc` could not be set up; `127` failed to exec. With `--pidns` the
helper otherwise ends the way the program did.

## Prebuilt tiers

- **Tier 1 (shipped):** `x86_64` and `aarch64` - the pair Electron targets on Linux. They land in
  `prebuilt/linux-x86_64/sandbox-helper` and `prebuilt/linux-arm64/sandbox-helper` (the exact paths
  `src/sandbox.ts` looks up by `process.arch`).
- **Tier 2 (build yourself):** anything else (armv7, riscv64, ppc64le...). Landlock is a syscall, so
  the same source compiles wherever the kernel is >= 5.13.

One binary spans kernels: the helper probes `LANDLOCK_CREATE_RULESET_VERSION` at run time and drops the
access-right bits the running kernel does not know, so a single build works on every kernel from 5.13
up.

## Prerequisites

- To build the shipped binaries: [Zig](https://ziglang.org) **0.16.0** (the pinned toolchain; it
  bundles a full cross toolchain and a self-consistent musl, so both arches build from one Linux
  machine). Any Linux distro and CPU works as the build host.
- To run the helper: a Linux kernel >= 5.13 with Landlock enabled (`--deny-tcp` needs 6.7+).

## Build - static, portable (recommended: `zig cc`)

Static-linking against **musl** makes one binary per arch run on **any** distro (glibc or musl), which
is why the shipped binaries are static. The shipped `prebuilt/` binaries are built with **zig 0.16.0**
and these exact flags (`-s` strips, `--gc-sections` drops unused code -> ~39 KB / ~46 KB):

```sh
# from native/sandbox-helper/
zig cc -target x86_64-linux-musl -Os -static -s -ffunction-sections -fdata-sections \
  -Wl,--gc-sections -o prebuilt/linux-x86_64/sandbox-helper sandbox-helper.c
zig cc -target aarch64-linux-musl -Os -static -s -ffunction-sections -fdata-sections \
  -Wl,--gc-sections -o prebuilt/linux-arm64/sandbox-helper sandbox-helper.c
```

`tools/kit-packaging/reconstruct-native-linux.sh` runs the same command (with a downloaded,
sha256-pinned zig 0.16.0) for the build machine's own arch, as part of rebuilding the whole `native/`
tree.

### Alternatives

```sh
# musl-gcc (Linux, x86_64 host) - static, distro-independent
musl-gcc -O2 -static -o prebuilt/linux-x86_64/sandbox-helper sandbox-helper.c

# plain cc - dynamic; fine to VERIFY behaviour, but tied to the host's libc.
cc -O2 -Wall -Wextra -o /tmp/sandbox-helper sandbox-helper.c
```

Only the zig build reproduces the shipped hashes.

## Verify: reproducible build

The source embeds no timestamps, paths or randomness, so a static musl build is byte-stable: a rebuild
with the same zig (0.16.0) and flags is **byte-identical** to the shipped binary. Record the
`zig version` you used, rebuild, then compare with the shipped hashes:

```sh
cd prebuilt && sha256sum -c SHA256SUMS     # every line must say OK
```

After a deliberate source change, replace the two `linux-*` lines of `prebuilt/SHA256SUMS` with the new
hashes (the format is `<sha256>  linux-x86_64/sandbox-helper`, relative to `prebuilt/`; the Windows
lines stay):

```sh
cd prebuilt && sha256sum linux-*/sandbox-helper
```

## Verify: it actually cages (quick self-test)

```sh
cc -O2 -o /tmp/sh sandbox-helper.c
/tmp/sh --check                                                           # -> "landlock abi N" (exit 0)
echo inside > /tmp/inside.txt
/tmp/sh --ro /usr --ro /lib --ro /lib64 --rw /tmp -- cat /tmp/inside.txt   # -> prints "inside"
/tmp/sh --ro /usr --ro /lib --ro /lib64 --rw /tmp -- cat /etc/hostname     # -> "Permission denied"
```

The same commands work with a shipped binary (`prebuilt/linux-x86_64/sandbox-helper`) in place of
`/tmp/sh`. If the last command prints the file instead of being denied, Landlock is not enforcing on
this kernel: check that `cat /sys/kernel/security/lsm` includes `landlock`, and that it is not disabled
via `lsm=` on the kernel command line.

The unit tests exercise the real helper on a Linux machine: `test/sandbox-unix-sockets.test.ts` (the
unix-socket rules through the real `run` tool), `test/sandbox-netns-forwarder.test.ts` (`--netns` and
its forwarder) and `test/sandbox-pidns.test.ts` (a `setsid` escapee dies with the program, `SIGTERM`
reaches the program's handler, a process-group `SIGKILL` ends everything).

---

# Windows: `sandbox-helper.exe` (AppContainer) + `cage-pipe-shim.dll`

Windows has no built-in "run this command sandboxed" CLI (no `sandbox-exec` equivalent), so the Windows
cage is a compiled helper, [`sandbox-helper-win.c`](sandbox-helper-win.c). It builds an
**AppContainer** scoped by per-path ACL grants plus a kill-on-close **job object**, then launches the
target inside it. The AppContainer token is inherited by every child and is strictly one-way, so the
confined tree can never widen back out - the Windows sibling of the Landlock cage. By default the helper
makes a **Less-Privileged AppContainer (LPAC)**, deny-by-default even for system resources; the core
runs it as a regular AppContainer (`--no-lpac`, see "Design notes" below). Either way the user's data
(profile / home, other apps' folders, the registry hives) is never granted, so it stays OS-refused.

> **The user never needs a compiler here either.** The Kit ships the prebuilt `sandbox-helper.exe` and
> `cage-pipe-shim.dll`; this section is for rebuilding and verifying them.

## Runtime contract (what the shell calls)

```
sandbox-helper.exe --profile NAME [--ro DIR]... [--rw DIR]... [--deny-tcp]
                   [--allow-tcp-connect PORT]... -- PROGRAM [ARG...]
  --profile NAME   the AppContainer profile name (<=64 chars, alphanumerics + '.').
                   The shell passes a stable PER-APP name (derived from the app folder),
                   so each app gets a distinct AppContainer SID and its ACL grants never
                   leak to a sibling - the Windows analog to Landlock caging each app to
                   its own folder.
  --ro DIR         grant the container SID read (+ execute) under DIR        (repeatable)
  --rw DIR         grant the container SID read + write + execute under DIR  (repeatable)
  --deny-tcp       grant NO network capability, so the container has zero sockets
                   (the broker's named pipe is then its only channel out).
  --no-lpac        run as a REGULAR AppContainer instead of LPAC (diagnostic).
  --allow-tcp-connect PORT
                   accepted for CLI parity with the Linux helper but a NO-OP here:
                   an AppContainer cannot reach loopback TCP, so the egress broker is
                   reached via --pipe-bridge below, never a TCP port. (The shell's
                   winHelperArgv does not emit it.)
  --               end of options; the rest is the command to run confined
                   A --ro / --rw path that already carries the grant is left untouched (writing a
                   DACL makes Windows rewrite the ACEs of every file below it - ~1.5s per 19k files,
                   so only the first grant pays it).

sandbox-helper.exe --profile NAME [--ro DIR]... [--rw DIR]... --grant-only
                   apply the grants (same no-op rule) and exit; prints "grant ok: DIR" or
                   "grant ok (already granted): DIR". The shell's launch-time grant of the
                   Extended shared folders.

sandbox-helper.exe --profile NAME --revoke DIR [--revoke DIR]...
                   remove this profile's explicit ACEs from each DIR (Windows drops the inherited
                   copies from the tree); prints "revoke ok: DIR" or "revoke ok (nothing to
                   remove): DIR", exit 4 if any failed. The grant outlives the run, so the shell
                   revokes a folder once it leaves the scope, else the cage could still read it.

sandbox-helper.exe --profile NAME --pipe-bridge PIPENAME --forward PORT
                   the production egress channel (runs OUTSIDE any cage, as a shell
                   child): create \\.\pipe\PIPENAME with a DACL of exactly {launching
                   user, this profile's container SID} and relay every client connection
                   to 127.0.0.1:PORT (the egress broker). Prints "pipe-bridge ready ..."
                   once listening. All policy stays in the broker - this is a pump.

Run-mode extras (full contract in the source header): --cap-name / --loopback-proxy /
--loopback-inbound (the agent CLIs), and for a caged GUI program (the throwaway app copy)
--shim DLL (the cage-pipe-shim, below), --desktop NAME (a fresh private desktop), --pass-fds
(stdio fd 3+), --watch-pid PID (end with that process, exit 9); --uncaged --desktop NAME runs
WITHOUT the AppContainer (the Unconfined level), on the desktop + in the job only.
```

The shared, read-only core install dir is granted once, at install time, to the well-known
AppContainer package groups (`sandbox-helper.exe --grant-install DIR`, run by `src/sandbox.ts`
`ensureWinCoreGrant`); a run then passes it as `--ro-preauth DIR` (kept in read scope, not re-ACLed),
because re-ACLing it on every run would need `WRITE_DAC` on a folder the unprivileged app does not own.
The source header also documents `--inbound-path`, `--grant-ancestors` / `--revoke-ancestors` and the
`open-url.exe` name mode (the same exe copied under that name: the caged agent's `$BROWSER`).

Self-tests: `--check` prints `appcontainer ok` (exit 0) if an AppContainer can be created here, else
exit 3. `--try-write PATH` applies the cage then, in a caged child, tries to create/append `PATH` and
prints `ALLOWED` / `DENIED` (exit 0 / 5). `--try-pipe PIPENAME` proves a caged child can OPEN an ACL'd
pipe; `--try-bridge PIPENAME` proves the whole relay chain (caged client -> pipe -> bridge -> loopback
TCP echo and back, printing `BRIDGED`).

Exit codes: `2` usage; `3` AppContainer unavailable (the core never runs the agent's commands
unconfined); `4` failed to build/apply the cage; `5` `--try-write` DENIED; `6` failed to launch (only
when `CreateProcess` itself fails); `7` needs admin (`--grant-ancestors`); `8` the loopback forwarder
could not start; `9` `--watch-pid`: the watched process ended first (or was gone). Run mode returns the
child's own exit code, an NTSTATUS crash code included (e.g. `3221225477` = `0xC0000005`), so a crash is
never mistaken for a launch failure, and a crashed `--try-*` probe reads as denied / failed.

## Prebuilt tiers

- **Tier 1 (shipped):** `x64` and `arm64` (Windows on ARM) - the pair Electron targets on Windows. They
  land in `prebuilt/win-x64/` and `prebuilt/win-arm64/` (`sandbox-helper.exe` + `cage-pipe-shim.dll`,
  the exact paths `src/sandbox.ts` looks up by `process.arch`), plus `win-arm64/cage-pipe-shim-x64.dll`
  for the x64 programs Windows on ARM emulates ("The cage-pipe-shim" below).
- **Tier 2 (build yourself):** anything else. AppContainer / LPAC is a Win32 API, so the same source
  compiles wherever the Windows 10 1703+ SDK is available.

## Prerequisites

- Windows, with the **MSVC Build Tools** and a **Windows 10 SDK (1703 or later)**. The shipped binaries
  are built with MSVC 17.14 (the helpers: `cl` 19.44.35229; the three shims: `cl` 19.44.35228 since core
  1.2.26; last rebuilt for core 1.8.29).
- For `arm64`: also the MSVC "ARM64 build tools" (the vcvarsall `amd64_arm64` cross toolset), so an x64
  machine can cross-compile.
- The vendored **Microsoft Detours** source in [`../detours/`](../detours/VENDORED.md) (in the tree;
  compiled with the helper, no prebuilt `detours.lib`).

## Build - MSVC, static CRT (self-contained, no VC++ redistributable)

The build uses the **static** C runtime (`/MT`, not `/MD`), so the `.exe` and the `.dll` depend only on
always-present Windows system DLLs (`kernel32`, `advapi32`, `userenv`, `ws2_32`, `user32`, `ole32`) - no
Visual C++ Redistributable on the user's machine. Both link the vendored Detours. The one way to build
both, from the folder that contains `core\`:

```powershell
core\tools\kit-packaging\reconstruct-native-windows.ps1 -Part sandbox-helper -Arch x64     # or arm64
```

It runs exactly these three `cl` steps (also listed in its comment) in a temp folder, so no `.obj`,
`.lib` or `.exp` lands in the tree. They are shown here relative to `native/sandbox-helper/` (the script
uses absolute paths), and `disol*` stands for the five `disol*.cpp` files the script lists one by one:

```bat
:: 1. the Detours library objects, with upstream's own defines (its src/Makefile)
cl /c /nologo /W3 /O1 /MT /Gy /Brepro /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x501 /I..\detours\src ^
   /Fo<obj>\ ..\detours\src\{detours,modules,disasm,image,creatwth,disol*}.cpp
:: 2. the helper
cl /nologo /W3 /O1 /MT /Brepro /DUNICODE /D_UNICODE /I..\detours\src /Fe:prebuilt\win-x64\sandbox-helper.exe ^
   sandbox-helper-win.c detours-launch.cpp <obj>\*.obj ^
   /link userenv.lib advapi32.lib ws2_32.lib user32.lib ole32.lib /Brepro
:: 3. the shim, built in the temp folder (cl /LD writes a .lib + .exp beside it), then the .dll
::    alone is copied to prebuilt\win-x64\cage-pipe-shim.dll
cl /nologo /W3 /O1 /MT /LD /EHsc /Brepro /DUNICODE /D_UNICODE /I..\detours\src /Fe:<obj>\cage-pipe-shim.dll ^
   ..\cage-pipe-shim\cage-pipe-shim.cpp <obj>\*.obj /link advapi32.lib user32.lib /Brepro
```

For `-Arch arm64` the script then runs steps 1 and 3 again with the **x64** toolset (its own vcvars,
`arm64_amd64` or `amd64`, and its own temp folders) and copies that DLL to
`prebuilt\win-arm64\cage-pipe-shim-x64.dll` - byte-identical to `win-x64\cage-pipe-shim.dll` under the
same `cl`.

The script then prints the `cl` version, checks that both files are PE images for the target CPU, runs
`sandbox-helper.exe --check` (skipped on a cross build: a foreign-ISA binary cannot run on the build
machine), and compares both hashes with `prebuilt/SHA256SUMS`.

## Verify: reproducible build

`/Brepro` (passed to BOTH the compiler and the linker) makes the build **deterministic**: it replaces the
PE timestamp with a content hash, so a rebuild on the same MSVC toolset is byte-identical - the Windows
equivalent of the reproducible static-musl Linux build. A different `cl` version gives a different hash
(the script then warns but keeps the build: the trust anchor is the pinned source). Record the `cl`
version from its banner, then record and verify the hash:

```bat
certutil -hashfile prebuilt\win-x64\sandbox-helper.exe SHA256
```

Put the value (lowercased, `<hash>  win-x64/sandbox-helper.exe`, the same for `cage-pipe-shim.dll`) in
`prebuilt/SHA256SUMS`.

This is an **integrity** hash, not an Authenticode signature: the binaries in `prebuilt/` are not
Authenticode-signed, and a distributed build needs them signed with a code-signing certificate (an
unsigned, freshly downloaded `.exe` that creates AppContainers and rewrites ACLs is exactly what
SmartScreen and heuristic antivirus flag).

### Cross-compiling from Linux

`zig cc -target x86_64-windows-gnu ...` or clang + MinGW can emit the PE binary, but the LPAC APIs can be
fiddly under the MinGW headers, the result does not match the shipped hashes, and it still cannot be
*tested* off Windows. MSVC is the supported build.

## Verify: it actually cages

A Windows virtual machine is fine (VirtualBox included): AppContainer / LPAC is a plain Windows security
feature and needs **no Hyper-V / nested virtualization** (unlike Windows Sandbox). Do not enable
Hyper-V in a VirtualBox guest (the two conflict). Then:

```bat
sandbox-helper.exe --check
mkdir C:\tmp-inside & echo hi > C:\tmp-inside\seed.txt
:: in-scope write must be ALLOWED:
sandbox-helper.exe --profile Tweakable.Test --rw C:\tmp-inside --try-write C:\tmp-inside\ok.txt
:: out-of-scope write must be DENIED:
sandbox-helper.exe --profile Tweakable.Test --rw C:\tmp-inside --try-write %USERPROFILE%\denied.txt
```

The first must print `ALLOWED`, the second `DENIED` (`ERROR_ACCESS_DENIED (0x5)`). Reading a secret
outside the scope (e.g. `type %USERPROFILE%\.ssh\id_rsa` run via `-- cmd /c type ...`) must also fail.

Deeper checks, on Windows:

- The unit tests that need the real cage: `test/sandbox-win-shim.test.ts` (the shim, with a negative
  control), `test/sandbox-win-forwarder.test.ts` (the loopback forwarder), the grant / revoke cases in
  `test/agent-tools.test.ts`, and the real-cage controller test in `test/app-repro.test.ts`.
- The real payload, the bundled `node.exe` + `npm install` inside the cage: `node
  tools/verify-win-cage/build.mjs` (from the core dir) assembles a self-contained bundle in
  `tools/verify-win-cage/_bundle/win-cage-verify/`; copy it to the Windows machine and run its
  `run.bat` (it uses the bundled node, nothing to install). A caged `npm install left-pad` must complete
  with all registry traffic through the pipe bridge and the broker, a direct socket from inside the cage
  must be refused (`EACCES`), and the file self-test must still hold.

## Design notes (why the run mode is what it is)

- **Egress through a named pipe.** An AppContainer cannot reach loopback TCP, so the core starts
  `--pipe-bridge <name> --forward <broker port>` next to the egress broker (`src/sandbox.ts`
  `startPipeBridge`, called from `src/egress-actions.ts`), and the caged child's
  `native/node-proxy-preload.cjs` redials the broker's `host:port` to the pipe: npm / node / fetch reach
  the allow-listed registry with **zero sockets** in the cage.
- **The pipe's DACL is `{launching user, per-app container SID}`.** An AppContainer object access check
  is a **two-gate intersection**: the DACL must grant one of the token's normal **user** SIDs AND one of
  its **package** SIDs. A pipe granted only the container SID (or only family SIDs) is denied; this pair
  passes, is tighter than any family SID, and works under LPAC (`make_pipe_security` in the source).
- **Run mode is a REGULAR AppContainer (`--no-lpac`, passed by `winHelperArgv`).** LPAC blocks Winsock
  initialization: node (libuv) calls `WSAStartup` at bootstrap and aborts with `WSAStartup: (10107)`
  under LPAC (the `--try-pipe` / `--try-bridge` probes pass under LPAC only because their client is a
  tiny C program that just `CreateFile`s the pipe). A regular AppContainer still gets NO network
  capability (direct TCP stays refused) and the ACL grants confine files the same way.
- **`--rw` grants include `DELETE | FILE_DELETE_CHILD`.** Neither is in `GENERIC_WRITE`; without them
  the caged child could create files it can never unlink or rename over (npm's cacache writes a temp
  file, then renames / unlinks it, and fails with `EPERM`).
- **The caged child's environment carries the machine basics and the per-user profile variables**
  (`SystemRoot`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, ...): `CreateProcess` into an AppContainer
  fails with `ERROR_ENVVAR_NOT_FOUND (0xCB)` without them. `src/agent-run.ts` points the profile set at
  the per-app scratch folder.
- **Caged node needs `--preserve-symlinks --preserve-symlinks-main`** (`src/node-runtime.ts`) plus the
  preload's fs shims: module resolution realpaths every ancestor from `C:\` down, and an AppContainer
  cannot stat the drive root (no `ALL APPLICATION PACKAGES` ACE there - the two-gate check again).
- **Grants are standing.** The ACL grant is the Windows cage's only gate on a path, and it stays after
  the run. A path that already carries the grant is skipped (`ensure_grant`), the Extended shared
  folders are granted at launch (`--grant-only`), and a folder that leaves the scope is revoked
  (`--revoke`).

## The cage-pipe-shim

[`../cage-pipe-shim/cage-pipe-shim.cpp`](../cage-pipe-shim/cage-pipe-shim.cpp) ->
`prebuilt/win-<arch>/cage-pipe-shim.dll`, injected by the helper's `--shim` into the caged program
(`DetourUpdateProcessWithDll` on the suspended process, `detours-launch.cpp`) and, through its own
`CreateProcess` hooks, into every child. `src/sandbox.ts` passes it wherever it is shipped
(`winShimPath`): `spawnConfined` (the `run` tool, the copy's caged `npm ci`) and `winConfinedArgv`
(the terminal agents, their check, the throwaway app copy - which requires it). What it does inside the
AppContainer:

- **Named pipes into the container's own namespace.** An AppContainer may create / open pipes only
  under `\\.\pipe\LOCAL\`; the shim rewrites a global `\\.\pipe\<name>` (or `\\?\pipe\`) there in
  `CreateNamedPipe` / `CreateFile`, **W and A** (libuv uses the ANSI pair). Without it Chromium's Mojo
  cannot connect its processes, and **a caged node hangs forever at its first spawn with piped stdio**
  (libuv takes the refusal for a name collision and retries) - npm scripts, build tools, the `run`
  tool's node children (`test/sandbox-win-shim.test.ts`, with a negative control). libuv >= 1.53.0
  fixes the node side upstream; the shim stays needed for Chromium's own pipes. An OPEN that finds no
  such pipe under `LOCAL\` falls back to the global name: the core's bridges (`--pipe-bridge`: the
  egress broker, the terminal agent's hook channel) are made OUTSIDE the cage, in the global namespace,
  with a DACL admitting the container, and without the fallback every caged client of a bridge (the
  assistant's `tweakable-repro` driver, Claude Code's hooks, the `run` tool's broker) would get "not
  found". The pipe's DACL still decides: another container's bridge stays refused
  (`test/sandbox-win-shim.test.ts`, negative-controlled).
- **Empty surroundings.** A READ-ONLY look at a strict parent folder of the cage's roots that failed
  with access denied answers from an empty stand-in folder (`CageEmpty` in the container's own profile
  folder): esbuild aborts on `ERROR_ACCESS_DENIED` while walking up for `package.json`. Writes keep their
  denial; nothing of the real folder is shown. The helper passes the roots and the stand-in
  (`CAGE_SHIM_ROOTS` / `CAGE_SHIM_EMPTY`).
- **No package identity** (`GetCurrentPackage*` -> none): Electron must not take its Store-app path.
- **The DLL of the CPU each process runs as.** Windows on ARM runs x64 programs emulated (a .NET "Any
  CPU" program too: Windows starts it as x64), and an ARM64 DLL in one kills it at load (`0xC000007B`).
  So `prebuilt/win-arm64/` also ships `cage-pipe-shim-x64.dll` (the same source built by the x64
  toolset), and both injectors pick per process the DLL of that folder whose PE machine is the one the
  process runs as (`ProcessMachineTypeInfo`; [`../cage-pipe-shim/shim-pick.h`](../cage-pipe-shim/shim-pick.h)):
  an x64 program gets the x64 shim, the ARM64 node it starts gets the ARM64 one back. An "Any CPU"
  program also needs the one Detours patch ([`../detours/VENDORED.md`](../detours/VENDORED.md)). A child
  no shipped DLL fits (32-bit) runs **without** it rather than not at all (Detours' own
  `DetourCreateProcessWithDllEx` would kill it; its rundll32 fallback is not shipped).
  `test/sandbox-win-shim.test.ts` covers it (an x64 and an Any CPU launcher starting a node that spawns
  with piped stdio; the binaries before this fix fail it with `0xC000007B`).
- Its own path reaches children as ANSI (Detours' `LoadLibraryA`): a path the ANSI code page cannot
  spell goes as its 8.3 short name; the helper refuses a `--shim` path with neither.
- **A job per command (opt-in, `CAGE_SHIM_COMMAND_JOBS` in the cage's environment; the core sets `1`
  for Claude Code - `claude-code.ts CLAUDE_WIN_COMMAND_JOBS_ENV` - and `vibe-app-server.exe` for Mistral
  Vibe - `vibe.ts VIBE_WIN_CAGE_ENV`).** An AppContainer refuses `taskkill`
  ("ERROR: The user name or password is incorrect.", with or without `/T`), and no caged process can
  list the others, so a caged program cannot stop a command TREE it started: `TerminateProcess` on its
  own child works, the grandchildren run on. Claude Code's only way to stop a command is `taskkill /PID
  <pid> /T /F`. With the switch, the cage's FIRST program (the one the helper started) puts every child
  it starts in a job object of its own while the child is still suspended, and when it then starts
  `taskkill /PID <pid> /T /F` (any order, `/` or `-`, any case, several `/PID`) for children it holds a
  job for, the shim ends those jobs - the whole trees, orphans included - and starts `cmd /d /c exit 0`
  in taskkill's place. Any other taskkill call (another process, no `/T`, `/IM`...) runs as it is.
  - `1` = the cage's first program; any other value is a `|`-separated list of program file names (any
    case), and a process with one of those names does it wherever it sits in the tree (since core
    1.8.24: Vibe's commands and its `taskkill /F /T /PID` come from `vibe-app-server.exe`, a child of
    `vibe-rs.exe`).
  - Only that one program does it: a shimmed process marks every child it starts (a Detours payload),
    and a marked process makes no jobs (unless named in the list). A job per child at EVERY level would
    break a node / libuv program's own kill-on-close job, which is one job shared by all its children:
    a process that already has a job of its own can join a shared job only when it is the first one in
    it (the second gets `ERROR_ACCESS_DENIED`, which libuv ignores - measured). For the first program
    itself that shared job is not needed: the helper ends the whole cage when it exits.
  - The jobs carry no limit (no kill-on-close: a child that outlives its parent still does) and nest
    under the cage's kill-on-close job. At most 512 live children have one; an ended child frees its
    slot, and what it left running stays in the cage's job.
  - `test/sandbox-win-shim.test.ts` covers it with the switch on and off (the negative control: every
    call refused, the trees run on), and with a first program and a command of two CPUs (an ARM64 node
    and an x64 program on Windows on ARM, each stopping the other kind): the mark is a plain payload,
    read the same by the x64 and the ARM64 shim.
  - Known limit, not fixed: `cmd.exe` given a command with a DRIVE-QUALIFIED path (`cmd /c
    C:\dir\tool.exe`) opens the drive root through ntdll's `NtOpenFile` first, which the cage denies
    and the empty stand-in does not cover (it hooks the Win32 entry points): cmd answers "Access is
    denied." without starting anything. By name (`cmd /c tool`) or without the drive (`\dir\tool.exe`)
    it works.
- **Hidden names (opt-in, `CAGE_SHIM_HIDE_NAMES` in the cage's environment, since core 1.8.24; the
  core sets `bash.exe|pwsh.exe` for Mistral Vibe - `vibe.ts VIBE_WIN_CAGE_ENV`).** `|`-separated file
  names (any case): a path whose last part is one of them answers "not found" (`ERROR_FILE_NOT_FOUND`)
  to `CreateFileW` / `CreateFileA`, `GetFileAttributesW` / `ExW`, `FindFirstFileExW` and
  `GetFileInformationByName` (Windows 11 24H2+, Python 3.12's `os.stat`; hooked only where kernelbase
  has it). Vibe runs its commands AND hooks in Git Bash whenever it finds a `bash.exe` (the PATH, beside
  `git.exe`, `%ProgramFiles%\Git` - which no env can hide: Windows resets `%ProgramFiles%` in every
  process), and no MSYS2 program starts in an AppContainer (`0xC0000142`); hidden, Vibe takes Windows
  PowerShell (`pwsh.exe` hidden too: one shell on every PC). It grants nothing: a hidden program could
  not have run in the cage. `test/sandbox-win-shim.test.ts` covers it (on and off).
- **Private ACLs (opt-in, `CAGE_SHIM_PRIVATE_ACL=1` in the cage's environment, since core 1.8.25; the
  core sets it for Mistral Vibe - `vibe.ts VIBE_WIN_CAGE_ENV`).** A program that makes a file or folder
  "private" gives it a protected permission list (no entry inherited) for SYSTEM, Administrators and the
  owner. Python does: `os.mkdir(mode=0o700)` (so `tempfile.mkdtemp` too; SDDL
  `D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;OW)`) and the `filelock` package's `mode=0o600` lock
  files (the same list without `OICI`), both through
  `ConvertStringSecurityDescriptorToSecurityDescriptorW`. An AppContainer process is let in only when
  the list ALSO names its container, so in the cage such a program **cannot open what it has just
  made** ("Access is denied"; measured with Vibe 3.2.7: its `pending-callbacks` folder, and the lock of
  its login file - a renewed login was never saved, Mistral refused the next renewal, "Your Mistral
  sign-in has expired" within the hour). With the switch, the hook on that one call adds an entry to a
  protected list converted from SDDL: **this process's own container SID** (`TokenAppContainerSid`) with
  Modify + delete child (`0x1301ff`, what the core grants the cage on its folders - no right to change
  permissions), with the inheritance flags of the list's last entry. It widens nothing: the list stays
  protected and closed to everyone else (other users, other apps' cages), only the container that
  builds it is added, and a caged program can already create items with inherited permissions wherever
  it may write. Left as they are: a list built another way (not from SDDL), an unprotected or an empty
  one, a list that already names the container, the ANSI call, and every process outside an
  AppContainer. `test/sandbox-win-shim.test.ts` covers it (on and off, the resulting lists read from
  outside the cage); Vibe's self-test checks it on every version (`vibe-check.ts` step 6).

It widens nothing: the pipes stay in the container's own namespace, the jobs only hold processes the
cage's own program started and could end one by one, a private list only gains the container that
builds it, and the caged code could unhook it anyway. A caged GUI program needs **no** window-station
grant (an AppContainer reaches `WinSta0` by default), and the clipboard stays out of reach (a
background AppContainer process reads it empty; its writes do not land).

The shim is built with the helper (the three `cl` steps above) against Detours `main` at `1dbd4ea`,
because the `v4.0.1` tag does not compile for ARM64 (`detour_find_jmp_bounds`); see
[`../detours/VENDORED.md`](../detours/VENDORED.md). On a Detours update: re-vendor, rebuild both arches,
and re-run `test/sandbox-win-shim.test.ts` + the real-cage test in `test/app-repro.test.ts`.
