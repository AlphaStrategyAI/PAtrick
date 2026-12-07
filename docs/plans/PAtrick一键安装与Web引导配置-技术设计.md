# PAtrick 一键安装、Web 可视化引导与桌面启动器 — 技术设计文档

- **版本**：v1.0
- **日期**：2026-12-07
- **状态**：已定稿，按 Task 0 ~ Task 6 在分支 `feat/one-click-setup-and-desktop` 分步实现
- **关联文档**：
  - [产品设计文档：PAtrick 一键安装与 Web 引导配置](../requirements/PAtrick一键安装与Web引导配置-产品设计.md)
  - [PAtrick 轻量化架构演进（v2-lite）— 技术设计文档](./PAtrick轻量化架构演进-技术设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)

---

## 1. 总体架构设计

本方案（**阶段一 + 阶段二两阶段渐进式**）在完全兼容 v2-lite 内核的前提下，贯通 **命令行一键安装 → 端口自动顺延 & 无阻塞启动 → Web 首屏动态引导/热生效 → macOS 菜单栏 `.app/.dmg` 包装**：

```mermaid
flowchart TB
    subgraph launchers["安装与启动入口层 (Phase 1 & Phase 2)"]
        InstallSh["scripts/install.sh (便携 Node + 预构建包 + 注册 ~/.local/bin/patrick)"]
        PatrickCli["scripts/patrick-cli.mjs (start/stop/status/open/setup/doctor/autostart)"]
        MacApp["desktop/macos/PAtrickMenuBar.swift + build-macos-app.mjs (.app / .dmg)"]
    end

    subgraph webLayer["Web 可视化引导与设置层 (@patrick/web)"]
        SetupPage["/setup 页面 (AiSetupCard mode='onboarding' + 可跳过)"]
        Banner["SetupOnboardingBanner (未配置且未跳过时的温和顶部条)"]
        SettingsExec["/settings/execution 卡片 (AiSetupCard mode='settings' 热修改/重置)"]
    end

    subgraph serviceLayer["运行时热解析与 Setup API (apps/service)"]
        Server["server.ts (autoPortFallback + 挂载 setupRoutes)"]
        SetupRoute["routes/setup.ts (status / test-ai / save / clear / dismiss / adopt-env)"]
        LocalSetup["local-setup.ts (预设目录 + 环境探测 + 连通测试 + 动态后端解析)"]
        DynamicRt["local-runtime.ts + local-consultation-backend.ts + work-orchestrator.ts"]
    end

    subgraph storageLayer["安全存储层 (node:sqlite + 0600 CredentialStore)"]
        Mig34["0034_local_setup_config.sql (local_runtime_settings)"]
        CredStore["ConnectorCredentialStore (ai-backend:default -> conn_* mode 0600)"]
    end

    InstallSh --> PatrickCli
    MacApp --> PatrickCli
    PatrickCli -->|"就绪后打开浏览器 /setup 或 /"| webLayer
    SetupPage <-->|"HTTP + Origin Check"| SetupRoute
    SettingsExec <-->|"HTTP + Origin Check"| SetupRoute
    Banner <-->|"GET /api/v1/setup/status"| SetupRoute
    SetupRoute --> LocalSetup
    LocalSetup --> Mig34
    LocalSetup --> CredStore
    DynamicRt -->|"每次执行动态求值"| LocalSetup
    Server --> SetupRoute
```

---

## 2. 数据库与存储层设计

### 2.1 新增迁移：`0034_local_setup_config.sql`

```sql
CREATE TABLE local_runtime_settings (
  setting_key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
```

- **不可篡改原则**：不修改 `0002`~`0033`，在 [`packages/storage/migrations/manifest.json`](../../packages/storage/migrations/manifest.json) 末尾追加 `0034_local_setup_config.sql` 及其 SHA-256，并同步更新 `tests/integration/T02.test.ts` 的表名集合断言。
- **Key 约定**：
  - `ai_backend`：存储 `StoredAiBackendConfig`（`backend`: `pi | http-llm | pi-rpc | acp | codex | grok | dsh`，`presetId`, `provider`, `modelId`, `baseUrl`, `protocol`, `command`, `args`, **`credentialRef`（仅存不透明 `conn_*` 引用或 `null`，绝不存明文 API Key）**, `updatedAt`）。
  - `onboarding`：存储 `{ completedAt: string | null, dismissedAt: string | null }`。

