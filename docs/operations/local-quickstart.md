# Local quick start / 本机快速开始

PAtrick's local profile runs the service, embedded single-DB `Passes` coordination engine, file-first Markdown workspace, and the web workbench in one Node.js process on loopback (`PATRICK_PROFILE=local`, the default for `patrick start` and `npm start`). It requires no Docker, Lima, Obsidian, or external Python coordinator, and uses Node's built-in `node:sqlite` driver with zero native C++ addons. The hardened profile keeps its Passkey and Origin rules unchanged.

> **Zero-blocking startup & Web visual setup**: PAtrick never blocks service startup when API keys or optional integrations are missing. Start PAtrick first; if AI is not yet configured, your browser opens directly to **`/setup`** for 1-step hot-reload configuration (or click **Skip** to enter the workspace immediately). Optional settings (sources, workspaces, GitHub PR PAT, Feishu) live in **`/settings/*`**.

## English

### One-click start for beginners

#### macOS: open the app, or use the installer script

If the [GitHub Releases page](https://github.com/PatrickFeng1024/PAtrick/releases) has a `.dmg` or `.app` for your Mac, download it (open the `.dmg` if applicable) and drag `PAtrick.app` to **Applications**. For an app that has not been notarized with Developer ID, open it the first time from Finder by right-clicking `PAtrick.app` and choosing **Open**. The app runs in the menu bar and opens the workbench in your browser.

No Mac package yet? Open **Terminal** and paste this command (also works on Linux):

```sh
curl -fsSL https://raw.githubusercontent.com/PatrickFeng1024/PAtrick/main/scripts/install.sh | sh
```

The script sets up a local app under `~/.patrick/app`, downloads portable Node if needed (without `sudo`), and starts PAtrick and opens your browser. On macOS you can also build the `.app` yourself using the developer commands below.

#### Windows x64: PowerShell installer

Open **PowerShell** and run the following. The execution-policy option applies only to the installer process, not to your machine settings.

```powershell
$installer = Join-Path $env:TEMP 'patrick-install.ps1'
Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -Uri 'https://raw.githubusercontent.com/PatrickFeng1024/PAtrick/main/scripts/install.ps1' -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer
```

Then double-click the **PAtrick** desktop shortcut, or open a new terminal and run `patrick start --open`.

#### If prebuilt packages are unavailable, or you already have the source

If GitHub Releases does not yet have a published `v*` release with a prebuilt package for your platform, the installers fall back to downloading and building the source (by default from `main`). A checksum failure stops installation; it does not trigger fallback.

From the root of a complete local checkout or extracted source tree, you can skip the Release lookup and install from that directory:

```sh
bash scripts/install.sh --from-local .
```

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -FromLocal .
```

If you already have Node.js `26.13+` and npm `11+`, you can instead start directly from that source tree: double-click `scripts/start-patrick.command` in Finder (macOS) or `scripts/start-patrick.bat` in File Explorer (Windows). Keep the scripts inside the full source folder, not as standalone files.

#### First run in your browser

If AI is not configured, PAtrick opens `/setup`. Choose a provider, enter its API key, and click **Test & Start** to test and save in one step. Choose **Custom OpenAI-Compatible API** and fill in the address and model for services such as SiliconFlow. You can also adopt detected settings, use a local AI CLI, or **Skip** to use the Markdown workspace without AI. Change AI settings later at `/settings/execution` without restarting; optional integrations live under `/settings/*`.

### Developer commands and troubleshooting

#### Source checkout

```sh
git clone https://github.com/PatrickFeng1024/PAtrick.git
cd PAtrick
```

```sh
npm run setup      # checks host tools, installs JS deps, builds web workbench
npm run doctor     # read-only environment audit
npm start          # starts service (auto free port) and opens browser on TTY
```

Unified `patrick` CLI (`~/.local/bin/patrick` or `npm run patrick -- <cmd>`):

```sh
patrick start [--background] [--port 7777] [--data-dir ~/.patrick/local] [--no-open]
patrick status [--json]
patrick open [--setup]
patrick stop
patrick setup [--with-cli codex,dsh] [--with-feishu] [--with-hub]
patrick doctor
patrick backup --keep 14
patrick autostart [--print | --install | --uninstall]   # macOS LaunchAgent / Linux systemd --user
```

#### Repair a source-based install

If dependencies are broken or the browser shows a missing-workbench page, run `npm run setup -- --repair` in the source checkout to reinstall dependencies and rebuild the web workbench, then run `npm start`. For a source-based install managed by the CLI, run `patrick repair` (it stops the service first), then `patrick start`. If you installed a prebuilt package, rerun the installer instead of using a source repair command.

Keep the app and live data out of iCloud Drive, OneDrive, Dropbox, and other sync folders. Stop PAtrick and back up your existing data first. Install the app into `~/.patrick/app` (for example with `--from-local` or `-FromLocal` above), then copy existing data, including the database, `workspace/`, and `credentials/`, to `~/.patrick/local` without overwriting an existing installation's data. Update `PATRICK_DATA_DIR` or launcher settings if they still point at the old location. On Windows these paths are under `%USERPROFILE%`.

#### Build a macOS `.app` / `.dmg` from source

```sh
npm run setup -- --skip-hub
npm run build:macos-app -- --bundle-runtime --dmg --ad-hoc-sign
```

See [`desktop/macos/README.md`](../../desktop/macos/README.md) for packaging options. The menu bar app can open the workbench, restart or quit the service, toggle start at login, and open the workspace or logs.

#### Optional `.env` fallback

`patrick start` and `npm start` still load `.env` from the app root if present (`chmod 600` recommended) as lower-priority defaults beneath Web-saved settings (`local_runtime_settings`):

```sh
# Local trust: loopback owner session, no Passkey ceremony (default for npm start / patrick start)
PATRICK_PROFILE=local
PATRICK_HOST=127.0.0.1
PATRICK_PORT=7777
PATRICK_AUTO_PORT=1
# PATRICK_DATA_DIR=~/.patrick/local        # single patrick.db, workspace/*.md, credentials

# SQLite driver & embedded engine
# PATRICK_SQLITE_DRIVER=node               # node | better-sqlite3
# PATRICK_HUB_MODE=embedded                # embedded | managed

# Optional AI backend env defaults (can also be configured live in Web /setup)
# PATRICK_BACKEND=pi                       # pi | http-llm | pi-rpc | acp | codex | grok | dsh
# PATRICK_MODEL_BASE_URL=https://api.openai.com/v1
# PATRICK_MODEL_ID=gpt-4o-mini
# PATRICK_MODEL_TOKEN=...
# PATRICK_WORKTREE_ISOLATE=true            # isolate repo runs in git worktree branches
# GITHUB_TOKEN=...
# FEISHU_APP_ID=...
# FEISHU_APP_SECRET=...
```

Notice the v2-lite model execution baseline:
- **Unified Workspace (`.md` source of truth)**: Personal and project notes, standards, candidates, and cases live together under `<data-dir>/workspace/` as plain Markdown files synced into SQLite `FTS5(trigram)`. Use **Knowledge** or **Standards** in the web workbench (or any external Markdown editor) to edit raw `.md`, search full text, inspect SHA-256 optimistic lock conflicts, and apply 3-way diffs—no Obsidian installation required.
- **Direct Execution + Post-Hoc Spend**: Models run without pre-execution hard budget reservations. Token usage and cost record post-hoc into `spend_logs` (`/api/v1/spend` and the **Stats** page), while upstream quota exhaustion immediately raises `QUOTA_EXCEEDED` cleanly inside **Work → Why** (`/api/v1/work/:id/why`).

#### Backups and start at login

```sh
patrick backup --keep 14                   # SQLite VACUUM INTO snapshot (mode 0600, excludes credentials/)
patrick autostart --install                # installs macOS LaunchAgent or Linux systemd user unit
npm run install:launchagent -- --install   # standalone macOS LaunchAgent installer
```

---

## 中文

### 电脑小白一键入口

#### macOS：打开应用，或使用安装脚本

如果 [GitHub Releases](https://github.com/PatrickFeng1024/PAtrick/releases) 已提供适合你电脑的 `.dmg` 或 `.app`，下载后打开 `.dmg`（如有），把 `PAtrick.app` 拖进「应用程序」。尚未通过 Developer ID 签名与公证的 `.app`，首次请在 Finder 中右键点 `PAtrick.app`，选择「打开」。启动后可在菜单栏找到 PAtrick，浏览器会自动打开工作台。

还没有 macOS 安装包？打开「终端」，粘贴下面一行（Linux 也可用）：

```sh
curl -fsSL https://raw.githubusercontent.com/PatrickFeng1024/PAtrick/main/scripts/install.sh | sh
```

脚本会把应用安装到 `~/.patrick/app`，按需下载便携 Node.js（不需要 `sudo`），并启动服务、打开浏览器。想自己构建 `.app` 的 Mac 用户可使用后面的开发者命令。

#### Windows x64：PowerShell 安装脚本

打开 **PowerShell**，运行下面三行。执行策略选项只作用于本次启动的安装进程，不更改系统设置。

```powershell
$installer = Join-Path $env:TEMP 'patrick-install.ps1'
Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -Uri 'https://raw.githubusercontent.com/PatrickFeng1024/PAtrick/main/scripts/install.ps1' -OutFile $installer
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer
```

安装后双击桌面上的 **PAtrick** 快捷方式，或在新开的终端运行 `patrick start --open`。

#### 还没发布预编译包，或已有源码

如果 GitHub Release 尚无 `v*` 标签对应的预编译发行包，或没有你所在平台的包，安装脚本会自动回退到下载源码并在本机构建（默认取 `main`）。校验和出错时会终止安装，不会回退。

如果已经克隆仓库或解压了完整源码，在源码根目录运行以下命令即可直接从本地安装，不查找 Release：

```sh
# macOS / Linux
bash scripts/install.sh --from-local .
```

```powershell
# Windows
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -FromLocal .
```

如果已装好 Node.js `26.13+` 与 npm `11+`，也可直接从源码目录启动：macOS 在 Finder 双击 `scripts/start-patrick.command`，Windows 在资源管理器双击 `scripts/start-patrick.bat`。请保留完整源码目录，不要只把启动脚本单独拖出来。

#### 浏览器首次打开后怎么做？

未配置 AI 时，浏览器会打开 `/setup`。选服务商并填入 API Key，点 **测试并开始使用**，连通后就会保存；硅基流动等 OpenAI 兼容服务可选自定义，再填接口地址和模型。也可以沿用已发现的配置、使用本机 AI 命令行，或点 **暂时跳过，先使用工作区** 直接使用 Markdown 工作台。以后可以在 `/settings/execution` 改 AI 配置，无需重启；其他集成在 `/settings/*` 按需设置。

### 开发者命令与常见故障自愈

#### 从源码运行与使用 CLI

```sh
git clone https://github.com/PatrickFeng1024/PAtrick.git
cd PAtrick
```

```sh
npm run setup      # 检查宿主机工具、安装 JS 依赖并构建前端
npm run doctor     # 只读环境自检
npm start          # 启动本机单进程服务（自动顺延空闲端口）并自动打开浏览器
```

统一 `patrick` CLI（`~/.local/bin/patrick` 或 `npm run patrick -- <子命令>`）：

```sh
patrick start [--background] [--port 7777] [--data-dir ~/.patrick/local] [--no-open]
patrick status [--json]
patrick open [--setup]
patrick stop
patrick setup [--with-cli codex,dsh] [--with-feishu] [--with-hub]
patrick doctor
patrick backup --keep 14
patrick autostart [--print | --install | --uninstall]   # macOS LaunchAgent / Linux systemd --user
```

#### 依赖损坏、前端丢失或运行在同步盘时

- **源码工作区**：在仓库根目录运行 `npm run setup -- --repair`，重装依赖并重新构建 Web，然后运行 `npm start`。
- **用 CLI 管理的源码安装**：运行 `patrick repair`，它会先停服务，再重装依赖并重建 Web；修复完运行 `patrick start`。如果装的是预编译包，重新运行对应的安装脚本，不走源码修复命令。
- **iCloud Drive / OneDrive / Dropbox 等云同步目录**：先退出 PAtrick 或用 `patrick stop` 停服，并备份原数据。将应用安装到非同步目录 `~/.patrick/app`（可用上面的 `--from-local` 或 `-FromLocal`），把原数据目录中的数据库、`workspace/` 和 `credentials/` 等一并复制到 `~/.patrick/local`，不要覆盖另一套已有数据。如曾指定 `PATRICK_DATA_DIR` 或自定义启动路径，也要更新指向。Windows 对应 `%USERPROFILE%\.patrick\app` 和 `%USERPROFILE%\.patrick\local`。

#### 从源码构建 macOS `.app` / `.dmg`

```sh
npm run setup -- --skip-hub
npm run build:macos-app -- --bundle-runtime --dmg --ad-hoc-sign
```

构建参数详见 [`desktop/macos/README.md`](../../desktop/macos/README.md)。菜单栏可打开工作台或设置页、重启或退出服务、切换登录自启，以及打开工作区或日志。

#### `.env` 回退与 v2-lite 内核基线

- 如仓库根目录存在 `.env`（建议 `chmod 600`），仍作为 Web 未配置时的环境回退默认生效；Web 保存的配置存储在单库 `patrick.db` 表 `local_runtime_settings` + `0600` 凭据库中并优先于环境变量。
- **统一工作区与内置 Markdown UI**：所有个人与项目笔记、标准、候选与案例以纯 `.md` 原稿保存在 `<数据目录>/workspace/`，自动同步至 SQLite `FTS5(trigram)`；Web 端 **知识 (Knowledge)** 与 **标准 (Standards)** 内置编辑、预览与**三方 Diff 合并**，无需 Obsidian。
- **双模 AI 执行与后验对账**：支持 `pi`（内置 `@earendil-works/pi-agent-core`）、`pi-rpc`/`acp`（+ `git worktree` 分支隔离）与 `http-llm` / `codex` / `grok` / `dsh`；遇到上游余额不足立即报错 `QUOTA_EXCEEDED` 并于 **Work → Why** 与 **Stats** 展示。

#### 备份与登录自启

```sh
patrick backup --keep 14                   # 使用 SQLite VACUUM INTO 在线快照（0600，跳过 credentials/）
patrick autostart --install                # 注册 macOS LaunchAgent 或 Linux systemd --user
npm run install:launchagent -- --install   # macOS 单独安装 LaunchAgent（日志位于 ~/Library/Logs/PAtrick/）
```

#### Troubleshooting / 其他故障排查

| Symptom / 现象 | Check / 检查 |
| --- | --- |
| `node:sqlite` unavailable | Upgrade to Node `>= 22.13` (recommended `26.13+`), or set `PATRICK_SQLITE_DRIVER=better-sqlite3` |
| Port `7777` already in use | `PATRICK_AUTO_PORT=1` (default for `patrick start` / `.app`) automatically picks the next free port (`7777..7797`); check `patrick status` |
| Web opens on `/setup` | No AI backend configured yet — test & save a preset/CLI in 1 step (hot-reloads with no restart) or click **Skip** |
| Blank page at `/` | `npm run build -w @patrick/web`, or set `PATRICK_WEB_DIST` |
| Markdown edits show SHA-256 409 | External file changed on disk; reload disk `.md` or open 3-Way Diff to merge |
| Work stops with `QUOTA_EXCEEDED` | Upstream LLM quota/credits exhausted; check `/why` & Stats `spend_logs`, top up or switch model/backend in `/settings/execution` |
| PR not opened | PAT scope and repository in Settings; the PR scope approval needs a local confirm in the workbench |
