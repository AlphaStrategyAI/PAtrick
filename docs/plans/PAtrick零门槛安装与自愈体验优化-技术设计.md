# PAtrick 零门槛安装与自愈体验优化 — 技术设计文档

- **版本**：v1.1（已评审定稿 — 经 Codex `gpt-6.2-astra` 深度架构 Review 优化）
- **日期**：2026-12-07
- **状态**：已定稿，将在分支 `feat/zero-friction-install-experience` 交由 `gpt-6.2-sol` 分任务实现
- **关联文档**：
  - [产品设计文档：PAtrick 零门槛安装与自愈体验优化](../requirements/PAtrick零门槛安装与自愈体验优化-产品设计.md)
  - [PAtrick 一键安装与 Web 引导配置 — 技术设计文档](./PAtrick一键安装与Web引导配置-技术设计.md)
  - [AGENTS.md — 工程准则与红线](../../AGENTS.md)

---

## Review 修订记录（Codex `gpt-6.2-astra`）

基于 `gpt-6.2-astra` 对 v1.0 初稿及仓库实测契约的 6 轮深度静态核查，本次将以下高危阻塞项全部吸收为强制实现契约：
1. **严格隔离 `--skip-npm` 与自动依赖检查**：显式 `--skip-npm` 保持 `info/skipped`（不因合成夹具无 `node_modules` 失败，不写指纹）；拆分为 `forceWorkspaceInstall`、`forceWebBuild`、`requireLegacySqlite`，修复 `--repair` 复用 `rebuild:true` 误触发 `better-sqlite3` 重编译的问题，拒绝 `--repair` 与 `--skip-npm` 同传。
2. **`--ignore-scripts` 仅作为受限降级且做真能力探活**：仅当失败归因于可选 `better-sqlite3` 原生编译且 `PATRICK_SQLITE_DRIVER !== 'better-sqlite3'` 时降级重试 `--ignore-scripts --include=dev --include=optional`（严禁吞掉网络/校验/磁盘故障，严格继承 `--offline`）；子进程实际运行 `esbuild.transformSync`、`vite/bin/vite.js build`（校验产出的 `index.html` 与资产）、`protobufjs` 编解码与 `node:sqlite` + FTS5 探活成功后，才原子写入 `.patrick-lock.sha256`。
3. **Strict POSIX `sh`（`dash` + macOS `/bin/sh`）与原子升级事务**：去除全部 Bash 特性（含非标 `local`、数组、`$RANDOM`、`[[ ]]`、`pipefail`、管道吞码）；升级先 stage → 校验/探活 → 拒绝危险路径 → 通过旧 CLI 停服 → 双 rename 保留 rollback 至新版本健康后再清理；`--from-local` **不笼统排除 `dist`**（保留预建 `apps/web/dist/index.html`）。
4. **`server.ts` 诊断页严苛边界**：`resolveStaticRoot()` 拆分为 `disabled | missing | invalid | ready`；仅 `webDistDir !== null && status === 'missing' && localControlTrust && GET ('/' | '/setup') && Accept 明确含 text/html(q>0) && (!Sec-Fetch-Mode || navigate)` 时返回 `200`（`Cache-Control: no-store`、`Vary`、`nosniff`），绝不泄露库路径或密钥，不影响 `/api/*`、`/healthz`、`HEAD` 与 `GET /unknown`。
5. **Standalone 运行包物料完整闭合**：补齐 `packages/executor/harness/*`（`bundle.ts`）、`deploy/lib/deployment-templates.mjs` + `upstream.lock.json`（`doctor.mjs`）、`assets/vault-kit/`（`kit-path.ts`）、`fixtures/evaluation/product/manifest.json`（`evaluation.ts`）、`migrations/`（`database.ts`）及 `web/dist/`（`server.ts`）；`node-sqlite.ts` 仅在显式请求 `better-sqlite3` 且缺失时报错；输出 `esbuild metafile` 与 external 审计清单，并在仓外无 `node_modules` 干净目录做全链路实测（修正 API 路由：`PUT /api/v1/workspace/doc` 与 `GET /api/v1/workspace/docs`）。
6. **`install-launchagent.mjs` 三模式隔离 & `PAtrickMenuBar.swift` 并发/架构门禁**：`.app` 登录自启不写 `KeepAlive`、不用 `-W`；Swift 采用串行生命周期队列、严格校验 `pid` 匹配 `runtime.json`、世代级 `NSAlert` 防重复、异步有界 Quit、`swiftc -swift-version 5 -target <arch>-apple-macos13.0 -warnings-as-errors`；Node 下载严格依据 `upstream.lock.json` `platform.node.probeHostVersion = "v26.13.0"` 与 `SHASUMS256.txt` / 固定 SHA-256 校验且核对真实 Mach-O/ELF 架构。
7. **`AiSetupCard.tsx` 无障碍/组合提交防重 & Windows ZIP 优先**：保留 `setup-ui.test.tsx` 全部文本/`testid` 契约；组合动作基于单份不可变 payload 先调 `testAi` 成功后再调 `saveAi`（不连调易吞错的 `handleTest`）；Windows 发行首选自包含 ZIP（PS 5.1+ UTF-8/TLS1.2/真实已知目录快捷方式）。

