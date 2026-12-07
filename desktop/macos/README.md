# PAtrick macOS MenuBar App (`desktop/macos`)

A zero-dependency native Swift AppKit menu bar launcher (`LSUIElement`) for macOS that starts the single-process PAtrick runtime and opens the browser straight to `/setup` (first run) or `/` (workbench).

## Build `.app` and `.dmg` on macOS

```sh
# 1. Ensure web workbench is built and dependencies installed
npm run setup -- --skip-hub

# 2. Build self-contained PAtrick.app + draggable .dmg
npm run build:macos-app -- --bundle-runtime --dmg --ad-hoc-sign
```

Options:
- `--out <dir>`: Output directory (default `dist/macos`)
- `--version <ver>`: Bundle version (default from `package.json`)
- `--bundle-runtime`: Embeds `apps/service`, `apps/web/dist`, `packages`, `scripts`, `deploy` inside `Contents/Resources/app`
- `--include-node-modules`: Also embeds `node_modules/` into `Contents/Resources/app` for offline execution
- `--node-bin <path>`: Copies a portable Node.js binary (`>= 22.13`) into `Contents/Resources/node/bin/node`
- `--dmg`: Packages `PAtrick.app` and an `Applications` symlink into `PAtrick-<version>-macos-<arch>.dmg` + `.sha256`
- `--ad-hoc-sign` / `--no-sign`: Controls ad-hoc `codesign --force --deep --sign -`
- `--skip-compile`: Generates the `.app` directory skeleton without invoking `/usr/bin/swiftc` (used for cross-platform validation on Linux)

## Menu Bar Controls (中英双语自适应)
- Status header (`Running: http://127.0.0.1:<port>`)
- **Open Workbench** (`/`)
- **Setup & AI Configuration** (`/setup`)
- **Restart Service**
- **Start at Login** (toggles `scripts/install-launchagent.mjs --install|--uninstall`)
- **Open Markdown Workspace** (`<dataDir>/workspace`)
- **Open Logs** (`~/Library/Logs/PAtrick`)
- **Quit PAtrick** (clean `SIGTERM` shutdown of child server)
