# PAtrick macOS Menu Bar App

The native menu bar app starts PAtrick locally and opens `/setup` on first run or `/` for the workbench. A standalone release includes the service, web UI, and a portable Node.js binary. End users do not need to install Node.js or run `npm install`.

## Install from a release

1. Download the DMG for your Mac: **arm64** for Apple Silicon, **x64** for Intel. Compare its SHA-256 digest (`shasum -a 256 <file>.dmg`) with the release's `SHA256SUMS.txt`.
2. Mount the DMG and drag `PAtrick.app` into **Applications** before opening it or enabling **Start at Login**.
3. Public builds are **ad-hoc signed only**, with no Apple Developer ID signature or notarization. Gatekeeper may block a normal double-click on first launch. After verifying the download, use **Finder → right-click PAtrick → Open** and confirm if macOS offers that option. On macOS versions where this is unavailable, try **System Settings → Privacy & Security → Open Anyway** after the first blocked launch, if allowed by your system policy. Ad-hoc signing does not bypass Gatekeeper.

## Build a self-contained `.app` and `.dmg` on macOS

Install the workspace build dependencies with `npm ci`, then on the target Mac run:

```sh
npm run build:macos-app -- --standalone --dmg --arch arm64 --node-bin /path/to/verified/darwin-arm64/bin/node
```

Use `--arch x64` and the official `darwin-x64` Node binary for Intel. The release workflow reads the Node version from `platform.node.probeHostVersion` in `upstream.lock.json` and checks the downloaded archive against the official `SHASUMS256.txt`. The launcher requires Node.js 22.13 or newer with `node:sqlite`.

- `--standalone` stages the closed runtime in `Contents/Resources/app` without `node_modules`, building the web UI if it is not already present. Pair it with `--node-bin` for a self-contained app; without one, the launcher looks for a compatible Node.js on the host.
- `--bundle-runtime` retains the legacy source-tree layout. `--include-node-modules` applies only to that layout.
- `--node-bin <path>` accepts a binary or a runtime directory containing `bin/node`. The binary's Mach-O architecture must match the target app.
- `--out <dir>` overrides `dist/macos`. `--version <ver>` overrides the bundle and DMG version (normally from `PATRICK_VERSION` or `package.json`).
- `--dmg` creates `PAtrick-<version>-macos-<arch>.dmg` and its `.sha256` file, with an **Applications** shortcut.
- `--ad-hoc-sign` (default) runs `codesign --force --deep --sign -`; `--no-sign` skips signing. Neither notarizes the app.
- `--skip-compile` creates a bundle skeleton for tests; it is not a usable app.

## Menu bar controls

Open the workbench or setup, restart the service, toggle Start at Login, open the Markdown workspace or logs, or quit PAtrick. If startup fails, the menu bar shows the error and a native alert offers **Retry**, **Open Logs**, and **Copy Diagnostics**. Logs are in `~/Library/Logs/PAtrick`; review copied logs before sharing them.