---

## 1. 总体架构设计

```mermaid
flowchart TB
    subgraph BuildCI["构建与发布期 (CI / 维护者执行)"]
        WebBuild["@patrick/web Vite Build -> web/dist"]
        StandaloneBuild["scripts/build-standalone.mjs -> server.mjs + 完整侧挂资产 (zero node_modules)"]
        MacPkg["scripts/build-macos-app.mjs --standalone --dmg (Swift + standalone + 校验 Node 26)"]
        WinPkg["release-desktop.yml -> PAtrick-windows-x64.zip + SHA256SUMS.txt"]
    end

    subgraph UserEntry["普通用户零编译入口 (Zero node_modules / Zero npm ci)"]
        MacDMG["macOS: PAtrick.app (.dmg + 原生 NSAlert 诊断 + LaunchAgent App 模式)"]
        PosixSh["macOS/Linux: install.sh (Strict POSIX sh + 原子升级/回滚 + --mirror cn)"]
        WinPS["Windows: install.ps1 / start-patrick.bat"]
    end

    subgraph DevSelfHeal["源码用户 & 自愈链路 (npm run setup / patrick repair)"]
        DepsHeal["install-deps.mjs: inspectWorkspaceDeps() + node vite.js + 受限 --ignore-scripts 降级 + 能力实测 + 同步盘告警"]
        CliRepair["patrick-cli.mjs repair & server.ts (missing 状态浏览器诊断页)"]
    end

    WebBuild --> StandaloneBuild
    StandaloneBuild --> MacPkg
    StandaloneBuild --> WinPkg
    StandaloneBuild --> PosixSh
    MacPkg --> MacDMG
    WinPkg --> WinPS
```

---

## 2. 受保护资产与核心工程不变量约束

1. **只读锁定资产零改动**：绝不修改 `docs/designs/**`、`design-inputs.lock.json`、`release-evidence/**`、`LICENSE`、`README.md`、`README.zh-CN.md`、`apps/web/src/app/navigation.ts`、`packages/integrations/feishu/provider-https.ts`、`upstream.lock.json` 与已有迁移 `0002`–`0034`。
2. **`better-sqlite3` 双态分离**：
   - 保持 `packages/storage/package.json`、`package-lock.json` 及 `scripts/build-runtime.mjs` 不变，保证 `T00` / `T02` / `T22` / `T23` / `T25` / `T27` / `ops-scripts.test.ts` 零退化。
   - **开发安装态**：仅在未指定 `PATRICK_SQLITE_DRIVER=better-sqlite3` 且失败归因于原生 C++ 编译时，降级执行 `--ignore-scripts` 并验证其余关键运行时能力。
   - **Standalone 发行态**：打包期将 `'better-sqlite3'` 隔离在运行时按需边界（`node-sqlite.ts` 顶层仅加载内置 `node:sqlite`，仅当显式指定 `PATRICK_SQLITE_DRIVER=better-sqlite3` 且包缺失时才抛出清晰错误）。
3. **Node 26 `erasableSyntaxOnly` 与 macOS `realpathSync`**：所有 `.ts`/`.mjs` 代码无参数属性/`enum`/运行时 `namespace`，入口判断用 `realpathSync`，TS 测试引用的 `scripts/*.mjs` 必须配齐 `.d.mts`，并通过 `eslint .` 与 `tsc --noEmit`。

---

## 3. 分任务详细实现规格（Task 1 ~ Task 6）

