---
title: "安全、信任边界与无虚拟机门禁"
category: concepts
updated: 2026-12-10
sources:
  - apps/service/src/auth.ts
  - apps/service/src/routes/setup.ts
  - apps/service/src/settings/builtin.ts
  - packages/integrations/vault/connection.ts
  - apps/service/src/routes/http.ts
  - packages/host/src/connector-credentials.ts
  - deploy/lib/deployment-templates.mjs
  - scripts/pack-release.mjs
  - docs/plans/PAtrick无虚拟机与安装阶段依赖管理-技术设计.md
tags: [security, auth, credentials, zero-vm, origin]
---

# 安全、信任边界与无虚拟机门禁

PAtrick 将**安全默认模式（`hardened`）**与**本机托管回环模式（`local`）**明确区分，同时在打包与准入层强制实施零虚拟机/零容器硬门禁。

## 1. 双配置文件：`local` vs `hardened`

| 维度 | `local`（本机工作台默认） | `hardened`（严格发布/远程门禁基线） |
|---|---|---|
| 监听与绑定检查 | 强制校验 `isLoopbackBindHost(host)`（`127.0.0.1` / `::1` / `localhost`），拒绝绑定外网地址 | Passkey 认证 + Origin 校验 + 严格宿主设备与作用域签名链 |
| 会话来源 | `POST /api/v1/session/local` + 回环 Cookie `patrick_session` | Passkey 登录签发会话与显式 `BrowserAuthority` |
| `/api/v1/setup/*` | 仅当传递本机 `setupContext` 时挂载，且强制 `requireSession` + `assertWriteOrigin` | 不挂载，不影响 `hardened` 任何路由与攻击面 |
| 飞书通道安全 | 不改动核心协议，外部凭证隔离于 `feishu` 目录或 `~/.patrick/secrets/feishu.env` | 同等强制保护 `packages/integrations/feishu/provider-https.ts` |

## 2. 凭据存储与脱敏（Zero Secret Leakage）

- [connector-credentials.ts](../../packages/host/src/connector-credentials.ts)（`ConnectorCredentialStore`）：
  - 在 Web `/setup` 或 `/settings/*` 输入的所有 AI API Key、GitHub PAT 等敏感密钥全部写入 `<dataDir>/credentials/` 下独立 `0600` 权限文件，返回不透明引用 `conn_<hash>`。
  - SQLite 表 `local_runtime_settings` 仅保存非敏感元数据与该引用串，**绝不存明文 Secret**；所有 HTTP GET 返回仅暴露 `has_api_key: boolean`。
  - API 探测按提供商和各自协议的规范化基址复用密钥，拒绝 HTTP 重定向。更换远程地址时会先校验新配置的凭据来源。探测结果返回凭据来源与分类后的诊断。
  - 本地自检脚本 [doctor.mjs](../../scripts/doctor.mjs) 对环境变量仅输出 `set` / `unset`（验证于 `tests/unit/ops-scripts.test.ts`）。

## 3. 路径安全与命令注入防御

- Markdown 工作区与安装器均使用 `realpathSync` 做目录前缀验证，拒绝符号链接跳出目标目录与 `..` 路径逃逸。
- 本机目录设置写操作校验 Origin 和所有者权限。服务检查路径、读写权限和运行时目录身份。
- 更换 Vault 位置使用可信设置变更。候选目录的物理身份、已登记编辑设备和配置版本参与核验，应用前重验，旧目录原稿保留。
- Vault 发布和草稿保存期间保留原目录绑定。换址时为尚未收录的编辑记录冲突，避免新位置的文件完成旧编辑。
- 外部进程（`local-cli.ts`、`acp-rpc.ts`、`install-deps.mjs`、`build-macos-app.mjs`、`patrick-cli.mjs`）统一采用参数数组调用，禁止 `shell: true` 拼接用户输入。

## 4. 彻底去除虚拟机与容器的准入门禁

根据无虚拟机基线，[deployment-templates.mjs](../../deploy/lib/deployment-templates.mjs) 定义 `isForbiddenVmArtifactPath(path)`：
- 一旦发现 `deploy/lima/`、`scripts/start-executor-vm.mjs`、`Dockerfile*`、`docker-compose*.yml`、`.dockerignore` 或 `lima.yml`：
  - `checkDeploymentRecord` 立刻抛出 `vm/container artifact forbidden: <path>` 阻断准入；
  - [pack-release.mjs](../../scripts/pack-release.mjs) 自动过滤上述违禁文件路径，确保发行包仅包含原生与纯粹 JS/TS/Swift 运行资产。

参见：[工程不变量、锁定资产与编码红线](../operations/invariants-and-guardrails.md)、[SQLite 存储、node:sqlite 与迁移体系](../modules/storage-and-migrations.md)、[服务端路由与运行时装配](../modules/service-http-api.md)。
