# PAtrick

[English](README.md)

![PAtrick 标志](docs/designs/设计资产/v2/logo-still.svg)

PAtrick 的目标是从来源变化推进到经核验的方案拉取请求，并把观察到的结果沉淀成可复用的案例，让判断随着工作一起改进。

## 适合做什么

PAtrick 旨在围绕手头的工作展开研究，只在确实需要你权衡时提问。决策卡列出 A、B 两个具体方案的依据、优点和代价，也可以填写**自定义决定**。预期流程是在答复核验通过后，在获准范围内继续原来那项工作。

首个计划中的工作场景从获准的 `productIdeas` 目录变化开始。创建并核验方案拉取请求（PR）即为交付。 [产品设计 v2.6](docs/designs/PAtrick产品设计.md)

## 一项工作如何推进

下列流程描述预期的端到端体验。获准来源变化自动转为工作项的接线尚未完成。

1. PAtrick 收录获准的来源变化，按对应证据和生效标准展开研究。
2. 工作按委托范围推进。遇到影响执行的取舍时，保留进度并请你作决定。
3. 答复核验通过后继续原任务。具备所需授权时，发布器创建方案 PR，并读回复核交付内容。
4. 评审、改动和观察到的结果回到原案例。标准改进建议先留作候选，通过评测并被采纳后才生效。

![决策后继续推进的工作](docs/designs/设计资产/v2/Figma-zh-ongoing-updated.png)

*Figma v2.6 设计参考，展示工作续办。*

## 工作台

### 需要决策

对照待处理取舍的方案和依据，提交你的决定。

![需要决策页的决策卡](docs/designs/设计资产/v2/Figma-zh-conversation.png)

*Figma v2.6 设计参考。*

### 正在进行

查看同一项工作的当前阶段、阻塞原因、经核验的交付及历史。

![正在进行页的任务列表](docs/designs/设计资产/v2/Figma-zh-ongoing.png)

*Figma v2.6 设计参考。*

### 判断标准

查看生效标准、待评测的修订以及评测所用的证据。

![判断标准页的已采用状态](docs/designs/设计资产/v2/Figma-zh-edit-standard-adopted.png)

*Figma v2.6 设计参考，展示标准已采用状态。*

### 知识

查找知识条目，核对核实状态，并追溯到对应的来源修订。

![知识页的空状态](fixtures/screens/baselines/zh-knowledge.png)

*T24 运行界面参考：合成账号下的知识空状态。*

### 委托

查看已批准的工作范围、动作、预算与期限，并在应用前预览变更。

![委托页的空状态](fixtures/screens/baselines/zh-delegation.png)

*T24 运行界面参考：合成账号下的委托空状态。*

### 系统

查看服务状态、通知、变更回执以及当前范围的诊断预览。运行检查会分别给出网络、三个执行器、采集来源、恢复门禁以及主机与备份目标的状态。

这些是现有候选的检查。Mac 原生目标按 CLI 能力报告就绪状态，并显示同机恢复目标。

![事件流断开时的系统页](fixtures/screens/baselines/zh-system.png)

*T24 运行界面参考：合成账号的事件流断开时，仍可查看状态和诊断。* [截图记录](fixtures/screens/screen-manifest.json)

### 统计

回看近期活动、完成的工作，以及积累的知识和标准。

![统计页的活动与积累](docs/designs/设计资产/v2/Figma-zh-stats.png)

*Figma v2.6 设计参考。*

## 知识与标准

需要编辑原稿、补充笔记或标准草稿时，可使用 Obsidian。目标服务在编辑器关闭时也能独立处理已连接且获准的 Vault。在 PAtrick 可追溯确切修订的收录、知识核实或标准评测、采用，以及单独记录的生成视图更新。目录采集需要可信读取器，从获准目录变化自动派发工作仍待完成。

![标准采用后的资料库导回状态](docs/designs/设计资产/v2/Figma-zh-edit-standard-adopted.png)

*Figma v2.6 设计参考，展示标准采用后的状态。* [Obsidian 接入与演练记录](docs/operations/obsidian-install-report.md)

## 设置

