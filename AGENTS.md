# AGENTS.md — PAtrick 编程 Agent 架构准则与工作规范

PAtrick 是一个本地优先、单进程运行的个人智能工作台（Node.js `>= 22.13` / CI `26.13.0` + Hono + 内置 `node:sqlite` + React Workbench + 双模 AI 执行底座 + 原生 macOS 菜单栏启动壳）。

---

## 1. 先读架构知识库（`wiki/` — 由 `llmwiki` Skill 生成与维护）

动手阅读或修改代码前，**请先阅读本仓库内置的架构 Wiki**，不要仅凭零散源码猜测设计意图：

- **知识库总入口**：[`wiki/index.md`](wiki/index.md) · [`wiki/overview.md`](wiki/overview.md)
- **核心架构概念**：
  - [v2-lite 轻量化演进架构](wiki/concepts/v2-lite-architecture.md)
  - [内嵌单库 Passes 调度引擎](wiki/concepts/embedded-passes-engine.md)
  - [文件真源 Markdown 工作区与三路 Diff](wiki/concepts/file-first-markdown-workspace.md)
  - [双模 AI 执行底座与配额直报](wiki/concepts/dual-mode-ai-execution.md)
  - [安全、信任边界与无虚拟机门禁](wiki/concepts/security-and-trust-profiles.md)
  - [零阻断启动、Web 引导与热生效配置](wiki/concepts/zero-block-onboarding.md)
- **模块地图**：
  - [Monorepo 工作区与包依赖拓扑](wiki/modules/monorepo-packages.md)
  - [SQLite 存储、node:sqlite 与迁移体系](wiki/modules/storage-and-migrations.md)
  - [服务端路由与运行时装配](wiki/modules/service-http-api.md)
  - [Web 前端工作台与导航契约](wiki/modules/web-workbench.md)
  - [一键安装、CLI 与 macOS 菜单栏启动器](wiki/modules/installer-cli-and-macos-app.md)
- **工程红线与测试矩阵**：
  - [工程不变量、锁定资产与编码红线](wiki/operations/invariants-and-guardrails.md)
  - [测试矩阵、发布证据与双平台 CI](wiki/operations/testing-and-ci.md)

本知识库按 Karpathy LLM Wiki 三层结构（`raw sources` → `wiki/` → schema）组织，生成与维护规程定义在 [`skills/llmwiki/SKILL.md`](skills/llmwiki/SKILL.md)。

---

## 2. 强制提交规范：每次提交代码前必须调用 `patrick-commit` Skill

**强制要求（Mandatory Before Every `git commit`）**：

任何编程 Agent 在向 PAtrick 仓库执行 `git commit` 之前，**必须先读取并执行项目技能 [`skills/patrick-commit/SKILL.md`](skills/patrick-commit/SKILL.md)**：

1. 检查 `git status --short` 与 `git diff` 变更范围，按 `patrick-commit` 中的变更影响映射表定位受影响的 `wiki/` 页面与 `AGENTS.md` 条目；
2. 遵循 [`skills/llmwiki/SKILL.md`](skills/llmwiki/SKILL.md) 同步更新相应文档（修正概念、模块、路由、YAML `sources:`、`updated:` 日期，以及必要时新增页面并在 [`wiki/index.md`](wiki/index.md) 登记）；
3. 向 [`wiki/log.md`](wiki/log.md) 追加一条 `## [YYYY-MM-DD] commit-sync | <摘要>` 记录；
4. 若修改涉及架构原则、Monorepo 包边界、受保护不变量、迁移编号、Node/TS 运行约束、验证命令或本地 Skills，同步精简更新本 `AGENTS.md`；
5. 提交前必须通过 `npm run lint:wiki`、`npm run lint`、`npm run typecheck` 及对应测试，并将更新后的 `wiki/` 与 `AGENTS.md` 一并纳入本次提交。

---

## 3. 核心架构设计准则（10 条工程原则）

