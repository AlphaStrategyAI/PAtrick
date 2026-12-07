---
title: "Monorepo 工作区与包依赖拓扑"
category: modules
updated: 2026-12-07
sources:
  - package.json
  - tsconfig.json
  - apps/service/package.json
  - apps/web/package.json
  - packages/contracts/package.json
  - packages/domain/package.json
  - packages/storage/package.json
  - packages/executor/package.json
  - packages/host/package.json
  - packages/integrations/package.json
tags: [monorepo, workspaces, dependencies, layout]
---

# Monorepo 工作区与包依赖拓扑

PAtrick 使用 npm workspaces（配置见 [package.json](../../package.json) 中的 `"workspaces": ["apps/*", "packages/*"]`）。

## 1. Workspace 包职责与精确依赖关系

```mermaid
flowchart BT
    Contracts["@patrick/contracts (packages/contracts)"]
    Host["@patrick/host (packages/host)"]
    Executor["@patrick/executor (packages/executor)"]
    Storage["@patrick/storage (packages/storage)"]
    Domain["@patrick/domain (packages/domain)"]
    Integrations["@patrick/integrations (packages/integrations)"]
    Service["@patrick/service (apps/service)"]
    Web["@patrick/web (apps/web)"]

    Storage --> Contracts
    Domain --> Contracts
    Domain --> Storage
    Integrations --> Contracts
    Integrations --> Domain
    Integrations --> Storage
    Service --> Contracts
    Service --> Host
    Service --> Executor
    Service --> Integrations
    Service --> Storage
    Web --> Contracts
```

| 包名 / 目录 | 路径 | 对内部包的依赖 | 核心职责 |
|---|---|---|---|
| `@patrick/contracts` | [packages/contracts](../../packages/contracts) | 无 | 状态枚举、事件 Schema、资源校验与 OpenAPI 生成 |
| `@patrick/storage` | [packages/storage](../../packages/storage) | `@patrick/contracts` | `node:sqlite` 兼容层、`openDatabase` 迁移引擎、29 个 SQL 迁移、Blob 存储、Inbox/Outbox 与 Markdown 工作区索引 |
| `@patrick/domain` | [packages/domain](../../packages/domain) | `@patrick/contracts`, `@patrick/storage` | 领域规则（预算、咨询、委托、交付基准、标准采纳、通知、工单控制与续接） |
| `@patrick/executor` | [packages/executor](../../packages/executor) | 无 | AI 后端适配（`pi-agent`, `acp-rpc`, `http-llm`, `local-cli`）、`git worktree`、`quota.ts` 配额分类、进程树清理、MCP Bridge |
| `@patrick/host` | [packages/host](../../packages/host) | 无 | 宿主机凭据存储 (`0600`)、网络探测/VPN 策略解析与恢复辅助 |
| `@patrick/integrations` | [packages/integrations](../../packages/integrations) | `@patrick/contracts`, `@patrick/domain`, `@patrick/storage` | 外部连接器：Autoloop 端口/路由、Feishu HTTP/WS、Github PR/来源、网页/RSS/目录采集及旧版 Vault 兼容连接 |
| `@patrick/service` | [apps/service](../../apps/service) | 除 `web` 外全部服务侧包 | Hono HTTP + SSE 服务端、`Passes` 内嵌引擎、动态安装引导、本地守护组装 |
| `@patrick/web` | [apps/web](../../apps/web) | `@patrick/contracts` | React + Vite 前端工作台与 `/setup` 引导 |

## 2. 非 Workspace 根目录模块（切勿放入 `apps/` 或 `packages/`）

由于 `npm workspaces` 扫描 `apps/*` 与 `packages/*` 下所有目录作为 npm 包，非 JS/TS 子包不得放进这两个目录：

- [desktop/macos/](../../desktop/macos/README.md) — 原生 Swift macOS 菜单栏 `.app` 启动壳（`PAtrickMenuBar.swift`）
- [scripts/](../../scripts/patrick-cli.mjs) — 一键安装器、CLI、依赖管理、Wiki 校验与发布/验证脚本
- [deploy/](../../deploy/lib/deployment-templates.mjs) — 原生运行时发布模板、零虚拟机门禁、候选验签工具
- [skills/](../../skills/README.md) — 项目级 Agent Skills（`llmwiki` 与 `PAtrick-commit`）
- [wiki/](../index.md) — 编译期 LLM 架构知识库
- [docs/](../../docs/operations/local-quickstart.md) — 锁定基线设计 (`docs/designs/`)、产品/技术方案 (`docs/requirements/`, `docs/plans/`) 与操作文档 (`docs/operations/`)

参见：[架构全景](../overview.md)、[工程不变量、锁定资产与编码红线](../operations/invariants-and-guardrails.md)。