### Task 1（P0-A）：深度依赖自检、受限降级自愈与 `patrick repair`
**涉及文件**：
- `scripts/install-deps.mjs`、`scripts/install-deps.d.mts`
- `scripts/patrick-cli.mjs`、`scripts/patrick-cli.d.mts`
- `scripts/dev-local.mjs`
- `scripts/doctor.mjs`

**实现要点**：
1. **语义拆分（`parseInstallDepsArgs` & `runDependencyInstall`）**：
   - 新增 `--repair` 参数（若同时传 `--skip-npm`，参数校验阶段立即抛出清晰错误）。
   - `runDependencyInstall` 选项保持向后兼容，新增细粒度控制：`repair?: boolean`、`forceWorkspaceInstall?: boolean`、`forceWebBuild?: boolean`、`requireLegacySqlite?: boolean`。`--repair` 仅开启 `forceWorkspaceInstall` 与 `forceWebBuild`，**绝不开启 `requireLegacySqlite` 或强制重编 `better-sqlite3`**。
   - 当 `options.skipNpm === true` 时，保留 `info: npm deps skipped (--skip-npm)` 语义，**不得**因合成测试仓缺乏 `node_modules` 或 `package-lock.json` 而报错，也不写指纹文件。
2. **`inspectWorkspaceDeps(repoRoot, { needWebBuild })`**：
   - 校验运行时依赖可读性（不依赖包 `exports` 字段暴露 `package.json`——优先 `createRequire(join(workspacePkgJson))` `resolve(...)` 或直接定位已安装目录中的入口文件）：`hono`（在 `apps/service`）、`zod`（在 `packages/contracts`）、`@earendil-works/pi-agent-core`（在 `packages/executor`）。
   - 若 `needWebBuild` 为 true（即未传 `--skip-web-build` 且实际目标 `webIndex` 不存在或 `forceWebBuild`/`rebuild` 为 true）：校验 `apps/web` 可解析到 `vite`（取得真实 `vite/bin/vite.js` 路径）与 `react`。
   - 若 `repoRoot/package-lock.json` 存在：检查 `node_modules/.patrick-lock.sha256` 是否与当前 lockfile SHA-256 一致；缺 lockfile 的合成仓不报指纹错误。
3. **安装执行与受限降级**：
   - 有 `package-lock.json` 用 `npm ci --include=dev --include=optional --no-audit --no-fund`，无 lockfile 用 `npm install --include=dev --include=optional --no-audit --no-fund`；仅安装子进程传 `{ ...env, NODE_ENV: 'development', npm_config_include: 'dev,optional' }`，不改变构建前端或父进程 `env`。
   - 仅当非 `--offline`、非 `requireLegacySqlite`、`env.PATRICK_SQLITE_DRIVER !== 'better-sqlite3'` 且错误输出明显指向原生编译/gyp/python/xcode/better-sqlite3 时，打印 `[warn]` 诊断并以 `--ignore-scripts` 同参重试一次；网络超时、integrity mismatch、磁盘权限等错误直接 fail 并保留真实首行诊断。
   - 实现 `firstMeaningfulLine(text)`：跳过空行、`ExperimentalWarning`、`(Use \`node --trace-warnings ...\`)`、`npm notice`，若仍为空则返回 `"<cmd> exited with code <code>"`，彻底消灭 `(unknown)`。
   - 能力探活成功后才原子写入 `node_modules/.patrick-lock.sha256`：
     - 若检测到 `esbuild`（构建/打包需用）执行子进程 `transformSync('export const x:number=1',{loader:'ts'})` 验证真实产出；
     - 校验内置 `node:sqlite` + FTS5 trigram；
     - 若需构建 `@patrick/web` 且有 `vite/bin/vite.js`，直接以 `process.execPath` 执行 `[viteBinPath, 'build']`（`cwd: join(repoRoot, 'apps/web')`），不再依赖 `.bin/vite` 软链；
     - 在非 `--check` 正常安装路径，`verifyWorkspaceCapabilities` 全部通过后写指纹（`--check` 只读检查，绝不写磁盘）。
4. **云同步目录识别（`detectCloudSyncPath(targetPath)`）**：
   - 将路径做标准化切分（含 `realpathSync` 可用时的真实路径），识别片段 `同步空间`、`Mobile Documents`、`com~apple~CloudDocs`、`OneDrive`、`Dropbox`、`Nutstore`、`坚果云`、`SynologyDrive`、`Google Drive`（避免误伤 `/Users/alice/src`），在 `install-deps.mjs` 与 `doctor.mjs` 输出 `[warn] cloud sync path` 建议迁移到 `~/.patrick/app`，不改变退出码。
