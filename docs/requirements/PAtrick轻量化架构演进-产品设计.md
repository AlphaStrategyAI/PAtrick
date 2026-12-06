# PAtrick 轻量化架构演进（v2-lite）— 产品设计文档

- **版本**：v1.0
- **日期**：2026-12-06
- **状态**：架构方案已确认，进入规划与分步实施阶段（分支 `feat/v2-lite-architecture`）
- **关联文档**：
  - [产品设计基线](../designs/PAtrick产品设计.md)
  - [技术设计基线 v2.1](../designs/PAtrick技术设计-v2.md)
  - [无虚拟机与安装阶段依赖管理 — 产品设计](./PAtrick无虚拟机与安装阶段依赖管理-产品设计.md)
  - [技术设计文档：PAtrick 轻量化架构演进（v2-lite）](../plans/PAtrick轻量化架构演进-技术设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)
  - [中文自述文件](../../README.zh-CN.md)

---

## 1. 背景与核心需求基线重构

PAtrick v1 在无虚拟机化（移除 Docker/Lima）与可信控制面落盘方面已奠定基础，但在长期的个人/团队本机使用与架构横评（对比 `agent-autoloop`、`deepseek-ai/dsh-superagent-prototype` 与 `earendil-works/pi`）中，暴露出四类主要由**过度防御性假设**引起的结构性复杂与摩擦：

1. **双资料域硬隔离带来使用割裂**：个人与公司两套域隔离及复杂作用域切换在本机个人工作台场景下增加了心智与数据割裂成本。
2. **重型不可变撤回链过重**：围绕撤回代次、域门控挂起的严苛证明链对个人/日常本地工作台过于繁琐。
3. **资产读取/成长绑定 Obsidian Vault**：强制依赖外部 Obsidian 安装、Vault 权限与文件探测，没有外部编辑器时用户在工作台内部无法直接阅读、搜索、编辑与比对原始 Markdown 资产。
4. **执行前硬预算预留与结算门槛过重**：每次 AI 调用都要预留额度并强结算；而在实际使用中，模型余额/配额不足由上游 Provider 明确返回，硬预留增加了本地直连 CLI 与多模型生态（`pi-ai`）的接入复杂度。
5. **外部 Hub 进程与原生 C++ SQLite 摩擦**：外部 `agent-autoloop` HTTP 子进程 + SSE/轮询投影带来了进程运维与投影延迟（`projection_syncing`），同时 `better-sqlite3` 在跨 Node ABI 时需要原生 C++ 编译。

基于最新确认的**轻量化核心需求基线**，本轮演进在保留「人在关键节点的决策权」「成长可见与资产可携带」「可无人值守持续推进」「无虚拟机零心智负担」四条核心价值的同时，明确执行四项基线精简与三项架构升级：

| 核心维度 | 原 v1 重型基线 | 新 v2-lite 轻量化基线 |
|---|---|---|
| **资料保存地** | 双资料域硬隔离（`personal` / `company`） | **统一工作区**：个人与公司资料可置于同一保存地，无强制双域切换门槛 |
| **撤回与恢复语义** | 不可变撤回链（withdrawal epoch & pending gate） | **简化本地恢复**：本地直接原子写与状态日志回放，无需重型不可变撤回链 |
| **成长可见与资产编辑** | 强依赖外部 Obsidian Vault 与桥接探测 | **原生 Markdown 真源 + 内置编辑器**：Workspace `.md` 原稿兼容 `SKILL.md`，Web 工作台内置读写、全文检索（中文 FTS5）与三路 Diff，不依赖任何外部 App |
| **费用与配额控制** | 执行前硬预算预留与事务内两阶段结算 | **直连执行 + 事后记账**：执行前零预留阻塞；遇到余额/配额不足（HTTP 402/429 等）直接清晰报错 `QUOTA_EXCEEDED`；事后记录消耗明细 |
| **运行时与执行底座** | 外部 Autoloop Hub 子进程 + `better-sqlite3` C++ 扩展 | **单库内嵌同步内核（`node:sqlite`）+ `pi-agent-core` / ACP 双模底座**，同时通过可回退兼容策略保证现有发布与测试契约完整绿灯 |

---

## 2. 产品目标与非目标

### 2.1 产品目标

1. **零外部软件依赖即可读写成长资产（File-First Markdown）**
   - 用户安装运行 PAtrick 后，无需安装 Obsidian，即可在 Web 工作台直接浏览、全文搜索（支持中文子串检索）、编辑、新建 `knowledge/`、`standards/`、`standards/candidates/`、`cases/` 下的原始 `.md` 文件。
   - `.md` 文件本身即单一真源，采用人类可读的 YAML Frontmatter（兼容 `SKILL.md` 规范），可随时被 VS Code、Obsidian、Git 或其他 Agent 直接带走或外部修改，外部改写会被实时增量同步回本地索引。
