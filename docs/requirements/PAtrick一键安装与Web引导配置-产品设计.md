# PAtrick 一键安装、Web 可视化引导与桌面启动器 — 产品设计文档

- **版本**：v1.0
- **日期**：2026-12-07
- **状态**：已定稿，按阶段一与阶段二逐步实施
- **关联文档**：
  - [技术设计文档：PAtrick 一键安装与 Web 引导配置](../plans/PAtrick一键安装与Web引导配置-技术设计.md)
  - [PAtrick 轻量化架构演进（v2-lite）— 产品设计文档](./PAtrick轻量化架构演进-产品设计.md)
  - [无虚拟机与安装阶段依赖管理 — 产品设计](./PAtrick无虚拟机与安装阶段依赖管理-产品设计.md)
  - [本机快速开始指南](../operations/local-quickstart.md)

---

## 1. 背景与痛点分析

在完成 PAtrick v2-lite 轻量化演进后，运行时已经摆脱 Docker/Lima、外部 Python Hub 子进程、Obsidian 以及强制 C++ 编译模块（`node:sqlite` 默认生效），但从用户拿到项目到顺畅跑起来之间仍存在三道明显摩擦：

1. **安装入口偏开发者化**：用户需要手动预先安装 Node >= 22.13、`git clone`、理解 `--skip-hub` 参数并构建前端，门槛偏高。
2. **启动期 AI 配置绑定静态 `.env`**：当前 `resolveConsultationMode` 与 `work-orchestrator` 在启动瞬间从环境变量读取 AI 后端配置；若无 `.env`，服务虽能监听端口但对话/AI 执行能力未接入，用户填完 API Key 后必须重启进程。
3. **缺少分层次的 Web 可视化首屏引导**：打开 `http://127.0.0.1:7777` 后直接落入工作台页面，新用户不清楚“哪一步必做（配置 AI 模型）、哪些可选配置可留到之后在设置里补齐”。

---

## 2. 核心设计原则与配置分层模型

### 2.1 三项硬性产品准则
1. **服务永不因缺配置而卡死启动**：无论是否配置 API Key、GitHub PAT 或飞书凭证，`patrick start`、`npm start` 与桌面 App 都必须秒级完成初始化、绑定空闲端口（冲突自动顺延）并开放 Web 工作台。
2. **必要配置 1 步可视化完成且热生效**：打开 Web 页面后，若未配置 AI 后端，提供清晰的引导界面完成填写、连通性测试与保存；保存即刻生效，**无需重启服务**。
3. **非必要配置统一后置到设置页**：不把工程仓库、GitHub PR 令牌、飞书机器人、开机自启、可选 CLI 安装塞进首屏安装或引导流程，避免信息过载。

### 2.2 配置分级矩阵（L0 / L1 / L2）

| 级别 | 涉及配置项 | 产品行为 | 用户动作要求 |
|---|---|---|---|
| **L0：零配置自动默认** | `PATRICK_PROFILE=local`、回环端口 `7777`（冲突自动顺延 `+1~+20`）、数据目录 `~/.patrick/local`、统一工作区 `workspace/`、单库 `patrick.db`、`node:sqlite`、内嵌调度引擎 | 安装/启动全自动完成，无需用户输入任何环境变量 | **0 步** |
| **L1：Web 首屏最小引导（可跳过）** | **AI 模型后端**：<br>① **一键沿用已探测环境**（如本机环境变量 Key 或已登录 `codex` / `grok` / `dsh` / `pi`）<br>② **常用 API 预设 + API Key**（OpenAI / Anthropic / DeepSeek / Gemini / 自定义 OpenAI 兼容端点）<br>③ **外部 Agent CLI / ACP / `pi-rpc`** | 首次打开 Web 工作台展示 `/setup` 引导卡片，支持“测试连接 → 保存并生效”，也支持点击**“先跳过”**直接进入 Markdown 工作区与工作台 | **1 步**（或点击跳过） |
| **L2：非必要配置（全部在 `/settings/*`）** | - 资料采集目录 / RSS / 网页（`/settings/collection`）<br>- 工作目录设定（`/settings/materials`）<br>- 切换 AI 后端、工作隔离/CLI 检查（`/settings/execution`）<br>- GitHub PR PAT 与主机备份检查（`/settings/operation`）<br>- 飞书通道（`/settings/interaction`）<br>- 语言/动效偏好（`/settings/preferences`） | 完全不阻塞首屏引导与使用；需用对应功能时随时到设置页填入或修改 | 按需配置 |

---

## 3. 分阶段产品规划

### 3.1 阶段一：一键命令行安装 + 智能启动 + Web 可视化引导热配置

#### 目标用户旅程（CLI / 开发者 & 技术用户）
1. **一行命令安装**：
   ```sh
   curl -fsSL https://raw.githubusercontent.com/AlphaStrategyAI/PAtrick/main/scripts/install.sh | sh
   ```
   - 自动检测宿主架构（macOS arm64/x64、Linux x64/arm64）与 Node.js（若无或 `< 22.13.0`，自动下载官方便携版 Node 到 `~/.patrick/runtime/node`，**免 `sudo`、不污染系统全局环境**）。
   - 拉取预构建运行时或仓库源码到 `~/.patrick/app`，完成纯本地工作区安装与前端准备，并向 `~/.local/bin/patrick` 注册全局命令。
