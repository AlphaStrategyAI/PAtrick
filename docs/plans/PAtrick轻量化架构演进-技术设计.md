# PAtrick 轻量化架构演进（v2-lite）— 技术设计文档

- **版本**：v1.0
- **日期**：2026-12-06
- **状态**：已定稿，按任务拆分在分支 `feat/v2-lite-architecture` 逐步实施
- **关联文档**：
  - [产品设计文档：PAtrick 轻量化架构演进（v2-lite）](../requirements/PAtrick轻量化架构演进-产品设计.md)
  - [技术设计基线 v2.1](../designs/PAtrick技术设计-v2.md)
  - [产品设计基线](../designs/PAtrick产品设计.md)
  - [无虚拟机与安装阶段依赖管理 — 技术设计](./PAtrick无虚拟机与安装阶段依赖管理-技术设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)

---

## 1. 架构目标与核心演进路线

PAtrick v2-lite 吸收 `agent-autoloop`（文件真源 + 挂起零消耗 + 8 跳熔断 + 确定性种子混沌仿真）、`deepseek-ai/dsh-superagent-prototype`（统一 `Passes` 单飞泵 + `N+1` 优先通道 + 三路 Diff + 不可信数据隔离 + `why` 因果链）与 `earendil-works/pi`（`pi-ai` / `pi-agent-core` 多模型工具循环 + `pi-rpc` 严格 `\n` 帧 JSONL + JSONL 分支会话）三者的架构长处，落地为以下五层技术栈：

