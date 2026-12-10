# PAtrick LLM Wiki 维护日志 (`wiki/log.md`)

本文件按 [`skills/llmwiki/SKILL.md`](../skills/llmwiki/SKILL.md) 规范以只增不删方式记录知识库的初始化、摄入、提交同步与健康巡检历史。

---

## [2026-12-07] init | Initialize PAtrick LLM Wiki & Project Skills
- **Scope**: `wiki/index.md`, `wiki/log.md`, `wiki/overview.md`, `skills/llmwiki/SKILL.md`, `skills/patrick-commit/SKILL.md`, `scripts/lint-wiki.mjs`
- **Summary**: Established the Karpathy-pattern three-layer LLM Wiki (`raw sources` -> `wiki/` -> `AGENTS.md` + `skills/`) and automated link/frontmatter/orphan linting.

## [2026-12-07] ingest | Compile PAtrick v2-lite, VM-Free, and Phase 1/2 Onboarding Architecture
- **Scope**: 14 content pages across `wiki/overview.md`, `wiki/concepts/*`, `wiki/modules/*`, `wiki/operations/*`
- **Summary**: Synthesized repository structure (`main` @ `ca02cc4`), v2-lite single-DB `Passes` engine, `node:sqlite` + 29 migrations (`0002`–`0034`), file-first Markdown workspace & 3-way diff, dual-mode `pi-agent-core`/`acp`/`pi-rpc` executors with `QUOTA_EXCEEDED`, L0/L1/L2 zero-block Web onboarding (`/setup` + `/settings/execution`), `install.sh`/`patrick` CLI, macOS Swift MenuBar launcher (`PAtrick.app`/`.dmg`), Node 26 `erasableSyntaxOnly` compatibility, and dual-platform CI rules.

## [2026-12-07] commit-sync | Publish AGENTS.md & Automated Wiki Governance Tests
- **Commit Scope**: `AGENTS.md`, `tests/unit/wiki-and-skills.test.ts`
- **Wiki Updates**: Confirmed all 14 compiled wiki pages align with repository rules and verified `npm run lint:wiki` + `tests/unit/wiki-and-skills.test.ts` enforcement.

## [2026-12-07] commit-sync | Rename PAtrick-commit Skill to patrick-commit
- **Commit Scope**: `skills/patrick-commit/SKILL.md`, `skills/README.md`, `skills/llmwiki/SKILL.md`, `scripts/lint-wiki.mjs`, `tests/unit/wiki-and-skills.test.ts`, `AGENTS.md`, `wiki/`
- **Wiki Updates**: Updated all skill references and links across `AGENTS.md`, `wiki/index.md`, `wiki/overview.md`, `wiki/modules/monorepo-packages.md`, and `wiki/operations/testing-and-ci.md` to `skills/patrick-commit/SKILL.md`.

## [2026-12-07] commit-sync | Fix macOS Directory Watcher E2E Race in source-trigger-e2e
- **Commit Scope**: `apps/service/src/local-runtime.ts`, `tests/integration/source-trigger-e2e.test.ts`
- **Wiki Updates**: Confirmed `wiki/modules/service-http-api.md` and `wiki/operations/testing-and-ci.md` remain accurate; propagated `sourcePollMs` to `createDirectoryWatcher.resyncMs` to prevent 2s timer races in E2E watcher tests on macOS.

## [2026-12-07] commit-sync | Zero-Friction Install, Standalone Bundle, Hardened MenuBar & Self-Healing Onboarding
- **Commit Scope**: `docs/requirements/PAtrick零门槛安装与自愈体验优化-产品设计.md`, `docs/plans/PAtrick零门槛安装与自愈体验优化-技术设计.md`, `scripts/{install-deps.mjs,install.sh,install.ps1,start-patrick.command,start-patrick.bat,build-standalone.mjs,build-macos-app.mjs,install-launchagent.mjs,patrick-cli.mjs,dev-local.mjs,doctor.mjs}`, `apps/service/src/server.ts`, `apps/web/src/components/{AiSetupCard.tsx,setup.css}`, `desktop/macos/{PAtrickMenuBar.swift,README.md}`, `packages/{storage,executor,integrations,domain}/**`, `.github/workflows/release-desktop.yml`, `tests/unit/{zero-friction-install,install-deps,one-click-install,desktop-macos}.test.ts`, `tests/unit/setup-ui.test.tsx`, `AGENTS.md`
- **Wiki Updates**: Updated `wiki/overview.md`, `wiki/concepts/zero-block-onboarding.md`, `wiki/modules/{installer-cli-and-macos-app,service-http-api,storage-and-migrations,web-workbench}.md`, and `wiki/operations/testing-and-ci.md` to document `build:standalone` (zero-`node_modules` closed bundle), `install-deps` deep check + `patrick repair` + cloud-sync warning, strict POSIX `sh` `install.sh` atomic rollback, 4-state `server.ts` repair page, hardened `PAtrickMenuBar.swift` + `--standalone` `.dmg`/`.app`, `install.ps1` / double-click launchers, `AiSetupCard` progressive `<details>` & `runTestAndSaveAi`, and out-of-repo E2E tests.

## [2026-12-09] commit-sync | 修复 AI 探测并支持 Markdown 保存目录

- **范围** `local-setup.ts`、执行器、Markdown 存储、Web 工作资料区与 macOS 菜单栏。
- **Wiki 更新** 记录探测与运行的协议和命令、凭据复用范围、工作区设置路由、索引切换、原稿目录前置条件及回归覆盖。

## [2026-12-10] commit-sync | 设置端到端验收与修复

- **范围** 采集、执行、工作资料、运维、飞书和账户偏好。增加完整设置浏览器回归、Vault 换址和运维集成回归。
- **Wiki 更新** 补充 GitHub 仓库路径与投递配置、可信 Vault 换址、按保存目标运行主机检查、账户偏好的加载和并发保存，以及 CI 的设置流程与固定 Hub 源码准备。

## [2026-12-10] commit-sync | 收敛设置验收与 Darwin 发布校验

- **范围** 设置表单加载断言、macOS 幂等安装用例期限与构建归档中的执行器辅助材料。
- **Wiki 更新** 记录 Darwin 归档的执行器辅助材料校验和发布候选的回归用例。

## [2026-12-10] commit-sync | 验证 Darwin 运行时模块分片

- **范围** Darwin 签名候选归档的模块引用校验以及静态、延迟和不可达分片回归。
- **Wiki 更新** 补充归档模块闭包的验证方式与 CI 覆盖。

## [2026-12-10] commit-sync | 修复 DSH 设置复用并稳定目录监听回归

- **范围** DSH 隔离执行复用原生模型配置和凭据。MCP 方法探查、执行器登录复用和目录监听增加相应回归检查。
- **Wiki 更新** 补充本机 DSH 设置路径、MCP 方法探查和咨询执行验证。

## [2026-12-10] commit-sync | 使用 ESM YAML 解析器构建 Darwin 归档

- **范围** Darwin 受控运行时构建为 YAML 依赖选用 ESM 入口，支持归档解包后的运行时导入测试。
- **Wiki 更新** 记录 Darwin 归档的 YAML 入口和 Node ESM 约束。