5. **`patrick-cli.mjs` & `dev-local.mjs`**：
   - `dev-local.mjs` 与 `patrick-cli.mjs` `runStart` 使用 `inspectWorkspaceDeps(REPO_ROOT, { needWebBuild })` 判断是否需要触发 `runDependencyInstall`，不再凭 `existsSync('node_modules')` 假定就绪；
   - `patrick-cli.mjs` 新增 `repair` 子命令：调用 `runStop` 停掉现存服务 → 调用 `runDependencyInstall({ repoRoot: REPO_ROOT, dataDir, repair: true, skipHub: true })` → 报告完成。

---

### Task 2（P0-B）：Strict POSIX `install.sh`、`install-launchagent.mjs` 三模式与 `server.ts` 诊断页
**涉及文件**：
- `scripts/install.sh`
- `scripts/install-launchagent.mjs`
- `apps/service/src/server.ts`

**实现要点**：
1. **`scripts/install.sh`（严格 `#!/bin/sh` + `set -eu`）**：
   - 兼容 Linux `dash` 与 macOS `/bin/sh`：**禁止使用 Bash 数组、`${arr[@]}`、`+=`、`[[ ... ]]`、`$RANDOM`、`pipefail`、以及脚本内 `local` 关键字**（需要作用域隔离的函数使用子 shell `( ... )` 或统一前缀命名并在脚本末尾 `cat > "$BIN_DIR/patrick"` 生成严格 POSIX `sh` shim）。
   - 默认 `REPO_SLUG="${PATRICK_REPO_SLUG:-PatrickFeng1024/PAtrick}"`。
   - 新增支持 `--mirror <auto|cn|official>`、`--from-source`、`--no-modify-path`、`--repair`（保留全部已有英文 `--help` 和 `--dry-run` 输出字段以确保既有测试稳定）。
   - **安全下载与原子升级**：
     - 除 `--from-local`、`--tarball-url`、`--from-source` 外，默认按 GitHub Release 尝试拉取 `patrick-standalone-*.tar.gz` + `SHA256SUMS.txt`；仅在返回 HTTP 404（该 Release 无独立包资产）时提示并回退 `--ref` 源码包；**校验和失败/篡改绝不降级**。Node 下载与源码下载支持 `--mirror cn` 或超时自动切镜像（`https://npmmirror.com/mirrors/node`），带进度条与 3 次重试；所有下载先落 `mktemp` 临时文件验证后再 `tar -xzf`，不用 `tar | tar` 丢上游退出码。
     - `--from-local` 仅排除 `.git`、`node_modules`、`test-results`、`playwright-report`、`docs/designs`，**不排除 `dist`**（保留 `apps/web/dist/index.html`）；升级期间也不盲目把旧 `node_modules` 移给新目录。
     - 拒绝危险目标路径（`/`、`$HOME`、与 `$DATA_DIR` 或 `$FROM_LOCAL` 相等/重叠）。
     - 升级前若 `$BIN_DIR/patrick` 存在则先通过信任 CLI 优雅 `stop --data-dir "$DATA_DIR"`；用同文件系统 staging 准备完且探测通过（CLI `--version` / 必需入口存在）后，双 `rename`/目录切换保留 `.bak` 直至新实例启动健康检查通过才移除旧目录（异常时回滚恢复）。
     - 进度提示统一输出到 `stderr`（或保留 `--dry-run` 干净 stdout），含 `[1/4]..[4/4]` 中文分步输出。
   - **幂等写入 `PATH`**：检测 `$SHELL`，非 `--dry-run` / `--no-modify-path` / `CI` 且有可靠 `$HOME` 时，对 `~/.zshrc` / `~/.bashrc` / `~/.profile` / `${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish` 幂等检查并追加 `# >>> PAtrick PATH >>>`（包含精确 `--bin-dir` 路径，fish 使用 `contains` + `fish_add_path`；已有残缺标记时告警而非截断；保留软链与权限；无 rc 文件则安全创建或输出绝对 shim 路径）。
