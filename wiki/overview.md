---
title: "PAtrick 架构全景与阅读指南"
category: overview
updated: 2026-12-10
sources:
  - apps/service/src/server.ts
  - apps/service/src/factory.ts
  - apps/service/src/local-runtime.ts
  - scripts/build-standalone.mjs
  - docs/plans/PAtrick轻量化架构演进-技术设计.md
  - docs/plans/PAtrick一键安装与Web引导配置-技术设计.md
  - docs/plans/PAtrick无虚拟机与安装阶段依赖管理-技术设计.md
  - docs/requirements/PAtrick零门槛安装与自愈体验优化-产品设计.md
  - docs/plans/PAtrick零门槛安装与自愈体验优化-技术设计.md
  - docs/plans/PAtrick-设置端到端验收与修复.md
  - docs/plans/PAtrick-AI连接与Markdown目录设置-技术设计.md
tags: [overview, architecture, v2-lite, onboarding]
---

# PAtrick 架构全景与阅读指南

PAtrick 是一个以**本机回环单进程、文件真源（Markdown First）、双模 AI 执行与人机协同**为核心的个人智能工作台与持续推进系统。

本 Wiki 按照 [`skills/llmwiki/SKILL.md`](../skills/llmwiki/SKILL.md) 规范从仓库源码与设计文档编译而来；后续代码每次变更前，编程 Agent 须遵循 [`AGENTS.md`](../AGENTS.md) 与 [`skills/patrick-commit/SKILL.md`](../skills/patrick-commit/SKILL.md) 同步维护本知识库。

---

## 1. 整体架构图

```mermaid
flowchart TB
    subgraph Launchers["零门槛入口与自包含运行时层 (Zero-Block Launch)"]
        InstallSh["scripts/install.sh (POSIX sh 原子安装/回滚) & install.ps1"]
        Standalone["build-standalone.mjs -> server.mjs + 闭合侧挂物料 (zero node_modules)"]
        PatrickCli["scripts/patrick-cli.mjs (start/repair/stop/status/doctor/autostart)"]
        MacApp["desktop/macos/PAtrickMenuBar.swift (.app / .dmg + 原生诊断)"]
    end

    subgraph Web["前端工作台 (@patrick/web)"]
        SetupUI["/setup 首屏 1 步 AI 引导 (折叠高级选项 + Test & Start / 可跳过)"]
        WorkspaceUI["Knowledge / Standards / 3-Way Diff"]
        WorkUI["Decisions / Work (Why 因果时间线) / Stats (spend_logs)"]
        SettingsUI["/settings/* (含 /settings/execution 热修改 AI)"]
    end

    subgraph Service["本地控制与调度面 (@patrick/service)"]
        HttpServer["server.ts (autoPortFallback + runtime.json + 4态静态自检页)"]
        Routes["routes/* (setup / workspace-docs / work / spend / settings / events)"]
        SetupDyn["local-setup.ts (动态热解析 AI + 探活 + 0600 凭据隔离)"]
        PassesEngine["local-passes.ts + local-engine.ts (同库单飞泵 + N+1 优先准入 + 8 跳熔断)"]
        Orch["work-orchestrator.ts & local-consultation-backend.ts"]
    end

    subgraph Storage["单库与文件真源 (@patrick/storage + @patrick/host)"]
        NodeSqlite["node-sqlite.ts (内置 node:sqlite + FTS5 trigram + WAL + SAVEPOINT)"]
        Migrations["migrations/0002..0034 (manifest.json SHA-256 锁定)"]
        MdStore["markdown-store.ts (活动目录 .md 原稿 + SHA-256 冲突锁 + LCS 3-Way Diff)"]
        CredStore["ConnectorCredentialStore (0600 凭据文件, 与 SQLite 隔离)"]
    end

    subgraph Executor["双模 AI 执行引擎 (@patrick/executor)"]
        PiAgent["pi-agent.ts (@earendil-works/pi-ai + pi-agent-core + JSONL 会话)"]
        AcpRpc["acp-rpc.ts (pi-rpc 0x0A LF JSONL + ACP JSON-RPC 2.0) & local-cli.ts"]
        Quota["quota.ts (HTTP 402/429 配额直报 QUOTA_EXCEEDED + 事后记账)"]
        Worktree["worktree.ts (git worktree 隔离 + .patrick-untrusted/input.json)"]
    end

    Launchers -->|"PATRICK_AUTO_PORT=1 + 检测 /api/v1/setup/status"| HttpServer
    Web <-->|"HTTP + SSE (/api/v1/events) + Origin Gate"| HttpServer
    HttpServer --> Routes
    Routes --> SetupDyn
    Routes --> MdStore
    Routes --> PassesEngine
    PassesEngine --> Orch
    Orch --> SetupDyn
    Orch --> Executor
    SetupDyn --> CredStore
    SetupDyn --> NodeSqlite
    PassesEngine --> NodeSqlite
    MdStore --> NodeSqlite
    NodeSqlite --> Migrations
```

---

## 2. 架构演进脉络（为什么今天长这样）

