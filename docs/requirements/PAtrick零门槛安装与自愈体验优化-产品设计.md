# PAtrick 零门槛安装与自愈体验优化 — 产品设计文档

- **版本**：v1.0
- **日期**：2026-12-07
- **状态**：已定稿，按 P0 → P1 → P2 分阶段实施
- **关联文档**：
  - [技术设计文档：PAtrick 零门槛安装与自愈体验优化](../plans/PAtrick零门槛安装与自愈体验优化-技术设计.md)
  - [PAtrick 一键安装与 Web 引导配置 — 产品设计文档](./PAtrick一键安装与Web引导配置-产品设计.md)
  - [无虚拟机与安装阶段依赖管理 — 产品设计文档](./PAtrick无虚拟机与安装阶段依赖管理-产品设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)

---

## 1. 问题背景与真实故障复盘

尽管 PAtrick 在 v2-lite 演进和阶段一/二安装改造后已脱离 Docker/Lima、外部 Python Hub 与强制 Obsidian 依赖，但在真实非开发者用户与 Mac 本机（Node `26.13.1` + npm `11.20.0` + 云同步目录 `/Users/.../同步空间/...`）执行 `npm run setup` 时，仍出现以下典型崩溃：

```text
[ok  ] npm deps: node_modules present
[warn] better-sqlite3: legacy compat module unavailable (unknown); built-in node:sqlite remains active
> @patrick/web@0.0.0 build
> vite build
sh: vite: command not found
[FAIL] web build: npm run build -w @patrick/web exited with code 127
```

从电脑小白视角审视整条安装与启动链路，暴露出 **10 个阻塞性体验缺陷**：

1. **假阳性依赖检测且无法自愈**：`install-deps.mjs`、`dev-local.mjs`、`patrick-cli.mjs` 仅通过 `existsSync('node_modules')` 判断依赖就绪，面对半途中断、云同步损坏或缺 `devDependencies` 的残缺 `node_modules` 直接跳过安装并在构建前端时报错。
2. **云同步盘破坏 `.bin/vite` 软链与权限**：项目置于 iCloud / 坚果云 / `同步空间` 等同步目录时，数万个 `node_modules` 文件不仅触发文件锁冲突，还常剥离可执行位或损坏 `.bin/vite` 软链。
3. **废弃的 C++ 模块 `better-sqlite3` 仍是安装期绊脚石**：`node:sqlite` 已是默认运行驱动，但 `packages/storage/package.json` 仍把需本地编译的 `better-sqlite3` 留在必填依赖中，导致缺 Xcode CLT 或高版本 Node 环境下 `npm ci` 半路失败，且报错信息提取吞掉了真实原因（显示为 `(unknown)`）。
4. **`vite` 在用户机现场构建且受 `NODE_ENV=production` 影响**：一旦存在 `NODE_ENV=production` 或残缺依赖，`vite` 缺失直接阻断首次运行。
5. **一键命令过于笨重且存在 POSIX `sh` 兼容隐患**：`install.sh` 现行 `curl ... | sh` 用法会下载全部源码与 434 个开发/测试 npm 包在用户机现场构建，且脚本内使用了 Bash 数组语法（`SETUP_ARGS=(...)`），在 Linux `dash` 或 POSIX `sh` 下执行直接报错；默认仓库名仍指向旧路径 `AlphaStrategyAI/PAtrick`。
6. **升级逻辑会继承坏包且不清旧进程**：`install.sh` 升级时原封不动搬运旧 `node_modules`、覆盖安装目录前不停止旧后台守护进程，导致新装版本无法生效。
7. **CLI `patrick` 安装后“找不到命令”**：`install.sh` 未自动将 `~/.local/bin` 注入 Shell 配置文件，小白重开终端输入 `patrick` 报 `command not found`。
8. **macOS `.app` / `.dmg` 默认空壳打包与静默失败**：`build-macos-app.mjs` 默认 `includeNodeModules=false` 且不自动嵌入便携 Node，且 `PAtrickMenuBar.swift` 对缺失 Node、Node 版本过旧（< 22.13）或启动异常不弹原生 `NSAlert` 对话框，用户双击毫无反应；“登录自启”注册裸 `node` 进程并缺少 `PATRICK_AUTO_PORT=1`，与 `.app` 菜单栏体验割裂。
9. **缺少跨平台免构建 Release 与 Windows 零门槛入口**：没有预编译单文件后端包与 Windows 一键安装/双击脚本。
10. **浏览器兜底与首屏术语偏技术化**：未构建 `apps/web/dist` 时访问 `/` 只返回冷冰冰的 `404 Not Found`；`/setup` 首屏直接呈现“执行底座引擎（`pi` / `http-llm`）”“协议格式（`openai-chat` / `anthropic-messages`）”等概念，对纯小白不够直观。

