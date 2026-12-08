---
title: "SQLite 存储、node:sqlite 与迁移体系"
category: modules
updated: 2026-12-07
sources:
  - packages/storage/src/node-sqlite.ts
  - packages/storage/src/database.ts
  - packages/storage/src/index.ts
  - packages/storage/migrations/manifest.json
  - packages/storage/migrations/0033_v2_lite_core.sql
  - packages/storage/migrations/0034_local_setup_config.sql
  - tests/integration/T02.test.ts
tags: [sqlite, node-sqlite, migrations, storage, wal]
---

# SQLite 存储、node:sqlite 与迁移体系

`@patrick/storage` 以零 C++ 编译依赖的内置 **`node:sqlite`** 为默认数据库驱动（仅当显式传入 `PATRICK_SQLITE_DRIVER=better-sqlite3` 时按需加载旧版兼容性驱动；在 zero-`node_modules` standalone 包中加载失败时明确抛出 `LEGACY_SQLITE_UNAVAILABLE`）。

## 1. `node:sqlite` 兼容适配关键细节（`node-sqlite.ts`）

在 [node-sqlite.ts](../../packages/storage/src/node-sqlite.ts) 中，对 `DatabaseSync` 封装了与历史 `better-sqlite3` 合约完全对齐的适配层：

1. **命名参数与普通对象归一化**：默认 `setAllowBareNamedParameters(true)` 兼容 `@name` / `:name`；查询结果从 `Object.create(null)` 原型克隆为普通 JS 对象，保证深比较断言成立；`changes`/`lastInsertRowid` 归一化为安全 `number`。
2. **嵌套事务与 `SAVEPOINT`**：支持 `transaction(fn).immediate()`；当 `raw.isTransaction` 已为真时自动改走命名 `SAVEPOINT` / `RELEASE` / `ROLLBACK TO`，严格兼容 [database.ts](../../packages/storage/src/database.ts) 中的 `withImmediateTransaction` 重试策略。
3. **`WAL_REQUIRED` 强校验**：`openDatabase(path)` 强制开启 `foreign_keys = ON` 与 `journal_mode = WAL`。**禁止向 `openDatabase` 或 `createServiceRuntime` 传入 `:memory:`**，因为内存库不支持 `WAL` 会立即抛出 `WAL_REQUIRED`。所有测试须使用临时文件路径。
4. **`DQS=0` 单引号 SQL 规范**：`node:sqlite` 禁用双引号作为字符串字面量（Double-Quoted String literals），所有 SQL 查询与新迁移脚本中的字符串常量**必须使用单引号 `'...'`**。
5. **在线热备份与错误码映射**：支持原生 `sqlite.backup()`（与 `VACUUM INTO` 同为零原生扩展依赖）；将 `errcode` 映射为标准 `SQLITE_BUSY` / `SQLITE_CONSTRAINT_*`。
6. **双布局迁移目录解析（`resolveMigrationsDir`）**：[database.ts](../../packages/storage/src/database.ts) 优先校对显式 `migrationsDir` 与 `PATRICK_MIGRATIONS_DIR`（若显式设定但目录/清单无效直接报错不降级），未指定时依次探测 `./migrations/`（standalone）→ `../migrations/`（源码包）→ `../../packages/storage/migrations/`。

## 2. 迁移链（当前 29 个文件：`0002`–`0034`）

[database.ts](../../packages/storage/src/database.ts) 在启动时严格读取 [manifest.json](../../packages/storage/migrations/manifest.json)，逐个校验**已执行历史文件与 SHA-256 摘要**（不匹配即抛 `SCHEMA_HISTORY_MISMATCH` 或 `SCHEMA_FILE_HASH_MISMATCH`）：

- 目前共登记 **29 个迁移文件**（编号跨越 `0002_core.sql` 至 `0034_local_setup_config.sql`，历史上跳过了 `0001`、`0009`、`0014`–`0016`）。
- 最近两项架构级增量迁移：
  - [0033_v2_lite_core.sql](../../packages/storage/migrations/0033_v2_lite_core.sql)：新增 `workspace_docs`、`docs_fts`、`local_events`、`local_runs`、`local_run_events`、`local_cards`、`local_timers`、`work_causality`、`spend_logs`。
  - [0034_local_setup_config.sql](../../packages/storage/migrations/0034_local_setup_config.sql)：新增 `local_runtime_settings`（存放 Web 端保存的非敏感引导配置及 `conn_*` 凭据引用）。

### 追加新迁移的标准流程

1. **严禁修改 `0002`–`0034` 任何已提交 `.sql` 文件内容**。
2. 新建下一个递增编号 `.sql`（严格使用单引号字符串与向后兼容建表/加列语句）。
3. 计算文件 SHA-256（例如 `sha256sum`），在 [manifest.json](../../packages/storage/migrations/manifest.json) 末尾追加 `{ "file": "...", "sha256": "..." }`。
4. 同步更新 [tests/integration/T02.test.ts](../../tests/integration/T02.test.ts) 的表集合预期并验证通过。

参见：[文件真源 Markdown 工作区与三路 Diff](../concepts/file-first-markdown-workspace.md)、[工程不变量、锁定资产与编码红线](../operations/invariants-and-guardrails.md)。
