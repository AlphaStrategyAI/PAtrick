---
title: "Web 前端工作台与导航契约"
category: modules
updated: 2026-12-10
sources:
  - apps/web/src/app/navigation.ts
  - apps/web/src/app/routes.tsx
  - apps/web/src/app/AppShell.tsx
  - apps/web/src/api/client.ts
  - apps/web/src/components/AiSetupCard.tsx
  - apps/web/src/components/setup.css
  - apps/web/src/components/SetupOnboardingBanner.tsx
  - apps/web/src/components/MarkdownWorkspacePanel.tsx
  - apps/web/src/features/settings/MarkdownWorkspaceSettings.tsx
  - apps/web/src/components/ThreeWayDiffViewer.tsx
  - apps/web/src/components/WorkWhySection.tsx
  - apps/web/src/components/SpendSummaryCard.tsx
  - apps/web/src/features/settings/SettingsGroup.tsx
  - apps/web/src/features/settings/WorkMaterials.tsx
  - apps/web/src/features/settings/AccountPreferences.tsx
  - apps/web/src/features/settings/FeishuSetup.tsx
  - apps/web/src/features/settings/GithubDeliverySettings.tsx
  - apps/web/src/features/collection/CollectionPage.tsx
tags: [web, react, navigation, ui, i18n, onboarding]
---

# Web 前端工作台与导航契约

`@patrick/web` 基于 React、React Router、TanStack Query 与 Vite 构建，支持实时服务（Loopback 回环 Origin 校验）和离线演示两种运行模式。

## 1. 受测试保护的导航 8+6 契约（`navigation.ts`）

在 [navigation.ts](../../apps/web/src/app/navigation.ts) 中，导航条数量与顺序受到 `tests/unit/T14.test.ts` 与 `tests/unit/T28.test.ts` 保护，**不得随意增减主导航与设置主页分组**：

- **主导航（8 项）**：`/decisions`、`/work`、`/standards`、`/knowledge`、`/delegations`、`/system`、`/stats`、`/settings`。
- **设置分组（6 项）**：`/settings/collection`（采集）、`/settings/materials`（资料目录）、`/settings/execution`（执行与模型）、`/settings/operation`（运维与 GitHub PAT）、`/settings/interaction`（飞书交互）、`/settings/preferences`（偏好）。
- **独立引导直达路由（`/setup`）**：在 [routes.tsx](../../apps/web/src/app/routes.tsx) 中注册为直达页面，**不占用**主导航 8 项与设置 6 项配额。

## 2. 核心新增与增强 UI 组件

| 组件 / 文件 | 挂载位置 | 功能说明 |
|---|---|---|
| [AiSetupCard.tsx](../../apps/web/src/components/AiSetupCard.tsx) & [setup.css](../../apps/web/src/components/setup.css) | `/setup`（`mode="onboarding"`）与 [SettingsGroup.tsx](../../apps/web/src/features/settings/SettingsGroup.tsx) `group === 'execution'`（`mode="settings"`） | 统一双模热配置卡：服务商小白提示、渐进折叠 `<details data-testid="setup-advanced-options">`（`onboarding` 非 `custom` 默认收起模型/地址/协议/引擎）、一键沿用探测环境、云端预设（OpenAI / Anthropic / DeepSeek / Gemini / 自定义兼容）、本机 CLI / `pi-rpc` / `acp`，以及 **「测试并开始使用 / Test & Start」**（`runTestAndSaveAi` 确保先测试成功再保存热生效） |
| [SetupOnboardingBanner.tsx](../../apps/web/src/components/SetupOnboardingBanner.tsx) | [AppShell.tsx](../../apps/web/src/app/AppShell.tsx) 主视图顶部 | 仅当 `needs_setup && !dismissed && pathname !== '/setup'` 时展示，可直跳 `/setup` 或一键暂时跳过 |
| [MarkdownWorkspaceSettings.tsx](../../apps/web/src/features/settings/MarkdownWorkspaceSettings.tsx) | `/settings/materials` | 查看 Markdown 保存目录，填写现有目录的绝对路径或恢复默认值。目录切换即时生效 |
| [WorkMaterials.tsx](../../apps/web/src/features/settings/WorkMaterials.tsx) | `/settings/materials` | 入口连接本机工作目录登记、采集频率和启停管理。Vault 初始化后通过一个向导确认已登记设备，也可将已连接的 Vault 指向新目录 |
| [GithubDeliverySettings.tsx](../../apps/web/src/features/settings/GithubDeliverySettings.tsx) | `/settings/operation` | 配置 GitHub PR 投递仓库、基准分支与 PAT，支持停用和重启后重新启用 |
| [MarkdownWorkspacePanel.tsx](../../apps/web/src/components/MarkdownWorkspacePanel.tsx) & [ThreeWayDiffViewer.tsx](../../apps/web/src/components/ThreeWayDiffViewer.tsx) | `KnowledgePage` 与 `StandardsPage` | 无需 Obsidian 直接新建/编辑 `.md` 原稿、全文检索、提示 SHA-256 `409` 并发冲突并执行三方 Diff 比对与合并 |
| [WorkWhySection.tsx](../../apps/web/src/components/WorkWhySection.tsx) | `WorkDetail` | 展示 `/api/v1/work/:id/why` 因果推演时间线与 `QUOTA_EXCEEDED` 配额告警 |
| [SpendSummaryCard.tsx](../../apps/web/src/components/SpendSummaryCard.tsx) | `StatsPage` | 展示基于 `spend_logs` 的模型消费统计与配额错误记录 |

## 3. API 客户端与双语字体约定

- [client.ts](../../apps/web/src/api/client.ts) 封装 AI 设置、Markdown 目录与原稿、工作因果链和支出接口。原稿请求携带打开时的目录，目录变化时编辑器保留草稿。
- 中英双语包分别位于 `apps/web/src/i18n/zh.json` 与 `en.json`；内置本地 font 资产（`Inter`、`Noto Sans SC`）与 `T14` 视觉锁定兼容。
- 已认证工作台会加载账户语言和动效偏好。多窗口更新时仅重提用户实际更改的字段，保留其他窗口已保存的偏好。

参见：[零阻断启动、Web 引导与热生效配置](../concepts/zero-block-onboarding.md)、[工程不变量、锁定资产与编码红线](../operations/invariants-and-guardrails.md)。
