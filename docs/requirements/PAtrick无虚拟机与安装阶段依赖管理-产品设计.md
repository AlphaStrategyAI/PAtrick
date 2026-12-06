# PAtrick 无虚拟机与安装阶段依赖管理 — 产品设计文档

- **版本**：v1.0
- **日期**：2026-12-06
- **状态**：已实现并合入 `main`（功能提交 `652864b`，合并提交 `0848e70`）
- **关联文档**：
  - [产品设计基线](../designs/PAtrick产品设计.md)
  - [技术设计基线 v2.1](../designs/PAtrick技术设计-v2.md)
  - [技术实现计划](../plans/PAtrick技术实现计划.md)
  - [技术设计文档：无虚拟机与安装阶段依赖管理](../plans/PAtrick无虚拟机与安装阶段依赖管理-技术设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)
  - [中文自述文件](../../README.zh-CN.md)

---

## 1. 背景与核心问题

PAtrick 的定位是**直接运行于用户本地主机（macOS 与 Linux）的个人 AI 工作台**，强调零心智负担启动、明确权限边界和可验证结果。在早期的原型和发布兼容性演进过程中，系统积累了两类结构性摩擦：

1. **历史虚拟机与容器残留带来冗余复杂度**：
   - 早期的 `deploy/lima/` 来宾配置、旧版 v2/v4 部署清单兼容分支、`legacyGuestTemplate` 与历史来宾回执（`executor-admission-guest.json`）仍保留在打包、准入预览、代次升级与文档体系中。
   - 用户和审计者容易误以为运行或验收 PAtrick 仍需安装 Docker 或 Lima；同时历史来宾分支扩大了打包与清单校验的实现和审计面。
2. **安装阶段缺少统一的依赖检查、下载与完整性自愈入口**：
   - 此前用户需要零散地执行 `npm ci`、`npm run build -w @patrick/web`、自行理解 `better-sqlite3` 原生编译问题，并等到首次 `npm start` 启动阶段才由服务后台去 clone 固定版本的 `agent-autoloop` Hub（失败时缺少前置校验与清晰提示）。
   - 对于可选的模型执行 CLI（`codex`、`dsh`、`grok`）与飞书长连接 SDK（`@larksuiteoapi/node-sdk`），既缺少按需隔离安装入口，也不应在未授权时改动仓库锁定的根 `package-lock.json`。

本产品需求旨在彻底清除一切 Docker 与 Lima 依赖及历史来宾包袱，并引入**安装阶段统一的本机依赖检查、下载与完整性校验能力**，让用户在宿主机上一条命令完成就绪检查与依赖拉取。

---

## 2. 产品目标与非目标

### 2.1 产品目标

1. **彻底无虚拟机 / 无容器（Zero Docker / Zero Lima）**：
   - 从源码打包、候选验签、首装预览、代次升级、诊断自检到文档指引，全链路彻底移除对 Docker、Lima 或任何虚拟机来宾运行时的依赖，并对任何误混入的虚拟机/容器构件实行硬拒绝。
2. **安装阶段一站式就绪（`npm run setup` / `npm run install:local`）**：
   - 在启动服务前即可统一完成：运行时前置条件检查（Node.js / `npm` / `tar` / `git`）、数据目录创建（`0700`）、工作区与原生 `better-sqlite3` 安装/重建、Web 工作台构建、固定版本 `agent-autoloop` Hub 下载与 22 文件 SHA-256 校验。
3. **只读检查与离线受控兼容**：
   - 支持 `--check` 只读审计模式（绝不写入磁盘或发起网络请求）和 `--offline` 离线模式（未命中本地缓存时明确失败并给出可操作提示，绝不静默联网）。
4. **按需、非 root 隔离扩展可选工具**：
   - 默认零 CLI 即可进入工作台；需要本地 CLI 或飞书长连接时，支持通过 `--with-cli` 与 `--with-feishu` 安装至受管的 `<dataDir>/tools` 前缀，不污染仓库 `package-lock.json`，也不索要 root / sudo 权限。