### 2.2 API Key 的 `0600` 凭据隔离

- 用户通过 `PUT /api/v1/setup/ai` 传入 `apiKey` 时，调用 `connectorCredentials.putPersistent('ai-backend:default', Buffer.from(apiKey, 'utf8'))` 获得稳定引用 `conn_<hash>` 存入 `credentialRef`。
- 当后续更新仅改模型名或 Base URL 且未传新 `apiKey`（也未传 `clearApiKey: true`）时，自动保留已有 `credentialRef`。
- 当调用 `DELETE /api/v1/setup/ai` 或传 `clearApiKey: true` 时，删除对应 `conn_*` 凭据文件并清除设置行。

---

## 3. 服务层动态热生效与 Setup API

### 3.1 动态解析优先级（`apps/service/src/local-setup.ts`）

```text
resolveEffectiveWorkBackend / resolveEffectiveConsultationMode(db, credentials, env, explicitBackend):
  1. 若调用方在代码/测试中显式传了具体非 'auto' 的 backend 对象 → 优先返回（100% 兼容既有单测/集成测）
  2. 读取 SQLite local_runtime_settings['ai_backend'] → 若存在，按 credentialRef（及对应 env 回退）还原运行配置并立即返回
  3. 回退自动探测 env（PATRICK_BACKEND、httpLlmConfigFromEnv、piAgentConfigFromEnv）
  4. 均未配置 → 返回 null（服务正常启动与提供工作区能力，待用户在 Web 填入后下一次请求立刻生效）
```

### 3.2 热生效改造点

1. **`apps/service/src/local-consultation-backend.ts`**：
   - `LocalConsultationBackendOptions.backend` 与 `ConversationResponderOptions.backend` 支持 `LocalConsultationMode | (() => LocalConsultationMode | null)`。
   - 新增内部 `resolveMode()` 与动态模式构造：在 `preflight()`、`run()`、`respondToConversation()`、`tick()` 时实时求值；若仍为 `null`，`preflight()` 返回 `false`、`run()` 明确抛出 `AI_BACKEND_NOT_CONFIGURED`、`tick()` 安全跳过并返回 `0`。
2. **`apps/service/src/work-orchestrator.ts`**：
   - `LocalWorkOrchestratorOptions` 新增 `resolveDynamicBackend?: () => LocalWorkBackendConfig | null`。
   - `resolveBackend()` 在 `backendSpec.kind === 'auto'` 时优先调用 `resolveDynamicBackend?.()`，取到具体配置后按对应的 `pi-agent` / `http-llm` / `acp-rpc` / `local-cli` 分支构建执行器。
3. **`apps/service/src/local-runtime.ts`**：
   - 为 `createLocalWorkOrchestrator` 注入 `resolveDynamicBackend`。
   - **始终**挂载 `consultationBackend` 与 `conversationResponder`（传入动态 getter `() => resolveEffectiveConsultationMode(...)`），消除“启动时无 `.env` 导致后续永远无法开启对话”的静态缺陷。

### 3.3 Setup HTTP API（`apps/service/src/routes/setup.ts`）

仅当 `factory.ts` 收到本地托管 `setupContext` 时挂载，严格复用 `requireSession` + `assertWriteOrigin`：

| 接口 | 说明 | 核心响应字段 |
|---|---|---|
| `GET /api/v1/setup/status` | 获取引导状态与本机探测结果 | `{ needs_setup, dismissed, active_source, onboarding, ai, detected, presets, optional_integrations }` |
| `POST /api/v1/setup/test-ai` | 探测模型端点或本地 CLI 连通性 | `{ ok, status: 'ok' \| 'invalid_key' \| 'quota_exceeded' \| 'unreachable' \| 'invalid_config', provider, model, latency_ms, detail }` |
| `PUT /api/v1/setup/ai` | 保存配置、`0600` 写入 Key 并通知会话流刷新 | 返回更新后的最新 `SetupStatusDto` |
| `DELETE /api/v1/setup/ai` | 清除 Web 保存的配置与凭据（回退 env 或未配置） | 返回更新后的 `SetupStatusDto` |
| `POST /api/v1/setup/dismiss` | 标记“暂时跳过引导”（工作台主流程立即可用） | 返回更新后的 `SetupStatusDto` |
| `POST /api/v1/setup/adopt-env` | 将本机探测到的环境变量或已装 CLI 一键固化 | 返回更新后的 `SetupStatusDto` |

