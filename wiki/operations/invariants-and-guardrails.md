---
title: "工程不变量、锁定资产与编码红线"
category: operations
updated: 2026-12-10
sources:
  - deploy/lib/emitted-release.mjs
  - scripts/build-runtime.mjs
  - eslint.config.js
  - tsconfig.json
  - tests/contract/T00.test.mjs
  - tests/unit/T28.test.ts
  - tests/unit/T14.test.ts
  - packages/storage/migrations/manifest.json
  - upstream.lock.json
tags: [invariants, guardrails, nodejs26, typescript, eslint]
---

# 工程不变量、锁定资产与编码红线

以下准则由自动化契约与单元测试强力守护，修改任何代码前务必逐条核对。

## 1. 严禁修改的锁定资产与门禁文件

| 资产 / 文件 | 守护测试 / 检查 | 规则说明 |
|---|---|---|
| `docs/designs/**` & [design-inputs.lock.json](../../design-inputs.lock.json) | [T00.test.mjs](../../tests/contract/T00.test.mjs) | 锁定 292 frames / 65 exports，只读不改 |
| `release-evidence/**` | [check-release-evidence.mjs](../../scripts/check-release-evidence.mjs) | 58 个发布核验场景，历史证据只读 |
| [LICENSE](../../LICENSE) | [T28.test.ts](../../tests/unit/T28.test.ts) | 校验原始 MIT 文本 SHA-256，字节不可变 |
| [upstream.lock.json](../../upstream.lock.json) (`productionPath`) | [T00.test.mjs](../../tests/contract/T00.test.mjs) | `productionPath.targets` 必须保持 `['registered-mac']` |
| [provider-https.ts](../../packages/integrations/feishu/provider-https.ts) | `T25` 测试门禁 | 受保护的 Feishu HTTPS 实现与空导出约束 |
| [README.md](../../README.md) & [README.zh-CN.md](../../README.zh-CN.md) | [T28.test.ts](../../tests/unit/T28.test.ts) | H2 标题顺序、PNG 摘要、受控 `sh` 块、9 项仓库路径严禁破坏；新文档放入 `docs/` 或 `wiki/` |
| [navigation.ts](../../apps/web/src/app/navigation.ts) | [T14.test.ts](../../tests/unit/T14.test.ts), [T28.test.ts](../../tests/unit/T28.test.ts) | 保持 8 项主导航 + 6 项设置分组结构不增减 |
| 历史 SQL 迁移 (`0002`–`0034`) | [database.ts](../../packages/storage/src/database.ts), [T02.test.ts](../../tests/integration/T02.test.ts) | 已提交迁移内容与 SHA-256 锁定不可改，新增表结构必须顺延新增编号 |

Darwin 发布候选归档包含执行器辅助材料时，归档校验器核对整套文件的路径、角色与摘要，并核实清单中的工具入口对应已登记文件。
校验器静态读取归档中构建生成的模块引用，从共用入口核对各分片的可达性，并验证静态及字面量动态引用指向已登记的文件。
Darwin 运行时归档使用 YAML 库的 ESM 入口，使归档中的解析器可直接被 Node 的 ESM 加载器导入。

## 2. 运行时与语言红线（Node 26 + ESM + SQLite + ESLint 10）

1. **Node.js 26 `erasableSyntaxOnly` 兼容**：
   - Node 26.0.0+ 已彻底移除 `--experimental-transform-types`；后端、共享包与脚本运行 `.ts` 依赖原生 Type-Stripping（且 [ts-loader.mjs](../../scripts/ts-loader.mjs) 把相对 `.js` 映射至 `.ts`）。
   - **禁止**在 `apps/service/`、`packages/`、`deploy/runtime/`、`scripts/`、`tests/` 使用构造器参数属性（`constructor(readonly x: T)`）、`enum`、运行时 `namespace` 或装饰器；统一改用普通字段 + 构造器赋值及 `as const` 对象。
   - **禁止**在启动命令或模板中添加 `--experimental-transform-types`。
2. **macOS `/var` 符号链接兼容**：
   - CLI / Server 入口判断 (`isEntrypoint` / `isDirectMain`) 必须先经过 `realpathSync()` 归一化比较 `process.argv[1]` 与 `fileURLToPath(import.meta.url)`，避免在 macOS `/var/folders/...`（指向 `/private/var/folders/...`）下失效。
3. **SQLite 约束**：
   - 测试与运行时禁止传入 `:memory:` 给 `openDatabase` 或 `createServiceRuntime`（会触发 `WAL_REQUIRED`）。
   - `node:sqlite` 默认启用 `DQS=0`，所有 SQL 字符串必须使用单引号。
4. **TypeScript 与 ESLint 10 严格约束（[tsconfig.json](../../tsconfig.json), [eslint.config.js](../../eslint.config.js)）**：
   - 开启 `"strict": true`、`"verbatimModuleSyntax": true`、`"noUnusedLocals": true`。
   - 任何被 TypeScript 测试导入的 `scripts/*.mjs` 必须配有同名 `.d.mts` 类型声明文件（如 [lint-wiki.d.mts](../../scripts/lint-wiki.d.mts)）。
   - 注意 ESLint 10 的 `no-useless-assignment`：声明后必定分支赋值的变量不要多余赋初始死值。
   - 遵循 `npm workspaces`（`apps/*`, `packages/*`）：非 npm 包目录（如 Swift 桌面代码）绝不可放在 `apps/` 或 `packages/` 下。

参见：[测试矩阵、发布证据与双平台 CI](./testing-and-ci.md)、[SQLite 存储、node:sqlite 与迁移体系](../modules/storage-and-migrations.md)。
