# Local quick start / 本机快速开始

PAtrick's local profile runs the service, embedded single-DB `Passes` coordination engine, file-first Markdown workspace, and the web workbench in one Node.js process on loopback (`PATRICK_PROFILE=local`, the default for `npm start`). It requires no Docker, Lima, Obsidian, or external Python coordinator, and uses Node's built-in `node:sqlite` driver with zero native C++ addons. The hardened profile keeps its Passkey and Origin rules unchanged.

## English

### 1. Install, check, and download dependencies

```sh
npm run setup
npm run doctor
```

`npm run setup` runs directly on your host (no Docker or Lima needed). It checks Node and system tools (`npm`, `tar`, `git`), installs workspace dependencies cleanly with zero mandatory native C++ compilation (`node:sqlite` is built into Node >= 22.13 / 24+ / 26+), and builds the web workbench. Pass `--with-hub` if you explicitly want to download and SHA-256-verify the legacy pinned Autoloop Hub archive, `--with-cli codex,dsh` or `--with-feishu` to install optional tools into non-root `<data-dir>/tools` without modifying `package-lock.json`, or `--check` for a read-only audit.

`npm run doctor` is read-only. It checks Node (>= 22.13; 26.13+ is the declared CI line), built-in `node:sqlite` availability (and optional `better-sqlite3` when `PATRICK_SQLITE_DRIVER=better-sqlite3`), the web build, a writable data directory + `<data-dir>/workspace/` Markdown directory, installed AI backends (`pi-agent-core`, `http-llm`, `pi-rpc`/`acp`, `codex`, `grok`, `dsh`), and summarizes `PATRICK_*` settings. Secrets are reported as `set` or `unset` only. It exits non-zero only on hard failures (unsupported Node, broken SQLite driver, unwritable data dir).

### 2. Configure (optional `.env`)

`npm start` loads `.env` from the repository root if it exists. Keep it out of version control and `chmod 600` it.

```sh
# Local trust: loopback owner session, no Passkey ceremony (default for npm start)
PATRICK_PROFILE=local
PATRICK_HOST=127.0.0.1
PATRICK_PORT=7777
# PATRICK_DATA_DIR=~/.patrick/local        # single patrick.db, workspace/*.md, credentials

# SQLite driver: built-in node:sqlite by default (no native bindings required)
# PATRICK_SQLITE_DRIVER=node               # node | better-sqlite3

# Embedded single-DB engine by default (Passes loop + N+1 slot admission inside patrick.db)
# PATRICK_HUB_MODE=embedded                # embedded | managed
# PATRICK_HUB_URL=http://127.0.0.1:PORT    # optional external legacy Hub override

# AI backend: dual-mode pi-agent-core + ACP/pi-rpc or direct HTTP / CLI
# PATRICK_BACKEND=pi                       # pi | http-llm | pi-rpc | acp | codex | grok | dsh
PATRICK_MODEL_BASE_URL=https://api.openai.com/v1
PATRICK_MODEL_ID=gpt-4o-mini
PATRICK_MODEL_TOKEN=...
# PATRICK_MODEL_API=openai-chat|openai-responses|anthropic
# PATRICK_MODEL_TOKEN_ENV=MY_KEY_VAR       # read the key from another variable
# OPENAI_API_KEY / ANTHROPIC_API_KEY also work as fallbacks

# Optional ACP / pi-rpc / coding-agent worktree options
# PATRICK_ACP_COMMAND="pi --mode rpc"
# PATRICK_PI_RPC_COMMAND="pi --mode rpc"
# PATRICK_WORKTREE_ISOLATE=true            # isolate repo runs in git worktree branches

# GitHub PR delivery with a personal access token
# Preferred: paste the PAT in Settings (stored under the data dir, mode 0600).
# GITHUB_TOKEN=...                         # env fallback, e.g. for headless runs

# Optional: Feishu / Lark (notifications, decision cards, answers)
# FEISHU_APP_ID=...
# FEISHU_APP_SECRET=...
# or put the same two lines in ~/.patrick/secrets/feishu.env (PATRICK_FEISHU_CREDENTIALS_FILE overrides the path)
```

