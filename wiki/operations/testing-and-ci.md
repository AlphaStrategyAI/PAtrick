---
title: "测试矩阵、发布证据与双平台 CI"
category: operations
updated: 2026-12-10
sources:
  - .github/workflows/ci.yml
  - .github/workflows/release-darwin.yml
  - .github/workflows/release-desktop.yml
  - package.json
  - scripts/doctor.mjs
  - scripts/lint-wiki.mjs
  - scripts/check-release-evidence.mjs
  - tests/unit/desktop-macos.test.ts
  - tests/unit/one-click-install.test.ts
  - tests/unit/zero-friction-install.test.ts
  - tests/unit/local-setup.test.ts
  - tests/integration/workspace-docs.test.ts
  - tests/e2e/settings.config.ts
  - tests/admission/T23-harness-closure.test.ts
  - docs/plans/PAtrick-设置端到端验收与修复.md
tags: [testing, ci, verification, vitest, github-actions]
---

# 测试矩阵、发布证据与双平台 CI

PAtrick 的质量验证涵盖静态检查、知识库一致性检查、契约测试、单元测试、集成测试、恢复隔离测试与双平台真实 GitHub Actions CI。

## 1. 标准本地验证命令清单（[package.json](../../package.json)）

```sh
npm run lint                      # ESLint 10 全局代码检查
npm run lint:wiki                 # 校验 AGENTS.md、skills/ 与 wiki/（sources/、链接、无孤儿页）
npm run typecheck                 # 根 tsconfig + @patrick/web 类型检查
npm run build -w @patrick/web     # 打包 React Web 工作台静态产物
npm run build:standalone          # 打包零 node_modules 自包含服务端归档与 manifest.json
npm run test:t00                  # node:test 执行 T00 锁定设计输入与 registered-mac 门禁
npm run test:unit                 # Vitest 单元测试（含 zero-friction-install、wiki-and-skills、desktop-macos 等）
npm run test:contract             # 协议与事件契约测试
npm run test:integration          # HTTP/SQLite/编排/E2E 集成测试
npm run test:settings:e2e         # 生产 Web 构建 + Chromium 对真实本机服务的设置流程
npm run test:recovery             # 恢复与隔离门禁测试（T22/T25）
node scripts/doctor.mjs --json    # 只读宿主环境检查（ok: true）
for dir in release-evidence/*/; do node scripts/check-release-evidence.mjs "$dir"; done
```

## 2. 跨平台 CI 矩阵（[ci.yml](../../.github/workflows/ci.yml) & [release-desktop.yml](../../.github/workflows/release-desktop.yml)）

- **触发条件**：`ci.yml` 覆盖所有 `pull_request` 及推送至 `main`；`release-desktop.yml` 支持 `workflow_dispatch` 与 `v*` 标签构建桌面/standalone 分发制品。
- **并发与矩阵配置**：`fail-fast: false`，并行运行 **`verify (ubuntu-latest, 26.13.0)`** 与 **`verify (macos-latest, 26.13.0)`**（Node `26.13.0`）。
- **步骤流水线**：`npm ci` → `npm run lint` → `npm run typecheck` → `T00 native contract` → `Unit tests` → 准备固定 Hub 版本 → `Contract tests` → `Integration tests` → `Recovery tests` → `Release evidence`。
- 契约和集成套件通过 `PATRICK_AUTOLOOP_SRC` 共用经过提交与文件摘要校验的 Hub 源码。准备源码在业务用例计时之前完成。本机静态检查与 Vitest 排除 `.worktrees/` 和 `.superpowers/` 内的其他检出。
- Linux CI 在恢复测试后安装 Chromium，运行设置端到端测试。测试启动独立的回环服务并使用临时数据目录，外部协议可使用本机供应商替身。各分组的配置动作和下游证据见[设置验收清单](../../docs/plans/PAtrick-设置端到端验收与修复.md)。
- Darwin 发布候选作业验证执行器辅助材料随签名候选归档完整收录，并覆盖缺失文件、额外文件、入口不匹配以及模块分片不可达的拒绝路径。
- **Node 26 兼容验证（额外防御）**：后端源码与测试可执行以下过滤检查确认无不可擦除语法：
  ```sh
  ./node_modules/.bin/tsc --noEmit --erasableSyntaxOnly 2>&1 | grep -v "^apps/web/" || true
  ```

## 3. 平台条件用例说明与端到端安装测试

| 测试文件 | Linux (`ubuntu-latest`) | macOS (`macos-latest`) |
|---|---|---|
| [local-setup.test.ts](../../tests/unit/local-setup.test.ts) 和 [workspace-docs.test.ts](../../tests/integration/workspace-docs.test.ts) | 验证协议与密钥作用域、目录热切换、重启恢复、旧编辑器写入条件及路由门禁 | 同左，并用本机 CLI 探测和 Swift 编译验证桌面启动路径 |
| [desktop-macos.test.ts](../../tests/unit/desktop-macos.test.ts) | 7 项跨平台 `.app` 骨架/Swift 符号/架构校验通过，1 项原生编译按 `test.skipIf(process.platform !== 'darwin')` 跳过 | 全 8 项通过，调用真实 `/usr/bin/swiftc -warnings-as-errors` 编译 `PAtrickMenuBar.swift` 并校验 Mach-O 魔数 |
| [zero-friction-install.test.ts](../../tests/unit/zero-friction-install.test.ts) | 全量通过（含仓库外零 `node_modules` 启动 `server.mjs` 全链路、`node:sqlite` + FTS5 trigram 高亮、`server.ts` 四态诊断页边界与迁移清单篡改负例） | 全量通过（`dash -n` 按宿主机是否安装 `dash` 条件执行） |
| `tests/recovery/T22-installed-generation.test.ts` | 按平台跳过（20 用例） | 完整编译测试原生已安装代次生命周期（20 用例） |
| [one-click-install.test.ts](../../tests/unit/one-click-install.test.ts) | 验证 `install.sh` POSIX 兼容性/沙盒幂等安装、`patrick` 后台守护进程生命周期、LaunchAgent 三模式 XML 与便携打包 | 额外在真实 macOS 上以 `/var/folders` 符号链接路径验证 `patrick` shim 入口 |

## 4. 每次提交前的强制流程

详见 [AGENTS.md](../../AGENTS.md) 与 [patrick-commit Skill](../../skills/patrick-commit/SKILL.md)：提交代码前须根据修改影响更新 `wiki/` 与 `AGENTS.md`，并跑通 `npm run lint:wiki`、`npm run lint`、`npm run typecheck` 及受影响测试。

参见：[工程不变量、锁定资产与编码红线](./invariants-and-guardrails.md)、[一键安装、CLI 与 macOS 菜单栏启动器](../modules/installer-cli-and-macos-app.md)。