2. **`scripts/install-launchagent.mjs`**：
   - 新增 `--app-bundle <path>` 与 `--standalone` 参数：
     - **默认源码模式**：保持原有 `Label`、`server.ts` + `--import ts-loader.mjs` `ProgramArguments` 与 `KeepAlive: { SuccessfulExit: false }`，补充 `PATRICK_AUTO_PORT: '1'`。
     - **`--standalone` 模式**：监督 `node <root>/server.mjs` + `KeepAlive: { SuccessfulExit: false }` + `PATRICK_AUTO_PORT: '1'`。
     - **`--app-bundle <appPath>` 模式**：生成 `ProgramArguments = ["/usr/bin/open", "-a", absAppPath]`、`RunAtLoad = true`、**不写 `KeepAlive`、不加 `-W`**，并校验 `.app` 与 `Contents/MacOS/PAtrickMenuBar` 存在；`--install` 时自动卸载可能冲突的旧监督实例再加载。
3. **`apps/service/src/server.ts`（精细诊断页边界）**：
   - `resolveStaticRoot` 返回显式状态机：`{ kind: 'disabled' } | { kind: 'missing'; expectedIndexPath: string } | { kind: 'invalid' } | { kind: 'ready'; root: string; indexPath: string }`。
   - 仅当 **同时满足** `options.webDistDir !== null`、`staticState.kind === 'missing'`、`localControlTrust === true`、`request.method === 'GET'`、`url.pathname === '/' || url.pathname === '/setup'`、`Accept` 明确包含 `text/html`（且对应 `q` 值 > 0，不把空头或 `*/*` 当作浏览器主文档导航）、且若请求携带 `Sec-Fetch-Mode` 则为 `'navigate'`（若携带 `Sec-Fetch-Dest` 则为 `'document'`）时：
     - 返回 `200`，`Content-Type: text/html; charset=utf-8`，`Cache-Control: no-store`，`Vary: Accept, Sec-Fetch-Mode, Sec-Fetch-Dest`，`X-Content-Type-Options: nosniff`；
     - 页面展示简洁安全的中文诊断页与 `/healthz` 检查链接（源码模式提示执行 `npm run setup -- --repair`，不泄露 DB 路径、环境变量或任何凭据）。
   - 其他所有请求（`GET /unknown`、`HEAD /`、`POST`、`Accept: application/json`、`text/html;q=0`、`/api/*`、`/healthz`、`webDistDir: null`、`status === 'invalid'`）完全走原有路由契约。

---

### Task 3（P1-A）：自包含单文件服务端与闭合侧挂物料（`build-standalone.mjs`）
**涉及文件**：
- `scripts/build-standalone.mjs`、`scripts/build-standalone.d.mts`
- `package.json`（新增 `"build:standalone": "node scripts/build-standalone.mjs"`）
- `packages/storage/src/database.ts`、`packages/storage/src/node-sqlite.ts`
- `packages/executor/src/bundle.ts`
- `packages/integrations/vault/kit-path.ts`、`packages/domain/src/evaluation.ts`
- `apps/service/src/server.ts`
- `scripts/patrick-cli.mjs`、`scripts/doctor.mjs`

**实现要点**：
1. **运行时路径自适应解析（兼顾源码仓与 standalone 根目录平铺布局）**：
   - `packages/storage/src/database.ts`：`resolveMigrationsDir(override)` 优先级：显式 `options.migrationsDir` → `PATRICK_MIGRATIONS_DIR`（若显式传入/设置但不存在或无效，**直接报错不降级**）→ 检查存在 `manifest.json` 的模块同级 `./migrations/`（standalone）→ `../migrations/`（源码包）→ `../../packages/storage/migrations/`。
   - `apps/service/src/server.ts`：`defaultWebDistDir()` 检查 `PATRICK_WEB_DIST` → 模块同级 `./web/dist`（standalone）→ `../../web/dist`（源码）。
   - `packages/executor/src/bundle.ts`：`resolveHarnessDir()` 检查 `PATRICK_HARNESS_DIR` → 模块同级 `./harness`（standalone）→ `../harness`（源码）。
   - `packages/integrations/vault/kit-path.ts` & `packages/domain/src/evaluation.ts`：在 bundled/standalone 布局下优先定位同级 `./assets/vault-kit/`（存在时优先于 `../assets/vault-kit/`）与 `./fixtures/evaluation/product/manifest.json`（存在则用，不存在保持原路径）。
   - `packages/storage/src/node-sqlite.ts`：确保仅当显式请求 `driver === 'better-sqlite3'` 或 `PATRICK_SQLITE_DRIVER === 'better-sqlite3'` 且加载失败时才抛出可读提示（`LEGACY_SQLITE_UNAVAILABLE: better-sqlite3 not available; built-in node:sqlite is supported`），默认 `node:sqlite` 路径零访问 `better-sqlite3`。
   - `scripts/doctor.mjs`：兼容探测 standalone 布局的 `./web/dist/index.html` 与同目录 `deploy/lib/deployment-templates.mjs`。