5. **启动守卫与只读诊断一致性**：
   - `npm start` 在启动服务前自动复核前端构建与固定版 Hub 是否就绪；`npm run doctor` 明确声明无 Docker/Lima 的宿主机运行模式，并能识别受管工具目录与给出清晰恢复指引。

### 2.2 非目标（Out of Scope）

- **不弱化加固版（`hardened`）安全边界**：macOS 签名安装、Passkey 确认、固定 Origin TLS 与宿主登记策略保持不变。
- **不触碰受锁定设计资产**：不修改 `docs/designs/**` 与 `design-inputs.lock.json`，不改变 `upstream.lock.json#productionPath.targets`（`registered-mac`）的既有基线契约。
- **不静默代办登录或付费动作**：安装阶段仅负责工具包的校验与下载，不自动完成模型账号认证，不触发任何付费模型探测。
- **不自动代装非 npm 官方发行工具**：`grok` CLI 依赖官方独立发行渠道，若本机 `PATH` 未安装仅输出明确的手工安装指引与非阻断告警，不尝试非官方镜像下载。
- **不将可选扩展写回根依赖树**：所有按需可选包均隔离在用户数据目录，严禁改写仓库根 `package.json` 或 `package-lock.json`。

---

## 3. 目标用户与核心使用旅程

| 用户角色 / 场景 | 典型诉求 | 核心旅程与交互方式 |
|---|---|---|
| **首次本机使用者** | 不想装 Docker/Lima，一条命令把环境配齐并能看到失败原因 | 运行 `npm run setup` → 检查与拉取缺失依赖 → `npm run doctor` 复核 → `npm start` 打开 `http://127.0.0.1:7777` |
| **已有环境排查 / 只读检查** | 启动前想先确认环境缺什么，不想工具擅自写盘或联网 | 运行 `npm run setup -- --check`（或加 `--json` 供脚本消费），仅输出逐项诊断报告 |
| **内网 / 离线镜像维护者** | 禁止工具擅自访问公网，需指向已审计缓存或内部归档包 | 使用 `--offline` 强制仅用本地缓存，或通过 `--hub-source` / `--hub-tarball-url` / `--hub-repo` 指定可信来源并做严格 SHA-256 核验 |
| **按需接入本地执行器或飞书** | 零 CLI 起步后再补充安装 `codex`、`dsh` 或飞书 SDK | 运行 `npm run setup -- --with-cli codex,dsh --with-feishu` 安装到 `<dataDir>/tools`，随后 `doctor` 与服务运行时直接发现并调用 |
| **发布与合规审计者** | 确认发布包和准入链路不含隐藏容器镜像、Lima 配置或旧版漏洞 | 打包/验签阶段由结构化门禁自动拒绝 `deploy/lima/**`、`Dockerfile*`、`docker-compose*.yml` 与 pre-native v2/v4 清单 |

---

## 4. 功能需求清单（FR-01 ~ FR-06）

### FR-01 彻底移除 Docker / Lima 与来宾构件门禁

- 发布打包（`scripts/pack-release.mjs`）、产物查验（`deploy/lib/emitted-release.mjs`）、模板核验（`deploy/lib/deployment-templates.mjs`）、首装预览（`deploy/runtime/install-preview.ts`）及代次升级（`deploy/runtime/lifecycle-generation.ts`）必须完全移除 Lima 模板、来宾预留卷、`retiredLimaNode` 和 v2/v4 历史来宾兼容分支。
- 系统对以下高风险遗留或虚拟机/容器路径实行无条件拦截：
  - `deploy/lima/` 前缀下任意文件；
  - `scripts/start-executor-vm.mjs`；
  - 任意深度的 `Dockerfile` / `Dockerfile.*`、`docker-compose.yml` / `docker-compose.*.yaml`、`.dockerignore`、`lima.yaml` / `lima.yml`。
- 从仓库运行树与测试基线中清除历史来宾固件与遗留测试（包括 `legacy-executor.yaml`、`legacy-runtime-v4.*`、`executor-admission-guest.json`、`T09-evidence.test.ts`），确保发布证据计划与锁文件probe记录仅面向宿主原生执行。

### FR-02 安装阶段运行环境与基础依赖检查/修复