1. **v2 / v2.1 工程基线（`docs/designs/` 与 `0002`–`0030` 迁移）**：确立了 Fail-Closed 状态机、Passkey / Origin 门禁（`hardened` 模式）、可信变更凭证（`T03`）、GitHub PR 精确审批与交付（`T08`/`T12`）、飞书通道与单机恢复隔离门禁（`T22`/`T25`）。
2. **彻底去虚拟机与安装阶段依赖引擎（`0031`–`0032`）**：移除全部 Docker、Lima、来宾 VM 路径，写入 `isForbiddenVmArtifactPath` 准入门禁；引入 [install-deps.mjs](../scripts/install-deps.mjs) 与 [doctor.mjs](../scripts/doctor.mjs) 管理宿主机与 `<dataDir>/tools` 可选工具。详细信息见 [安全、信任边界与无虚拟机门禁](./concepts/security-and-trust-profiles.md)。
3. **v2-lite 轻量化演进（`0033_v2_lite_core.sql`）**：吸收 `agent-autoloop`、`deepseek-ai/dsh-superagent-prototype` 与 `earendil-works/pi` 的长处，并将核心需求收口为：
   - 统一 Markdown 工作区，默认使用 `<dataDir>/workspace/`，可在工作资料区设置中切换。内置原稿编辑与三路 Diff。
   - **新本机路径不再强制不可变撤回链、不设执行前硬预算预留** → 改用内嵌单库同步引擎 `Passes`（`N+1` 优先槽）、直连执行 + `QUOTA_EXCEEDED` 即时分类 + `spend_logs` 事后记账 + `/why` 因果时间线；
   - **默认 SQLite 切换为 Node 原生 `node:sqlite`**，免除日常运行期的 C++ 编译耦合。详情见 [v2-lite 轻量化演进架构](./concepts/v2-lite-architecture.md)。
4. **一键安装、Web 零阻断引导与 macOS 菜单栏桌面壳（`0034_local_setup_config.sql`）**：服务启动零阻塞（无 `.env`/API Key 亦秒级就绪）、端口自动顺延、Web `/setup` 1 步配置实时热生效、可选集成后置 `/settings/*`，以及阶段一 CLI / 阶段二原生 Swift `PAtrick.app`。详情见 [零阻断启动、Web 引导与热生效配置](./concepts/zero-block-onboarding.md)。

[设置验收清单](../docs/plans/PAtrick-设置端到端验收与修复.md)覆盖六组设置、首次引导和应用后的任务、采集、文件读写及通知行为。
5. **零门槛安装与自愈体验优化（P0/P1/P2）**：[build-standalone.mjs](../scripts/build-standalone.mjs) 生成零 `node_modules` 的自包含单文件运行时与闭合侧挂物料，配合 `--standalone` `.app`/`.dmg`、Windows `install.ps1` ZIP 入口、双平台双击启动器与 GitHub Release 流水线（[release-desktop.yml](../.github/workflows/release-desktop.yml)）；源码模式下 `install-deps.mjs` 具备深层能力探测、直接驱动 `vite/bin/vite.js`、受限 `--ignore-scripts` 降级与 `patrick repair` 自愈。详情见 [一键安装、CLI 与 macOS 菜单栏启动器](./modules/installer-cli-and-macos-app.md)。

---

## 3. 核心概念与模块导航

### 核心概念（Concepts）
- [v2-lite 轻量化演进架构](./concepts/v2-lite-architecture.md) — 核心设计取舍与三大上游开源项目借鉴落地
- [内嵌单库 Passes 调度引擎](./concepts/embedded-passes-engine.md) — `local-passes.ts` + `local-engine.ts` 单库协调、`N+1` 优先槽与 `why` 因果链
- [文件真源 Markdown 工作区与三路 Diff](./concepts/file-first-markdown-workspace.md) — `.md` 真源、FTS5 trigram 检索、SHA-256 乐观锁与监听机制
- [双模 AI 执行底座与配额直报](./concepts/dual-mode-ai-execution.md) — `pi-agent-core`、`acp`/`pi-rpc`、`git worktree` 与 `QUOTA_EXCEEDED`
- [安全、信任边界与无虚拟机门禁](./concepts/security-and-trust-profiles.md) — `local` vs `hardened`、凭据 `0600` 隔离、不可信数据隔离与 Zero-VM 检查
- [零阻断启动、Web 引导与热生效配置](./concepts/zero-block-onboarding.md) — L0/L1/L2 分层配置、`/setup` 引导与无需重启的热切换

### 代码模块（Modules）
- [Monorepo 工作区与包依赖拓扑](./modules/monorepo-packages.md) — 8 个 npm workspace 包及周边目录职责边界
- [SQLite 存储、node:sqlite 与迁移体系](./modules/storage-and-migrations.md) — `node:sqlite` 适配、`DQS=0` 单引号规则与 `0002`–`0034` 迁移锁机制
- [服务端路由与运行时装配](./modules/service-http-api.md) — `server.ts` / `factory.ts` / `local-runtime.ts` 与全部 HTTP/SSE 路由清单
- [Web 前端工作台与导航契约](./modules/web-workbench.md) — React + Vite 页面结构、`navigation.ts` 8+6 契约与双语体系
- [一键安装、CLI 与 macOS 菜单栏启动器](./modules/installer-cli-and-macos-app.md) — `install.sh`、`patrick` CLI 与 `PAtrickMenuBar.swift`

### 工程红线与研发流程（Operations）
- [工程不变量、锁定资产与编码红线](./operations/invariants-and-guardrails.md) — 改代码前必须核对的红线清单
- [测试矩阵、发布证据与双平台 CI](./operations/testing-and-ci.md) — Node 26 `erasableSyntaxOnly`、本地验收命令与 GitHub Actions 矩阵
