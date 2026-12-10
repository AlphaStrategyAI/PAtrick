---
title: "零阻断启动、Web 引导与热生效配置"
category: concepts
updated: 2026-12-10
sources:
  - apps/service/src/local-setup.ts
  - apps/service/src/routes/setup.ts
  - apps/service/src/server.ts
  - apps/service/src/local-runtime.ts
  - apps/service/src/work-orchestrator.ts
  - apps/service/src/local-consultation-backend.ts
  - apps/web/src/components/AiSetupCard.tsx
  - apps/web/src/components/setup.css
  - apps/web/src/components/SetupOnboardingBanner.tsx
  - tests/e2e/settings-execution.spec.ts
  - packages/storage/migrations/0034_local_setup_config.sql
tags: [onboarding, setup, hot-reload, port-fallback, l0-l1-l2]
---

# 零阻断启动、Web 引导与热生效配置

为了彻底解决“用户未先填 `.env` 就无法启动或必须重启进程”的摩擦，PAtrick 将配置按 L0 / L1 / L2 三层解耦。

## 1. L0 / L1 / L2 配置分层模型

| 层级 | 配置项范围 | 产品与运行行为 |
|---|---|---|
| **L0（零配置默认）** | `PATRICK_PROFILE=local`、回环端口 `7777`（占用自动顺延至 `7778..7797`）、`~/.patrick/local`、统一工作区 `workspace/`、单库 `patrick.db`、`node:sqlite`、内嵌 `Passes` 引擎 | 无需用户输入任何环境变量或手工初始化，秒级启动并写出 `<dataDir>/runtime.json` |
| **L1（Web 首屏最小引导，可跳过）** | **AI 模型后端**：① 一键沿用已探测到的环境 Key 或本机 CLI（`codex`/`grok`/`dsh`/`pi`）；② API 预设（OpenAI / Anthropic / DeepSeek / Gemini / 自定义兼容端点 + API Key）；③ 本地 Agent CLI / `pi-rpc` / `acp` | [AiSetupCard.tsx](../../apps/web/src/components/AiSetupCard.tsx) 提供小白提示、渐进折叠 `<details data-testid="setup-advanced-options">`（`onboarding` 非 `custom` 默认收起模型/地址/协议/引擎，`custom` 与 `settings` 默认展开）及主按钮 **「测试并开始使用 / Test & Start」**（`runTestAndSaveAi` 复用同一份 payload 先 `testSetupAi` 仅当 `res.ok === true` 后才 `saveSetupAi` 并实时热生效）；点击 **“先跳过”** 可零阻断使用 Markdown 工作台 |
| **L2（非必要配置后置 `/settings/*`）** | 采集源 (`/settings/collection`)、Markdown 保存目录和工作资料 (`/settings/materials`)、执行模型切换 (`/settings/execution`)、GitHub PAT & 主机 (`/settings/operation`)、飞书 (`/settings/interaction`)、偏好 (`/settings/preferences`) | 按需在设置页补齐 |

## 2. 动态热生效解析优先级（`local-setup.ts`）

在 [local-setup.ts](../../apps/service/src/local-setup.ts) 中，`resolveEffectiveWorkBackend` 与 `resolveEffectiveConsultationMode` 按以下固定优先级实时求值：

1. **代码/测试显式传参**：若调用方在 `createServiceRuntime` / `startLocalServer` 中显式传入非 `'auto'` 的 `backend` 对象 → 最优先使用（保持全部集成测试行为不变）。
2. **Web 保存配置（[0034_local_setup_config.sql](../../packages/storage/migrations/0034_local_setup_config.sql) `local_runtime_settings['ai_backend']`）**：读取 JSON 元数据并通过 `credentialRef` 从 `0600` 凭据库恢复 API Key，**下次请求直接生效**。
3. **环境变量探测回退**：读取 `.env` / 进程中的 `PATRICK_BACKEND`、`PATRICK_MODEL_*`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`PATRICK_PI_RPC_COMMAND` 等。
4. **均未配置**：返回 `null`；此时服务端与工作区正常启动且 `/api/v1/setup/status` 返回 `needs_setup: true`，仅 AI 执行/咨询返回明确提示或等待配置。

为支持无 `.env` 启动后在运行期热切通，[local-runtime.ts](../../apps/service/src/local-runtime.ts) **始终挂载**动态评估回调到 [local-consultation-backend.ts](../../apps/service/src/local-consultation-backend.ts) 与 [work-orchestrator.ts](../../apps/service/src/work-orchestrator.ts)。

连接测试匹配表单的协议、地址和模型。API 密钥可来自表单、同一服务基址的保存配置或匹配的环境变量。CLI 成功表示配置命令通过版本检查，登录状态在执行时校验。

切换本机协议时重新输入该协议对应的服务命令。保存过的 ACP 参数逐项还原，含空格的参数保持为同一个参数。清除 Web 配置后，表单和后续调用一起回退到环境探测到的配置。

## 3. 自动端口顺延、元数据、诊断修复页与自动开浏览器

1. **端口顺延（`autoPortFallback`）**：[server.ts](../../apps/service/src/server.ts) 开启 `PATRICK_AUTO_PORT=1` 后，遇 `EADDRINUSE` 自动递增探测 `port..port+20` 并同步更新实际 `listenerUrl` 与 `origin`，确保本地鉴权与 SSE 同源一致。
2. **四态静态前端检查与安全自检页**：`resolveStaticRoot()` 区分 `disabled | missing | invalid | ready`；仅当非显式禁用、`missing`、`localControlTrust === true` 且为本地 `GET /` 或 `GET /setup` 主文档 HTML 导航（`Accept` 含 `text/html` 且 `q > 0`、`!Sec-Fetch-Mode || navigate`）时返回 `200` 中文自检页（提示运行 `npm run setup -- --repair`，带 `no-store` / `Vary` / `nosniff` 且不泄露路径或凭据）；`/api/*`、`/healthz`、`HEAD` 与非 HTML 请求维持既有路由契约。
3. **`runtime.json` 状态文件**：CLI 直接启动或桌面壳运行时会将 `{ pid, url, origin, host, port, dataDir, startedAt }` 原子写入 `<dataDir>/runtime.json`（退出时比对 PID 清理），供 `patrick status`、`patrick stop` 与 `PAtrick.app`（严格匹配 `pid`）使用。
4. **智能跳转打开浏览器**：CLI 与 `PAtrick.app` 就绪后请求 `/api/v1/session/local` → `GET /api/v1/setup/status`：若 `needs_setup && !dismissed`，直接拉起浏览器前往 `<url>/setup`；否则直达 `<url>/`。

参见：[架构全景](../overview.md)、[服务端路由与运行时装配](../modules/service-http-api.md)、[一键安装、CLI 与 macOS 菜单栏启动器](../modules/installer-cli-and-macos-app.md)。