---

## 4. Web 前端视觉引导与设置页（`apps/web`）

1. **DTO 与 API 客户端（`apps/web/src/api/client.ts`）**：新增 `readSetupStatus`、`testSetupAi`、`saveSetupAi`、`clearSetupAi`、`dismissSetup`、`adoptEnvSetup`。
2. **复用配置组件（`apps/web/src/components/AiSetupCard.tsx`）**：
   - 支持 `mode: 'onboarding' | 'settings'`，内置中英双语。
   - **预设切换**：`OpenAI` / `Anthropic` / `DeepSeek` / `Gemini` / `自定义 OpenAI 兼容`，自动填充默认 `Base URL` 与推荐 `Model ID`，只需填入 API Key。
   - **本机命令行 / Agent 切换**：`pi-rpc` / `acp` / `codex` / `grok` / `dsh`，结合后台 `detected.clis` 显示已安装徽标。
   - **连通测试与保存反馈**：清晰展示 `QUOTA_EXCEEDED`、Key 校验失败或连接成功耗时。
3. **非阻塞首屏与路由嵌入**：
   - `/setup` 独立引导页（[`routes.tsx`](../../apps/web/src/app/routes.tsx)）：展示 1 步 AI 配置卡片 + 可选配置（数据源/PR Token/飞书）的延迟设置指引链接，不占用主导航 8 项与设置 6 项配额。
   - [`SetupOnboardingBanner.tsx`](../../apps/web/src/components/SetupOnboardingBanner.tsx)：挂载于 [`AppShell.tsx`](../../apps/web/src/app/AppShell.tsx) 主区域顶部，仅当 `needs_setup && !dismissed && pathname !== '/setup'` 时出现，支持直跳 `/setup` 或一键关闭。
   - [`SettingsGroup.tsx`](../../apps/web/src/features/settings/SettingsGroup.tsx)：在 `group === 'execution'` 时渲染 `<AiSetupCard mode="settings" />`，随时热修改。

---

## 5. 阶段一与阶段二安装/启动工具链

### 5.1 阶段一：一键安装脚本、统一 CLI 与自动开浏览器

1. **端口自动顺延（`apps/service/src/server.ts`）**：新增 `autoPortFallback?: boolean`（环境变量 `PATRICK_AUTO_PORT=1` 默认触发）：监听端口遇到 `EADDRINUSE` 时自动尝试 `+1` 到 `+20`，并在绑定后同步刷新 `listenerUrl` 与 `origin`（确保回环校验与 SSE 同源一致）。
2. **`scripts/patrick-cli.mjs`**：
   - 提供 `start [--background|--daemon]`、`stop`、`status [--json]`、`open`、`setup`、`doctor`、`backup`、`autostart [--print|--install|--uninstall]`。
   - 启动监听后若未带 `--no-open`，探测 `GET /api/v1/setup/status`，自动调用系统浏览器打开 `/setup`（待配置）或 `/`（已就绪）。
   - Linux 下 `autostart --install` 生成用户级 systemd 服务 `~/.config/systemd/user/patrick.service`；macOS 下复用 `scripts/install-launchagent.mjs`。
3. **`scripts/package-portable-runtime.mjs`**：将 `apps/service`、`apps/web/dist`、`packages`、`scripts`、`deploy`、`package.json`、`package-lock.json`、`upstream.lock.json` 打包成干净的可移植 `.tar.gz`（可选 `--include-node-modules`）并输出 `.sha256` 校验文件。
4. **`scripts/install.sh`**：
   - 自动检测宿主 OS/Arch 与本机 Node 版本（`< 22.13` 或缺失时免 `sudo` 下载官方 Node 到 `~/.patrick/runtime/node`）。
   - 支持从 Release Tarball、GitHub 源码包或 `--from-local <dir>` 安装至 `~/.patrick/app`，调用 `install-deps.mjs --skip-hub`，生成 `~/.local/bin/patrick` 可执行垫片，默认启动服务并打开引导浏览器（可用 `--no-start`、`--no-open`、`--dry-run` 控制）。