2. **标准的直观比对与可控升级（3-Way Diff）**
   - 当评估产生新候选标准或模板发生更新时，用户无需理解复杂补丁，可在工作台以「基线 / 本地当前 / 新提案」三路对比（3-Way Diff）可视化审阅变更；无冲突时一键合入，有冲突时明确标出冲突区块。
3. **单一数据库、零投影滞后的交互体验（`node:sqlite` + `N+1` 优先通道）**
   - 本机模式默认在同一 `patrick.db` 上以原生 `node:sqlite` 运行内嵌状态机与统一推进泵（`Passes`），消除外部 Hub 子进程的启动等待与 `hub_snapshots` 投影滞后。
   - 引入 **`N+1` 优先调度槽位**：即使 N 个后台文档抓取或草稿任务占满并发，人类对关键问题的回答（`answer.verified`）、工作台对话（`consultation`）永远保有专属 `+1` 快速通道，即刻响应、绝不饥饿。
4. **“为什么”完整因果链透视（Why Causality Panel）**
   - 每件工作在工作台详情页提供透明的「Why / 因果链」视图，按时间串联事件来源、认领、AI 执行轮次、等待用户回答、配额报错与交付产出，让自动化行为 100% 可解释。
5. **广覆盖 AI 模型与编程 CLI 双模执行，失败即报、消耗透明**
   - 内置接入 `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` 支持跨厂商模型与多轮工具调用、JSONL 会话续传与上下文压缩；外部 CLI 通过统一 ACP / `pi --mode rpc`（严格 `\n` 帧 JSONL）+ `git worktree` 隔离接入。
   - **执行前不做硬预算锁定**；遇到余额或配额不足立即终止当前无效重试，向用户直报 `QUOTA_EXCEEDED` 告警并留存事后消耗台账（`spend_logs`）。

### 2.2 非目标（Out of Scope）

- **不破坏受保护设计基线与现有测试契约**：不修改 `docs/designs/**`、`design-inputs.lock.json`、`release-evidence/**` 与 [packages/integrations/feishu/provider-https.ts](../../packages/integrations/feishu/provider-https.ts)，不破坏 `T00` 与 `T28` 契约校验。
- **不删除既有兼容通道的环境开关**：本机默认启用零外置 Hub 的内嵌引擎，但保留 `PATRICK_HUB_MODE=managed` 及显式传参接入外部 `agent-autoloop` Hub 的能力以兼容现有自动化验收测试。
- **不引入新的重型中间件**：不引入 Redis、Postgres、消息队列或任何容器/虚拟机运行时；不打包需要 C++ 编译的可选原生图像依赖。
- **不在无模型余额时静默降级换模型**：遇到 `QUOTA_EXCEEDED` 直接清晰提示用户当前 Provider 配额或余额不足，避免未经许可切换模型导致成本或质量失控。

---

## 3. 目标用户与典型使用旅程

| 用户角色 / 场景 | 典型诉求 | 核心旅程与交互方式 |
|---|---|---|
| **开箱即用个人用户** | 装好就能用，不想配 Obsidian，也不想折腾额外后台进程与预算规则 | `npm run setup`（跳过外置 Hub 拉取）→ `npm start` 单进程启内嵌内核 → 直接在工作台 **Knowledge / Standards** 编辑 `.md`、在 **Work** 查看推进与回复决策 |
| **重度 Markdown / Git 工作流用户** | 用自己喜欢的编辑器（VS Code / Vim / Obsidian）+ Git 管理经验，同时让 PAtrick 自动消费 | 直接编辑 `<dataDir>/workspace/` 下的 `.md` 原稿；PAtrick 文件监听在 150ms 内完成 `FTS5` 索引同步，AI 代理只读工具即时检索最新内容 |
| **高并发背景任务下的交互者** | 后台在扫 4 份长材料时，我想追问工作台或刚确认了一个卡点，希望立刻得到反馈 | 后台任务占用 `N` 槽位；确认答案或发起咨询直接走专用 `+1` 高优通道立即运行，不在队列尾干等 |
| **多模型 / 外部 CLI 开发者** | 想同时使用 OpenAI/Anthropic/Gemini/本地模型，或把外部 `pi` / ACP CLI 放在安全沙箱跑改代码任务 | 配置 `PATRICK_BACKEND=pi` 或 `acp`/`pi-rpc`，外部 CLI 在每件工作独立的 `git worktree` 中隔离运行，不污染主仓库 |
| **成本与报错排查者** | 运行失败时想一眼看出原因是不是余额不足，用了多少 token，中间经历了哪些步骤 | 在 `WorkDetail` 看 **Why 因果链** 与高亮 `QUOTA_EXCEEDED` 横幅；在 `Stats` 查看事后 `spend_logs` token 与费用明细 |

