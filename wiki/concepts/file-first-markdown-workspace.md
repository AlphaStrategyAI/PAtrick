---
title: "文件真源 Markdown 工作区与三路 Diff"
category: concepts
updated: 2026-12-10
sources:
  - packages/storage/src/markdown-store.ts
  - apps/service/src/routes/workspace-docs.ts
  - apps/service/src/factory.ts
  - apps/service/src/local-workspace.ts
  - apps/service/src/routes/workspace-settings.ts
  - apps/web/src/features/settings/MarkdownWorkspaceSettings.tsx
  - apps/web/src/components/MarkdownWorkspacePanel.tsx
  - apps/web/src/components/ThreeWayDiffViewer.tsx
  - tests/unit/markdown-store.test.ts
  - tests/integration/workspace-docs.test.ts
  - tests/e2e/settings-markdown-workspace.spec.ts
tags: [markdown, workspace, fts5, 3-way-diff, file-first]
---

# 文件真源 Markdown 工作区与三路 Diff

活动目录中的 `.md` 原稿是权威真源。SQLite 中的 `workspace_docs` 与 `docs_fts` 保存派生的全文索引和元数据。外部编辑器可以直接编辑同一批文件。

默认目录为 `<dataDir>/workspace/`。本机「设置 → 工作资料区 → Markdown 保存目录」接受已存在的绝对路径。配置与新根路径的索引在一次 SQLite 事务中更新。提交后切换监听，原稿留在原处。启动参数或 `PATRICK_WORKSPACE_DIR` 可指定受启动配置管理的目录。自定义目录暂时失联时，工作区返回不可用，用户仍可在设置页恢复默认目录或重新选择。

恢复默认目录时重新检查默认路径的解析结果与数据目录的边界，使用恢复动作当时的目录身份。

## 1. 统一目录拓扑（`WORKSPACE_STANDARD_DIRS`）

| 相对目录 | 语义类型 (`WorkspaceDocKind`) | 用途 |
|---|---|---|
| `knowledge/*.md` | `knowledge` | 沉淀知识笔记、调研复盘与背景材料 |
| `standards/*.md` | `standard` | 当前生效的判断标准与工作规则 |
| `standards/candidates/*.md` | `candidate` | 待确认或待审阅的标准候选 |
| `cases/*.md` | `case` | 代表性历史案例与评估样本 |

[markdown-store.ts](../../packages/storage/src/markdown-store.ts) 内置零依赖 YAML Frontmatter 解析器（兼容标准知识笔记与 `SKILL.md` 的 `name`/`description` 字段），缺省 Frontmatter 时自动提取首个 `# H1` 标题。

## 2. 安全读写、SHA-256 并发控制与原子落盘

1. **路径逃逸拦截（`normalizeWorkspaceRelPath`）**：禁止 `..`、绝对路径、`\0` 字节及非 `.md` 后缀；并通过 `realpathSync` 验证实际解析路径始终位于工作区根目录下，防止符号链接越狱。
2. **原子写盘**：先写入 `.tmp.<uuid>` 临时文件再 `renameSync` 覆盖目标，并在同库事务中同步更新 `workspace_docs` 和 `docs_fts`。
3. **SHA-256 乐观并发锁（`409 WORKSPACE_DOC_CONFLICT`）**：写删请求携带 `expectedSha256`（或 HTTP 字段 `expected_sha256`）与磁盘现有文件哈希不匹配时拒绝覆盖并抛出 `WorkspaceDocConflictError`，前端提示刷新或使用三方 Diff 合并。
4. **原稿目录绑定**。浏览器在原稿操作中传递 `workspace_dir` 和 `workspace_identity`。切换目录或在原路径替换物理目录会返回 `409 WORKSPACE_DIRECTORY_CHANGED`，编辑器保留草稿。

## 3. FTS5(trigram) 检索与跨平台文件监听

- **中英文子串搜索（`searchDocs`）**：`docs_fts` 启用 `tokenize='trigram'`，对长度 `>= 3` 的词条走 `FTS5 MATCH`；对 1–2 字的中文短词（如 `"轻"`、`"架构"`）自动回退到转义后的 `LIKE` 精确匹配，并返回围绕命中词的 `snippet`。
- **目录实时监听（`startWatcher`）**：
  - Linux 下通过递归遍历子目录挂接非阻塞 `fs.watch({ persistent: false })`。
  - **macOS 与 Windows 优化**：由于新建子目录后立即写文件在 macOS `kqueue`/FSEvents 上可能存在事件窗口竞争，`startWatcher` 在 `darwin`/`win32` 上采用原生 `{ persistent: false, recursive: true }` 监听，并配合一个 `unref()` 增量扫表定时器（`200–1000ms` 区间）仅当检测到实际增删改（`synced > 0 || removed > 0`）时补发 `onSync`，保证跨平台一致触发。

## 4. 基于 LCS 的三路 Contrast/Merge（`computeThreeWayDiff`）

给定 `(base, current, incoming)` 三份文本，通过行级最长公共子序列（LCS）识别 `unchanged`、`incoming_only`、`local_only`、`conflict` 四类块（Hunk）：
- 当零 `conflict` 时直接输出可落盘的 `merged` 文本；
- 当存在冲突块时交由 Web 端 [ThreeWayDiffViewer.tsx](../../apps/web/src/components/ThreeWayDiffViewer.tsx) 展示逐块差异辅助人工抉择。

参见：[v2-lite 轻量化演进架构](./v2-lite-architecture.md)、[SQLite 存储、node:sqlite 与迁移体系](../modules/storage-and-migrations.md)、[Web 前端工作台与导航契约](../modules/web-workbench.md)。
