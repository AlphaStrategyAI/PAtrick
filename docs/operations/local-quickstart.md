# Local quick start / 本机快速开始

PAtrick's local profile runs the service, the pinned Autoloop Hub and the workbench on one machine, bound to loopback only. It needs no Alpaca account and no Passkey ceremony: the loopback owner is trusted (`PATRICK_PROFILE=local`, the default for `npm start`). The hardened profile keeps its Passkey and Origin rules unchanged.

## English

### 1. Install, check, and download dependencies

```sh
npm run setup
npm run doctor
```

`npm run setup` runs directly on your host (no Docker or Lima needed). It checks Node and system tools (`npm`, `tar`, `git`), installs/rebuilds workspace packages and `better-sqlite3`, builds the web workbench, and downloads and SHA-256-verifies the pinned Autoloop Hub into `<data-dir>/autoloop-hub-src`. Pass `--with-cli codex,dsh` or `--with-feishu` to install optional CLI/Feishu packages into non-root `<data-dir>/tools` without modifying `package-lock.json`, or `--check` for a read-only audit.

`npm run doctor` is read-only. It checks Node (>= 22 works, 26.13+ is the declared line), the native `better-sqlite3` module, the web build, a writable data directory, the pinned Hub files, the `codex`, `grok` and `dsh` CLIs, and summarizes `PATRICK_*` settings. Secrets are reported as `set` or `unset` only. It exits non-zero only on hard failures (old Node, broken native module, unwritable data dir, mismatched Hub pin).

### 2. Configure (optional `.env`)

`npm start` loads `.env` from the repository root if it exists. Keep it out of version control and `chmod 600` it.

```sh
# Local trust: loopback owner session, no Passkey ceremony (default for npm start)
PATRICK_PROFILE=local
PATRICK_HOST=127.0.0.1
PATRICK_PORT=7777
# PATRICK_DATA_DIR=~/.patrick/local        # databases, artifacts, credentials

# AI backend, option A: direct HTTP LLM (OpenAI-compatible or Anthropic)
PATRICK_MODEL_BASE_URL=https://api.openai.com/v1
PATRICK_MODEL_ID=gpt-4o-mini
PATRICK_MODEL_TOKEN=...
# PATRICK_MODEL_API=openai-chat|openai-responses|anthropic
# PATRICK_MODEL_TOKEN_ENV=MY_KEY_VAR       # read the key from another variable
# OPENAI_API_KEY / ANTHROPIC_API_KEY also work as fallbacks

# AI backend, option B: a local CLI (codex, grok or dsh on PATH, already logged in)
# PATRICK_BACKEND=codex                    # http-llm | codex | grok | dsh; unset = auto

# GitHub PR delivery with a personal access token
# Preferred: paste the PAT in Settings (stored under the data dir, mode 0600).
# GITHUB_TOKEN=...                         # env fallback, e.g. for headless runs

# Optional: Feishu / Lark (notifications, decision cards, answers)
# FEISHU_APP_ID=...
# FEISHU_APP_SECRET=...
# or put the same two lines in ~/.patrick/secrets/feishu.env (PATRICK_FEISHU_CREDENTIALS_FILE overrides the path)

# Optional: external Hub instead of the managed pinned one
# PATRICK_HUB_URL=http://127.0.0.1:PORT
# PATRICK_HUB_OWNER_KEY / PATRICK_HUB_SOURCE_KEY / PATRICK_HUB_WORKER_KEY
# PATRICK_AUTOLOOP_SRC=/path/to/agent-autoloop   # reuse a pinned checkout
```

The PAT needs `contents` and `pull_requests` write on the one repository you choose in Settings. PAtrick opens one proposal branch and PR per piece of work and reads it back to verify.

### 3. Run

```sh
npm start
```

Open `http://127.0.0.1:7777`. On first run the service creates the data directory and clones the pinned Hub (`git` and network needed once). Add an approved work directory under **Settings → Collection**, write or edit a Markdown file there, and the work appears under **Ongoing**. Decisions land in **Needs decision**.

For hot reload use `npm run dev` (service plus Vite on `http://localhost:5173`).