- 入口命令：`npm run setup` 与 `npm run install:local`（指向 [scripts/install-deps.mjs](../../scripts/install-deps.mjs)）。
- 检查项目：
  1. **运行模式声明**：显式报告 `runtime mode: native host only (no Docker or Lima dependencies)`；
  2. **Node.js 版本**：主版本 `< 22` 判定为硬失败（`FAIL`）；`>= 22` 但低于 `upstream.lock.json` 声明的参考版本（`v26.13.0`）时输出兼容提示（`warn`）但不阻断本机运行；
  3. **系统命令行前提**：探测 `npm`（仅当需要执行 npm 安装或可选扩展时作为硬前提）、`tar` 与 `git`（根据 Hub 下载路径提示状态）；
  4. **数据目录可写性**：`--check` 模式下逐级向上探测最近存在父目录的读写执行权限而不新建目录；非只读模式下创建 `<dataDir>`（权限 `0700`）并校验非符号链接目录；
  5. **工作区依赖与原生 `better-sqlite3`**：非 `--skip-npm` 时核验 `node_modules/better-sqlite3` 是否可被真实打开 `:memory:` 并执行 `SELECT 1`；缺失时执行 `npm ci`（`--offline` 时附带 `--offline`），原生模块加载失败或传入 `--rebuild` 时自动执行 `npm rebuild better-sqlite3` 并二次验证；
  6. **Web 工作台构建**：检查 `PATRICK_WEB_DIST` 或 `apps/web/dist/index.html`，缺失或传入 `--rebuild` 时构建 `@patrick/web`（`--check` 只报错不构建，`--skip-web-build` 显式跳过）。

### FR-03 固定版本 Autoloop Hub 下载与完整性校验

- 从 `upstream.lock.json`（字段 `repos['agent-autoloop'].commit` 与 `remote`）及 `deploy/lib/deployment-templates.mjs`（`autoloopHub` 22 文件清单）共同校验版本锁定一致性；不一致立即失败。
- 获取优先级与策略：
  1. **已缓存复用**：当未指定 `--rebuild` / `--hub-source` / `--hub-tarball-url` 时，优先复用并通过 22 文件 SHA-256 校验 `<dataDir>/autoloop-hub-src` 或可复用的本地源码目录；
  2. **离线严格拒绝**：指定 `--offline` 且无通过摘要校验的本地源码时，明确报错 `OFFLINE_HUB_UNAVAILABLE` 并退出；
  3. **主下载通道（HTTPS `.tar.gz`）**：优先拼接 `${repoUrl}/archive/${commit}.tar.gz`（或使用显式 `--hub-tarball-url`），通过 Node 原生 `fetch` 下载并解压（`tar -xzf ... --strip-components=1`）；仅允许 `https:` 与本地回环地址（`localhost`/`127.0.0.1`/`::1`）；限制单包上限 64 MiB；
  4. **受控回退（Git）**：仅当未显式指定 `--hub-tarball-url` 且归档下载发生传输/解压错误时，回退至 `git clone --no-checkout` + `git checkout --detach <commit>`（禁用交互式认证提示 `GIT_TERMINAL_PROMPT=0`）；
  5. **先验签再原子切换**：在临时暂存目录完成路径安全检查（拒绝 `..`、绝对路径、符号链接成员与路径逃逸）及全部 22 个文件的 SHA-256 核验后，再原子替换至 `<dataDir>/autoloop-hub-src`；任意摘要不符直接抛出 `AUTOLOOP_SOURCE_DIGEST_MISMATCH` 且不污染目标目录与残留暂存目录。

### FR-04 可选模型 CLI 与飞书 SDK 受管隔离安装

- 通过 `--with-cli <codex,grok,dsh>` 与 `--with-feishu` 触发按需检查或安装：
  - 若目标 CLI 已在系统 `PATH` 或 `<dataDir>/tools/node_modules/.bin` 中可执行且未指定 `--rebuild`，直接复用现有版本；
  - 缺失需要下载时，在无 root 权限的 `<dataDir>/tools` 下写入私有最小 `package.json`（`0600`）并执行 `npm install --no-audit --no-fund --prefix <dataDir>/tools`：
    - `codex` → `@openai/codex`
    - `dsh` → `git+${dshRemote}#${lockedCommit}`（锁定提交 `e8f7b93a344964de3dca1ace9e72b6e4d6de87cb`）
    - `--with-feishu` → `@larksuiteoapi/node-sdk`
    - `grok` → 检查是否已在 `PATH`，未找到时输出官方手工安装引导告警，不报系统致命失败。
