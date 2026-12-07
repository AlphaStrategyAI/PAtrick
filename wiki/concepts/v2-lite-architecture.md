---
title: "v2-lite 轻量化演进架构"
category: concepts
updated: 2026-12-07
sources:
  - docs/plans/PAtrick轻量化架构演进-技术设计.md
  - docs/requirements/PAtrick轻量化架构演进-产品设计.md
tags: [architecture, v2-lite, design-decisions]
---

# v2-lite 轻量化演进架构

v2-lite 是 PAtrick 从“重型多进程/多库隔离/外部依赖协同”向“单机零外部重依赖轻量工作台”演进的核心架构基线（对应迁移 [0033_v2_lite_core.sql](../../packages/storage/migrations/0033_v2_lite_core.sql)）。

## 1. 核心需求基线收敛（v2-lite 关键决策）

基于产品与工程基线收敛，v2-lite 对早期 heavy 方案作出了四项明确裁剪：

1. **统一单一资料工作区（取消个人/公司硬隔离）**：个人与项目/组织资料统一以普通 `.md` 原稿存放于 `<dataDir>/workspace/`，不再强迫维护独立 Vault 或跨库隔离边界。
2. **新本机路径不再依赖不可变撤回链**：日常协作、本地工作区与对话不再围绕重型历史撤回链展开，仅保留既有 `T22` 恢复/兼容测试所需的历史模块契约（参见 [工程不变量、锁定资产与编码红线](../operations/invariants-and-guardrails.md)）。
3. **内置 Markdown 工作区（彻底去掉强 Obsidian 依赖）**：由 [markdown-store.ts](../../packages/storage/src/markdown-store.ts) 直接托管原稿读写、`FTS5(trigram)` 全文检索、SHA-256 并发写锁与 [ThreeWayDiffViewer](../../apps/web/src/components/ThreeWayDiffViewer.tsx) 三方对比；用户仍可随时用任意外部编辑器（含 Obsidian）打开同一目录。
4. **取消执行前硬预算预留与结算**：执行模型之前不再锁死预算余额；采用“直接调用 + 上游 `402/429` 配额异常立即报错 `QUOTA_EXCEEDED` + 事后记录 `spend_logs`”模型（参见 [双模 AI 执行底座与配额直报](./dual-mode-ai-execution.md)）。

## 2. 吸收的三家架构长处

| 借鉴源 | 吸收的机制 | 在 PAtrick 中的落地点 |
|---|---|---|
| `agent-autoloop` | 文件真源、等待人工恢复期间零算力挂起、8 跳防环、种子混沌仿真 | [embedded-passes-engine.md](./embedded-passes-engine.md)、[local-engine-sim.test.ts](../../tests/unit/local-engine-sim.test.ts) |
| `dsh-superagent-prototype` | 单飞合并唤醒 `Passes` 泵、`N+1` 人类优先通道、三方 Diff、不可信输入文件化、结构化因果链 `why` | [local-passes.ts](../../apps/service/src/local-passes.ts)、[work_causality](../../packages/storage/migrations/0033_v2_lite_core.sql)、[WorkWhySection.tsx](../../apps/web/src/components/WorkWhySection.tsx) |
| `earendil-works/pi` | 纯 JS/TS `@earendil-works/pi-ai` + `pi-agent-core` 工具循环、JSONL 分支会话、严格 `0x0A` (`\n`) 分帧 `pi-rpc` | [pi-agent.ts](../../packages/executor/src/backends/pi-agent.ts)、[acp-rpc.ts](../../packages/executor/src/backends/acp-rpc.ts) |

## 3. 五层精简运行模型

```text
1. 存储零编译: node:sqlite (node-sqlite.ts) 默认承载 patrick.db
2. 知识文件化: <dataDir>/workspace/*.md 原稿 <-> docs_fts(trigram) + 3-Way Diff
3. 调度单进程: server.ts -> local-passes.ts + local-engine.ts 同库事务推动 Runs
4. 执行双模态: 内置 pi-agent-core 工具循环 + 外部 ACP/pi-rpc/CLI + git worktree
5. 启动零阻塞: /setup 1步可视热配置 + /settings/* 后置扩展 + 自动顺延端口与开浏览器
```

相关阅读：[架构全景](../overview.md)、[内嵌单库 Passes 调度引擎](./embedded-passes-engine.md)、[SQLite 存储、node:sqlite 与迁移体系](../modules/storage-and-migrations.md)。