---

## 4. 功能需求清单（FR-01 ~ FR-06）

### FR-01 统一本机 Markdown 工作区与无 Obsidian 读写引擎

- 本机默认工作区路径为 `<dataDir>/workspace/`，内部采用扁平直观的子目录分类：`knowledge/`、`standards/`、`standards/candidates/`、`cases/`（支持个人与公司内容统一存放在同一工作区）。
- 所有文档均以标准 UTF-8 `.md` 文件落盘（采用 `SKILL.md` 兼容 YAML Frontmatter），文件即唯一真源（File-First Truth）：
  - SQLite `workspace_docs` 与 `docs_fts`（`FTS5` `trigram` 分词）作为衍生搜索与元数据索引存在，损坏或删除后可通过目录扫描 `syncAll()` 完整重建。
  - **并发保护**：保存编辑时强制校验乐观并发 `expected_sha256`，外部工具已修改原文件时拒绝静默覆盖并提示冲突版本（HTTP `409 Conflict`）。
  - **路径安全**：严格拒绝绝对路径、`..` 父目录逃逸、NUL 字节、非 `.md` 后缀及逃出工作区根目录的符号链接。
- **内置三路标准对比（3-Way Standard Diff）**：
  - 针对标准原稿与新提案/模板变更，计算「共同基线 `base` / 当前本地 `current` / 新提案 `incoming`」的行级三路差异；无冲突时生成可直接应用的 `merged` 预览，有冲突时逐块标注，便于用户审慎决策。

### FR-02 零原生依赖 SQLite 内核（`node:sqlite`）

- 仓储打开入口默认采用 Node 内建 `node:sqlite`（`DatabaseSync` + `backup`），不再要求运行时依赖第三方 C++ `better-sqlite3` 原生扩展编译，避免跨 Node 版本 ABI 失败。
- 提供完整的事务重试（`IMMEDIATE` + 嵌套 `SAVEPOINT`）、`WAL` 模式强约束、`PRAGMA busy_timeout`、在线 `backup()` 快照以及 `FTS5(trigram)` 全文搜索能力。
- 运维脚本（`scripts/local-backup.mjs`、`scripts/doctor.mjs`、`scripts/install-deps.mjs`）统一升级为以 `node:sqlite` + `FTS5` 作为主诊断门禁；对历史 `better-sqlite3`（仅供既有回归套件）仅做兼容状态探测而非本地硬阻断。

### FR-03 单库内嵌同步引擎与 `N+1` 优先通道（Embedded Engine + Passes）

- `npm start` / `startLocalServer()` 在未显式传入 `hub` 对象、`PATRICK_HUB_URL` 或 `PATRICK_HUB_MODE=managed` 时，默认启动 **单库内嵌同步引擎（`mode: 'embedded'`）**：
  - 所有事件（`local_events`）、运行队列（`local_runs`）、问答卡片（`local_cards`）、定时器（`local_timers`）全部存储在同一 `patrick.db` 中，使用 SQLite 计算生成列（`active_key`）+ 部分唯一索引（`WHERE active_key IS NOT NULL`）保证单件单活跃运行态的强并发不变量。
  - 保留单事件最大 **8 跳 TTL** 熔断（防循环自激）与等待人类回答时的**零资源挂起**（状态转为 `awaiting_answer` 并立即释放执行槽，用户答复后以高优先级 `queued` 唤醒）。
- 统一 `Passes` 泵按 **`N` 后台槽 + `1` 人类高优槽**调度：人类回复（`answer.verified`、`evidence.ready`）与实时咨询（`consultation.requested`）拥有更高优先级并可使用保留的 `+1` 槽位，避免被后台批处理饿死。
- 提供结构化「Why 因果链」记录（`work_causality` 表）与查询接口 `GET /api/v1/work/:id/why`，串联工作推进全流程的每一次状态迁移与模型调用。

### FR-04 `pi-agent-core` 与 ACP / `pi-rpc` + `git worktree` 双模执行底座

- **内嵌多模型智能体路径（`PATRICK_BACKEND=pi`）**：
  - 引入轻量化纯 JS/TS 包 `@earendil-works/pi-ai` 与 `@earendil-works/pi-agent-core`（零原生 C++ 附加组件），统一对接 OpenAI、Anthropic、Google 及任意 OpenAI-Compatible 端点。
  - 为模型装配严格的**只读工作区知识与标准检索工具**（`list_workspace_docs` / `search_workspace` / `read_workspace_doc`），实行指令域与外部来源数据隔离（不可信输入放入数据定界块或独立只读数据文件）。
  - 支持可分支 JSONL 会话持久化（`<dataDir>/sessions/`）与长上下文安全裁剪。