- **采集**允许获准用户新增 RSS 订阅、网页、GitHub 仓库与获准目录，预览范围后启用、暂停或断开。GitHub 来源用暂存的令牌从 GitHub 实时接口读取。目录来源经由可信读取器读取：逐段解析路径、不跟随指向获准目录之外的链接、通过自己打开的描述符读取，并限制每次读取的大小。启用与首次采集成功分别有回执。
- **工作资料**在确认前查看已登记的 Obsidian 资料库连接及权限检查。同时登记获准工作目录：先在本机预览该目录，确认后才开始采集，之后可暂停、改频率或断开。编辑器与资料分别显示，未安装桌面端不会被当作资料缺失。
- **执行**运行三个后端的检查，读取 Codex CLI、Grok Build 和 DSH 的可信宿主观察。缺少观察时，设置显示对应能力受阻。默认检查不会启动 CLI 或付费探针。[设置与验收状态](docs/operations/settings-report.md)
- **运行与备份**显示主机检查、网络修复、备份与恢复操作的登记状态和目标。可用的网络和恢复操作通过可信确认流程执行。主机检查会报告已登记的目标和最近一次观察。
- **交互**在所需主机能力已登记时支持飞书首次设置、配对和样例测试预览。发送和核验测试需要传输通道。已有连接重新配对要走可信变更，先排空仍在工作的连接。
- **偏好**保存账户的语言、减少动效、通知范围和免打扰时段。
- 设置首页末尾给出就绪摘要，写明每项的来源：本机已检测到、建议补齐、你的选择，或继承自本机。

![设置概览中的资料库权限问题](fixtures/screens/baselines/zh-settings-overview.png)

*T24 运行界面参考：服务投影为最新，资料库需要权限（合成测试场景）。* [设置截图记录](fixtures/screens/visual-environment.json) · [飞书设置与当前证据](docs/operations/feishu-setup-report.md)

## 安装与运行

### Mac 签名安装

首版目标是在一台已登记的 Mac 上原生运行。彻底移除 Docker、Lima 及其他虚拟机和容器路径，安装、启动、按需执行和回退均走本机原生路径。一个签名安装入口自动选择 `arm64` 或 `x64`，随包提供固定版 Node、匹配的 SQLite 原生模块、Web 工作台和 Autoloop，并配置 `launchd`、Web 与 API 共用的本机 HTTPS 源，以及本人通行密钥登记。签名的 `local_only` RecoverySet 保存在同一台 Mac，供同机隔离恢复。[运行时构建](docs/operations/runtime-build-report.md) · [恢复与升级](docs/operations/恢复与升级.md)

目标工作台在零执行 CLI 时即可打开，查看状态和配置来源。首次需要模型时，从三个 CLI 中选一个。优先复用已安装的兼容版本，缺少时只安装所选后端，再在专用账户下登录并授权其已验收的能力。首验 Codex CLI，使用随包的 PAtrick 知识 MCP。飞书、编辑器或 Vault、企业 VPN 和 GitHub PR 交付按所需功能接入。私有源读取与 PR 写入分别授权。