2. **统一 CLI（`patrick`）自动启动与开浏览器**：
   - 执行 `patrick start`（及安装包结尾默认拉起）：后台启动服务、自动顺延被占用的端口、写入 `~/.patrick/local/runtime.json` 并读取 `/api/v1/setup/status`。
   - 若尚未配置 AI 后端，自动在默认浏览器打开 `http://127.0.0.1:<port>/setup`；若已配置好，直接打开工作台首页 `/`。
   - 同时提供 `patrick stop`、`patrick status`、`patrick open`、`patrick doctor`、`patrick backup`、`patrick autostart --install|--uninstall`（支持 macOS LaunchAgent 与 Linux systemd user unit）。
3. **Web 端可视化引导 `/setup` 与非阻塞提醒**：
   - 进入 `/setup` 页面展示清晰的两选一（云端 API 预设 vs 本地 CLI / ACP）和已探测本机凭证一键沿用。
   - **测试连通性**：用户点击“测试连接”，界面立即反馈 `连接成功` / `API Key 无效` / `配额用尽 (QUOTA_EXCEEDED)` / `服务不可达`。
   - **安全存储与热生效**：点击“保存并立即生效”后，密钥经 `0600` 权限凭据库隔离保存（不明文存入 SQLite，也不回显完整 Secret），后台 `WorkOrchestrator` 与 `ConsultationBackend` 下一次调度立即可用。
   - 若用户点击“先跳过，稍后配置”，主工作台仅展示可关闭的温和提示条（`/setup` 入口），`Knowledge` / `Standards` 本地 Markdown 管理完全不受阻碍；当用户在 `/settings/execution` 中随时打开同一张配置卡片即可完成修改或重置。

### 3.2 阶段二：macOS 原生菜单栏可视化安装与桌面启动壳（复用同一套 Web 引导）

#### 目标用户旅程（非技术桌面用户 / Mac 用户）
1. **双击 `.dmg` 安装**：下载 `PAtrick-<version>-macos-<arch>.dmg`，打开后将 `PAtrick.app` 拖入 `Applications` 文件夹。
2. **双击即用，菜单栏驻留**：
   - `PAtrick.app` 为轻量级原生 Swift AppKit 菜单栏应用（`LSUIElement` 无 Dock 冗余图标，无需 Electron，复用内置便携 Node 与预构建运行时包）。
   - 双击启动后自动拉起内嵌的单进程 PAtrick 服务、分配空闲端口并在默认浏览器打开工作台（首次未配置 AI 时直达 `/setup` 可视化引导页）。
3. **菜单栏核心控制项（双语中/英文自适应）**：
   - 运行状态显示（如 `运行中 http://127.0.0.1:7777`）
   - 打开工作台（`/`）
   - 初始引导与 AI 配置（`/setup` 或 `/settings/execution`）
   - 重启服务
   - 登录时自动启动勾选开关（内部调用 `install-launchagent.mjs --install|--uninstall`）
   - 打开 Markdown 工作区目录（`<dataDir>/workspace`）
   - 查看运行日志（`~/Library/Logs/PAtrick/`）
   - 退出 PAtrick（优雅关闭内嵌子进程）

---

## 4. 安全与工程红线

1. **凭据隔离不变**：用户在 Web 输入的 AI API Key 始终通过 `@patrick/host` `ConnectorCredentialStore` 写入 `0600` 独立凭据文件，SQLite `local_runtime_settings` 仅保存非敏感配置与不透明引用 `conn_*`；所有 `/api/v1/setup/*` 返回中只暴露 `has_api_key: boolean`，绝不泄露明文密钥。
2. **严格作用域隔离**：`/api/v1/setup/*` 仅在本地托管模式下挂载并强制校验 `requireSession` 与写操作 Origin 防护；`hardened` 生产安全模型（Passkey/Origin/T00~T28 契约）不受任何影响。
3. **不破坏现有 UI 导航契约**：Web 主导航 8 项与设置首页 6 大分组保持既有顺序和数量不变；`/setup` 为直达引导路由，配置复用入口自然嵌入 `/settings/execution` 卡片顶部（与 `FeishuSetup` 嵌入 `/settings/interaction` 模式完全一致）。

---

## 5. 验收标准

1. **无 `.env` 启动不卡死**：空数据目录、无 `.env` 环境下启动 `startLocalServer()` / `npm start` 成功监听并正常访问 `/api/v1/setup/status`（`needs_setup: true`）及 `/api/v1/workspace/docs`。
2. **Web 热配置即生效**：通过 `PUT /api/v1/setup/ai` 存入模型配置后，无需重启服务，在同一运行实例内发起咨询或工作即可使用新配置的模型；且重开浏览器重新打开工作台配置持久化保留。
3. **连通性探活清晰分类**：`POST /api/v1/setup/test-ai` 准确区分成功、`invalid_key`、`quota_exceeded` 与 `unreachable`。
4. **一键安装脚本与 CLI 可沙盒验证**：`scripts/install.sh` 通过 `--dry-run` 与全隔离 `--from-local` 离线沙盒安装测试；`patrick start --background --no-open` / `status --json` / `stop` 完整生命周期通过。
5. **macOS `.app` 构建在 macOS CI 原生编译通过**：`scripts/build-macos-app.mjs` 在 `macos-latest` GitHub Actions 上成功用 `swiftc` 编译 `PAtrickMenuBar.swift` 为有效 Mach-O 可执行包。