1. **宿主机单进程与零虚拟机（Zero-VM）基线**：
   默认在单一 Node.js 回环进程（`PATRICK_PROFILE=local`）内运行服务、调度、存储与 Web 托管，彻底禁止重新引入 Docker、Lima 或来宾 VM；打包与准入层（[deployment-templates.mjs](deploy/lib/deployment-templates.mjs)）会直接拒绝相关构件。
2. **严格的 Monorepo 分层与 Workspace 边界**：
   遵循 [package.json](package.json) `workspaces: ["apps/*", "packages/*"]` 与依赖拓扑：`contracts`/`host`/`executor` 无内部反向依赖，`storage` → `domain` → `integrations` → `service` 单向聚合，前端 `web` 仅依赖 `contracts`。非 JS/TS 子项目（例如原生 Swift 菜单栏代码 [desktop/macos/](desktop/macos/README.md)）**严禁**放入 `apps/` 或 `packages/`。
3. **Node 26+ 原生 Type-Stripping（`erasableSyntaxOnly`）**：
   Node `26.0.0+` 已移除 `--experimental-transform-types`。**禁止**在后端/共享包/脚本中使用构造器参数属性（`constructor(readonly x: T)`）、`enum`、运行时 `namespace` 或传递 `--experimental-transform-types`；CLI 与服务主入口检测（`isEntrypoint` / `isDirectMain`）必须对 `process.argv[1]` 与 `import.meta.url` 使用 `realpathSync()` 以兼容 macOS `/var` → `/private/var` 符号链接。
4. **默认 `node:sqlite` 与不可篡改迁移链**：
   [database.ts](packages/storage/src/database.ts) 默认选用内置 [node-sqlite.ts](packages/storage/src/node-sqlite.ts)（零日常 C++ 编译需求）；强校验 `WAL_REQUIRED`（**禁止传 `:memory:`**）与 `DQS=0`（SQL 字符串**一律用单引号**）。严禁修改历史迁移 `0002`–`0034`，新增 Schema 变更只能追加新编号迁移、更新 [manifest.json](packages/storage/migrations/manifest.json) 的 SHA-256 并同步 [tests/integration/T02.test.ts](tests/integration/T02.test.ts)。
5. **Markdown 文件真源（无需 Obsidian，不强制双域分库）**：
   活动工作区下的 `.md` 原稿是权威真源，默认位于 `<dataDir>/workspace/`。本机工作资料区可切换目录，目录设置与派生索引在同一 SQLite 事务更新，原稿保留在原目录。[markdown-store.ts](packages/storage/src/markdown-store.ts) 维护原子 `.tmp` 写盘、SHA-256 `409` 并发锁、`FTS5(trigram)` + 短词 `LIKE` 索引、三方 Diff 与跨平台监听。
6. **单库内嵌 `Passes` 调度（`N+1` 槽位 + 8 跳防环 + 挂起零消耗）**：
   [local-passes.ts](apps/service/src/local-passes.ts) + [local-engine.ts](apps/service/src/local-engine.ts) 在同一 `patrick.db` 事务中推进状态机（通过 `local_runs.active_key` 唯一索引防重）：保留 `4` 后台槽 + `1` 人类高优槽（`priority >= 10`）、强制 `hops <= 8`，人工问答挂起时释放执行槽零资源等待。仅显式传参时兼容外部 `managed` Hub。
7. **双模 AI 执行 + 直报配额 + 事后记账（无前置预算锁）**：
   默认内置 [@earendil-works/pi-agent-core](packages/executor/src/backends/pi-agent.ts) 工具循环，并行支持 `pi-rpc`（严格 `0x0A` LF JSONL）/ `acp` JSON-RPC 2.0 / 本机 CLI + `git worktree` 隔离。不设执行前硬预算预留：遇到 HTTP `402/429` 额度不足由 [quota.ts](packages/executor/src/quota.ts) 立即抛出 `QUOTA_EXCEEDED` 并在 `/why` 展示，调用后将实际消耗记入 `spend_logs`。
