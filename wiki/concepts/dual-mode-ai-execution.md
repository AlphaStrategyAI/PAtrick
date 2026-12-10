---
title: "双模 AI 执行底座与配额直报"
category: concepts
updated: 2026-12-10
sources:
  - packages/executor/src/backends/pi-agent.ts
  - packages/executor/src/backends/acp-rpc.ts
  - packages/executor/src/backends/http-llm.ts
  - packages/executor/src/backends/local-cli.ts
  - packages/executor/harness/mcp-server.ts
  - packages/executor/src/quota.ts
  - packages/executor/src/worktree.ts
  - apps/service/src/work-orchestrator.ts
  - apps/service/src/local-consultation-backend.ts
  - apps/service/src/local-setup.ts
  - tests/unit/local-cli-executor.test.ts
tags: [executor, pi-agent, acp, pi-rpc, quota, worktree]
---

# 双模 AI 执行底座与配额直报

PAtrick 的 AI 执行层同时面向“内置轻量工具循环（纯 JS/TS 无子进程）”与“外部 Coding Agent / CLI 工具”两类场景，并完全由 [work-orchestrator.ts](../../apps/service/src/work-orchestrator.ts) 与 [local-consultation-backend.ts](../../apps/service/src/local-consultation-backend.ts) 通过动态解析配置驱动。

## 1. 四类后端适配路径

| 后端标识 | 实现模块 | 工作机制 |
|---|---|---|
| `pi` | [pi-agent.ts](../../packages/executor/src/backends/pi-agent.ts) | 默认内置模式：基于 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` 运行多轮工具循环；持久化 `<dataDir>/sessions/<workId>.jsonl` 分支会话；提供只读工作区检索/读文档工具 |
| `pi-rpc` / `acp` | [acp-rpc.ts](../../packages/executor/src/backends/acp-rpc.ts) | 启动外部支持 `pi --mode rpc`（严格按 `0x0A` LF 字节分帧 JSONL，避免 `U+2028`/`U+2029` 断帧）或标准 ACP `stdio` JSON-RPC 2.0（`initialize → session/new → session/prompt`）的 Agent 进程 |
| `codex` / `grok` / `dsh` | [local-cli.ts](../../packages/executor/src/backends/local-cli.ts) + `backends/{codex,grok,dsh}.ts` | 探测和执行沿用配置的命令，优先保留现有 PATH，再搜索受管工具目录、常见用户安装位置和 Homebrew。以参数数组运行并通过受限 MCP Bridge 交互 |
| `http-llm` | [http-llm.ts](../../packages/executor/src/backends/http-llm.ts) | 直接调用 `openai-chat` / `openai-responses` / `anthropic` REST 接口，用于直连提问、轻量咨询与连通性探活 |

Web 配置选定的协议同时用于 API 连接测试和工作执行。Pi 保留模型目录的能力与定价，并在显式选择协议时使用对应的 SDK 流。一次咨询中的 Markdown 只读工具绑定目录版本，切换目录后新请求使用新目录。

复用 DSH 登录时，执行器把本机 CLI 管理的 `.credentials.yaml` 复制到临时 DSH 目录，并为这次执行启用文件凭据服务。隔离配置沿用 headless 和本机全局配置中的默认模型和模型供应商。MCP 辅助进程对未实现的方法返回标准 JSON-RPC 错误，使 DSH 能完成可选功能探查。浏览器探针用版本命令核对可执行文件，咨询运行时验证凭据及模型可用性。

## 2. 仓库隔离（`git worktree`）与不可信输入边界

- [worktree.ts](../../packages/executor/src/worktree.ts) 在涉及目标工程目录的代码任务中，优先创建独立 `git worktree`（`<dataDir>/worktrees/<safeWorkId>`；非 Git 目录时安全降级为隔离目录副本），防止 Agent 在主工作区污染未审阅更改，并提供 `diff()` 与 `cleanup()`。
- **Prompt / 数据隔离**：外部仓库信息、采集内容或用户原始文本一律写入 `.patrick-untrusted/input.json` 并包裹边界标签，不直接拼接到系统 Prompt 或 Shell 命令参数中。

## 3. 无事前预算锁：直连执行 + `QUOTA_EXCEEDED` + 事后 `spend_logs`

1. **取消事前预算预留**：v2-lite 移除了“先冻结模拟金额再扣款”的前置锁，任何已配妥的模型均可直接发起推理。
2. **精准配额报错（[quota.ts](../../packages/executor/src/quota.ts)）**：
   - `classifyQuotaError(err, provider)` 精确识别 HTTP `402` 及携带余额/配额语义的 `429` 或报错文本（`insufficient_quota`、`credit balance is too low`、`exceeded your current quota`、`余额不足`、`配额不足` 等），统一抛回 `QuotaExceededError`（`code = 'QUOTA_EXCEEDED'`）。
   - 该错误会穿透至工作状态、因果日志表 `work_causality` 并在前端 [WorkWhySection.tsx](../../apps/web/src/components/WorkWhySection.tsx) 醒目提示。
3. **事后对账记账**：每次调用无论成功或失败均汇总 `input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`cost_micros`、`status` 写入 `spend_logs`，供 `GET /api/v1/spend` 与 **Stats** 页面审计。

参见：[v2-lite 轻量化演进架构](./v2-lite-architecture.md)、[内嵌单库 Passes 调度引擎](./embedded-passes-engine.md)、[零阻断启动、Web 引导与热生效配置](./zero-block-onboarding.md)。