宿主已验证能力的步骤在有效授权内自动推进。需要扩大范围、新增外部写入许可或增加费用时，本人在认证工作台核对范围、目标、版本、差异和费用，可批准一次，也可授予有范围和期限的项目委托。该能力须在宿主实测文件和网络限制已覆盖执行器及其子进程后才可启用。拒绝或暂缓只阻塞该步骤和依赖它的工作。设置显示宿主尚缺的证明。[设置与授权](docs/operations/维护手册.md#按功能接入与授权)

`arm64` 和 `x64` 签名候选均已通过验签，已有部分系统域安装和启动读回，以及登记 Mac 的升级预检。源码候选仍为 `installable: false`。完整宿主验收仍待完成。首项真实验收从干净 Mac 零 CLI 打开工作台，仅授权 Codex 和一份样例资料产出方案，拒绝一次越界动作，并在重启后续用。[发布证据](docs/operations/release-report.md) · [首项真实验收](docs/operations/维护手册.md#首项真实验收)

### 本机运行

本机模式直接运行在宿主机上（无需 Docker、Lima 或任何虚拟机）：在同一台机器上运行服务、固定版本的 Autoloop Hub 和已构建的工作台，仅监听回环地址并信任本机所有者，无需 Alpaca 账户，也无需 Passkey。加固模式不受影响。在仓库根目录运行以下命令。

```text
npm run setup
npm run doctor
npm start
```

打开 `http://127.0.0.1:7777`。`npm run setup` 会在安装阶段自动检查 Node 与系统前置条件、安装或重建工作区依赖与原生 SQLite 模块、构建前端工作台、下载并用 SHA-256 校验固定版本的 Autoloop Hub 到数据目录，也可按需通过 `--with-cli codex,dsh` 或 `--with-feishu` 安装可选 CLI 与飞书 SDK。`npm run doctor` 是只读预检，会检查 Node、原生 SQLite 模块、前端构建、数据目录、固定版本的 Hub 以及 `codex`、`grok`、`dsh` 命令行，且不会打印密钥。AI 后端可设置 `PATRICK_MODEL_BASE_URL`、`PATRICK_MODEL_ID` 和 `PATRICK_MODEL_TOKEN` 直连 HTTP 模型，也可不设置而使用已登录的 `codex`、`grok` 或 `dsh`（用 `PATRICK_BACKEND` 指定）。在设置中填入 GitHub 个人访问令牌即可交付拉取请求（`GITHUB_TOKEN` 为后备）。飞书可选，使用 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET`。`npm run backup:local` 备份本机数据库，`npm run install:launchagent` 生成用户级 macOS LaunchAgent。完整变量见[本机快速开始](docs/operations/local-quickstart.md)。

### 运行源码演示

开发演示使用示例数据，需 Node.js 26.13.0 和 npm 11 或更新版本。在本地检出的仓库根目录运行以下命令。

```sh
npm ci
npm run dev:demo -w @patrick/web
```

打开 Vite 打印的本地地址。在**正在进行**查看示例任务，在**设置 → 偏好**切换界面语言。演示使用示例资料，可以独立于服务和外部渠道运行。

在同一目录运行本地代码检查。

```sh
npm run lint
npm run typecheck
npm run test:unit
```

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [apps/web](apps/web/) | React 工作台、双语演示和网页客户端 |
| [apps/service](apps/service/) | 服务应用、路由和运行时组合接口 |
| [packages/contracts](packages/contracts/) | 共用的请求、响应、资源与事件合同 |
| [packages/domain](packages/domain/) | 工作、决策、委托、证据和标准逻辑 |
| [packages/storage](packages/storage/) | SQLite 迁移、持久化、文件对象存储和只读模型 |
| [packages/integrations](packages/integrations/) | 来源采集、资料库和外部服务适配 |
| [packages/executor](packages/executor/) | 统一执行合同、后端适配和运行监督 |
| [packages/host](packages/host/) | 主机诊断、凭据和运行权限边界 |
| [docs/designs](docs/designs/) | 产品和技术设计、原型及 Figma 交付索引 |

## 本版不做

- 交付止于经核验的方案 PR。本版不负责合并、部署业务成果或执行 L3 多步骤委托。 [技术设计 v2.1](docs/designs/PAtrick技术设计-v2.md)
- 已有飞书连接的重新配对与凭据轮换都走独立授权变更：新密钥由安全凭据入口暂存，变更会先排空仍在工作的连接、清掉旧绑定，再生效。
- T10 已在真实飞书连接上验证飞书原生往返、Web 与飞书竞答和停用排空。签名 Mac 宿主上的飞书验收及完整 T25 工作路线仍待完成，其中包括真实 GitHub PR 交付。[飞书证据](docs/operations/feishu-setup-report.md) · [实现计划 §9.1](docs/plans/PAtrick技术实现计划.md#91-实施状态与发布证据)
- T21 已在登记 Mac 上通过 VPN 检查，结论限于记录的目标和观察时间。[网络证据](docs/operations/network-report.md)
- Codex CLI、Grok Build 与 DSH 在目标 Mac 执行身份下的原生准入仍待验收。本机运行与安装路径均直接运行于宿主，不依赖 Docker、Lima 或任何虚拟机运行时。
- 合成 Vault 演练已覆盖桌面账户和独立 Service 账户。已安装 Service 的桌面往返、编辑器退出和 Mac 重启后的补采，以及升级、卸载时的数据保全，仍待验收。[Vault 证据](docs/operations/obsidian-install-report.md)
- 试点质量和维护耗时要用获准的实际工作留证。本地测试与设计画面覆盖实现样例。 [试点维护和发布门槛](docs/operations/维护手册.md)

## 许可证

PAtrick 采用 [MIT 许可证](LICENSE)。
