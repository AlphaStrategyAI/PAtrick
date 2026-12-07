# Local quick start / 本机快速开始

PAtrick's local profile runs the service, embedded single-DB `Passes` coordination engine, file-first Markdown workspace, and the web workbench in one Node.js process on loopback (`PATRICK_PROFILE=local`, the default for `patrick start` and `npm start`). It requires no Docker, Lima, Obsidian, or external Python coordinator, and uses Node's built-in `node:sqlite` driver with zero native C++ addons. The hardened profile keeps its Passkey and Origin rules unchanged.

> **Zero-blocking startup & Web visual setup**: PAtrick never blocks service startup when API keys or optional integrations are missing. Start PAtrick first; if AI is not yet configured, your browser opens directly to **`/setup`** for 1-step hot-reload configuration (or click **Skip** to enter the workspace immediately). Optional settings (sources, workspaces, GitHub PR PAT, Feishu) live in **`/settings/*`**.

## English

### 1. Option A — One-Click Install (Recommended, Phase 1)

```sh
curl -fsSL https://raw.githubusercontent.com/AlphaStrategyAI/PAtrick/main/scripts/install.sh | sh
```

Or install from an existing local checkout:

```sh
bash scripts/install.sh --from-local .
```

What `install.sh` does:
- Detects OS/Arch (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`) and checks Node.js (`>= 22.13`). If missing or older, it downloads official portable Node into `~/.patrick/runtime/node` **without `sudo`**.
- Stages PAtrick under `~/.patrick/app`, installs pure JS/TS workspace deps & builds `@patrick/web` (skipping legacy Python Hub by default; pass `--with-hub` if needed), and installs `~/.local/bin/patrick`.
- Starts the background daemon cleanly (`PATRICK_AUTO_PORT=1`, automatically probing `7777..7797` if the default port is busy) and opens your browser to `/setup` (when unconfigured) or `/` (when ready).

### 2. Option B — macOS MenuBar `.app` / `.dmg` Visual Launcher (Phase 2)

Build a native Swift AppKit menu bar launcher (`PAtrick.app`, `LSUIElement` with no Dock clutter) and draggable `.dmg`:

```sh
npm run setup -- --skip-hub
npm run build:macos-app -- --bundle-runtime --dmg --ad-hoc-sign
```

See [`desktop/macos/README.md`](../../desktop/macos/README.md) for `--node-bin` and `--include-node-modules` packaging options. Drag `PAtrick.app` to `Applications` and double-click it:
- Automatically launches the single-process server, assigns a free loopback port, and opens `/setup` or `/` in your default browser.
- Menu bar controls: **Status**, **Open Workbench (`/`)**, **Setup & AI Configuration (`/setup`)**, **Restart Service**, **Start at Login** (toggles macOS `LaunchAgent`), **Open Markdown Workspace**, **Open Logs**, and **Quit PAtrick** (`SIGTERM` cleanup).

### 3. Option C — Developer Checkout & `patrick` CLI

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

### 4. Web Onboarding (`/setup`) & Hot-Reload Settings (`/settings/execution`)

1. **Required 1-step AI setup (`/setup`, skippable)**:
   - Choose **One-click adopt detected env / local CLI**, **API presets** (`OpenAI`, `Anthropic`, `DeepSeek`, `Gemini`, or custom OpenAI-compatible endpoint + API Key), or **Local Agent CLI / `pi-rpc` / `acp`** (`codex`, `grok`, `dsh`, `pi-rpc`).
   - Click **Test Connection** (`ok`, `invalid_key`, `quota_exceeded`, or `unreachable`).
   - Click **Save & Apply** — secrets are sealed inside `ConnectorCredentialStore` (`0600` outside SQLite) and hot-reloaded immediately by `WorkOrchestrator` and `ConsultationBackend` **with zero process restart**.
   - Click **Skip for now** at any time to manage Markdown docs directly (`Knowledge` / `Standards`) while a dismissible banner points back to `/setup`.
2. **Optional / L2 configurations live in `/settings/*`** (never block startup):
   - **Execution (`/settings/execution`)**: Hot-swap AI models/backends, reset Web config to `.env` fallback, and manage worktree/CLI modes anytime.
   - **Collection / Materials / Operation / Interaction / Preferences**: Configure approved project directories, RSS/web collectors, GitHub PR PAT (`GITHUB_TOKEN` UI fallback), and Feishu credentials when needed.

### 5. Optional `.env` Fallback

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

### 6. Back up & Login Autostart

```sh
patrick backup --keep 14                   # SQLite VACUUM INTO snapshot (mode 0600, excludes credentials/)
patrick autostart --install                # installs macOS LaunchAgent or Linux systemd user unit
npm run install:launchagent -- --install   # standalone macOS LaunchAgent installer
```

---

## 中文

### 1. 方案 A — 一键命令行安装（阶段一，推荐）

```sh
curl -fsSL https://raw.githubusercontent.com/AlphaStrategyAI/PAtrick/main/scripts/install.sh | sh
```

也可直接从本地已拉取的代码仓库安装：

```sh
bash scripts/install.sh --from-local .
```

`install.sh` 会自动完成：
- 检测宿主系统与架构及 Node.js（`>= 22.13`）；若缺失或版本过低，**免 `sudo`** 自动下载官方便携版 Node 到 `~/.patrick/runtime/node`。
- 部署应用到 `~/.patrick/app`，完成纯 JS 依赖安装与前端构建（默认跳过旧版 Hub；如需可传 `--with-hub`），并在 `~/.local/bin/patrick` 安装全局命令。
- 后台无阻塞拉起服务（开启 `PATRICK_AUTO_PORT=1`，`7777` 被占用时自动顺延至 `7778~7797`），并在默认浏览器中自动打开 **`/setup`**（未配置 AI 时）或 **`/`**（已就绪时）。

### 2. 方案 B — macOS 菜单栏 `.app` / `.dmg` 可视化安装器（阶段二）

编译零外部依赖的原生 Swift AppKit 菜单栏应用（`LSUIElement` 不占 Dock 栏）与拖拽 `.dmg` 安装包：

```sh
npm run setup -- --skip-hub
npm run build:macos-app -- --bundle-runtime --dmg --ad-hoc-sign
```

构建参数详见 [`desktop/macos/README.md`](../../desktop/macos/README.md)。拖入 `Applications` 后双击启动：
- 自动启动内嵌 PAtrick 单进程服务并分配空闲端口，拉起默认浏览器直达 `/setup` 或 `/`。
- 菜单栏控制项：**运行状态**、**打开工作台 (`/`)**、**初始引导与 AI 配置 (`/setup`)**、**重启服务**、**登录时自动启动（勾选 `LaunchAgent`）**、**打开 Markdown 工作区**、**打开运行日志**、**退出 PAtrick（发送 `SIGTERM` 优雅清理）**。

### 3. 方案 C — 源码仓库开发与统一 CLI（`patrick`）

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

### 4. Web 首屏引导（`/setup`）与热生效设置（`/settings/execution`）

1. **必要配置 1 步可视化完成（可跳过）**：
   - 在 `/setup` 中选择 **一键沿用已探测环境变量 / 本地 CLI**、**常用 API 预设**（`OpenAI` / `Anthropic` / `DeepSeek` / `Gemini` / 自定义兼容端点 + API Key），或 **本机 Coding Agent / `pi-rpc` / `acp`**（`codex` / `grok` / `dsh` / `pi-rpc`）。
   - 点击 **测试连接**：实时返回连通成功 / Key 无效 / 额度耗尽 (`QUOTA_EXCEEDED`) / 服务不可达。
   - 点击 **保存并立即生效**：密钥经 `0600` 权限独立凭据文件隔离保存（不明文进库），`WorkOrchestrator` 与 `ConsultationBackend` 下一次请求即刻热生效，**全程无需重启服务**。
   - 也可点击 **先跳过，稍后配置**，零阻断使用本地 **知识 / 标准** Markdown 工作台；未完成配置前工作台顶部会展示可关闭提示条。
2. **非必要配置统一后置到 `/settings/*`**：
   - **执行设置 (`/settings/execution`)**：内嵌与 `/setup` 相同的热生效卡片，可随时切换 AI 预设/模型或重置回环境变量默认。
   - **采集 / 资料 / 运维 / 交互 / 偏好设置**：工程仓库登记、GitHub PR 令牌、飞书机器人凭证均在需要时于对应设置页按需填入。

### 5. `.env` 回退与 v2-lite 内核基线

- 如仓库根目录存在 `.env`（建议 `chmod 600`），仍作为 Web 未配置时的环境回退默认生效；Web 保存的配置存储在单库 `patrick.db` 表 `local_runtime_settings` + `0600` 凭据库中并优先于环境变量。
- **统一工作区与内置 Markdown UI**：所有个人与项目笔记、标准、候选与案例以纯 `.md` 原稿保存在 `<数据目录>/workspace/`，自动同步至 SQLite `FTS5(trigram)`；Web 端 **知识 (Knowledge)** 与 **标准 (Standards)** 内置编辑、预览与**三方 Diff 合并**，无需 Obsidian。
- **双模 AI 执行与后验对账**：支持 `pi`（内置 `@earendil-works/pi-agent-core`）、`pi-rpc`/`acp`（+ `git worktree` 分支隔离）与 `http-llm` / `codex` / `grok` / `dsh`；遇到上游余额不足立即报错 `QUOTA_EXCEEDED` 并于 **Work → Why** 与 **Stats** 展示。

### 6. 备份与登录自启

```sh
patrick backup --keep 14                   # 使用 SQLite VACUUM INTO 在线快照（0600，跳过 credentials/）
patrick autostart --install                # 注册 macOS LaunchAgent 或 Linux systemd --user
npm run install:launchagent -- --install   # macOS 单独安装 LaunchAgent（日志位于 ~/Library/Logs/PAtrick/）
```

## Troubleshooting / 排查

| Symptom / 现象 | Check / 检查 |
| --- | --- |
| `node:sqlite` unavailable | Upgrade to Node `>= 22.13` (recommended `26.13+`), or set `PATRICK_SQLITE_DRIVER=better-sqlite3` |
| Port `7777` already in use | `PATRICK_AUTO_PORT=1` (default for `patrick start` / `.app`) automatically picks the next free port (`7777..7797`); check `patrick status` |
| Web opens on `/setup` | No AI backend configured yet — test & save a preset/CLI in 1 step (hot-reloads with no restart) or click **Skip** |
| Blank page at `/` | `npm run build -w @patrick/web`, or set `PATRICK_WEB_DIST` |
| Markdown edits show SHA-256 409 | External file changed on disk; reload disk `.md` or open 3-Way Diff to merge |
| Work stops with `QUOTA_EXCEEDED` | Upstream LLM quota/credits exhausted; check `/why` & Stats `spend_logs`, top up or switch model/backend in `/settings/execution` |
| PR not opened | PAT scope and repository in Settings; the PR scope approval needs a local confirm in the workbench |