8. **服务启动永不卡死 + L0/L1/L2 热配置**：
   无 `.env` / API Key 亦可秒级启动并自动顺延被占用端口（`7777..7797`）；由 [local-setup.ts](apps/service/src/local-setup.ts) 与 [setup.ts](apps/service/src/routes/setup.ts) 提供 Web `/setup` 1 步配置（可跳过）及 `/settings/execution` 热切换（动态求值立即生效无需重启）。非核心集成全部后置到 `/settings/*`。
9. **信任边界与密钥隔离不可妥协**：
   `local` 模式严格限定回环绑定并隔离 `/api/v1/setup/*`（强制 `requireSession` + `assertWriteOrigin`）；`hardened` 模式完整保留 Passkey/Origin 门禁；所有 API Key / PAT 必须经 [connector-credentials.ts](packages/host/src/connector-credentials.ts) 写入 `0600` 凭据文件（`conn_*`），绝不明文存入 SQLite 或回显给前端；不可信输入不得直接拼入 System Prompt 或开启 `shell: true`。
10. **只读锁定资产与严苛静态门禁（提交前零回归）**：
    **绝不修改** `docs/designs/**`、[design-inputs.lock.json](design-inputs.lock.json)、`release-evidence/**`、[LICENSE](LICENSE)、[provider-https.ts](packages/integrations/feishu/provider-https.ts) 以及 [upstream.lock.json](upstream.lock.json) 的 `registered-mac` 路径；[README.md](README.md)/[README.zh-CN.md](README.zh-CN.md) 受 [T28.test.ts](tests/unit/T28.test.ts) 锁定，[navigation.ts](apps/web/src/app/navigation.ts) 受 `T14`/`T28` 锁定（8+6 项）；被 TS 测试引入的 `scripts/*.mjs` 须配 `.d.mts` 声明，代码须过 ESLint 10（注意 `no-useless-assignment`）与 `tsc --noEmit`。

---

## 4. 本项目 Agent Skills 清单

- [`skills/patrick-commit/SKILL.md`](skills/patrick-commit/SKILL.md) — **每次提交前必调**：检查 diff 并同步更新 `wiki/` 与 `AGENTS.md`，验证红线与门禁
- [`skills/llmwiki/SKILL.md`](skills/llmwiki/SKILL.md) — **Wiki 知识库引擎**：定义 `init` / `ingest` / `sync-diff` / `query` / `lint` 工作流与页面格式约定

---

## 5. 常用开发与验收命令

```sh
npm run setup                     # 本机宿主机依赖检查、安装与构建 Web（CLI 模式默认跳过旧 Hub）
npm run setup -- --repair         # 强制修复依赖与重新构建 Web（受限 --ignore-scripts 降级 + 能力实测，或用 patrick repair）
npm start                         # 零阻塞启动本地服务（自动顺延端口并打开 /setup 或 /）
npm run lint:wiki                 # 校验 wiki/ 与 AGENTS.md（Sources 存在性、无坏链、无孤儿页）
npm run lint                      # ESLint 10 静态检查
npm run typecheck                 # TypeScript 严格类型检查（含 @patrick/web）
npm run build -w @patrick/web     # 构建前端工作台产物
npm run build:standalone          # 打包零 node_modules 自包含服务端归档与 manifest.json
npm run test:t00                  # T00 锁定设计输入与 registered-mac 合同校验
npm run test:unit                 # Vitest 单元测试
npm run test:contract             # 协议契约测试
npm run test:integration          # 集成与端到端测试
npm run test:settings:e2e         # 构建工作台并用 Chromium 验证设置和实际运行效果
npm run test:recovery             # 恢复与隔离门禁测试
node scripts/doctor.mjs --json    # 只读环境健康自检
```
