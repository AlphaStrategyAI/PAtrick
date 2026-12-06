# PAtrick 无虚拟机与安装阶段依赖管理 — 技术设计文档

- **版本**：v1.0
- **日期**：2026-12-06
- **状态**：已实施验证并合入 `main`（功能提交 `652864b`，合并提交 `0848e70`）
- **关联文档**：
  - [产品设计文档：无虚拟机与安装阶段依赖管理](../requirements/PAtrick无虚拟机与安装阶段依赖管理-产品设计.md)
  - [技术设计基线 v2.1](../designs/PAtrick技术设计-v2.md)
  - [产品设计基线](../designs/PAtrick产品设计.md)
  - [技术实现计划](../plans/PAtrick技术实现计划.md)
  - [发布候选包与验签记录](../operations/release-report.md)

---

## 1. 设计目标与硬性架构约束

本技术设计将产品需求落盘为两条互补的工程主线：

1. **发布/准入零虚拟机强门禁**：彻底清除所有 Docker、Lima、来宾模板与 pre-native 兼容路径，并将虚拟机/容器构件拒绝逻辑嵌入模板校验、包查验、打包筛选及候选签名测试闭环。
2. **安装阶段依赖检查与下载引擎**：基于纯 ESM（[scripts/install-deps.mjs](../../scripts/install-deps.mjs)）提供无外部构建依赖的安装前自检与自动化依赖准备能力，确保在 Node `>= 22`（当前环境 `22.23.5` 与 CI 声明 `26.13.0`）下无需额外转译器即可运行，并向外暴露类型声明（[scripts/install-deps.d.mts](../../scripts/install-deps.d.mts)）供测试与调用方导入。

### 不可破坏约束（Invariants）

- **锁定的设计输入只读**：严禁修改 `docs/designs/**`、`design-inputs.lock.json` 与 `release-evidence/**`（`tests/contract/T00.test.mjs` 与 `check-release-evidence.mjs` 强校）。
- **生产目标路径不变**：[upstream.lock.json](../../upstream.lock.json) 中 `productionPath.targets` 保持仅登记 `['registered-mac']`。
- **受保护通道实现与根锁文件不动**：不改动 [packages/integrations/feishu/provider-https.ts](../../packages/integrations/feishu/provider-https.ts)（满足 T25 空导出门禁），不改写根 `package-lock.json`。
- **README 契约不变**：`README.md` 与 `README.zh-CN.md` 中的 H2 章节结构、图片路径、本地相对链接与 `Install and run` 下的 `sh` 代码块必须满足 [tests/unit/T28.test.ts](../../tests/unit/T28.test.ts)（新增示例统一使用 `text` 代码围栏）。

---

## 2. 总体架构与核心链路

```mermaid
flowchart TD
    subgraph setupFlow["安装、预检与运行时发现链路"]
        CLI["\"CLI / npm run setup (scripts/install-deps.mjs)\""] --> Opts["\"parseInstallDepsArgs & env 解析\""]
        Opts --> EnvChecks["\"系统前置检查 (Runtime Mode / Node / npm / tar / git / dataDir)\""]
        EnvChecks --> NpmSqlite["\"工作区 node_modules 与 better-sqlite3 加载/重建\""]
        NpmSqlite --> WebDist["\"前端构建检查与编译 (@patrick/web dist)\""]
        WebDist --> HubEnsure["\"ensurePinnedAutoloopHub (校验 upstream.lock 与 22 文件摘要)\""]
        HubEnsure --> ToolsEnsure["\"ensureManagedToolPackages (<dataDir>/tools 按需隔离安装)\""]

        Start["\"npm start (scripts/dev-local.mjs --start)\""] -->|"调用 skipNpm=true"| CLI
        Start -->|"注入 toolsBin 到 PATH 与 PATRICK_AUTOLOOP_SRC"| Server["\"apps/service/src/server.ts\""]

        Doctor["\"npm run doctor (scripts/doctor.mjs)\""] -->|"只读探针 + 扫描 toolsBin"| EnvChecks
        LocalCli["\"packages/executor/src/backends/local-cli.ts\""] -->|"envWithManagedToolsPath"| ToolsBinDir["\"<dataDir>/tools/node_modules/.bin\""]
        FeishuWs["\"packages/integrations/feishu/ws-receiver.ts\""] -->|"createRequire 回退加载"| ToolsFeishuDir["\"<dataDir>/tools/node_modules/@larksuiteoapi/node-sdk\""]
    end

    subgraph releaseGate["发布打包与准入零 VM/容器门禁"]
        Pack["\"scripts/pack-release.mjs\""] -->|"过滤 isForbiddenVmArtifactPath"| Bundle["\"Candidate Envelope\""]
        Emit["\"deploy/lib/emitted-release.mjs\""] -->|"inspectBytes & checkVaultKitClosure"| VmCheck{"\"存在 VM/容器或 v2/v4 清单?\""}
        CheckRec["\"deploy/lib/deployment-templates.mjs#checkDeploymentRecord\""] --> VmCheck
        VmCheck -->|"是"| Reject["\"抛出 vm/container artifact forbidden / 拒绝准入\""]
        VmCheck -->|"否"| Admit["\"允许签名发布与原生 preview/upgrade\""]
    end
```

