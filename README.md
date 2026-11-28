# Tweakable Desktop

Tweakable Desktop runs **malleable** desktop apps: apps the user reshapes from the inside by asking an
AI assistant, instead of hunting through settings. Ask for a new button, a different layout or a whole
new feature; the assistant changes the app's code, you review the change, and it applies. Every
version is kept, so any change can be undone.

To use it, download the Kit for Linux, Windows or macOS from
[tweakable.app/kits/tweakable-desktop](https://tweakable.app/kits/tweakable-desktop). This repository is its
source:

| Folder                                 | What                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------ |
| [`core/`](core)                        | The host, installed once per machine: runs the apps, the assistant, the change review and history, the sandbox |
| [`starter-app/`](starter-app)      | The default starter app (SvelteKit), the template new apps start from    |
| `tweakable.json`                       | The Kit's manifest                                                       |

An app is a full-stack program in its own folder (front-end, its own Node backend and database, its
own Electron main process) that the user owns and can move, back up and share. The core never
changes when an app is reshaped, and the assistant works in a sandbox limited to the app's folder.

## Quick start

You need Node 22.18 or newer and npm. The large bundled binaries (the Node runtimes, the Linux build
toolchain, the toolbox programs) are not in this repo: the first build downloads the ones your OS needs
from the [tweakable-desktop-native](https://github.com/tweakableapp/tweakable-desktop-native) releases,
each checked against its pinned SHA-256 (`core/native/*/SHA256SUMS`).

```sh
cd core
npm install
npm start
```

This builds the core and starts it on the SvelteKit starter. Then open the assistant from the app's
titlebar and connect an AI in its Settings > AI (your own API key, or Claude Code / Codex in the
built-in terminal). See [`core/README.md`](core/README.md) for the details, tests and packaging.

Linux, Windows and macOS are supported, on x64 and arm64.

## Contributing

Bug reports and ideas are welcome as issues; questions go to Discussions. Pull requests are not accepted
yet. See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for a security problem.

The code was developed privately: this repository's history starts at the version it was first published
at.

## License

The [Tweakable License](LICENSE) ([French](LICENSE.fr)).