Notice the v2-lite model execution baseline:
- **Unified Workspace (`.md` source of truth)**: Personal and project notes, standards, candidates, and cases live together under `<data-dir>/workspace/` as plain Markdown files synced into SQLite `FTS5(trigram)`. Use **Knowledge** or **Standards** in the web workbench (or any external Markdown editor) to edit raw `.md`, search full text, inspect SHA-256 optimistic lock conflicts, and apply 3-way diffs—no Obsidian installation required.
- **Direct Execution + Post-Hoc Spend**: Models run without pre-execution hard budget reservations. Token usage and cost record post-hoc into `spend_logs` (`/api/v1/spend` and the **Stats** page), while upstream quota exhaustion immediately raises `QUOTA_EXCEEDED` cleanly inside **Work → Why** (`/api/v1/work/:id/why`).

### 3. Run

```sh
npm start
```

Open `http://127.0.0.1:7777`. On first run the service initializes the single `patrick.db` with WAL + `PRAGMA synchronous = NORMAL` and creates `<data-dir>/workspace/`. Use **Knowledge** / **Standards** to create or edit Markdown files directly, or add an approved project directory under **Settings → Collection** to trigger coding/drafting work via `pi-agent-core` / `ACP` (`git worktree`-isolated when running repository edits). Inspect causal traces under `/api/v1/work/:id/why` and model spend under **Stats** (`/api/v1/spend`).

For hot reload use `npm run dev` (service plus Vite on `http://localhost:5173`).

### 4. Back up

```sh
npm run backup:local -- --keep 14
```

Uses SQLite `VACUUM INTO` (works natively with zero C++ addons on `node:sqlite`) to snapshot `patrick.db` (and `answers.sqlite` if present) into `<data-dir>/backups/` as `<name>-<UTC time>.<ext>` with mode 0600, pruning beyond `--keep` (default 14, `0` keeps all). Plain `.md` files live directly under `<data-dir>/workspace/` and can be archived or Git-backed anytime. It deliberately does not copy `credentials/`; back those up separately if you need them. Options: `--data-dir`, `--out`.

### 5. Start at login (macOS)

```sh
npm run install:launchagent                    # prints the plist, changes nothing
npm run install:launchagent -- --install       # writes ~/Library/LaunchAgents and loads it
npm run install:launchagent -- --uninstall
```

It is a user-level LaunchAgent (no root). The plist carries no secrets; keep them in `.env` or Settings. Logs go to `~/Library/Logs/PAtrick/`. Options: `--label`, `--host`, `--port`, `--data-dir`, `--node`, `--no-load`.

## 中文

### 1. 安装、检查与依赖下载

```sh
npm run setup
npm run doctor
```

`npm run setup` 直接在宿主机运行（无需 Docker、Lima 或 Obsidian）：检查 Node 与系统工具（`npm`、`tar`、`git`）、安装纯 JS/TS 工作区依赖（默认采用 Node 原生内置 `node:sqlite`，**零必须的 C++ 原生编译模块**），并构建 Web 工作台。仅当你显式需要旧版独立进程 Hub 时才需传入 `--with-hub`；传入 `--with-cli codex,dsh` 或 `--with-feishu` 可将可选工具装入 `<数据目录>/tools`（不改写 `package-lock.json`），传入 `--check` 为只读检查。

`npm run doctor` 为只读检查：验证 Node 版本（>= 22.13；CI 声明版本为 26.13+）、内置 `node:sqlite` 可用性、前端构建产物、数据目录与 `<数据目录>/workspace/` Markdown 工作区可写性、AI 后端（`pi-agent-core`、`http-llm`、`pi-rpc`/`acp`、`codex`、`grok`、`dsh`）及 `PATRICK_*` 配置摘要。密钥仅展示“已设置/未设置”。

### 2. 配置（可选 `.env`）

