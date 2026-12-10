---
title: "一键安装、CLI 与 macOS 菜单栏启动器"
category: modules
updated: 2026-12-09
sources:
  - scripts/install.sh
  - scripts/install.ps1
  - scripts/start-patrick.command
  - scripts/start-patrick.bat
  - scripts/patrick-cli.mjs
  - scripts/install-deps.mjs
  - scripts/build-standalone.mjs
  - scripts/package-portable-runtime.mjs
  - scripts/dev-local.mjs
  - scripts/doctor.mjs
  - scripts/local-backup.mjs
  - scripts/install-launchagent.mjs
  - scripts/build-macos-app.mjs
  - desktop/macos/PAtrickMenuBar.swift
  - desktop/macos/README.md
  - .github/workflows/release-desktop.yml
tags: [installer, cli, standalone, macos, windows, swift, dmg, portable]
---

# 一键安装、CLI 与 macOS 菜单栏启动器

安装与运行体验涵盖**命令行 / 脚本一键安装与统一 `patrick` CLI**、**`build:standalone` 零 `node_modules` 单文件运行时**、**Windows 与双平台双击入口**以及**原生 macOS Swift AppKit 菜单栏 `.app` / `.dmg` 启动器**，共享一致的 Web `/setup` 引导与后端热生效机制。

## 1. 一键安装、自愈修复与统一 CLI（`scripts/`）

| 脚本 | 关键参数 / 子命令 | 核心能力 |
|---|---|---|
| [install.sh](../../scripts/install.sh) | `--dir`, `--data-dir`, `--bin-dir`, `--from-local`, `--from-source`, `--tarball-url`, `--mirror <auto\|cn\|official>`, `--no-modify-path`, `--repair`, `--dry-run`, `--no-start`, `--no-open` | 严格 POSIX `#!/bin/sh`（兼容 `dash` 与 macOS `/bin/sh`）；默认优先拉取 standalone Release 并校验 `SHA256SUMS.txt`（仅 HTTP 404 时回退源码包），支持原子 staging/旧服务停机/`.bak` 回滚、`--from-local` 保留预建 `dist`、禁止危险覆盖路径，以及按 `$SHELL` 幂等写入 `PATH` |
| [install.ps1](../../scripts/install.ps1) | `-Version`, `-Repo`, `-InstallDir`, `-DataDir`, `-Mirror`, `-FromLocal`, `-DryRun` | UTF-8 BOM + PowerShell 5.1+ TLS 1.2；优先拉取 `PAtrick-*-windows-x64.zip` 并核验 SHA-256（回退源码+便携 Node）；写入 UTF-8 无 BOM `patrick.cmd` 与桌面 `.lnk` 快捷方式 |
| [start-patrick.command](../../scripts/start-patrick.command) & [start-patrick.bat](../../scripts/start-patrick.bat) | macOS (`0755`) & Windows 双击入口 | 同时兼容源码仓 `scripts/` 与 ZIP/standalone 根目录；探测云同步目录并提示迁移，按需自动自愈启动，失败暂停展示诊断信息不闪退 |
| [patrick-cli.mjs](../../scripts/patrick-cli.mjs) | `start`, `repair`, `stop`, `status [--json]`, `open [--setup]`, `setup`, `doctor`, `backup`, `autostart [--print\|--install\|--uninstall]` | `resolveServiceLaunch()` 自动适配 standalone（`server.mjs`）与源码 TS；`start` 调用 `inspectWorkspaceDeps()` 自动自愈残缺依赖；`repair` 停服并执行 `--repair` 修复；`realpathSync` 兼容 macOS `/var` 符号链接 |
| [install-deps.mjs](../../scripts/install-deps.mjs) | `--check`, `--repair`, `--skip-npm`, `--skip-web-build`, `--skip-hub` / `--with-hub`, `--with-cli`, `--with-feishu`, `--offline` | `inspectWorkspaceDeps()` 深度校验工作区核心依赖与 `.patrick-lock.sha256`；直接以 `process.execPath` 驱动 `vite/bin/vite.js build`（不依赖 `.bin/vite` 软链）；仅当非 `--offline` 且失败归因于可选 `better-sqlite3` 原生编译时降级 `--ignore-scripts` 重试，并通过真实能力探活（`esbuild` / `vite` / `protobufjs` / `node:sqlite`）后写指纹；`firstMeaningfulLine()` 清除噪声；`detectCloudSyncPath()` 告警 `同步空间`/iCloud/OneDrive 等同步盘路径 |
| [build-standalone.mjs](../../scripts/build-standalone.mjs) | `--output-dir`, `--stage-dir`, `--stage-only`, `--skip-web-build`, `--dry-run` | `npm run build:standalone`：以 `esbuild` 将服务端打包为单文件 `server.mjs`（隔离可选 `better-sqlite3` 抛 `LEGACY_SQLITE_UNAVAILABLE`，严格校验 `metafile` 无意外外部 npm 依赖），闭环打包 `migrations/`、`web/dist/`、`harness/`、`assets/vault-kit/`、`fixtures/evaluation/product/manifest.json`、`deploy/`、`upstream.lock.json` 与 `scripts/`，生成 `.tar.gz` + `.sha256` + `manifest.json`（零 `node_modules`） |
| [package-portable-runtime.mjs](../../scripts/package-portable-runtime.mjs) | `--out`, `--version`, `--platform`, `--include-node-modules`, `--skip-web-build` | 保留的源码布局便携归档器，打包目录树生成 `.tar.gz` + `.sha256`（剔除 `tests/` 与 `.git`） |
| [doctor.mjs](../../scripts/doctor.mjs) & [local-backup.mjs](../../scripts/local-backup.mjs) | `doctor --json`；`backup --keep 14` | 兼容源码与 standalone 布局的只读环境探活（含云同步目录告警）；使用 `node:sqlite` 原生热备份写入 `0600` `.db` 快照 |
| [install-launchagent.mjs](../../scripts/install-launchagent.mjs) | `--standalone`, `--app-bundle <path>`, `--install`, `--uninstall` | 隔离三种 macOS 自启模板：源码（带 `KeepAlive`）、standalone（监督 `server.mjs`）与 `.app`（`open -a <app>`，不加 `-W` 与 `KeepAlive`） |