2. **`scripts/build-standalone.mjs` 打包与物料闭合清单**：
   - 若缺 `apps/web/dist/index.html` 且未 `--skip-web-build`，使用 `node vite.js build` 构建前端。
   - 调用 `esbuild.build({ entryPoints: ['apps/service/src/server.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: join(stageDir, 'server.mjs'), metafile: true, banner: { js: "import { createRequire as __patrickCreateRequire } from 'node:module'; const require = __patrickCreateRequire(import.meta.url);" }, external: ['node:*', ...builtinModules, '@larksuiteoapi/node-sdk'] })`（其中 `'better-sqlite3'` 通过轻量 esbuild resolve 插件映射到抛错 stub 避免打入原生绑定；`@larksuiteoapi/node-sdk` 保持 optional 运行时按需加载或从 `<dataDir>/tools` 加载）。
   - 输出并校验 `metafile` 确认无意外外部包残留；将以下物料完整复制到 `stageDir`：
     - `migrations/`（`packages/storage/migrations/*`）
     - `web/dist/`（`apps/web/dist/*`）
     - `harness/`（`packages/executor/harness/*`）
     - `assets/vault-kit/`（`assets/vault-kit/*`）
     - `fixtures/evaluation/product/manifest.json`
     - `deploy/lib/deployment-templates.mjs` + `upstream.lock.json`
     - `scripts/`（`patrick-cli.mjs`, `patrick-cli.d.mts`, `install-deps.mjs`, `install-deps.d.mts`, `doctor.mjs`, `local-backup.mjs`, `install-launchagent.mjs`）
     - 精简 `package.json`（保留 `name`, `version`, `type: "module"`, `bin: { patrick: "./scripts/patrick-cli.mjs" }`）
   - 打出 `dist/standalone/patrick-standalone-<version>.tar.gz` + `.sha256` + `manifest.json`（含文件清单与大小统计）。
3. **`scripts/patrick-cli.mjs` 双布局识别**：
   - 定义 `resolveServiceLaunch(appRoot)`：若存在 `join(appRoot, 'server.mjs')`，以 `[serverMjsPath]` 启动；否则以 `[--env-file-if-exists=..., --import ts-loader.mjs, apps/service/src/server.ts]` 启动。当处在 standalone 布局（存在 `server.mjs` 且 `web/dist/index.html` 就绪）时，跳过 `node_modules` 安装检查。

---

### Task 4（P1-B）：消费级 macOS `.app` / `.dmg` 与 Release 自动构建流水线
**涉及文件**：
- `scripts/build-macos-app.mjs`、`scripts/build-macos-app.d.mts`
- `desktop/macos/PAtrickMenuBar.swift`、`desktop/macos/README.md`
- `.github/workflows/release-desktop.yml`

**实现要点**：
1. **`scripts/build-macos-app.mjs`**：
   - 新增 `--standalone` 布尔参数（并在 `tests/unit/desktop-macos.test.ts` 同步 `parseBuildMacosAppArgs` 返回契约 `standalone: false`）。
   - `--standalone` 开启时调用 `stageStandaloneRuntimeTree` 将独立运行包打入 `Contents/Resources/app`，同时若未传 `--node-bin` 且 `--node-bin` 架构检验（使用 `file` 或读取二进制文件头验证与 `--arch` 一致，防止 arm64 runner 打出标称 x64 的错架构包！）通过时，将便携 Node 复制进 `Contents/Resources/node/bin/node`。
   - 编译 Swift 时使用 `swiftc -swift-version 5 -target ${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos13.0 -O -warnings-as-errors -framework Cocoa ...`（允许显式环境开关或自动按宿主机/目标架构匹配），确保零警告。