---

## 3. 彻底移除 Docker / Lima 与准入门禁设计

### 3.1 路径黑名单与角色类型收口

1. **统一判定函数 [`isForbiddenVmArtifactPath`](../../deploy/lib/deployment-templates.mjs#L12-L16)**：
   - 定义在 [deploy/lib/deployment-templates.mjs](../../deploy/lib/deployment-templates.mjs) 并在 [deploy/lib/deployment-templates.d.mts](../../deploy/lib/deployment-templates.d.mts) 声明：
     ```js
     export function isForbiddenVmArtifactPath(path) {
       return path.startsWith('deploy/lima/')
         || path === 'scripts/start-executor-vm.mjs'
         || /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|docker-compose(?:\.[^/]+)?\.ya?ml|\.dockerignore|lima\.ya?ml)$/iu.test(path);
     }
     ```
   - 在 [`checkDeploymentRecord`](../../deploy/lib/deployment-templates.mjs#L298-L310) 入口最前方增加检查，一旦命中立即抛出 `new Error('vm/container artifact forbidden: ' + path)`，阻断任何别名、目录改名或材料伪装。
2. **清单版本与模板角色收口**：
   - 从 `DeploymentRole` 移除 `'lima-executor-template'`，删除 `legacyGuestTemplate` 导出及其 `byDigest` 条目；
   - 将 `supportedInventoryVersions` 与 `inventoryVersion` 收口为仅接受原生与 runtime-only 清单版本（`1 | 6 | 7`），删除旧版 `legacy` 参数及 pre-native v2/v4 分支。

### 3.2 打包、查验、预览与代次升级收敛

| 模块 | 关键变更 | 安全 / 兼容意义 |
|---|---|---|
| [deploy/lib/emitted-release.mjs](../../deploy/lib/emitted-release.mjs) | 替换 `legacyGuestTemplate` 导入为 [`isForbiddenVmArtifactPath`](../../deploy/lib/deployment-templates.mjs#L12-L16)；移除 `inspectBytes` 的 `legacyGuest` 分支；无条件强制 `checkVaultKitClosure(inventoryPaths, complete)` 与 `!inventoryPaths.some(isForbiddenVmArtifactPath)` | 保证任何已签或未签发行包只要含 VM/容器构件或缺失 Vault Kit 均被拦截 |
| [deploy/runtime/install-preview.ts](../../deploy/runtime/install-preview.ts) | 移除 `& { lima?: GenerationNode }`、`retiredLimaNode` 校验、`publishedLegacyPlanSha256` 属性与第 701 行的旧计划哈希或分支 | 消除首装预览对历史来宾卷和 v2 计划的兼容性回退 |
| [deploy/runtime/lifecycle-generation.ts](../../deploy/runtime/lifecycle-generation.ts) | 从类型和 `upgradeBoundary` 逻辑移除 `lima` 节点与 retired 校验 | 升级边界仅验证原生当前代次与后继代次物理节点 |
| [scripts/pack-release.mjs](../../scripts/pack-release.mjs) | 引入 `isForbiddenVmArtifactPath` 过滤输入归档条目 | 即使工作区残留 `deploy/lima/`、`Dockerfile`、`docker-compose.yml` 也不会打包进候选包 |
| [scripts/release-evidence-plan.mjs](../../scripts/release-evidence-plan.mjs) | 从 `T09.scenarios` 移除 `executor-guest-evidence` | T09 发布证据收集与核验计划仅针对原生执行准入 |
| [upstream.lock.json](../../upstream.lock.json) | 移除 `guestEvidence`/`guestEvidenceSha256`，重写 `codex-cli`、`grok-build`、`dsh-cli` 的 probe 描述使之不再引用 Lima 来宾 | 锁文件事实表述与无虚拟机基线一致 |
| [tests/support/emitted-runtime-fixture.ts](../../tests/support/emitted-runtime-fixture.ts) | 移除 `{ version, guest }` 旧参数，改为泛化的 `overrides?: { schemaVersion?: number; extraFiles?: Array<{ path: string; role: string; data: Buffer }> }` | 支持在负面测试中直接构造 v2/v4 非法清单与注入 Docker/Lima 构件进行回归拦截 |

### 3.3 清理的遗留来宾资产清单

通过 `git rm -f` 删除以下 6 个不再适用的文件：
- `tests/support/fixtures/legacy-executor.yaml`
- `tests/support/fixtures/legacy-runtime-v4.json.gz`
- `tests/support/fixtures/legacy-runtime-v4.pins.json`
- `tests/support/legacy-runtime-fixture.ts`
- `docs/operations/evidence/executor-admission-guest.json`
- `tests/admission/T09-evidence.test.ts`

同时将上述来宾回执链接与表述从 [README.md](../../README.md)、[README.zh-CN.md](../../README.zh-CN.md)、[cli-report.md](../operations/cli-report.md)、[维护手册.md](../operations/维护手册.md)、[恢复与升级.md](../operations/恢复与升级.md)、[runtime-build-report.md](../operations/runtime-build-report.md) 与 [release-report.md](../operations/release-report.md) 中全面移除，并将历史兼容小节改写为**零虚拟机 / 零容器门禁验证**说明。

---

## 4. 安装阶段依赖检查与下载引擎设计

模块入口为纯 ESM 脚本 [scripts/install-deps.mjs](../../scripts/install-deps.mjs)，配套静态类型声明位于 [scripts/install-deps.d.mts](../../scripts/install-deps.d.mts)。选型纯 `.mjs` 而非直接 `node` 运行 `.ts`，是为了保证在未启用 `--experimental-transform-types` 的 Node `22.23.5`（当前主机版本）以及 Node `26.13.0`（CI 目标版本）环境下零标志位直接运行；对 `deepseek-harness` 锁定版本信息的读取也直接解析 `upstream.lock.json`，避免静态 `import *.ts` 造成 Node 22 启动失败。

### 4.1 导出接口与 CLI 参数表

| 导出函数 | 职责 |
|---|---|
| `resolveManagedToolsBin(dataDir)` | 计算受管 CLI 可执行目录 `<dataDir>/tools/node_modules/.bin` |
| `parseInstallDepsArgs(argv)` | 解析并校验全部 CLI 参数与可选 CLI 白名单（`codex` / `grok` / `dsh`） |
| `verifyAutoloopHubDirectory(dir, hub)` | 遍历校验固定 `autoloopHub.files` 的路径安全性、非符号链接、普通文件类型与 22 个 SHA-256 摘要 |
| `ensurePinnedAutoloopHub(options)` | 检查/下载/回退克隆/校验并原子发布 `<dataDir>/autoloop-hub-src` |
| `ensureManagedToolPackages(options)` | 非 root 安装/校验 `<dataDir>/tools` 下的可选 CLI 及 `@larksuiteoapi/node-sdk` |
| `runDependencyInstall(options)` | 编排全部 8 个检查与安装步骤并返回结构化汇总 `RunDependencyInstallSummary` |

CLI 支持参数：`--check` / `--check-only`、`--data-dir <dir>`、`--skip-npm`、`--skip-web-build`、`--skip-hub`、`--rebuild`、`--with-cli <list>`、`--with-feishu`、`--offline`、`--hub-source <dir>`、`--hub-tarball-url <url>`、`--hub-repo <url>`、`--json`、`--quiet-on-ok`、`--help` / `-h`。

### 4.2 8 阶段检查与执行流水线

[`runDependencyInstall`](../../scripts/install-deps.mjs#L685-L865) 按固定顺序执行并汇总结果：

1. **Runtime Mode**：记录 `ok` — `native host only (no Docker or Lima dependencies)`。
2. **Node.js 版本**：读取 `lock.platform?.node?.probeHostVersion ?? lock.runtime?.node ?? lock.node?.version ?? '26.13.0'`。主版本 `< 22` 置为 `fail`；`>= 22` 且低于目标版本（如 `22.23.5 < 26.13.0`）记为 `warn` 并允许继续。
3. **系统前置命令行**：探测 `npm`（仅在未跳过 npm 安装或请求了 `codex`/`dsh`/`feishu` 时作为 `fail` 前置）、`tar`、`git`。
4. **数据目录读写权限**：`--check` 下逐级查找最近存在父目录检查 `R_OK | W_OK | X_OK`（绝不写盘）；非 `--check` 下 `mkdirSync(dataDir, { recursive: true, mode: 0o700 })`。
5. **`node_modules` 与原生 `better-sqlite3`**：非 `--skip-npm` 时通过独立 Node 子进程加载 `better-sqlite3` 打开 `:memory:` 并执行 `SELECT 1`（隔离扩展模块缓存并兼容各 ABI）；缺失或失败时执行 `npm ci`（`--offline` 自动携带）及 `npm rebuild better-sqlite3` 后二次探活。
6. **Web 构建产物**：校验 `PATRICK_WEB_DIST` 或 `apps/web/dist/index.html`；缺失或 `--rebuild` 时执行 `npm run build -w @patrick/web`。
7. **Pinned Autoloop Hub**：调用 `ensurePinnedAutoloopHub`（外部 `PATRICK_HUB_URL` 时通过 `--skip-hub` 跳过）。
8. **可选受管包**：当传入 `--with-cli` 或 `--with-feishu` 时调用 `ensureManagedToolPackages`。

### 4.3 Pinned Autoloop Hub 下载、安全核验与原子切换序列

```mermaid
sequenceDiagram
    autonumber
    participant Caller as "runDependencyInstall / setup CLI"
    participant HubFn as "ensurePinnedAutoloopHub"
    participant Local as "本地缓存 (&lt;dataDir&gt;/autoloop-hub-src, /tmp)"
    participant Remote as "KKKKhazix/agent-autoloop 远端 / 回环测试服务器"
    participant Stage as "暂存目录 (.autoloop-hub-stage-*)"

    Caller->>HubFn: 校验 lock vs autoloopHub.commit (45aecbf5...)
    alt checkOnly == true
        HubFn->>Local: 遍历候选目录并 verifyAutoloopHubDirectory
        Local-->>Caller: ok (verified-local) 或 fail (missing/corrupt)
    else 非 checkOnly 且未传 --hub-tarball-url
        HubFn->>Local: 检查现有 targetDir / --hub-source / cache 22 文件摘要
        alt 缓存全部匹配
            HubFn->>Stage: 若需拷贝则 cpSync(dereference=false) 后复验摘要
            Stage->>Local: promoteStagedDirectory 原子 renameSync
            Local-->>Caller: ok (cached / local-copy)
        end
    end

    alt 需要网络获取
        alt offline == true
            HubFn-->>Caller: 抛出 OFFLINE_HUB_UNAVAILABLE
        else 联网下载
            HubFn->>Remote: assertAllowedDownloadUrl -> fetch tar.gz (&lt;= 64 MiB, 60s)
            alt 下载或解压失败且未显式指定 --hub-tarball-url
                HubFn->>Remote: 回退 git clone --no-checkout &amp; git checkout --detach 45aecbf5...
            end
            HubFn->>Stage: assertSafeRelativePath + assertNoSymlinkInSubtree + 22 文件 SHA-256 核验
            alt 任一路径逃逸、符号链接或摘要不匹配
                HubFn-->>Caller: 抛出 AUTOLOOP_SOURCE_DIGEST_MISMATCH 并清理 Stage
            else 全部通过
                HubFn->>Local: promoteStagedDirectory (先备份旧目录再 renameSync，失败回滚)
                Local-->>Caller: ok (installed, tarball 或 git-clone)
            end
        end
    end
```

关键工程细节：
- **锁文件字段对齐**：[upstream.lock.json](../../upstream.lock.json) 中源仓库地址位于 `repos['agent-autoloop'].remote`（`https://github.com/KKKKhazix/agent-autoloop.git`），`loadAutoloopPin` 按 `remote || repository || url || DEFAULT_AUTOLOOP_REPO` 顺序读取，并在推导 GitHub archive `.tar.gz` URL 时自动剔除结尾 `.git`。
- **防绕过机制**：当调用方显式提供 `--hub-tarball-url` 时，强制 `localCandidates = []`，防止测试或指定源意外回退复制到 `/tmp/agent-autoloop`；若传入 URL 返回篡改内容，`explicitTarballUrl` 路径也不得回退到 `git clone`，直接报错 `AUTOLOOP_SOURCE_DIGEST_MISMATCH`。
- **回滚安全的原子替换（`promoteStagedDirectory`）**：在 `<dataDir>` 同文件系统下先将现有 `autoloop-hub-src` 重命名为临时备份目录，将通过摘要验证的 `stageDir` `renameSync` 为正式目录后再删除备份；若途中 `renameSync` 失败则在 `catch` 中尝试恢复旧目录，且外层 `finally` 保证清零暂存目录。

### 4.4 受管可选工具安装机制

[`ensureManagedToolPackages`](../../scripts/install-deps.mjs#L509-L654) 隔离管理可选组件：
- 目标前缀固定为 `<dataDir>/tools`（自动生成 `0700` 目录与 `0600` 最小私有 `package.json`），执行 `npm install --no-audit --no-fund --prefix <toolsDir> <specs...>`，根 `package-lock.json` 与 `package.json` 零改动。
- 包映射规范：
  - `codex` → `@openai/codex`（支持测试注入 `packageSpecOverrides.codex`）
  - `dsh` → 从 `upstream.lock.json` 读取 `deepseek-harness` 的 `remote` 与锁定提交（`e8f7b93a344964de3dca1ace9e72b6e4d6de87cb`），构造 `git+https://github.com/deepseek-ai/deepseek-harness.git#e8f7b93a344964de3dca1ace9e72b6e4d6de87cb`
  - `feishu` → `@larksuiteoapi/node-sdk`（同时检查 `<repoRoot>/node_modules` 与 `<toolsDir>/node_modules`）
  - `grok` → 探测 `PATH` 与 `toolsBin`，缺失时记录 `warn` 引导按 xAI 官方方式手工安装。

### 4.5 错误码清单

| 错误码 / 前缀 | 抛出位置 | 触发条件 |
|---|---|---|
| `HUB_PIN_MISSING` | `loadAutoloopPin` | 锁文件或模板缺失 `agent-autoloop` commit |
| `HUB_PIN_MISMATCH` | `loadAutoloopPin` | `upstream.lock.json` 与 `deployment-templates.mjs` commit 不一致 |
| `AUTOLOOP_SOURCE_NOT_FOUND` | `ensurePinnedAutoloopHub` | 显式 `--hub-source` 目录不存在 |
| `AUTOLOOP_SOURCE_UNSAFE_PATH` | `assertSafeRelativePath` | Hub 清单路径包含空段、`.`、`..` 或绝对路径 |
| `AUTOLOOP_SOURCE_SYMLINK_FORBIDDEN` | `assertNoSymlinkInSubtree` | Hub 清单任意父目录或目标文件为符号链接 |
| `AUTOLOOP_SOURCE_PATH_ESCAPE` | `assertNoSymlinkInSubtree` | `realpathSync` 反查超出校验根目录 |
| `AUTOLOOP_SOURCE_DIGEST_MISMATCH` | `ensurePinnedAutoloopHub` | Hub 文件缺失、非普通文件或 SHA-256 摘要不符 |
| `OFFLINE_HUB_UNAVAILABLE` | `ensurePinnedAutoloopHub` | `--offline` 且本地无合法 Hub 缓存 |
| `INVALID_DOWNLOAD_URL` | `assertAllowedDownloadUrl` | 无法解析下载 URL |
| `INSECURE_DOWNLOAD_URL` | `assertAllowedDownloadUrl` | 非 `https:` 且非 `localhost`/`127.0.0.1`/`::1` |
| `HTTP_<status>` | `downloadToFile` | 远端归档返回非 2xx HTTP 状态码 |
| `DOWNLOAD_TOO_LARGE` | `downloadToFile` | 下载体积超出 `MAX_TARBALL_BYTES`（64 MiB） |
| `OFFLINE_TOOL_UNAVAILABLE` | `ensureManagedToolPackages` | `--offline` 且请求的 `--with-cli` / `--with-feishu` 本地未安装 |
| `TOOL_INSTALL_INCOMPLETE` | `ensureManagedToolPackages` | `npm install` 返回 0 但预期二进制或包清单文件不存在 |

---

## 5. 运行时与运维脚本集成设计

1. **脚本入口（[package.json](../../package.json#L19-L22)）**：新增 `"setup": "node scripts/install-deps.mjs"` 与 `"install:local": "node scripts/install-deps.mjs"`。
2. **本地启动器（[scripts/dev-local.mjs](../../scripts/dev-local.mjs#L21-L55)）**：在 `--start` 模式运行服务前调用 `runDependencyInstall({ skipNpm: true, skipHub: Boolean(process.env.PATRICK_HUB_URL?.trim()), quietOnOk: true })`；失败直接退出，成功则把存在的 `setup.toolsBin` 拼接到子进程 `PATH` 并透传 `PATRICK_AUTOLOOP_SRC`（若未预设）。
3. **只读诊断（[scripts/doctor.mjs](../../scripts/doctor.mjs#L55-L143)）**：
   - 第 0 项检查注入 `[ok  ] runtime mode: native host (no Docker or Lima required)`；
   - 第 2、3、5 项提示引导 `npm run setup`；
   - 第 6 项 CLI 探测构建 `cliEnv`，把 `<dataDir>/tools/node_modules/.bin` 附加至探测 `PATH`。
4. **本地 CLI 执行后端（[packages/executor/src/backends/local-cli.ts](../../packages/executor/src/backends/local-cli.ts#L173-L195)）**：
   - 导出 [`envWithManagedToolsPath`](../../packages/executor/src/backends/local-cli.ts#L173-L184)，解析 `PATRICK_DATA_DIR`（默认 `~/.patrick/local`）下的受管 `.bin` 目录，存在且未重复时追加到环境变量 `PATH`；
   - 接入 `detectLocalCli` 与 `LocalDirectExecutor.buildChildEnv`。
5. **飞书 WebSocket 工厂（[packages/integrations/feishu/ws-receiver.ts](../../packages/integrations/feishu/ws-receiver.ts#L291-L319)）**：
   - 保留首选 `await import('@larksuiteoapi/node-sdk')`；
   - 捕获导入异常后通过动态引入的 `createRequire` 尝试解析 `<dataDir>/tools/node_modules/@larksuiteoapi/node-sdk/package.json`，均不可用时维持原有 `throw new Error('FEISHU_WS_SDK_UNAVAILABLE')`。

---

## 6. 跨平台兼容性与测试验证体系

### 6.1 跨平台修复要点

- **`/private/tmp` 兼容修复（[tests/recovery/T22-library.test.ts](../../tests/recovery/T22-library.test.ts#L90-L91)）**：将硬编码 `/private/tmp/patrick-T22-library-` 替换为 `join(realpathSync(tmpdir()), 'patrick-T22-library-')`（macOS 下解析为 `/private/tmp/...`，Linux 下为 `/tmp/...`），使 `npm run test:recovery` 在 Linux 与 macOS 均稳定通过。
- **`/usr/bin/plutil` 平台保护（[tests/admission/T23-emitted-candidate.test.ts](../../tests/admission/T23-emitted-candidate.test.ts#L172-L187)）**：仅在 `process.platform === 'darwin'` 时调用 `/usr/bin/plutil`，非 Darwin 平台校验生成的 plist XML 关键标签内容。

### 6.2 测试矩阵与基线验证结果

| 测试/校验目标 | 验证内容 | 实跑结果 |
|---|---|---|
| `npm run test:t00` | T00 锁定设计输入完整性与 `registered-mac` 单机约束 | 2/2 通过 |
| `npm run lint` | 全部 `.mjs`/`.ts`/`.tsx` 静态规范与无未使用变量检查 | 通过（退出码 0） |
| `npm run typecheck` | 根目录 `tsc --noEmit` 与 `@patrick/web` 类型检查（含 `install-deps.d.mts`） | 通过（退出码 0） |
| `npm run build -w @patrick/web` | Web 工作台生产产物构建 | 通过（退出码 0） |
| `node scripts/check-release-evidence.mjs release-evidence/impl-2026-11-19` | T09 无 `executor-guest-evidence` 后的发布证据场景核对 | 58 个场景全部通过 |
| 真实安装冒烟 (`install-deps.mjs --skip-npm` → `--check` → `doctor.mjs`) | 从 KKKKhazix tarball 下载并验签 22 个 Hub 文件、只读复用核验、诊断全绿 | 全部退出码 0（Result: OK） |
| [tests/unit/install-deps.test.ts](../../tests/unit/install-deps.test.ts) | CLI 参数解析、`--check` 只读、回环 HTTP 下载与原子切换、单字节篡改拦截、`--offline` 拒载、非 root `<dataDir>/tools` 安装 CLI/Feishu 并被运行时发现、无 Docker/Lima | 6/6 通过 |
| [tests/unit/ops-scripts.test.ts](../../tests/unit/ops-scripts.test.ts) | `doctor` 报告 `runtime mode` `ok` 且识别 `<dataDir>/tools/node_modules/.bin` CLI | 5/5 通过 |
| `npm run test:unit` | 含 `T26.test.ts`、`T28.test.ts`、`native-executor-admission.test.ts` 等全部单元测试 | 20 文件 / 332 用例全部通过 |
| `npm run test:contract` | 契约测试全集 | 7 文件 / 70 用例全部通过 |
| `npm run test:integration` | 集成测试全集 | 62 文件 / 659 用例全部通过 |
| `npm run test:recovery` | 恢复与安全门禁测试全集（修复 `T22-library.test.ts` 路径可移植性后） | 16 文件通过 / 1 个 Darwin 专用文件跳过，383 通过 / 0 失败 |
| `npm run test:admission` | 本次改动及零 VM 门禁测试 `T23.test.ts`、`T23-emitted-candidate.test.ts`、`T23-lifecycle-generation.test.ts` | 上述全部通过（22 文件 / 605 通过；4 个 macOS/`launchd`/Node 26 专用测试 `T23-build`/`T23-cli`/`T23-controlled-role-launch`/`T23-launchd-install` 共 11 用例属运行环境差异） |

---

## 7. 文件变更映射与演进方向

| 领域 | 涉及文件 |
|---|---|
| 零 VM/容器校验与模板 | [deployment-templates.mjs](../../deploy/lib/deployment-templates.mjs)、[deployment-templates.d.mts](../../deploy/lib/deployment-templates.d.mts)、[emitted-release.mjs](../../deploy/lib/emitted-release.mjs)、[install-preview.ts](../../deploy/runtime/install-preview.ts)、[lifecycle-generation.ts](../../deploy/runtime/lifecycle-generation.ts) |
| 打包与证据锁定 | [pack-release.mjs](../../scripts/pack-release.mjs)、[release-evidence-plan.mjs](../../scripts/release-evidence-plan.mjs)、[upstream.lock.json](../../upstream.lock.json) |
| 安装阶段依赖管理核心 | [install-deps.mjs](../../scripts/install-deps.mjs)、[install-deps.d.mts](../../scripts/install-deps.d.mts)、[package.json](../../package.json) |
| 运行时与预检集成 | [dev-local.mjs](../../scripts/dev-local.mjs)、[doctor.mjs](../../scripts/doctor.mjs)、[local-cli.ts](../../packages/executor/src/backends/local-cli.ts)、[ws-receiver.ts](../../packages/integrations/feishu/ws-receiver.ts) |
| 测试与文档 | [install-deps.test.ts](../../tests/unit/install-deps.test.ts)、[ops-scripts.test.ts](../../tests/unit/ops-scripts.test.ts)、[T26.test.ts](../../tests/unit/T26.test.ts)、[native-executor-admission.test.ts](../../tests/unit/native-executor-admission.test.ts)、[T23.test.ts](../../tests/admission/T23.test.ts)、[T23-emitted-candidate.test.ts](../../tests/admission/T23-emitted-candidate.test.ts)、[T23-lifecycle-generation.test.ts](../../tests/admission/T23-lifecycle-generation.test.ts)、[T22-library.test.ts](../../tests/recovery/T22-library.test.ts)、[emitted-runtime-fixture.ts](../../tests/support/emitted-runtime-fixture.ts)、中英文 README 与 `docs/operations/*` |

### 后续可选演进方向

1. 在 macOS Apple Silicon + Node `26.13.0` 宿主上补充执行 `T23-build`、`T23-cli`、`T23-controlled-role-launch` 与 `T23-launchd-install` 以获取完整的签发准入证据。
2. 如未来扩展除 `codex`/`dsh`/`grok` 外的执行后端，可直接在 `ensureManagedToolPackages` 注册新的固定版本 npm/git 规格及 `envWithManagedToolsPath` 探测逻辑，保持零容器与非 root 隔离原则。
