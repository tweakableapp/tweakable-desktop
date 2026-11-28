# Bundled build toolchain (Linux) - pinned upstreams + assemble/verify

The core ships its own toolchain to build a user-added **native npm addon** (node-gyp) on the user's
machine, **against musl**, so the host's compiler is never involved (resolver:
[`../../src/build-toolchain.ts`](../../src/build-toolchain.ts)). It is Linux only: the bundled node
there is musl-linked ([`../node/BUILD.md`](../node/BUILD.md)), and an addon built by the host's glibc
toolchain loads only by accident. On Windows and macOS the bundled node is the official build, so an
addon built with the host toolchain (VS Build Tools / Xcode Command Line Tools) links the runtime's own
C library; nothing here ships for them.

The toolchain is **bundled in the core, not fetched at first use.** The core is installed once per
machine and Kit major, so apps stay light, and there is no download, mirror, allow-listed host,
consent prompt or tool cache to manage. Cost: about 400 MB on disk per arch after extraction (zig
pruned to musl targets ~243 MB, Python ~85 MB, node headers ~65 MB, make under 1 MB).

```
toolchain/
  zig-x86_64-linux-0.16.0.tar.xz          # release asset: VERBATIM upstream tarball (hash = upstream's)
  zig-aarch64-linux-0.16.0.tar.xz         # release asset: same, aarch64
  cpython-3.12.14+20260901-x86_64-unknown-linux-musl-install_only_stripped.tar.gz   # release asset: verbatim upstream
  cpython-3.12.14+20260901-aarch64-unknown-linux-musl-install_only_stripped.tar.gz  # release asset: verbatim upstream
  make/
    COPYING                               # GPLv3 - GNU make's license (see "Licenses")
    SHA256SUMS                            # hashes of the two committed static binaries
    linux-x86_64/make                     # static, built BY US from pinned source with zig (below)
    linux-arm64/make
  SHA256SUMS                              # checksums of the four tarballs (= the upstream hashes)
  BUILD.md                                # this file
  linux-x86_64/                           # extracted at core-build time (gitignored) - what runs
    zig/                                  # zig + lib/ (pruned to musl targets)
    python/                               # bin/python3, lib/python3.12 (stdlib only)
  linux-arm64/                            # same, extracted only on an arm64 host
```