- **外部 CLI 统一协议适配器（`PATRICK_BACKEND=acp` / `pi-rpc`）**：
  - 支持连接标准 ACP Agent（JSON-RPC 2.0 `initialize` -> `session/new` -> `session/prompt`）、`pi --mode rpc`（严格 `\n` 换行分隔 JSONL，彻底避免 `U+2028`/`U+2029` 分帧污染）以及 `{prompt}` 安全参数数组进程调用（禁用 `shell: true`）。
  - 需要仓库文件隔离开工的工作自动分配独立 `git worktree`（非 Git 目录自动回退隔离临时目录），并将外部来源材料写入 `.patrick-untrusted/input.json` 数据文件，严禁直接拼接到 CLI 命令行参数。

### FR-05 直连执行、配额直报与事后花费统计

- 移除本地直连流程的**执行前硬预算预留锁**：任务与咨询不再因本地虚拟预算池耗尽或两阶段锁失败而卡在准入前。
- **直报 `QUOTA_EXCEEDED`**：统一识别上游模型返回的 HTTP `402`、HTTP `429` 含配额/余额关键词（如 `insufficient_quota`、`exceeded your current quota`、`credit balance is too low`、`余额不足`、`配额不足`）并转为结构化 `QuotaExceededError`，立即中断无效重试，将清晰错误写回运行态、`work_causality` 与 `spend_logs`。
- **事后账本与汇总（`GET /api/v1/spend`）**：无论成功或失败均异步/最佳努力写入 `spend_logs`（Provider、Model、Input/Output/Cache Tokens、估算微美元成本、状态与错误码），在工作台 **Stats** 页面透明呈现。

### FR-06 Web 工作台交互升级

1. **Knowledge 页面**：增加原生 **Workspace Markdown 浏览器与编辑器**，支持左侧文件树、中文即时搜索框、Markdown 原稿编辑/实时预览、新建 `.md`、外部修改同步按钮以及 `409` 保存冲突重载提示。
2. **Standards 页面**：增加 **Standards Markdown 与 3-Way Diff 视图**，可在不退出工作台的情况下查看标准 Markdown 原稿，并对基线 / 本地当前 / 提案（或自定义新版本）执行三路对比与无冲突一键应用。
3. **WorkDetail 页面**：增加可折叠的 **「Why / 因果链」时间线面板**，并在遇到 `QUOTA_EXCEEDED` 错误时顶部高亮展示配额/余额不足提示横幅与检查建议。
4. **Stats 页面**：增加 **模型消耗与配额事件（Post-hoc Spend Log）** 概览卡片，展示总调用次数、累计 Token、估算花费、配额异常次数及最近记录列表。

---

## 5. 核心验收标准

| 编号 | 验收场景 | 通过标准 |
|---|---|---|
| AC-01 | 零 Obsidian Markdown 读写与中文检索 | 无需启动/安装 Obsidian，可通过 API 与 Web UI 新建/编辑/保存 `knowledge/guide.md`，支持 `Expected SHA-256` 并发冲突返回 `409`，中文关键词通过 `FTS5(trigram)` 命中 |
| AC-02 | 3-Way Standard Diff | 输入三版 Markdown 文本（`base` / `current` / `incoming`），仅各自独立修改时输出冲突数 0 且生成 `merged`；同行冲突时精确标出冲突块与行号 |
| AC-03 | 单库内嵌发动机零外置 Hub 启动 | 默认调用 `startLocalServer()`（不配置 `PATRICK_HUB_URL`），`server.hub.mode === 'embedded'`，不拉起子进程且 `/api/v1/system/health` 返回 `fresh` |
| AC-04 | `N+1` 优先调度与 8 跳熔断 | 当 N 个后台槽位全满时，提交 `answer.verified` / `consultation.requested` 仍能在 `+1` 槽位立即认领运行；`hops > 8` 明确抛出 `HOPS_LIMIT` 拒绝执行 |
| AC-05 | `pi-agent-core` / ACP / `pi-rpc` 与 `git worktree` | `pi-agent` 跑通工具调用、JSONL 会话落盘与 `spend_logs` 产出；`pi-rpc` 含 `U+2028`/`U+2029` 不拆行错帧；`acp` 完成握手并采集流式响应；`git worktree` 隔离修改与清理干净 |
| AC-06 | `QUOTA_EXCEEDED` 直报（无预留锁） | 模拟 Provider 返回 HTTP `402` 或 `429 insufficient_quota` 时，工作不被硬预算锁拦截在执行前，能立即抛出 `QUOTA_EXCEEDED`、记入 `spend_logs(status='quota_exceeded')` 并在 UI 显示告警 |
| AC-07 | `node:sqlite` 与全量 CI（Linux + macOS） | 全部单元、契约、集成、恢复测试及 `T00`/`T28` 通过；GitHub Actions `ubuntu-latest` 与 `macos-latest` 双平台 CI `conclusion: "success"` |