- **运行时无感发现**：
  - [local-cli.ts](../../packages/executor/src/backends/local-cli.ts) 在检测及执行 CLI 子进程时自动将存在的 `<dataDir>/tools/node_modules/.bin` 追加至 `PATH` 尾部（保留系统用户手动安装版本优先权）；
  - [ws-receiver.ts](../../packages/integrations/feishu/ws-receiver.ts) 当常规模块解析未找到 `@larksuiteoapi/node-sdk` 时自动回退至 `<dataDir>/tools/node_modules/@larksuiteoapi/node-sdk`。

### FR-05 启动前自动守卫与只读预检

- **启动守卫（`npm start` → [dev-local.mjs](../../scripts/dev-local.mjs) `--start`）**：
  - 在拉起 `apps/service/src/server.ts` 之前自动调用 `runDependencyInstall({ skipNpm: true, skipHub: Boolean(PATRICK_HUB_URL), quietOnOk: true })`；
  - 全部通过时静默推进启动，并在子进程环境中注入受管工具 `PATH` 及已核验的 `PATRICK_AUTOLOOP_SRC`；若前置依赖失败则明确打印错误并中止启动。
- **只读预检（`npm run doctor` → [doctor.mjs](../../scripts/doctor.mjs)）**：
  - 首条检查明确报告无 Docker/Lima 的宿主机运行模式；
  - 探测 `codex`/`grok`/`dsh` 时同时检索 `<dataDir>/tools/node_modules/.bin`；
  - 当缺少 Web 构建或 Hub 源码时，指引用户执行 `npm run setup`。

### FR-06 文档一致性

- 同步更新中英文 [README.zh-CN.md](../../README.zh-CN.md)、`README.md`、[本机快速开始](../operations/local-quickstart.md) 及全部运营与发布报告文档，移除已删除的 `executor-admission-guest.json` 链接与 Lima 依赖说明，清晰记录 `npm run setup` → `npm run doctor` → `npm start` 标准本地工作流，且严格满足 `T28.test.ts` 的章节标题、代码块与链接完整性校验。

---

## 5. 交互输出与异常处理规范

### 5.1 输出语义分级

| 级别标记 | 含义 | 对退出码的影响 | 典型适用场景 |
|---|---|---|---|
| `[ok  ]` | 检查或安装完全就绪 | 0 | 运行模式、可写数据目录、SQLite 加载、Web 构建、Hub 22 文件核验通过 |
| `[warn]` | 当前可用但低于推荐基线或需用户补充 | 0 | Node `22.x` 可用但低于声明 `v26.13.0`；`--with-cli grok` 未安装而输出手工引导 |
| `[info]` | 显式跳过或非阻断说明 | 0 | `--skip-npm` / `--skip-web-build` / `--skip-hub`；`tar` 缺失将回退 `git` |
| `[FAIL]` | 阻断继续安装或运行的前置错误 | 非零 (1) | Node `< 22`、数据目录不可写、`--check` 缺依赖、`--offline` 无缓存、Hub 摘要被篡改 |

传入 `--json` 时返回结构化 JSON（包含 `ok`、`checkOnly`、`dataDir`、`toolsBin`、`hubSource`、`results[]`），绝不含未脱敏密钥。

### 5.2 常见异常与恢复动作