The node HEADERS the addons compile against live next to the node they belong to:
`../node/node-v22.23.2-headers.tar.gz` (a release asset, verbatim upstream), extracted to
`../node/headers/include/node/` (node-gyp's `--nodedir`). **They MUST be bumped together with the node
bundle** ([`../node/BUILD.md`](../node/BUILD.md)).

## Pinned upstreams

| Part | Version | Upstream + verify | License |
|---|---|---|---|
| zig (`zig cc` / `zig c++` / `zig ar`) | **0.16.0** - the same pin as [`../toolbox/BUILD.md`](../toolbox/BUILD.md) + [`../sandbox-helper/BUILD.md`](../sandbox-helper/BUILD.md) | `https://ziglang.org/download/index.json` lists the tarball + `shasum` (also minisign-signed) | MIT |
| python-build-standalone (CPython for node-gyp / gyp-next) | **3.12.14+20260901**, `*-unknown-linux-musl-install_only_stripped` | `https://github.com/astral-sh/python-build-standalone/releases/tag/20260901` + its `SHA256SUMS` | PSF-2.0 (CPython); bundled libs BSD/MIT - the `readline` module is **libedit** (BSD), not GNU readline |
| GNU make (source) | **4.4.1** | `https://ftp.gnu.org/gnu/make/make-4.4.1.tar.gz` sha256 `dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3` (+ `.sig`) | **GPLv3** |
| node headers | **22.23.2** (= the bundled node) | `https://nodejs.org/dist/v22.23.2/SHASUMS256.txt` | MIT |

| Tarball | sha256 |
|---|---|
| `zig-x86_64-linux-0.16.0.tar.xz` | `70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00` |
| `zig-aarch64-linux-0.16.0.tar.xz` | `ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17` |
| `cpython-3.12.14+20260901-x86_64-unknown-linux-musl-install_only_stripped.tar.gz` | `1f37044c8cdbd74d5ee112a753c65ef209fedd169c98f3e4e748a93e27eb27a4` |
| `cpython-3.12.14+20260901-aarch64-unknown-linux-musl-install_only_stripped.tar.gz` | `a0ad6f01b9204eba573a08927097b78143c564f98bea68a41ea1e172f041da3a` |
| `../node/node-v22.23.2-headers.tar.gz` | `daaf13ec5d45a38bbcfcff06d0723f72a6813b89ab27bb5af2ac8e1f6259dde0` |

Each hash is the upstream-published value (zig `index.json`, python-build-standalone `SHA256SUMS`,
nodejs.org `SHASUMS256.txt`).

## Licenses

- **GNU make is GPLv3.** It ships as an unmodified, separately spawned program (node-gyp runs it;
  nothing of ours links against it), so it is a mere aggregation with the core. The obligations are
  met here: the license text ships next to it (`make/COPYING`), the exact corresponding source is
  pinned above (tarball + sha256), the build recipe is below, and the core is source-available and
  rebuildable, so anyone can replace the binary.
- Everything else here is permissive (zig MIT, CPython PSF, libedit BSD, node MIT).

## What build-core.mjs does at core-build time

`npm run build` (`build-core.mjs`), on a Linux host:

1. Verifies each tarball's sha256 against its folder's `SHA256SUMS` (a mismatch FAILS the build - the
   pin is enforced, not just documented). The tarballs are not in git: they are GitHub Release assets
   of `tweakableapp/tweakable-desktop-native` (the tag: `../assets.json`), downloaded first when
   missing (`../../tools/native-assets.mjs`, refused when they do not match the pin); a missing one
   (offline) is skipped with a warning.
2. Extracts, for the HOST's Linux arch only, `zig` + `python` into `linux-<arch>/` (`tar` must handle
   `.xz` - `xz-utils` on Debian, `xz` on Alpine / Arch), and the node headers into `../node/headers/`.
   A non-Linux host extracts nothing.
3. **Prunes zig to musl targets**: deletes `lib/libc/{glibc,mingw,darwin,wasi,freebsd,netbsd,openbsd}`
   and every `lib/libc/include/*` except `any-linux-any`, `generic-musl`, `x86-linux-any`,
   `x86_64-linux-musl`, `aarch64-linux-any`, `aarch64-linux-musl` (396 MB -> 243 MB). C, C++ (libc++
   builds from source on first use, into the core-owned zig cache) and N-API addons still build from
   the pruned tree, for both arches.

The extracted tree is what ships (electron-builder `extraResources: native`); the tarballs themselves
are excluded from the package (the `electron-builder.yml` filter). When packaging a Linux Kit,
`tools/kit-packaging/build-linux-kit.mjs` (`assertToolchainComplete`) refuses a staged core that lacks
zig, python, make or the node headers for its arch.

## Rebuilding from source

The core's source snapshot (`npm run kit:source`) leaves out the prebuilt binaries under `native/`,
these tarballs and the make binaries included.
[`../../tools/kit-packaging/reconstruct-native-linux.sh`](../../tools/kit-packaging/reconstruct-native-linux.sh)
**regenerates all of them** for the build machine's arch: it PLACES the verbatim zig tarball,
FETCHES the pinned CPython tarball + node headers, COMPILES `make` static-musl with zig, and rewrites
the `SHA256SUMS` entries, so `build-core.mjs` can verify + extract them and `assertToolchainComplete`
passes. Keep the pins here, in that script, and in `SHA256SUMS` in sync: the unit test
`test/reconstruct-native-toolchain.test.ts` fails if they drift.

