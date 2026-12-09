# PAtrick AI 连接与 Markdown 目录设置技术设计

2026-12-09 · 基线 `872343d6`

## 问题定位

| 场景 | 根因与证据 |
| --- | --- |
| API 探测先于保存 | [`testAiBackendConnection`](../../apps/service/src/local-setup.ts) 仅在已有 Web 配置时尝试读取环境 Key。用新数据库、OpenAI 预设与 `OPENAI_API_KEY` 的模拟请求得到 `invalid_config`，请求未发出。 |
| 沿用已有环境配置 | 仅设置 `DEEPSEEK_API_KEY` 或 `GEMINI_API_KEY` 时，原逻辑把检测到的密钥与 OpenAI 的默认提供商和模型组合。分别用独立数据库复现并补上回归测试。 |
| API 协议与请求 | 探测固定发送 `max_output_tokens: 1` 或 `max_tokens: 1`。对要求至少 16 个输出 token 的 Responses 模拟端点得到 HTTP 400。Chat 请求也需要区分 OpenAI 的 `max_completion_tokens` 和兼容服务常用的 `max_tokens`。内置 Pi 运行层对目录中已知模型沿用 SDK 的协议，可能与表单选择不同。Anthropic SDK 自带 `/v1/messages`，现有预设把 `/v1` 交给 SDK 后还会再拼一次。 |
| 已保存的 OpenAI 配置 | 从本机配置快照通过原生凭据读取器读取后，用原版探测向既有 OpenAI 端点发送一次最小请求，返回 HTTP 200。该配置目前可用，原始 API 故障无法用这份配置复现。 |
| 本机 CLI | Web 表单提交了 `command`，旧探测与保存后的 CLI 装配都只使用后端名。把可执行测试脚本置于 PATH 之外，Codex、Grok、DSH 均返回 `unreachable`。本机终端三个 `--version` 均成功。模拟菜单栏 PATH 时 Codex 和 Grok 返回 `ENOENT`，DSH 在 `/opt/homebrew/bin` 可探测。 |
| Markdown 保存目录 | [`server.ts`](../../apps/service/src/server.ts) 只在启动时从参数、`PATRICK_WORKSPACE_DIR` 或默认路径取值。[工作资料区](../../apps/web/src/features/settings/WorkMaterials.tsx) 的现有目录配置分别服务于采集和 Vault，内部 Markdown 工作区没有配置入口。 |

## 一、AI 连接

### 配置与凭据

1. 让测试、保存与 Web 配置的实际执行复用 `local-setup.ts` 的配置归一化。给定同一份表单，后端、命令、协议、地址和模型保持一致。支持现有 `openai-completions`、`responses` 和 `anthropic` 别名。对提供商或端点地址变更，要求输入新 Key 或使用与该端点匹配的环境 Key。保留同一端点上修改模型或协议时的 Key。未保存的测试不会写入凭据或 onboarding 状态。
2. 显式输入 Key 优先。其次使用同提供商与规范化 API 基址的已保存 Key，再使用匹配的环境配置，包括首次配置。`PATRICK_MODEL_TOKEN_ENV` 对应显式模型地址，供应商环境 Key 对应官方地址或同供应商环境地址。回环无鉴权服务继续支持免填 Key，包括 IPv6。禁止 URL 用户信息。探测拒绝重定向，界面只接收预定义提示与 HTTP 状态，不返回上游原始响应或异常文本。
3. 探测优先复用执行器的 endpoint 和 headers 逻辑。请求使用简单提示词，Responses 使用 `max_output_tokens: 64`，Anthropic Messages 使用 `max_tokens: 64`，官方 OpenAI Chat 与其他 Chat 兼容端点分别使用适用的字段。直接 HTTP 执行和测试共享 Chat 输出预算字段选择。通用探测覆盖短超时及协议成功响应结构，保留 `invalid_key`、`quota_exceeded`、`invalid_config` 和 `unreachable`。`401/403` 的文案提示用户核对密钥、服务地址和权限。
4. Pi 的显式协议随 Web 设置生效。复用 SDK 已知模型的模型能力与价格，在需要时走 Pi SDK 对应 API 流，修正 Anthropic 的 SDK 基址和 Gemini OpenAI 兼容地址。允许 API 基址或同协议终点输入，归一化两者。纯环境配置继续沿用既有 SDK 默认，显式协议走实际选定的传输。用协议替身确认有效的配置能从探测进入一次真实的应用执行路径。