---

## 2. 产品设计目标与受众分层

### 2.1 目标原则（面向完全不懂编程的用户）
1. **默认零编译、零 `node_modules`、秒级拉起**：普通用户的电脑上不需要出现 `npm ci`、`vite build`、`Xcode CLT`、C++ 编译、符号链接等开发概念。
2. **源码安装强自愈、零假阳性**：即便在开发者本机（哪怕在同步盘、断网重试、缺 Xcode、`NODE_ENV=production` 等极端场景），`npm run setup`、`npm start` 与 `patrick repair` 都能精准识别坏依赖并自动降级自愈。
3. **错误必可见、必有明确引导**：桌面 App、CLI、浏览器服务端均禁止静默失败或给出空白/404/unknown；必须用通俗中文告知“为什么失败 + 点哪修复”。
4. **严格守住安全与存量兼容红线**：零虚拟机（No Docker/Lima）、回环绑定、密钥 `0600` 隔离、不破坏既有 `package-lock.json` / `0002`–`0034` 迁移链及已有契约测试。

### 2.2 四类典型用户旅程

| 用户画像 | 零门槛入口 | 预期体验（30 秒内看到工作台） |
|---|---|---|
| **macOS 普通桌面用户** | 从 GitHub Releases 下载 `PAtrick-<ver>-macos-<arch>.dmg` | 拖入 `Applications` → 双击启动（内置独立 JS 引擎 + 预构建前端 + 便携 Node 26 LTS）→ 右上角菜单栏绿点亮起 → 自动打开浏览器 `/setup`；若启动异常弹出中文 `NSAlert`（重试 / 看日志 / 复制诊断） |
| **macOS / Linux 命令行用户** | `curl -fsSL .../install.sh \| sh` | Strict POSIX `sh` 脚本（支持 `--mirror cn` 加速与重试）→ 10 秒拉取预编译 `patrick-standalone`（~6 MB）+ 按需便携 Node → 自动停止旧进程并写入 `PATH` → 自动打开 `/setup` |
| **Windows 用户** | `irm .../install.ps1 \| iex` 或解压便携 `.zip` 双击 `启动PAtrick.bat` | 免手工装依赖，自动拉取便携 `node.exe` + 独立包，生成桌面/开始菜单快捷方式并自动打开浏览器 |
| **Git Clone / 同步盘源码用户** | 执行 `npm run setup` / `npm start` / `patrick repair` 或双击 `start-patrick.command` | 自动探测同步盘警告并引导迁移至 `~/.patrick/app`；深度校验关键运行时与前端文件；直接通过 `node vite.js` 跳过 `.bin` 软链破坏；`better-sqlite3` 编译失败自动安全降级为 `--ignore-scripts` + `esbuild` 二进制安装 |

---

## 3. 分阶段范围与验收标准（P0 / P1 / P2）

### 3.1 P0：立即止血与安装包健壮性（消除本地报错与升级故障）
1. **深度依赖完整性自检（`inspectWorkspaceDeps`）与自愈修复**：
   - 校验 `@patrick/service` 关键运行依赖（`hono`、`zod`、`@earendil-works/pi-agent-core`）、前端构建依赖（`vite/bin/vite.js`、`react`）以及 `.patrick-lock.sha256`；缺失或损坏时自动重建。
   - 构建 `@patrick/web` 改用 `node node_modules/vite/bin/vite.js build`（不依赖 `.bin/vite` 软链）。
   - 安装时强制 `NODE_ENV=development`；若因原生 C++ 插件失败，自动切换 `npm ci --ignore-scripts --include=dev` 并补齐 `esbuild` 平台二进制（在默认 `node:sqlite` 下不影响运行）。
   - 修复错误摘要过滤逻辑，禁止输出 `(unknown)`。
   - 新增 `npm run setup -- --repair` 与 `patrick repair` 自愈命令。
   - 识别常见云同步目录（`同步空间` / `iCloud` / `Mobile Documents` / `OneDrive` / `Dropbox` / `坚果云` / `Nutstore` / `SynologyDrive` / `Google Drive`）并输出清晰迁移指引。