| 异常情境 | 用户可见提示 / 错误码 | 建议恢复操作 |
|---|---|---|
| `--check` 发现缺少 Hub / Web 构建 | `pinned agent-autoloop checkout missing ... (run npm run setup)` | 执行 `npm run setup` 补齐缺失依赖 |
| 离线模式未缓存 Hub 或工具 | `OFFLINE_HUB_UNAVAILABLE` / `OFFLINE_TOOL_UNAVAILABLE` | 联网运行 `npm run setup`，或通过 `--hub-source` 提供已校验本地目录 |
| 下载产物被篡改或缺失校验文件 | `AUTOLOOP_SOURCE_DIGEST_MISMATCH` | 检查网络代理/镜像源，确认 `upstream.lock.json` 来源可信后重试 |
| 传入非 HTTPS 远程下载地址 | `INSECURE_DOWNLOAD_URL` | 仅允许 `https://`（本地回环调试除外） |
| 数据目录无写权限或为符号链接 | `<dataDir> setup failed / not writable` | 更换为当前用户有写权限的普通目录 `--data-dir` |
| 原生 `better-sqlite3` ABI 不匹配 | `better-sqlite3 failed to load` | 运行 `npm run setup` 或 `npm run setup -- --rebuild` 触发本地编译重建 |

---

## 6. 安全与隐私边界

1. **零特权安装**：`setup` 全程在用户态执行，可选包写入 `<dataDir>/tools`，不接触全局系统目录，也不改写仓库根 `package-lock.json`。
2. **下载传输安全**：远端 URL 强制使用 `https:`（仅回环测试地址 `127.0.0.1` / `localhost` / `[::1]` 例外），并设置 `64 MiB` 体积上限和 60 秒请求超时，防止大包与挂起攻击。
3. **路径与符号链接隔离**：校验压缩包和本地源码目录时禁止相对父目录逃逸（`..`）、绝对路径与任何符号链接文件，且先于临时目录全量核对 SHA-256 才允许原子替换目标目录。
4. **零密钥泄露**：所有输出及错误消息严禁打印任何环境变量密钥值，环境变量审计仍统一遵循 [doctor.mjs](../../scripts/doctor.mjs) 的脱敏摘要规范。

---

## 7. 产品验收标准（AC-01 ~ AC-07）

| 编号 | 验收标准 | 验证依据 |
|---|---|---|
| **AC-01** | 仓库业务代码、发布打包脚本、安装预览/升级控制器与操作文档彻底消除 Docker 与 Lima 依赖及历史来宾链路 | `rg` 审计无活跃引用；`T23.test.ts` 与 `T23-emitted-candidate.test.ts` 验证打包和准入均拒绝 `deploy/lima/*`、`Dockerfile`、`docker-compose.yml` 与 v2/v4 清单 |
| **AC-02** | 执行 `npm run setup -- --check` 仅做只读审计，缺失依赖时返回非零退出码且不创建数据目录或发起下载 | `install-deps.test.ts` 只读检查用例与真实冒烟验证 |
| **AC-03** | 执行 `npm run setup`（含 `--skip-npm` 快速冒烟）能正确核验基础环境并通过 `.tar.gz` 下载与核对全部 22 个固定 Autoloop Hub 文件的 SHA-256，支持完成后 `--check` 与 `doctor` 全绿 | 真实执行 `install-deps.mjs --skip-npm` → `--check` → `doctor.mjs` 与回环 HTTP tarball 集成测试 |
| **AC-04** | 下载包内容哪怕单字节被篡改，`setup` 必抛出 `AUTOLOOP_SOURCE_DIGEST_MISMATCH` 且不残留暂存与未验签目录；`--offline` 未命中缓存必拒绝下载 | `install-deps.test.ts` 篡改与离线阻断用例 |
| **AC-05** | 通过 `--with-cli` 与 `--with-feishu` 安装的可选包全部隔离在 `<dataDir>/tools`，仓库 `package-lock.json` 字节完全不变，且能被 `detectLocalCli`、`doctor.mjs` 与飞书 WS 工厂自动识别 | `install-deps.test.ts`、`ops-scripts.test.ts` |
| **AC-06** | `npm start` 自动触发依赖就绪守卫并正确透传受管工具路径与 Hub 路径 | `dev-local.mjs` 静态校验、语法检查及集成验证 |
| **AC-07** | 文档结构与链接完全合法，不破坏 T00/T28 设计与自述契约及既有测试基线 | `test:t00`、`lint`、`typecheck`、`test:unit`（包含 `T28`）、`test:contract`、`test:integration`、`test:recovery`、`check-release-evidence.mjs` 全量通过 |