### CLI

1. 保存后将 Codex、Grok、DSH 的 `command` 与服务环境传给已有 `LocalDirectExecutor` 的 `commands` 和 `env`。探测读当前表单值，或在同一后端复用已保存命令。ACP 和 pi-rpc 继续保留参数数组和版本探测。
2. 探测与运行使用同一 PATH 构造，保留现有 PATH 优先级，补充受管工具目录和常见用户安装位置，如 Node 当前安装目录、Homebrew、`~/.local/bin`、`~/.grok/bin` 及用户的 nvm 安装。探测超时回归为执行器默认值。允许带空格的绝对可执行路径，不调用 shell。执行沿用现有认证模式选择，本机登录和显式环境模型路由仍可使用。
3. 界面把版本检查结果标为「CLI 可执行」，登录和模型状态由实际执行报告。批准该选项就切换执行器，不额外发起一轮模型调用。连接探测响应允许展示 CLI 名称和版本，失败由可执行文件缺失、探测超时、启动失败等稳定信息描述。

## 二、Markdown 工作区目录

### 设置与持久化

在 `/settings/materials` 添加「Markdown 保存目录」设置。用户可粘贴本机现有目录的绝对路径或恢复默认目录。界面显示当前目录、状态与保存结果。新目录中已有的 Markdown 可以马上使用。原目录文件留在原处，恢复默认路径可重新访问原来的工作区。

本机专用路由 `GET/PUT /api/v1/setup/workspace` 复用会话、Origin 校验与 `local_runtime_settings`，键名为 `markdown_workspace_directory`。写入接收 `{ directory: string | null }`，`null` 恢复默认。响应包含 `directory`、`configured_directory`、`editable`、`available`。显式 `workspaceDir` 或 `PATRICK_WORKSPACE_DIR` 优先且界面显示由启动配置管理。未配置时使用 `<dataDir>/workspace`。旧安装读取同一默认位置，无新增 SQL 迁移。Hardened 部署不挂载新路由。

路径验证在服务端执行。需要本机绝对路径、现有且可读写的目录。通过 `realpath` 规范化后，拒绝文件系统根、服务数据目录与其祖先、服务数据内部目录（默认工作区及其范围按现有数据布局处理）。标准目录创建验证父目录和符号链接边界。选择失效或启动时自定义路径失联时，保留配置并报告不可用。工作台和目录设置仍可打开，恢复后重建索引。目录切换不移动、删除或覆盖原稿。备份目录与数据库位置仍由现有配置管理。

### 切换、索引与 watcher

`factory.ts` 在打开 SQLite 后解析配置。HTTP 工作区路由、咨询、执行和 Pi 工具持有同一个 `MarkdownWorkspaceStore`。切换在该对象上更新根路径，避免已装配的组件继续读写旧目录。

```text
设置 PUT → 验证目录 → 读取候选 Markdown 元数据
                    → SQLite 事务写新目录配置和索引
                    → 提交成功后发布新根路径并换 watcher
```

- 保留现有同步扫描逻辑。先读取并解析候选目录，再用一笔事务更新 `workspace_docs`、FTS 与路径配置。切换时刷新所有文档的索引和文件元数据，避免从另一个根路径借用同哈希文件的时间戳。候选路径验证、扫描或事务失败后，原根路径和 watcher 继续工作。
- Watcher 通过路径捕获和关闭标记隔离旧回调。切换后立即开始监听与兜底扫描。根离线时不自动补建自定义路径，不从旧索引返回文档。避免跟随循环或失效的目录符号链接。切换提供投影刷新事件。
- Web 原稿列表返回活动根路径。文档读取、修改、删除可提交该路径作为前置条件，浏览器保存使用打开时捕获的根路径。旧标签页写入其他目录会得到 `409`，并保留草稿与重开文档提示。继续保护现有 SHA-256 并发锁。新建时提交 `expected_sha256: null` 防止覆盖同名文档。旧 API 客户端仍可省略根路径字段。
- macOS 菜单栏仅在显式覆盖时传入 `PATRICK_WORKSPACE_DIR`。运行中「打开 Markdown 工作区」用本机已认证设置接口读取当前目录后交给 Finder。后端不可用时显示反馈。