## 2. 原生 macOS 菜单栏 `.app` / `.dmg` 与发布流水线（`desktop/macos/`）

1. **[PAtrickMenuBar.swift](../../desktop/macos/PAtrickMenuBar.swift)**：
   - 零外部依赖原生 `Cocoa` + `Foundation` 应用（`LSUIElement = true` 不在 Dock 留图标），支持中英文与 SF Symbols 状态指示（`NSImage(systemSymbolName:accessibilityDescription:)` + 文本回退）+ 无障碍描述。
   - 服务运行时，通过认证后的本机设置接口读取活动 Markdown 目录并交给 Finder。启动壳传递用户明确设置的目录覆盖值。
   - **串行生命周期队列与 PID 强绑定**：`lifecycleQueue` 协调启动/重启/有界 2 秒退出；优先加载 `Contents/Resources/app/server.mjs`（standalone）→ 源码 `server.ts`；`resolveNodeBin()` 实测 Node `>= 22.13` 且具备 `node:sqlite`；`readRuntimeUrl(matchingPid:)` 严格校验子进程 `pid` 后打开 `/setup` 或 `/`。
   - **世代防重原生 `NSAlert` 诊断**：同一启动世代最多弹出一次双语错误弹窗，附「重试 / 打开日志 / 复制诊断信息（OS/Arch/Node 探活/日志尾）」；在 `.app` 中启用“登录时自动启动”时向 `install-launchagent.mjs` 传 `--app-bundle`。
2. **[build-macos-app.mjs](../../scripts/build-macos-app.mjs)**：
   - 同步支持 `--standalone`（复用 `build-standalone.mjs --stage-dir` 打包零 `node_modules` `Contents/Resources/app`）、`--bundle-runtime`、`--node-bin`（`assertNodeBinaryArchitecture` 读取 Mach-O/ELF 头校验架构匹配，非 `--skip-compile` 拒绝非 Mach-O）、`-target <arch>-apple-macos13.0 -warnings-as-errors` 零警告编译 Swift，以及 `--dmg`（诚实说明未接 Developer ID 公证时需 Finder 右键“打开”，不以 `--ad-hoc-sign` 冒充无 Gatekeeper 阻断）。
3. **[release-desktop.yml](../../.github/workflows/release-desktop.yml)**：
   - `workflow_dispatch` 与 `v*` 标签自动构建 `patrick-standalone-<ver>.tar.gz`、`PAtrick-<ver>-macos-arm64.dmg`、`PAtrick-<ver>-macos-x64.dmg`、`PAtrick-<ver>-windows-x64.zip` 与 `SHA256SUMS.txt`；依据 `upstream.lock.json` `probeHostVersion` 下载并通过官方 `SHASUMS256.txt` 校验 Node 二进制，在仓外零 `node_modules` 环境中完成 standalone 启动探活。

参见：[零阻断启动、Web 引导与热生效配置](../concepts/zero-block-onboarding.md)、[测试矩阵、发布证据与双平台 CI](../operations/testing-and-ci.md)。