2. **`desktop/macos/PAtrickMenuBar.swift`**：
   - 使用专用串行生命周期队列管理 `start/stop/restart`；维护递增 `launchGeneration` 与 `intentionalStop` 及每代一次的 `alertShownForGeneration` 防止重复弹窗；
   - `resolveAppDir()` 优先查找 `server.mjs`（standalone）→ `apps/service/src/server.ts`（源码）；
   - `resolveNodeBin()` 优先检查随包 `Contents/Resources/node/bin/node` 与 `~/.patrick/runtime/node/bin/node`，并对任何候选实际执行快速校验（`node -e "process.versions.node..."` 与 `require('node:sqlite')`），跳过不满足 `>= 22.13` 的旧版系统 Node；
   - 健康检查严格调用 `readRuntimeUrl(matchingPid: childPid)`，不再盲目把未确认来源的 `127.0.0.1:7777` 认作本次启动成功；
   - Quit 路径异步发出 `terminate()` + 2 秒有界等待后结束，绝不长时间卡死 UI 线程；
   - 状态栏支持 SF Symbols（`NSImage(systemSymbolName:accessibilityDescription:)`，`circle.fill` / `arrow.triangle.2.circlepath` / `exclamationmark.triangle.fill`，加载失败回退文本）+ 无障碍描述（不以颜色作唯一状态区分）；
   - 启动或运行时异常（未找到有效 Node、未找到运行包、服务早退、健康超时）统一切回主线程弹出原生双语 `NSAlert`（附 **「重试 / Retry」「打开日志 / Open Logs」「复制诊断信息 / Copy Diagnostics」**）；
   - 开启“登录时自动启动”且自身位于 `.app` 包时，向 `install-launchagent.mjs` 传入 `--app-bundle <Bundle.main.bundlePath>`。
3. **`.github/workflows/release-desktop.yml`**：
   - 触发：`workflow_dispatch`（可指定发布 ref / 版本标签）及 `push: tags: ['v*']`。
   - 从 `upstream.lock.json` 提取基准版本 `platform.node.probeHostVersion`（`v26.13.0`），CI 下载各架构官方 Node 压缩包后用官方 `SHASUMS256.txt`（或固定 SHA-256 校验）核验，**缓存命中也复验**；验证 `node` 二进制目标架构、`standalone` 包在**仓库外无 `node_modules` 目录下的真启动探活**，再生成：
     - `patrick-standalone-<ver>.tar.gz`
     - `PAtrick-<ver>-macos-arm64.dmg`、`PAtrick-<ver>-macos-x64.dmg`
     - `PAtrick-<ver>-windows-x64.zip`（含校验后 `win-x64` 便携 `node.exe` + standalone + `start-patrick.bat`）
     - `SHA256SUMS.txt`
   - 同步说明：公开分发的 macOS 应用若未接入 Developer ID 签名/公证，文档诚实标注需首次右键打开，不以 `--ad-hoc-sign` 冒充无 Gatekeeper 阻断。

---

### Task 5（P2）：Web 引导去术语化、Windows 一键脚本、双击启动器与文档
**涉及文件**：
- `apps/web/src/components/AiSetupCard.tsx`（+ 按需 `setup.css`）
- `scripts/install.ps1`
- `scripts/start-patrick.command`（`0755`）、`scripts/start-patrick.bat`
- `docs/operations/local-quickstart.md`

**实现要点**：
1. **`AiSetupCard.tsx`**：
   - **完整保留** `setup-ui.test.tsx` 检验的全部 `data-testid`、英文与中文标题/按钮文案，不触发 `T14` / `T28` 失败。
   - 新增通俗服务商说明（如 DeepSeek/OpenAI/Anthropic/Gemini 获取 Key 链接提示）；
   - 将 `backendLabel`（执行底座引擎）、`protocolLabel`（协议格式）、`baseUrlLabel`、`modelIdLabel` 归入 `<details data-testid="setup-advanced-options">`（可键盘操作的原生 `<summary>`，onboarding 选用非 `custom` 预设时默认折叠，`custom` 与 `settings` 默认展开，仅在校验错误涉及折叠字段时自动展开）；
   - 新增主推荐按钮 **「测试并开始使用 / Test & Start」**：构造单份不可变配置 payload 调用 `testAi` → 严格校验业务返回值 `res.ok === true` 后再调 `saveAi` 并仅调用一次 `onCompleted`（测试或网络失败绝不误保存）。