## 三、实施与验证

| 步骤 | 范围 | 验收 |
| --- | --- | --- |
| 1 | `local-setup.ts`、`routes/setup.ts`、`executor/backends`、`AiSetupCard.tsx` | 对 OpenAI Chat、Responses、Anthropic、Gemini 兼容、自定义与无 Key 回环地址核验实际路径、头部和负载。测试未保存环境 Key、保存 Key 重用、跨端点 Key 隔离、协议成功判定、错误脱敏与配额分类。 |
| 2 | `local-cli.ts`、后端装配、设置表单 | 用不在 PATH 的带空格可执行路径、受管工具目录和桌面 PATH 覆盖三个 CLI 的探测及运行入口。实机用已安装的 Codex、Grok、DSH 运行版本探测。 |
| 3 | `markdown-store.ts`、`factory.ts`、`server.ts`、目录设置路由 | 用临时数据库和两个目录走正常写入、搜索、切换、更新、重启、恢复默认与离线后恢复。覆盖源目录保留、同路径冲突、失败回滚、符号链接、未登录/跨 Origin、Hardened 不挂载和配置优先级。 |
| 4 | `WorkMaterials.tsx`、API client、`MarkdownWorkspacePanel.tsx`、macOS 菜单栏 | 界面可保存和恢复目录，错误保留输入，旧标签页保存不串目录。验证打包构建和正常浏览器流程。 |
| 5 | `wiki/`、`AGENTS.md` 与本地门禁 | 通过项目 `patrick-commit` 规定的 Wiki 校验、ESLint、类型检查和相关测试。使用现有源码布局验证工作台构建。提交工作分支并推送。 |

## 评审记录

评审以已同步的基线和本文为输入，按架构、故障与测试、实施验收的顺序进行。前三轮结束后使用 Antigravity CLI 独立评审。

### 第一轮 · 架构与运行契约

- 实测锁定的 Pi 模型目录对 `gpt-4o-mini` 返回 `openai-responses`，对 `gemini-2.5-flash` 返回 `google-generative-ai`。SDK 按提供商插件分发，单独改模型 `api` 字段不够。显式协议配置调用匹配的 SDK 传输，纯环境默认和测试注入的 `streamFn` 沿用既有路径。
- `LocalDirectExecutor` 已支持 `commands` 和环境模型路由。保存后直接复用此能力，保留认证行为和 ACP/pi-rpc 参数合同。
- 保留应用单库和单工作区。目录设置写现有 `local_runtime_settings`，所有工作区使用方共享活动根路径。

### 第二轮 · 数据一致性与失败恢复

- `withImmediateTransaction` 遇到 SQLite busy 会重试。文件扫描与 watcher 只发生在重试事务之外，数据库事务仅提交索引和配置。验证事务失败后继续读取和监听旧目录。
- `collectMarkdownFiles` 会跟随目录符号链接，现有实现缺少防循环。为候选扫描和周期扫描共用的遍历加入去重与失效链接处理。创建标准目录前检查链接的实际目标。
- 切换后重新索引全部元数据，并测试同名同哈希的两个文件。当前目录失联时阻止扫描、读写和旧索引查询，保留设置入口。旧标签页的根路径检查在读取请求体之后与磁盘操作连续执行。

### 第三轮 · 接口、体验与验收