`npm start` 会自动加载仓库根目录 `.env`（请勿提交到 Git，建议 `chmod 600`）。完整示例见上方英文配置段，核心配置如下：

- **本机单进程内核**：`PATRICK_PROFILE=local`（默认），`PATRICK_SQLITE_DRIVER=node`（默认 `node:sqlite`），`PATRICK_HUB_MODE=embedded`（默认在 `patrick.db` 内部运行同库同步 `Passes` 循环与 `N+1` 槽位准入，无需再拉起外部 Python Hub 进程；如需兼容旧模式可设为 `managed` 或配置 `PATRICK_HUB_URL`）。
- **统一工作区与内置 Markdown UI**：所有个人与项目笔记、标准、候选与案例以纯 `.md` 原稿保存在 `<数据目录>/workspace/`，自动同步至 SQLite `FTS5(trigram)` 全文检索索引；Web 端 **知识 (Knowledge)** 与 **标准 (Standards)** 内置原文编辑、预览、SHA-256 并发冲突提示与**三方 Diff 比对/合并**，无需 Obsidian。
- **双模 AI 执行与后验对账**：`PATRICK_BACKEND` 支持 `pi`（内置 `@earendil-works/pi-agent-core`）、`pi-rpc`/`acp`（外部 Coding Agent 子进程 + `git worktree` 分支隔离）或 `http-llm` / `codex` / `grok` / `dsh`。不设执行前硬预算预留；调用后记录 `spend_logs`（在 **统计 Stats** 与 `/api/v1/spend` 查看），遇到上游余额不足时立即报错 `QUOTA_EXCEEDED` 并在任务详情的 **因果链路 (/why)** 中醒目展示。
- **GitHub PR / 飞书（可选）**：可在工作台 **设置** 中填入 GitHub PAT（写权限 `contents`、`pull_requests`）与飞书应用凭证。

### 3. 运行

```sh
npm start
```

浏览器打开 `http://127.0.0.1:7777`。首次启动会初始化单一 `patrick.db`（WAL + `PRAGMA synchronous = NORMAL`）与 `<数据目录>/workspace/` 目录。可在工作台 **知识 / 标准** 中直接创建和编辑 `.md` 原稿，或在 **设置 → 采集** 登记工程目录驱动任务执行，通过 `/api/v1/work/:id/why` 与 `/api/v1/spend` 随时追踪因果原因与花费。热更新开发使用 `npm run dev`。

### 4. 备份

```sh
npm run backup:local -- --keep 14
```

使用 SQLite 原生 `VACUUM INTO`（零原生模块依赖）将 `patrick.db` 在线快照写入 `<数据目录>/backups/`，权限 0600，按 `--keep` 自动清理旧备份。`<数据目录>/workspace/` 下的 `.md` 原稿可直接用任意工具或 Git 归档携带。不会复制 `credentials/`。

### 5. 登录自启（macOS）

```sh
npm run install:launchagent
npm run install:launchagent -- --install
npm run install:launchagent -- --uninstall
```

默认只打印 plist；`--install` 写入 `~/Library/LaunchAgents` 并加载，仅用户级，无需 root；plist 不含密钥。日志位于 `~/Library/Logs/PAtrick/`。

## Troubleshooting / 排查

| Symptom / 现象 | Check / 检查 |
| --- | --- |
| `node:sqlite` unavailable | Upgrade to Node `>= 22.13` (recommended `26.13+`), or set `PATRICK_SQLITE_DRIVER=better-sqlite3` |
| Blank page at `/` | `npm run build -w @patrick/web`, or set `PATRICK_WEB_DIST` |
| Markdown edits show SHA-256 409 | External file changed on disk; reload disk `.md` or open 3-Way Diff to merge |
| Work stops with `QUOTA_EXCEEDED` | Upstream LLM quota/credits exhausted; check `/why` & Stats `spend_logs`, top up or switch model/backend |
| PR not opened | PAT scope and repository in Settings; the PR scope approval needs a local confirm in the workbench |