2. **`scripts/install.ps1`**（UTF-8 with BOM，兼容 PowerShell 5.1+ 与 7）：
   - 开启 TLS 1.2 兼容（按位附加 `[Net.ServicePointManager]::SecurityProtocol -bor ...Tls12` 保留 TLS 1.3），使用 `Invoke-WebRequest -UseBasicParsing`；
   - 优先从 Release 拉取 `PAtrick-<ver>-windows-x64.zip`（含便携 Node + standalone）并校验 `Get-FileHash -Algorithm SHA256`、`Expand-Archive -LiteralPath`；若拉取 Node 独立压缩包亦严格核验 SHA-256 与 `$LASTEXITCODE`；
   - 用 `[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` 写出 `patrick.cmd`（避免 PS 5.1 `Out-File` UTF-16LE 乱码）；
   - 用 `[Environment]::GetFolderPath('Desktop')` 与 `WScript.Shell` 规范创建快捷方式（分离 `TargetPath`、`Arguments`、`WorkingDirectory`）。
3. **双平台源码双击启动器**：
   - `scripts/start-patrick.command`（`0755`，使用 `SCRIPT_DIR` 相对定位仓库根目录，探测云同步盘并引导/调用 `npm start` 或 standalone，保留出错 pause 提示窗口不被一闪而过关掉）与 `scripts/start-patrick.bat`（使用 `"%~dp0.."`、`pushd`/`popd`，不启用易吃掉 `!` 的 delayed expansion）。
4. **`docs/operations/local-quickstart.md`**：
   - 更新仓库 slug 为 `PatrickFeng1024/PAtrick`，按“电脑小白入口（一键脚本 / macOS `.app`/`.dmg` 构建 / Windows 脚本）”与“开发者 & 故障自愈（`patrick repair` / `npm run setup -- --repair`）”清晰分流；Release 工作流尚未正式发 tag 产出公开发行包前，避免把未生效 URL 写成唯一推荐。

---

### Task 6：全链路测试与真·仓库外端到端验收
**涉及文件**：
- `tests/unit/zero-friction-install.test.ts`（新建）
- `tests/unit/install-deps.test.ts`
- `tests/unit/one-click-install.test.ts`
- `tests/unit/desktop-macos.test.ts`
- `tests/unit/setup-ui.test.tsx`

**测试清单**：
1. **`install-deps.mjs` 深度检测与降级测试**：
   - 空/残缺 `node_modules`（含空壳目录或缺少 `vite/bin/vite.js`）被精确识别为 `ok: false`；
   - 显式 `--skip-npm` 在合成仓继续通过；`--repair --skip-npm` 参数冲突报错；
   - 缺失 `.bin/vite` 软链但有 `vite/bin/vite.js` 时可直接通过 `process.execPath` 成功调用；
   - `better-sqlite3` 错误摘要过滤噪声后返回真实错误信息（不含 `(unknown)`），且不因 `--repair` 强制 `rebuild better-sqlite3`；
   - 云同步目录正反例测试（`同步空间` / `Library/Mobile Documents` 告警，普通路径 `/Users/alice/src` 不误报）。
2. **`install.sh` POSIX 兼容性与隔离安装测试**：
   - 对 `scripts/install.sh` 运行 `sh -n`（如有 `dash` 同时测 `dash -n`）与 `bash -n`，并验证帮手脚本不包含非 POSIX 数组/双中括号语法；
   - 在隔离 `HOME` 沙盒两次运行验证幂等不破坏、不丢 `apps/web/dist/index.html`、写入精确 `--bin-dir`、`--dry-run` / `--no-modify-path` 不改写 rc 文件。
3. **`build-standalone.mjs` 真·仓外零 `node_modules` E2E 测试**：
   - 调用打包产物解压至系统 `tmpdir()` 下全新独立目录（确认无 `node_modules`、`NODE_PATH` 为空），以纯净环境拉起 `node server.mjs`：
     - `GET /healthz` → `200`；
     - `GET /` → `200 text/html`（真实预编译前端入口）及 JS/CSS 静态资源加载；
     - `POST /api/v1/session/local` 获取 session cookie 后请求 `GET /api/v1/setup/status`；
     - **`PUT /api/v1/workspace/doc`**（单数）写入 Markdown 笔记 → **`GET /api/v1/workspace/docs`**（复数）与全文检索验证 `node:sqlite` + FTS5 + 工作区落盘端到端正常；
     - 运行内置 `scripts/doctor.mjs --json` 确认 `hub pin` 与 `web build` 检查通过；
     - 负例验证：篡改/缺失 `manifest.json` 报错退出。
4. **`server.ts` 诊断页矩阵测试**、`install-launchagent.mjs` 三模式 XML 结构验证、`desktop-macos.test.ts` standalone + `--arch` 验证、`AiSetupCard.tsx` 折叠/交互状态验证。