### 4. Back up

```sh
npm run backup:local -- --keep 14
```

Takes an online `better-sqlite3` snapshot of `patrick.db` and `answers.sqlite` into `<data-dir>/backups/` as `<name>-<UTC time>.<ext>` with mode 0600 and prunes beyond `--keep` (default 14, `0` keeps all). It is safe while the service runs. It deliberately does not copy `credentials/`; back those up separately if you need them. Options: `--data-dir`, `--out`.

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

`npm run setup` 直接在宿主机运行（无需 Docker 或 Lima）：会检查 Node 与系统工具（`npm`、`tar`、`git`）、安装或重建工作区依赖与原生 `better-sqlite3`、构建 Web 工作台，并下载及 SHA-256 校验固定版本的 Autoloop Hub 到 `<数据目录>/autoloop-hub-src`。传入 `--with-cli codex,dsh` 或 `--with-feishu` 可将可选 CLI / 飞书 SDK 安装到无 root 权限的 `<数据目录>/tools`（不改写 `package-lock.json`），传入 `--check` 只读检查而不下载或写盘。

`npm run doctor` 只读检查：Node（22 及以上可用，声明版本为 26.13+）、原生 `better-sqlite3`、前端构建、数据目录可写、固定版本的 Hub 文件、`codex`/`grok`/`dsh` 命令行，以及 `PATRICK_*` 设置摘要。密钥只显示“已设置/未设置”。只有硬性故障（Node 过旧、原生模块无法加载、数据目录不可写、Hub 固定版本不一致）才返回非零退出码。

### 2. 配置（可选 `.env`）

`npm start` 会读取仓库根目录的 `.env`。请勿提交到版本库，并设置 `chmod 600`。配置项见上方英文示例：

- **本机信任**：`PATRICK_PROFILE=local`（`npm start` 默认），仅监听回环地址，无需 Passkey，也无需 Alpaca。
- **AI 后端 A（HTTP）**：`PATRICK_MODEL_BASE_URL`、`PATRICK_MODEL_ID`、`PATRICK_MODEL_TOKEN`，也可使用 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`。
- **AI 后端 B（本机命令行）**：PATH 中已登录的 `codex`、`grok` 或 `dsh`；可用 `PATRICK_BACKEND` 指定，不设置则自动选择。
- **GitHub PR 交付**：在**设置**中粘贴个人访问令牌（PAT，保存在数据目录，权限 0600），或用 `GITHUB_TOKEN` 作为后备。PAT 需要目标仓库的 `contents` 与 `pull_requests` 写权限。
- **飞书（可选）**：`FEISHU_APP_ID` 与 `FEISHU_APP_SECRET`，或写入 `~/.patrick/secrets/feishu.env`。

### 3. 运行

```sh
npm start
```

打开 `http://127.0.0.1:7777`。首次启动会创建数据目录并克隆固定版本的 Hub（需要 `git` 和网络，仅一次）。在**设置 → 采集**登记获准工作目录，在其中新增或修改 Markdown 文件，任务会出现在**正在进行**，需要你判断的取舍出现在**待决定**。热更新开发使用 `npm run dev`。

### 4. 备份

```sh
npm run backup:local -- --keep 14
```

对 `patrick.db` 与 `answers.sqlite` 做在线快照，写入 `<数据目录>/backups/`，权限 0600，并按 `--keep` 保留最新份数（默认 14，`0` 为全部保留）。服务运行时可安全执行。不会复制 `credentials/`，如需请单独备份。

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
| `better-sqlite3` fails to load | `npm ci` or `npm rebuild better-sqlite3`; `npm run doctor` |
| Blank page at `/` | `npm run build -w @patrick/web`, or set `PATRICK_WEB_DIST` |
| First start hangs on Hub | `git` and network for the one-time clone, or set `PATRICK_AUTOLOOP_SRC` |
| No AI judgment | `npm run doctor` model backend line; set `PATRICK_MODEL_TOKEN` or install a CLI |
| PR not opened | PAT scope and repository in Settings; the PR scope approval needs a local confirm in the workbench |
