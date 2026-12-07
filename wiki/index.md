# PAtrick LLM Wiki 目录索引 (`wiki/index.md`)

这是面向 PAtrick 编程 Agent 与开发者的结构化架构知识库索引，遵循 Karpathy LLM Wiki 模式（规范见 [`skills/llmwiki/SKILL.md`](../skills/llmwiki/SKILL.md)，提交同步规范见 [`skills/patrick-commit/SKILL.md`](../skills/patrick-commit/SKILL.md)）。

**建议新接手 Agent 阅读顺序**：[`AGENTS.md`](../AGENTS.md) → [架构全景](./overview.md) → [工程红线](./operations/invariants-and-guardrails.md) → 目标修改模块页面 → 引用的真实源码文件。

---

## 全景与演进日志（Entry & Log）

- [PAtrick 架构全景与阅读指南](./overview.md) — 单进程全链路 Mermaid 架构图、v2.1 → v2-lite → Phase 1/2 演进脉络与全局导航
- [Wiki 维护与变更日志](./log.md) — 按时间倒/正序追加记录的所有 `init` / `ingest` / `commit-sync` / `lint` 操作流水

## 核心架构概念（Concepts）

- [v2-lite 轻量化演进架构](./concepts/v2-lite-architecture.md) — 四大核心需求裁剪与从 `agent-autoloop`/`dsh`/`pi` 吸收的设计模式
- [内嵌单库 Passes 调度引擎](./concepts/embedded-passes-engine.md) — `local-passes.ts` + `local-engine.ts` 单库协调、`N+1` 优先准入、8 跳防环与 `why` 因果链
- [文件真源 Markdown 工作区与三路 Diff](./concepts/file-first-markdown-workspace.md) — `<dataDir>/workspace/` 原稿真源、`FTS5(trigram)` 检索、SHA-256 并发锁与 macOS 监听策略
- [双模 AI 执行底座与配额直报](./concepts/dual-mode-ai-execution.md) — `pi-agent-core` 工具循环、`acp`/`pi-rpc`、`git worktree`、`QUOTA_EXCEEDED` 与事后 `spend_logs`
- [安全、信任边界与无虚拟机门禁](./concepts/security-and-trust-profiles.md) — `local` vs `hardened`、凭据 `0600` 隔离、Origin 校验与 Zero-VM 发布拦截
- [零阻断启动、Web 引导与热生效配置](./concepts/zero-block-onboarding.md) — L0/L1/L2 分层配置、`/setup` 1 步热生效与自动端口顺延/浏览器打开

## 模块与代码地图（Modules）

- [Monorepo 工作区与包依赖拓扑](./modules/monorepo-packages.md) — 8 个 npm workspace 包依赖关系与根目录工程布局（含 `desktop/`, `scripts/`, `skills/`）
- [SQLite 存储、node:sqlite 与迁移体系](./modules/storage-and-migrations.md) — 内置 `node:sqlite` 适配、`DQS=0` 单引号 SQL、`WAL_REQUIRED` 与 `0002`–`0034` 不可篡改迁移链
- [服务端路由与运行时装配](./modules/service-http-api.md) — `server.ts` / `factory.ts` / `local-runtime.ts` 与全量 25 个 Hono HTTP/SSE 路由清单
- [Web 前端工作台与导航契约](./modules/web-workbench.md) — React + Vite 页面结构、`navigation.ts` 8+6 契约、`/setup` 引导与内置 Markdown/Diff/Why UI
- [一键安装、CLI 与 macOS 菜单栏启动器](./modules/installer-cli-and-macos-app.md) — `install.sh`、`patrick` CLI、便携归档包及 Swift AppKit `PAtrick.app`/`.dmg` 构建器

## 工程规范与运维（Operations）

- [工程不变量、锁定资产与编码红线](./operations/invariants-and-guardrails.md) — 只读锁定资产清单、Node 26 `erasableSyntaxOnly`、macOS `realpathSync` 入口与 ESLint 10 规则
- [测试矩阵、发布证据与双平台 CI](./operations/testing-and-ci.md) — 全套本地验收命令、GitHub Actions `ubuntu-latest` + `macos-latest` 矩阵及平台条件测试