- `/setup/test-ai` 使用当前请求的取消信号和独立探测超时。区分 HTTP 响应、超时和进程启动结果。API 2xx 还需符合所选协议的响应结构。成功案例用准确的响应替身替换原测试中的通用 JSON。
- Markdown 编辑器将读取时的活动路径与草稿绑定，避免界面刷新列表后把旧草稿写入新目录。目录冲突使用明确错误码，SHA-256 冲突继续进入现有三方 Diff。创建和删除同样检查路径。
- 端到端验收使用独立数据目录和浏览器工作台，从「设置 → 工作资料区」修改目录，再打开知识页创建原稿。服务重启后检验目录设置、列表和可写性。桌面壳以同一设置接口读取 Finder 路径，纳入 Swift 编译检查。

三轮技术评审完成，配置、索引与验证分解已纳入实施步骤。

### Antigravity CLI 独立评审 · Gemini 4 Neon（Medium）

2026-12-09 使用 `agy` 读取方案正文并完成独立评审。采纳与取舍如下。

| 发现 | 处理 |
| --- | --- |
| P1 · 目录切换和长时间运行的工具可能跨目录 | 候选扫描、索引与配置提交、活动根更新及 watcher 切换在单个 Node.js 同步调用内完成，中间无 `await`。路由解析请求体后再检查根路径并写盘。Pi 工作区工具只读，绑定当前目录版本，切换后原有工具调用报告目录已更新。新咨询和执行使用新根路径。 |
| P1 · 目录重叠、运行时符号链接变化和大目录扫描 | 每次扫描、原稿读写和删除都检查根路径及文件边界；配置根不能在运行中换成符号链接。保留同一现有 Markdown/Vault 目录作为工作区的能力。用同步扫描复用现有索引机制，界面提示使用专用目录。方案不引入与采集/Vault 设置耦合的目录白名单。 |
| P1 · 凭据范围、环境来源和探测地址 | Key 复用精确比较协议、主机、端口及规范化路径前缀。协议终点尾缀与模型更换不影响基址比较。环境 Key 在环境中解析，只有显式输入或显式「沿用环境配置」才写入现有凭据库。新 Key 在 DB 成功前单独保存，提交后清理旧引用。继续支持本机用户明确配置的 HTTP 兼容端点，测试拒绝重定向。 |
| P2 · 推理模型与自建网关可能误报 | 识别协议响应数组和 Responses 的 `incomplete`，无需模型输出正文。只剥离已知且与选择的协议匹配的请求尾缀。供应商明确拒绝输出字段时显示可操作的兼容提示。 |
| P2 · CLI 命令、nvm 与登录提示 | 配置单个命令名或绝对路径。拒绝控制字符、相对路径和裸命令参数，探测显式路径不回退到其他程序。沿用 PATH 优先级，补充 nvm `current`/已安装版本、Homebrew 和用户工具目录。明确显示版本检查范围，运行错误继续走现有执行器的报告。 |

### 实现复核

- 环境地址按其配置协议归一化。更换远程 API 地址时，先验证新地址具备匹配凭据，再替换原设置。Pi 的保存和探测使用同一 URL 校验。
- Pi RPC 与 ACP 把测试时使用的 PATH 传给实际进程。Pi RPC 的空参数沿用默认 `--mode rpc`。
- 原稿操作绑定目录路径和物理目录身份。在原路径重建目录后，旧草稿仍会收到目录冲突提示。

## 本地验收记录

- 已保存的 OpenAI 配置通过 HTTP 探测，按相同设置发起的 Pi 请求收到回复。以菜单栏启动常见的精简 PATH 探测到 Codex、Grok 和 DSH。
- 使用 gstack 浏览器在临时实例选定含中文与空格的目录，新建原稿并在目标路径确认文件。恢复默认目录后，新建原稿仍在所选目录。同路径替换物理目录后，服务拒绝旧草稿写入并保留编辑器内容。
- 2026-12-09 在 macOS 上通过 AI、Markdown、桌面壳、编排和 SQLite 恢复相关的 176 项测试。通过 T00、生产 Web 构建及 Swift 编译。使用当前源码副本通过 `npm run lint:wiki`、`npm run lint`、`npm run typecheck`。需要 Autoloop Hub 的复验采用本机锁定源码副本。
