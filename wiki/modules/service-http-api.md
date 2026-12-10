---
title: "服务端路由与运行时装配"
category: modules
updated: 2026-12-10
sources:
  - apps/service/src/server.ts
  - apps/service/src/factory.ts
  - apps/service/src/local-runtime.ts
  - apps/service/src/local-setup.ts
  - apps/service/src/routes/setup.ts
  - apps/service/src/routes/workspace-docs.ts
  - apps/service/src/routes/workspace-settings.ts
  - apps/service/src/routes/settings.ts
  - apps/service/src/settings/builtin.ts
  - apps/service/src/settings/delivery.ts
  - apps/service/src/settings/network.ts
  - packages/integrations/sources/github.ts
  - apps/service/src/routes/work.ts
  - apps/service/src/routes/spend.ts
tags: [service, hono, routes, api, sse]
---

# 服务端路由与运行时装配

`@patrick/service` 将 HTTP/SSE API（Hono）、静态前端托管、SQLite 调度循环和后台工作协程聚合成单一本地运行时进程。

## 1. 装配主链：`server.ts` → `factory.ts` → `local-runtime.ts`

1. [server.ts](../../apps/service/src/server.ts)（`startLocalServer`）：
   - 默认以 `PATRICK_PROFILE=local`、`PATRICK_HOST=127.0.0.1`、`PATRICK_PORT=7777`（`PATRICK_AUTO_PORT=1` 时向 `+20` 探测空闲端口）监听回环口。
   - 初始化 `<dataDir>`（`patrick.db`、`workspace/`、`credentials/`、`artifacts/`、`receipts/`、`ledger/`）；启用默认嵌入式 Hub（`createEmbeddedHub`）。`defaultWebDistDir()` 自动兼容 standalone 布局（`./web/dist`）与源码工作区（`../../web/dist`），`resolveStaticRoot()` 以四态机（`disabled | missing | invalid | ready`）托管静态前端并在仅缺前端资源的本机浏览器 HTML 导航时返回中文修复自检页（`serveWebRepairPage`）。同源运行时路径亦自适应解析 `./harness`、`./assets/vault-kit` 与 `./fixtures/evaluation/product/manifest.json`。
   - 作为独立主入口（`isDirectMain` 采用 `realpathSync` 判断以兼容 macOS `/var` 符号链接）运行时自动维护 `<dataDir>/runtime.json`。
2. [factory.ts](../../apps/service/src/factory.ts)（`createApp` / `createServiceRuntime`）：
   - 挂载通用核心路由及按需本地托管路由；维护任务/Worker 生命周期及优雅关停 (`drain`)。
3. [local-runtime.ts](../../apps/service/src/local-runtime.ts)：
   - 装配 `Passes` 单飞泵、Sources 收集、WorkOrchestrator、ConsultationBackend / ConversationResponder、PR 交付、飞书通道（未设 `PATRICK_FEISHU=off` 时），并将动态配置读取器注入执行器与咨询协程。

## 2. 路由模块索引

| 分组 | 关键路由文件与端点 | 职责与门禁要点 |
|---|---|---|
| **首屏引导与热设置** | [setup.ts](../../apps/service/src/routes/setup.ts)<br>`GET /api/v1/setup/status`<br>`POST /api/v1/setup/test-ai`<br>`PUT/DELETE /api/v1/setup/ai`<br>`POST /api/v1/setup/dismiss`<br>`POST /api/v1/setup/adopt-env` | 本机挂载。要求会话，写操作校验 Origin。测试连接返回 `ok`、`invalid_key`、`quota_exceeded`、`unreachable` 或 `invalid_config` |
| **Markdown 工作区设置** | [workspace-settings.ts](../../apps/service/src/routes/workspace-settings.ts)<br>`GET/PUT /api/v1/setup/workspace` | 本机挂载。查询当前目录和可用性，所有者可切换目录或恢复默认路径 |
| **Markdown 工作区** | [workspace-docs.ts](../../apps/service/src/routes/workspace-docs.ts)<br>`GET/PUT/DELETE /api/v1/workspace/doc`<br>`GET /api/v1/workspace/docs`<br>`GET /api/v1/workspace/search`<br>`POST /api/v1/workspace/diff`<br>`POST /api/v1/workspace/sync` | 对活动目录同步 FTS。原稿读写支持 `workspace_dir`、`workspace_identity` 前置条件及 `expected_sha256` 文件版本校验 |
| **工作、因果链与花费** | [work.ts](../../apps/service/src/routes/work.ts)、[spend.ts](../../apps/service/src/routes/spend.ts)、[work-controls.ts](../../apps/service/src/routes/work-controls.ts)、[work-scope.ts](../../apps/service/src/routes/work-scope.ts)<br>`GET /api/v1/work/:id/why`、`GET /api/v1/spend` | 查询项目与任务状态、停止控制、因果时间线 (`work_causality`) 与费用日志 (`spend_logs`) |
| **咨询与对话** | [consultations.ts](../../apps/service/src/routes/consultations.ts)、[consultation-commands.ts](../../apps/service/src/routes/consultation-commands.ts)、[conversations.ts](../../apps/service/src/routes/conversations.ts)、[answers.ts](../../apps/service/src/routes/answers.ts) | 人工问题卡片、人工回答提交与咨询调度 |
| **知识、标准与资料** | [knowledge.ts](../../apps/service/src/routes/knowledge.ts)、[standards.ts](../../apps/service/src/routes/standards.ts)、[sources.ts](../../apps/service/src/routes/sources.ts)、[edits.ts](../../apps/service/src/routes/edits.ts)、[vaults.ts](../../apps/service/src/routes/vaults.ts)、[learning-scope.ts](../../apps/service/src/routes/learning-scope.ts) | 标准采纳、来源采集与历史 Vault 读写边界 |
| **系统、设置、通知与推送** | [events.ts](../../apps/service/src/routes/events.ts)、[settings.ts](../../apps/service/src/routes/settings.ts)、[preferences.ts](../../apps/service/src/routes/preferences.ts)、[stats.ts](../../apps/service/src/routes/stats.ts)、[diagnostics.ts](../../apps/service/src/routes/diagnostics.ts)、[notifications.ts](../../apps/service/src/routes/notifications.ts)、[delegations.ts](../../apps/service/src/routes/delegations.ts)、[feishu.ts](../../apps/service/src/routes/feishu.ts)、[http.ts](../../apps/service/src/routes/http.ts) | 同源 SSE 事件流（`projection.updated`）、可信变更设置、飞书适配与健康诊断 |

GitHub 来源预览和采集共享固定的 GitHub REST 入口，分别编码仓库所有者和名称，读取已批准分支及目录范围内的对象。Vault 接通及换址复用设置核验、控制提案与变更回执，返回已登记设备映射。

GitHub PR 交付在生效前核验凭据和基准分支。普通本机的主机检查可读取已保存的内外网主机，发起无凭据并禁止重定向的 HTTPS HEAD 检查。网络修复、受控备份与恢复仍依赖设备登记。

参见：[零阻断启动、Web 引导与热生效配置](./../concepts/zero-block-onboarding.md)、[安全、信任边界与无虚拟机门禁](../concepts/security-and-trust-profiles.md)、[Web 前端工作台与导航契约](./web-workbench.md)。