1. **零原生编译仓储内核（`node:sqlite`）**：`@patrick/storage` 默认使用 Node.js 内置 `node:sqlite`（`DatabaseSync` + `backup` + `FTS5(trigram)`），彻底消除日常本地运行对 C++ `better-sqlite3` 重建的依赖，并通过完整 API 兼容适配层保持与既有契约测试无缝衔接。
2. **Markdown 原生文件真源与索引引擎（File-First Workspace）**：以 `<dataDir>/workspace/` 下的原始 `.md` 文件为单一权威真源，配合 `SQLite FTS5(trigram)` 衍生索引、`fs.watch` 实时同步、SHA-256 乐观并发写锁与三路 Diff，彻底摆脱对外部 Obsidian 的强依赖。
3. **单库内嵌同步引擎（Embedded `Engine` + `Passes` Pump）**：将原本跨进程运行、通过 HTTP + SSE 交互的 `agent-autoloop` 调度面收口进同进程单库事务（同一 `patrick.db`），保留 `N` 后台 + `1` 人类优先通道、8 跳防环与零成本挂起语义，同时产出 `why` 因果链与 `spend_logs`。
4. **双模 AI 执行底座（`pi-agent-core` + `ACP / pi-rpc` + `git worktree`）**：以纯 JS/TS 的 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` 为默认内置多模型代理，搭配统一 ACP / `pi --mode rpc`（严格 LF 分帧）外部 CLI 协议适配器及 per-work `git worktree` 隔离；移除本地执行前硬预算锁，改为直连执行 + `QUOTA_EXCEEDED` 即时分类报错 + 事后记账。
5. **工作台透明可观测 UI**：为 React 工作台提供内置 Markdown 读写/检索面板、三路标准对比审阅器、工作详情页 `Why` 因果时间线与配额告警，以及事后费用明细板。

### 不可破坏的工程红线（Protected Invariants）

- **只读锁定设计输入与发布证据**：绝不改动 `docs/designs/**`、`design-inputs.lock.json`、`release-evidence/**` 与 [packages/integrations/feishu/provider-https.ts](../../packages/integrations/feishu/provider-https.ts)。
- **生产部署路径锁**：保持 [upstream.lock.json](../../upstream.lock.json) 中 `productionPath.targets = ['registered-mac']`（`T00.test.mjs` 强制校验）。
- **文档测试契约**：保持 [README.md](../../README.md) 与 [README.zh-CN.md](../../README.zh-CN.md) 完全满足 [tests/unit/T28.test.ts](../../tests/unit/T28.test.ts) 的章节顺序、PNG 摘要与受控 `sh` 块清单。
- **迁移链不可篡改**：严禁改动 `0002`~`0032` 既有 `.sql` 文件内容，仅以严格单引号 SQL 追加 `0033_v2_lite_core.sql` 并在 [packages/storage/migrations/manifest.json](../../packages/storage/migrations/manifest.json) 末尾追加其 SHA-256。
- **既有契约向后兼容**：根 `package.json` 中的 `better-sqlite3` 仅保留作既有 `T22`/`T23` 等兼容性测试用例支持，而主运行时默认驱动全面切换至 `node:sqlite`。

---

## 2. 总体分层架构

```mermaid
flowchart TB
    subgraph uiLayer["Web 工作台 (@patrick/web)"]
        KnowledgeUI["KnowledgePage (内置 Markdown 读写 / FTS5 搜索)"]
        StandardsUI["StandardsPage (标准原稿 + 3-Way Diff 合并预览)"]
        WorkUI["WorkDetail (Why 因果链 + QUOTA_EXCEEDED 告警)"]
        StatsUI["StatsPage (Post-hoc spend_logs 消费统计)"]
    end

    subgraph serviceLayer["本地控制与调度面 (apps/service)"]
        Routes["HTTP + SSE Routes (/api/v1/workspace/*, /api/v1/work/:id/why, /api/v1/spend)"]
        Passes["local-passes.ts (单飞 coalescing wake + N+1 槽位准入)"]
        Engine["local-engine.ts (实现 HubClient 同步态: postEvent/claim/heartbeat/result/answer)"]
        Orch["work-orchestrator.ts & local-consultation-backend.ts"]
    end

    subgraph storageLayer["统一单库与文件真源 (packages/storage)"]
        NodeSqlite["node-sqlite.ts (内置 node:sqlite 兼容层)"]
        Migrations["0033_v2_lite_core.sql (docs_fts / local_* / work_causality / spend_logs)"]
        MdStore["markdown-store.ts (&lt;dataDir&gt;/workspace/*.md + fs.watch + 3-Way Diff)"]
    end

    subgraph execLayer["双模执行引擎 (packages/executor)"]
        Quota["quota.ts (HTTP 402/429 配额异常分类器)"]
        PiAgent["backends/pi-agent.ts (@earendil-works/pi-ai + pi-agent-core + JSONL 会话)"]
        AcpRpc["backends/acp-rpc.ts (ACP JSON-RPC / pi-rpc 严格 LF JSONL / {prompt})"]
        Worktree["worktree.ts (Per-work git worktree 隔离 + 不可信数据文件)"]
    end

    uiLayer <-->|"HTTP / SSE"| Routes
    Routes --> MdStore
    Routes --> Engine
    Passes --> Engine
    Engine --> Orch
    Orch --> PiAgent
    Orch --> AcpRpc
    PiAgent --> Quota
    PiAgent -->|"只读工具"| MdStore
    AcpRpc --> Worktree
    AcpRpc --> Quota
    Engine --> NodeSqlite
    MdStore --> NodeSqlite
    NodeSqlite --> Migrations
```

---

## 3. 核心模块详细设计

### 3.1 `node:sqlite` 零原生兼容适配层

- **实现位置**：`packages/storage/src/node-sqlite.ts`、更新 [packages/storage/src/database.ts](../../packages/storage/src/database.ts) 与 [packages/storage/src/index.ts](../../packages/storage/src/index.ts)。
- **驱动策略**：
  - `openDatabase(path, options)` 默认使用 `openNodeSqliteDatabase(path, options)`（除非显式设置 `PATRICK_SQLITE_DRIVER=better-sqlite3`）。
  - 在 `node:sqlite` `DatabaseSync` 上封装与现有 `SqliteDatabase` 结构兼容的适配对象：
    1. **Statement 适配**：默认调用 `stmt.setAllowBareNamedParameters(true)` 兼容 `@param` / `:param` 对象传参；`.get()` / `.all()` / `.iterate()` 将 `node:sqlite` 返回的 Null-prototype 行对象转为普通 JS 对象（`Object.assign({}, row)`），确保 `expect(...).toEqual(...)` 语义一致；`.run()` 将 `BigInt` 风格的 `changes`/`lastInsertRowid` 归一化为安全 `number`。
    2. **事务适配（`.transaction(fn)` 与 `.immediate()`）**：支持 `immediate` / `deferred` / `exclusive`；若已处于事务中（`raw.isTransaction` 为真）则自动降级为 `SAVEPOINT` / `RELEASE` / `ROLLBACK TO`，严格支持嵌套调用及 `withImmediateTransaction` 重试语义。
    3. **`pragma(sql, { simple })` 与 `backup(destPath)`**：`pragma` 转调标准 `PRAGMA ...` 查询并返回单值或结果集；`backup()` 转调原生异步 `sqlite.backup(raw, destPath)`，返回 `{ totalPages, remainingPages }`。
    4. **错误码归一化**：基于 `err.errcode`（如 `SQLITE_BUSY = 5`、`SQLITE_CONSTRAINT_UNIQUE = 2067`、`SQLITE_CONSTRAINT_FOREIGNKEY = 787`）及错误文本映射为标准 `err.code` 字符串，保留既存 `isSqliteBusy()` 与唯一键冲突捕获路径。
    5. **SQL 方言约束**：`node:sqlite` 默认开启 `DQS=0`（禁止双引号字符串字面量），所有新 SQL 与迁移文件严格使用单引号字面量。
- **运维脚本更新**：
  - [scripts/local-backup.mjs](../../scripts/local-backup.mjs) 直接通过 `node:sqlite` `backup()` 执行热备份；
  - [scripts/doctor.mjs](../../scripts/doctor.mjs) 与 [scripts/install-deps.mjs](../../scripts/install-deps.mjs) 以 `node:sqlite` 及内置 `FTS5` 探活作为主要 SQLite 就绪检查，将 `better-sqlite3` 降级为历史兼容性检查。

### 3.2 数据库演进：`0033_v2_lite_core.sql`

在 `packages/storage/migrations/0033_v2_lite_core.sql` 新增 8 张轻量表/虚表（无任何破坏旧表的 `ALTER`/`DROP`）：

| 对象名称 | 核心字段与结构设计 | 作用 |
|---|---|---|
| `workspace_docs` | `path` PK, `kind`, `title`, `summary`, `tags_json`, `frontmatter_json`, `sha256`, `mtime_ms`, `size_bytes`, `updated_at` | 文件真源 `.md` 元数据衍生缓存 |
| `docs_fts` | `USING fts5(path UNINDEXED, kind UNINDEXED, title, summary, body, tags, tokenize='trigram')` | 支持中英文子串精确与模糊匹配 |
| `local_events` | `seq` AI PK, `event_id` UNIQUE, `source`, `type`, `subject`, `summary`, `detail`, `root`, `cause`, `generation`, `hops`, `created_at` | 内嵌事件去重与因果日志 |
| `local_runs` | `run_id` AI PK, `rule_name`, `rule_group`, `priority`, `subject`, `state`, `claim_id`, `claim_token`, `attempts`, `summary`, `error`, `payload_json`, **虚拟生成列 `active_key`** (`CASE WHEN state IN ('queued','claimed','awaiting_answer') THEN rule_name \|\| ':' \|\| subject ELSE NULL END`) + **部分唯一索引 `idx_local_runs_active_key`** | 靠 SQLite 原生约束消灭同一规则与主题的并发重复活跃运行 |
| `local_run_events` | `(run_id, event_seq)` 复合主键 | 将多次合并入队的事件关联到同一次 Run |
| `local_cards` | `card_id` AI PK, `run_id`, `title`, `prompt`, `options_json`, `state`, `choice`, `chosen`, `answer_text`, `created_at`, `answered_at` | 零资源挂起的人类问题/决策卡片 |
| `local_timers` | `timer_key` PK, `run_id`, `about`, `fire_at`, `state`, `created_at`, `updated_at` | 持久化的唤醒定时器 |
| `work_causality` | `trace_id` AI PK, `work_id`, `generation`, `run_id`, `parent_trace_id`, `kind`, `actor`, `summary`, `detail_json`, `created_at` | 结构化 `why` 因果推演时间线 |
| `spend_logs` | `spend_id` AI PK, `work_id`, `consultation_id`, `run_id`, `backend`, `provider`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_micros`, `status` (`ok` / `quota_exceeded` / `error`), `error_code`, `error_message`, `created_at` | 事后模型花费与配额报错审计流水 |

### 3.3 原生 Markdown 工作区（`markdown-store.ts` & 三路 Diff）

- **实现位置**：`packages/storage/src/markdown-store.ts`、`apps/service/src/routes/workspace-docs.ts`。
- **目录布局**（统一工作区 `<dataDir>/workspace/`，不再强制 `personal`/`company` 双域分库）：
  - `knowledge/*.md` — 背景知识与复盘经验
  - `standards/*.md` — 正式生效的判断/产出标准
  - `standards/candidates/*.md` — 待审阅的候选标准
  - `cases/*.md` — 评估案例或代表性实例
- **Frontmatter 与 `SKILL.md` 兼容**：内置零依赖 YAML Frontmatter 解析器，解析 `name`、`title`、`description`、`summary`、`kind`、`tags`、`updated_at` 等字段，无 Frontmatter 时自动提取首个 `# H1` 作为标题。
- **读写安全与并发控制**：
  - 严格路径正规化（禁止 `..`、绝对路径、`\0`、非 `.md` 后缀，校验 `realpathSync` 前缀防止符号链接逃逸）。
  - 原子落盘：写 `.tmp.<uuid>` 后 `renameSync` 覆盖目标文件，同时在同一 SQLite 事务刷新 `workspace_docs` 与 `docs_fts`。
  - 传入 `expected_sha256` 与磁盘当前文件哈希不一致时拒绝写入并抛出 `WORKSPACE_DOC_CONFLICT`（HTTP `409`）。
- **实时同步与检索**：
  - `startWatcher()` 监听目录变化（Linux 不支持嵌套 `recursive: true` 时优雅降级为子目录独立监听），150ms 防抖同步至 `docs_fts`。
  - `searchDocs(query)` 针对长度 >= 3 的中英文词条优先走 `docs_fts MATCH`（`trigram` 原生中文子串分词），短词条（1~2 字）自动回退至 `LIKE` 精确匹配并返回上下文摘录 `snippet`。
- **三路对比算法（`computeThreeWayDiff`）**：基于最长公共子序列（LCS）对齐 `(base, current)` 与 `(base, incoming)` 变更区块，识别 `unchanged` / `incoming_only` / `local_only` / `conflict` 四类块；无冲突时生成可直接落盘的 `merged` 文本。

### 3.4 单库内嵌同步引擎与 `N+1` 优先泵（`local-engine.ts` + `local-passes.ts`）

- **默认激活逻辑**：在 [apps/service/src/server.ts](../../apps/service/src/server.ts) 中：
  - 若调用方传入 `options.hub === 'disabled'` -> 无 Hub；
  - 若传入已有 `LocalHubHandle` 实例 -> 复用外部句柄；
  - 若显式传入对象参数 `{ autoloopSource, ... }`、设置 `PATRICK_HUB_URL` 或设置 `PATRICK_HUB_MODE=managed` -> 维持既有外部 `startLocalHub` 行为（全面兼容现有自动化集成测试）；
  - **其余默认本地启动路径（含 `npm start` / `npm run dev`）** -> 启动 `createEmbeddedHub({ databasePath, now })`（`mode: 'embedded'`），无需任何外部进程或克隆外部仓库！
- **核心引擎行为**：
  1. `Passes` 单飞唤醒（`local-passes.ts`）：任何 `postEvent`、`answer`、`result` 提交后即刻在微任务内触发 `passes.wake()`，若已有 Pass 执行中则置位 `dirty` 合并下一轮执行。
  2. **`N+1` 优先准入**：默认配置 `maxBackgroundSlots = 4`（后台来源变化类 Run）与 `humanPrioritySlots = 1`（`priority >= 10`，对应 `consultation.requested`、`answer.verified`、`evidence.ready`）。当 4 个后台槽均被长任务占满时，用户提交的答案或实时对话请求仍可在保留的第 5 个高优槽立即执行。
  3. **8 跳熔断与挂起零消耗**：`postEvent` 强制校验 `hops <= 8`；Run 通过 `result({ ask })` 提出问题后立即在 `local_cards` 生成待答卡片并将 Run 状态切换为 `awaiting_answer` 释放 Worker 槽位；待人类通过 Web 或飞书回答后，同步事务内回写卡片答案并将 Run 重新置为高优先级 `queued`。
- **因果链与消耗接口**：
  - `GET /api/v1/work/:id/why`：返回 `work_causality` 时间线、`hub_events` 引用与该工作对应的 `spend_logs` 摘要。
  - `GET /api/v1/spend`：返回全局及近期模型调用 Token/微美元花费与 `quota_exceeded` 异常流水。

### 3.5 双模执行引擎（`pi-agent-core` + `ACP / pi-rpc` + `git worktree`）与直报配额错误

1. **`packages/executor/src/quota.ts`**：
   - 定义 `QuotaExceededError`（`code = 'QUOTA_EXCEEDED'`，附带 `provider`、`statusCode`、`retryAfterMs`）。
   - `classifyQuotaError(err, provider)` 精确识别 HTTP `402` 及含配额/余额语义的 `429`/Error 消息（如 `insufficient_quota`、`credit balance is too low`、`exceeded your current quota`、`余额不足`、`配额不足`）；并同步增强 [packages/executor/src/backends/http-llm.ts](../../packages/executor/src/backends/http-llm.ts)。
2. **`packages/executor/src/backends/pi-agent.ts`**：
   - 基于纯 JS/TS 的 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`（零原生模块）。
   - **指令/数据隔离**：System Prompt 声明只读工具约束与输出格式；外部来源原始材料全部包装于显式不可信数据边界，绝不混入 System Prompt；模型可通过只读工具实时按需查阅工作区 Markdown 原稿与 FTS5 索引。
   - 支持 `<dataDir>/sessions/<workId>.jsonl` 分支式 JSONL 会话持久化与消息滑窗压缩。
   - **移除预留锁**：直接调用模型，捕获配额异常直抛 `QuotaExceededError`，执行后提取准确 Token 与估算成本供调用方写入 `spend_logs`。
3. **`packages/executor/src/worktree.ts`**：
   - 为带仓库交付或隔离工作需求创建独立的 `git worktree`（目录 `<dataDir>/worktrees/<safeWorkId>`；非 Git 目录安全回退隔离副本目录），并将外部不可信输入落盘至 `.patrick-untrusted/input.json`（永不直接拼进命令行参数），提供 `diff()` 与 `cleanup()` 句柄。
4. **`packages/executor/src/backends/acp-rpc.ts`**：
   - **`pi-rpc` 模式**：通过 `pi --mode rpc` 启动子进程，采用严格的基于 `0x0A`（`\n`）字节切片与 UTF-8 解码的 JSONL 解析器（完全规避 `String.prototype.split` 或某些库按 `U+2028`/`U+2029` 拆分导致的 JSON 断帧 Bug）。
   - **`acp` 模式**：实现 ACP 标准 `stdio` JSON-RPC 2.0 握手流程（`initialize` -> `session/new` -> `session/prompt`），汇总流式输出。
   - **`command` 模式**：安全参数数组替换 `{prompt}` 与 `{input_file}`（禁止 `shell: true`）。

---

## 4. 关键接口清单

| HTTP Method & Path | 鉴权与输入 | 核心返回结构 |
|---|---|---|
| `GET /api/v1/workspace/docs` | `requireSession`, `?kind=&prefix=` | `{ workspace_dir, docs: WorkspaceDocMeta[] }` |
| `GET /api/v1/workspace/doc` | `requireSession`, `?path=...` | `{ path, kind, title, summary, tags, frontmatter, content, body, sha256, mtime_ms }` |
| `PUT /api/v1/workspace/doc` | `requireSession`, `{ path, content, expected_sha256? }` | 保存成功返回更新后元数据；哈希冲突返回 `409 WORKSPACE_DOC_CONFLICT` |
| `DELETE /api/v1/workspace/doc` | `requireSession`, `?path=...&expected_sha256=...` | `{ deleted: true, path }` |
| `GET /api/v1/workspace/search` | `requireSession`, `?q=...&kind=&limit=` | `{ query, results: Array<{ path, kind, title, summary, snippet, score }> }` |
| `POST /api/v1/workspace/diff` | `requireSession`, `{ path?, base, current?, incoming }` | `{ has_conflicts, merged, hunks, stats }` |
| `POST /api/v1/workspace/sync` | `requireSession` | `{ synced, removed, total }` |
| `GET /api/v1/work/:id/why` | `projectionScope(work.read)` | `{ work_id, entries: WorkCausalityEntry[], spend: SpendSummary }` |
| `GET /api/v1/spend` | `requireSession`, `?limit=` | `{ totals: SpendTotals, recent: SpendLogRow[] }` |

---

## 5. 分阶段实施路线与验证策略

### 5.1 实施任务拆解

| 阶段 | 任务主题 | 核心交付物 | 完成门槛 |
|---|---|---|---|
| **Task 0** | 建分支与双设计文档 | Branch `feat/v2-lite-architecture`、本产品设计与技术设计文档 | 文档提交并推送远端分支 |
| **Task 1** | `node:sqlite` 默认内核与 `T06` CI 修复 | `packages/storage/src/node-sqlite.ts`、`database.ts`、`scripts/{local-backup,doctor,install-deps}.mjs`、`tests/integration/T06.test.ts`、`.github/workflows/ci.yml` (`fail-fast: false`)、`tests/unit/node-sqlite.test.ts` | 全量 `lint`/`typecheck`/`T00`/`unit`/`contract`/`integration`/`recovery` 通过，提交并推送 |
| **Task 2** | 迁移 `0033` + Markdown 原真源工作区与 3-Way Diff | `packages/storage/migrations/0033_v2_lite_core.sql` + `manifest.json`、`markdown-store.ts`、`apps/service/src/routes/workspace-docs.ts`、单测与集成测 | 全量验证通过，提交并推送 |
| **Task 3** | 单库内嵌发动机 + `N+1` 优先泵 + `Why` / `Spend` 接口 | `apps/service/src/local-passes.ts`、`local-engine.ts`、接入 `server.ts` / `local-runtime.ts` / `dev-local.mjs`、`work.ts` (`/why`) & `/spend`、`local-engine-sim.test.ts`（随机种子混沌仿真）、集成测 | 全量验证通过，提交并推送 |
| **Task 4** | 双模执行（`pi-agent-core` + `ACP/pi-rpc` + `git worktree`）与配额直报 | 引入 `@earendil-works/pi-ai` & `@earendil-works/pi-agent-core`、`quota.ts`、`pi-agent.ts`、`acp-rpc.ts`、`worktree.ts`、接入编排与咨询、单测 | 全量验证通过，提交并推送 |
| **Task 5** | Web UI 升级与文档完善 | `MarkdownWorkspacePanel.tsx`、`ThreeWayDiffViewer.tsx`、增强 `KnowledgePage` / `StandardsPage` / `WorkDetail` / `StatsPage`、更新 `docs/operations/local-quickstart.md` | 全套验证（含 `@patrick/web` build、`T00`、`T28`、`doctor`、`release-evidence`）通过，提交并推送 |
| **Task 6** | 合并 `main` 与 GitHub CI 收敛 | `--no-ff` 合并进 `main`、推送远端、使用 `gh run` 跟踪 `ubuntu-latest` 与 `macos-latest` CI、若有报错原地修复并再次推送 | GitHub Actions `ci` 工作流（Ubuntu + macOS Node 26.13.0）全部 `success` |

### 5.2 GitHub Actions CI 现存问题定位与修复策略

经对 `main` 分支最近 4 次失败 CI 运行（如 Run `#47662457498`）日志分析，已确认根因并纳入 Task 1 修复：
1. **Ubuntu Linux ext4/tmpfs Inode 复用导致的偶发/必现失败**：[tests/integration/T06.test.ts](../../tests/integration/T06.test.ts) 在构造“目录被替换”测试场景时执行 `rmSync(root, { recursive: true }); mkdirSync(root);`。在 Linux CI 文件系统上，紧邻删除后的新建目录会立即复用刚刚释放的同一 Inode 号，导致 `dev:ino` `root_identity` 未发生任何变化。**修复方法**：在 `mkdirSync(root)` 前改为 `renameSync(root, join(fx.dir, 'vault-displaced'))`，确保旧 Inode 保持占用状态、新目录强制获得全新 Inode。
2. **Matrix `fail-fast: true` 掩盖 macOS 结果**：此前 Ubuntu 一旦报错，macOS Job 会被提前取消。Task 1 在 [.github/workflows/ci.yml](../../.github/workflows/ci.yml) 中显式启用 `fail-fast: false`，合并至 `main` 后确保完整观测并验证双平台测试全部通过。