## Build - GNU make, static, portable (`zig cc`)

Same pattern as [`../toolbox/BUILD.md`](../toolbox/BUILD.md) (toybox) and
[`../sandbox-helper/BUILD.md`](../sandbox-helper/BUILD.md): a static musl binary from pinned source,
built with the pinned zig, so it runs on any Linux and depends on nothing from the host. From this
`toolchain/` directory:

```sh
curl -sSLO https://ftp.gnu.org/gnu/make/make-4.4.1.tar.gz
echo "dd16fb1d67bfab79a72f5e8390735c49e3e8e70b4945a15ab1f81ddb78658fb3  make-4.4.1.tar.gz" | sha256sum -c
tar xzf make-4.4.1.tar.gz && cd make-4.4.1

# zig cc takes a -target, but configure probes $CC as a single executable: wrap it.
printf '#!/bin/sh\nexec zig cc -target x86_64-linux-musl "$@"\n' > /tmp/zcc-x86 && chmod +x /tmp/zcc-x86
printf '#!/bin/sh\nexec zig cc -target aarch64-linux-musl "$@"\n' > /tmp/zcc-arm && chmod +x /tmp/zcc-arm

# x86_64 (native)
./configure --disable-nls --disable-dependency-tracking --host=x86_64-linux-musl \
  CC=/tmp/zcc-x86 CFLAGS="-Os" LDFLAGS="-static -s" && make -j8
cp make ../make/linux-x86_64/make && make distclean

# aarch64 (cross, from an x86_64 host)
./configure --disable-nls --disable-dependency-tracking --host=aarch64-linux-musl --build=x86_64-linux-gnu \
  CC=/tmp/zcc-arm CFLAGS="-Os" LDFLAGS="-static -s" && make -j8
cp make ../make/linux-arm64/make
```

Then record + verify: `cd make && sha256sum linux-*/make > SHA256SUMS && sha256sum -c SHA256SUMS`.
`file linux-x86_64/make` must say `statically linked, stripped`, and `./linux-x86_64/make --version`
prints `GNU Make 4.4.1`.

## How the Apply build uses it (`src/build-toolchain.ts`)

`writeToolchainShims` writes, into the core-only build shim dir that is already first on PATH:

- `cc gcc clang c++ g++ clang++` -> `zig cc|c++ -target <arch>-linux-musl`, `ar` -> `zig ar`, `make` ->
  the static make;
- `python3` / `python` -> the bundled CPython, run THROUGH the bundled musl loader
  (`ld-musl-<arch>.so.1 --library-path <node bin dir>`, the same launch as node), because the Python
  binary NEEDs `libc.so`, which a glibc host cannot satisfy directly. A generated `sitecustomize.py`
  (on `PYTHONPATH`) reports that shim as `sys.executable`, because node-gyp and gyp re-run
  `sys.executable` directly.

The env then sets `CC CXX AR MAKE PYTHON npm_config_python npm_config_nodedir` and points
`ZIG_GLOBAL_CACHE_DIR` / `ZIG_LOCAL_CACHE_DIR` at a core-owned cache (zig compiles musl + libc++ from
source on first use, ~140 MB, reused afterwards). When the toolchain is NOT extracted, the compiler
shims fail with an explanation instead: the host gcc is never reachable either way. After `npm ci`,
[`../../src/elf-needed.ts`](../../src/elf-needed.ts) reads every installed `.node` file's `NEEDED`
list and the Apply build ([`../../src/app-build.ts`](../../src/app-build.ts)) fails on a glibc soname
(`libc.so.6`, `libm.so.6`, ...).

## Verify

On each arch, a native addon (for example `unix-dgram`) built through an Apply must compile with the
bundled zig + Python + make against the bundled headers, show `NEEDED = libc.so` only, and load in the
bundled musl node, even on a glibc host that has gcc installed. An addon compiled by the host's glibc
toolchain must be refused by the `NEEDED` guard.