### 5.2 阶段二：原生 macOS 菜单栏 `.app` 与 `.dmg` 启动器

1. **`desktop/macos/PAtrickMenuBar.swift`**：
   - 零外部依赖的纯 AppKit + Foundation 菜单栏应用（`LSUIElement = true`）。
   - 启动时定位随包资源 `Contents/Resources/app` 与便携 Node `Contents/Resources/node/bin/node`（缺失时自动回退 `~/.patrick/app` 与系统/用户便携 Node），以托管子进程启动 `patrick-cli.mjs start --no-open`，等待 `/healthz` 后按 `/api/v1/setup/status` 自动拉起默认浏览器直达 `/setup` 或 `/`。
   - 提供双语状态菜单：**打开工作台**、**初始引导与 AI 配置**、**重启服务**、**登录时自动启动（勾选）**、**打开 Markdown 工作区**、**打开运行日志**、**退出 PAtrick（发送 SIGTERM 清理子进程）**。
2. **`scripts/build-macos-app.mjs`**：
   - 在 macOS 上用 `/usr/bin/swiftc -O -framework Cocoa` 编译生成 `PAtrick.app/Contents/MacOS/PAtrickMenuBar`、写入 `Info.plist`、支持 `--bundle-runtime` 打包运行包、`--node-bin` 嵌入便携 Node、`--ad-hoc-sign` 签名、以及 `--dmg` 通过 `hdiutil` 创建含 `Applications` 快捷方式的可视化拖拽 `.dmg`；同时提供 `--skip-compile` 供 Linux 下构建目录骨架与单测验证。

---

## 6. 分阶段实施路线（Task 0 ~ Task 6）

| 阶段 | 任务主题 | 核心交付物 | 验证门槛 |
|---|---|---|---|
| **Task 0** | 建分支与产品/技术设计文档 | Branch `feat/one-click-setup-and-desktop`、本双文档 | 提交并推送远端分支 |
| **Task 1** | 迁移 `0034` + 动态热生效 AI + Setup API | `0034_local_setup_config.sql`、`manifest.json`、`local-setup.ts`、`routes/setup.ts`、改造 `factory.ts`/`server.ts`/`local-runtime.ts`/`work-orchestrator.ts`/`local-consultation-backend.ts` | `lint`、`typecheck`、`local-setup.test.ts`、`setup-onboarding.test.ts`、`T02`/`T04`/引擎集成测全绿，提交推送 |
| **Task 2** | Web `/setup` 引导与 `/settings/execution` | `client.ts`、`AiSetupCard.tsx`、`SetupOnboardingBanner.tsx`、`routes.tsx`、`AppShell.tsx`、`SettingsGroup.tsx` | `lint`、`typecheck`、`@patrick/web` build、`setup-ui.test.tsx`、`T14`、`T08`/`T21` 全绿，提交推送 |
| **Task 3** | 阶段一一键安装器、统一 CLI 与自动开浏览器 | `server.ts` 端口顺延、`install-deps.mjs`、`dev-local.mjs`、`patrick-cli.mjs`、`package-portable-runtime.mjs`、`install.sh`、`package.json` | `bash -n`、`one-click-install.test.ts`（含离线安装+daemon 启停）、`install-deps`/`ops-scripts`/`T28` 全绿，提交推送 |
| **Task 4** | 阶段二 macOS 菜单栏 `.app`/`.dmg` 工具链 | `desktop/macos/PAtrickMenuBar.swift`、`desktop/macos/README.md`、`scripts/build-macos-app.mjs` | `lint`、`typecheck`、`desktop-macos.test.ts`（含 macOS 上真实 `swiftc` Mach-O 校验）全绿，提交推送 |
| **Task 5** | 快速开始文档与全量本地验收 | 更新 `docs/operations/local-quickstart.md` | 全套 `T00` / `unit` / `contract` / `recovery` / `integration` / `release-evidence` / `doctor` 全绿，提交推送 |
| **Task 6** | 合入 `main` 与 GitHub CI 双平台收敛 | `--no-ff` 合入 `main`、推送远端、监控与修复 CI | GitHub Actions `ci`（`ubuntu-latest` + `macos-latest` Node 26.13.0）全部 `success` |