2. **`install.sh` POSIX 化、仓库地址更新与原子升级**：
   - 默认 `REPO_SLUG` 改为 `PatrickFeng1024/PAtrick`。
   - 彻底去除 Bash 数组和 `pipefail`，保证 `sh -n` 与 `bash -n` 均通过。
   - 支持 `--mirror cn` 与下载超时自动镜像回退（`npmmirror.com/mirrors/node`）+ 3 次重试。
   - 覆盖升级前先调用旧版 `patrick stop` 停服；`--from-local` 与升级过程不再搬运可能损坏的 `node_modules`。
   - 自动将 `~/.local/bin` 写入 `~/.zshrc` / `~/.bashrc` / `~/.profile` / `config.fish`（带 `--no-modify-path` 开关）。
   - 全流程改为清晰 `[1/4]..[4/4]` 分步提示，结尾展示可直接访问与控制的清晰指令。
3. **LaunchAgent 与无前端兜底页**：
   - `install-launchagent.mjs` 写入 `PATRICK_AUTO_PORT=1`，并支持 `--app-bundle <PAtrick.app>` 让开机自启直接唤起菜单栏应用。
   - `server.ts` 在未传 `webDistDir: null` 且 `apps/web/dist/index.html` 缺失时，访问浏览器首页 `/` 返回内置友好中文诊断 HTML（含修复命令与 `/healthz` 状态），不再裸返 `404 Not Found`。

### 3.2 P1：预编译免构建包与消费级 macOS `.dmg`
1. **单文件独立运行时产物（`npm run build:standalone`）**：
   - 使用 `esbuild` 将服务端打包为单文件 `server.mjs`（内置 `node:sqlite` 驱动，零 `better-sqlite3`、零 `node_modules`），打包后内附 `migrations/`、`web/dist/`、`patrick-cli.mjs` 与精简清单，产物体积控制在 ~10 MB 以内。
   - `install.sh` 默认直接下载 Release 独立运行包，耗时从分钟级降至 ~10 秒（支持 `--from-source` 回退源码模式）。
2. **全自包含 macOS `.app` / `.dmg` 与桌面体验升级**：
   - `build-macos-app.mjs` 新增 `--standalone` 一键生成内置 `server.mjs + web/dist + node` 的真·自包含 `PAtrick.app` 与 `.dmg`。
   - `PAtrickMenuBar.swift` 优先引导 `Contents/Resources/app/server.mjs`；校验 Node `>= 22.13` 与 `node:sqlite`；失败必弹中文/双语原生 `NSAlert`（提供重试 / 打开日志 / 复制诊断）；使用 SF Symbol 状态图标区分运行/启动/异常；登录自启绑定 `.app` 本体。
3. **GitHub Releases 自动发布流水线（`.github/workflows/release-desktop.yml`）**：
   - 支持 Tag `v*` 与手动 `workflow_dispatch`，自动输出 `patrick-standalone-<ver>.tar.gz`、macOS arm64/x64 `.dmg`、Windows `x64.zip` 与 `SHA256SUMS.txt`；其中面向消费级公开分发的 macOS 安装包应在接入 Apple Developer ID 签名与公证后实现免拦截双击打开（未公证前提供清晰的首次右键打开引导）。

### 3.3 P2：Web 极简首屏引导与 Windows 零门槛支持
1. **Web `/setup` 首屏去术语化**：
   - 对初学者仅首屏呈现 **选择模型商（DeepSeek / OpenAI / Anthropic / Gemini）→ 粘贴 API Key（附申请入口说明）→ 一键测试并开始使用**（或跳过进入工作台）；“执行底座引擎”“协议格式”“Base URL”等技术参数默认折叠入 **“高级设置”** 面板，保证原有测试用例与高阶用户的完整控制权不变。
2. **Windows 与双击启动入口**：
   - 新增 `scripts/install.ps1`（自动下载便携 Node + 独立运行包 + 创建快捷方式并打开浏览器）。
   - 新增根目录双击启动器 `scripts/start-patrick.command`（macOS）与 `scripts/start-patrick.bat`（Windows）。
3. **用户文档分流更新**：
   - 更新 `docs/operations/local-quickstart.md`，将“普通用户零门槛安装（macOS `.dmg` / Windows / 一行命令）”置顶，开发者源码调试方式后置（注意保持受 `T28` 锁定的 `README.md` / `README.zh-CN.md` 不变）。
