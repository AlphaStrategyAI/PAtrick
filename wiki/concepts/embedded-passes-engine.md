---
title: "内嵌单库 Passes 调度引擎"
category: concepts
updated: 2026-12-07
sources:
  - apps/service/src/local-engine.ts
  - apps/service/src/local-passes.ts
  - apps/service/src/local-runtime.ts
  - apps/service/src/server.ts
  - packages/storage/migrations/0033_v2_lite_core.sql
tags: [engine, passes, coordination, concurrency, causality]
---

# 内嵌单库 Passes 调度引擎

PAtrick 默认在单一 Node.js 进程和同一份 `patrick.db` 中运行事件驱动协调引擎，不再需要默认拉起外部 Python `agent-autoloop` Hub 进程（仅当显式配置 `PATRICK_HUB_MODE=managed` 或 `PATRICK_HUB_URL` 时兼容外部 Hub）。

## 1. 默认装配与回退逻辑

在 [server.ts](../../apps/service/src/server.ts) 与 [local-runtime.ts](../../apps/service/src/local-runtime.ts) 中：
- `options.hub === 'disabled'`：禁用 Hub。
- 传入外部 `LocalHubHandle` 实例、`PATRICK_HUB_URL` 或 `PATRICK_HUB_MODE=managed`：沿用 [local-hub-launcher.ts](../../apps/service/src/local-hub-launcher.ts) 拉起或连接外部 Hub（保留旧合约测试兼容）。
- **其他默认路径（`patrick start`、`npm start`、`PAtrick.app`）**：调用 [local-engine.ts](../../apps/service/src/local-engine.ts) 的 `createEmbeddedHub` 在单库中运行同步状态机。

## 2. 核心表与防重约束（`0033_v2_lite_core.sql`）

| 表名 | 设计要点 | 职责 |
|---|---|---|
| `local_events` | `seq` 自增主键 + `event_id` 唯一索引 + `hops` 跳数 | 事件去重与 8 跳熔断边界记录 |
| `local_runs` | **虚拟生成列 `active_key`** + **部分唯一索引 `idx_local_runs_active_key`** | 通过 SQLite 原生唯一索引保证同一 `(rule_name, subject)` 仅有一个活跃运行（`queued`/`claimed`/`awaiting_answer`） |
| `local_run_events` | `(run_id, event_seq)` 复合主键 | 将合并触发的多个事件关联至同一次 Run |
| `local_cards` | `state` / `choice` / `answer_text` | 人工问答与决定卡片持久化，挂起期间零进程消耗 |
| `local_timers` | `timer_key` 主键 + `fire_at` + `state` | 定时器唤醒调度 |
| `work_causality` | `work_id`, `generation`, `run_id`, `parent_trace_id`, `kind`, `actor` | 记录全链路决策、提问与结果因果时间线，暴露为 `/api/v1/work/:id/why` |

## 3. 单飞唤醒 `Passes` 与 `N+1` 优先准入

1. **单飞合并唤醒（[local-passes.ts](../../apps/service/src/local-passes.ts)）**：
   - `postEvent`、`submitAnswer`、`submitResult` 或定时触发会调用 `passes.wake()`。
   - 若当前没有 Pass 在执行，立即运行新一轮 Pass；若已有 Pass 正在推进，置位 `dirty` 标志等待当前 Pass 结束后合并重跑，避免并发状态竞争。
2. **`N+1` 槽位优先模型**：
   - 默认配额：**`N = 4` 个后台槽**（处理源码采集、变更同步等低优先级事件）+ **`1` 个保留高优槽**（`priority >= 10`，对应 `consultation.requested`、`answer.verified`、`evidence.ready`）。
   - 即使 4 个后台长耗时任务占满后台槽位，用户交互请求、人工回答恢复和证据就绪仍可立刻通过高优槽抢占启动，不会卡死工作流。
3. **8 跳防环（Circuit Breaker）与挂起语义**：
   - 连续由事件派生的 `hops > 8` 时拒绝继续扩散事件，防止自动循环失控。
   - 当 Run 调用 `result({ ask })` 请求人类判断时，事务内写入 `local_cards` 并把 Run 状态变为 `awaiting_answer`，**立即释放 Worker 槽位（零算力消耗）**；人类在 Web 或飞书作答后，同一事务将卡片答案写回并重新激活 Run。

参见：[v2-lite 轻量化演进架构](./v2-lite-architecture.md)、[双模 AI 执行底座与配额直报](./dual-mode-ai-execution.md)、[服务端路由与运行时装配](../modules/service-http-api.md)。
