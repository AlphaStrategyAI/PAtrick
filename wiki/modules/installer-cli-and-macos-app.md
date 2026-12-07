---
title: "一键安装、CLI 与 macOS 菜单栏启动器"
category: modules
updated: 2026-12-07
sources:
  - scripts/install.sh
  - scripts/patrick-cli.mjs
  - scripts/install-deps.mjs
  - scripts/package-portable-runtime.mjs
  - scripts/dev-local.mjs
  - scripts/doctor.mjs
  - scripts/local-backup.mjs
  - scripts/install-launchagent.mjs
  - scripts/build-macos-app.mjs
  - desktop/macos/PAtrickMenuBar.swift
  - desktop/macos/README.md
tags: [installer, cli, macos, swift, dmg, portable]
---

# 一键安装、CLI 与 macOS 菜单栏启动器

安装与运行体验拆分为**阶段一（命令行一键安装与统一 `patrick` CLI）**与**阶段二（原生 macOS Swift AppKit 菜单栏 `.app` / `.dmg` 启动器）**，二者共享完全一致的 Web `/setup` 引导与后端热生效机制。

## 1. 阶段一：安装脚本与统一命令行 (`scripts/`)

| 脚本 | 关键参数 / 子命令 | 核心能力 |
|---|---|---|
| [install.sh](../../scripts/install.sh) | `--dir`, `--data-dir`, `--bin-dir`, `--from-local`, `--tarball-url`, `--with-hub`, `--with-cli`, `--with-feishu`, `--dry-run`, `--no-start`, `--no-open` | 探测 OS/Arch 与 Node（不足 `22.13` 时免 `sudo` 下载官方 Node 到 `~/.patrick/runtime/node`），部署 `~/.patrick/app`，注册 `~/.local/bin/patrick`，默认无阻塞后台拉起并打开浏览器 |
| [patrick-cli.mjs](../../scripts/patrick-cli.mjs) | `start [--background] [--port] [--data-dir] [--no-open] [--setup]`、`stop`、`status [--json]`、`open [--setup]`、`setup`、`doctor`、`backup`、`autostart [--print\|--install\|--uninstall]` | 统一 CLI 入口（同时绑定 `package.json` `bin.patrick`）；使用 `realpathSync` 兼容 macOS `/var` 符号链接；Linux 下可安装用户级 `systemd` unit，macOS 复用 LaunchAgent |
| [install-deps.mjs](../../scripts/install-deps.mjs) | `--check`, `--skip-npm`, `--skip-web-build`, `--skip-hub` (CLI 默认开启) / `--with-hub`, `--with-cli codex,grok,dsh`, `--with-feishu` | 宿主机依赖自检与准备；默认跳过旧 Python Hub，可选 CLI/飞书 SDK 隔离装入 `<dataDir>/tools`（不动根 `package-lock.json`） |
| [package-portable-runtime.mjs](../../scripts/package-portable-runtime.mjs) | `--out`, `--version`, `--platform`, `--include-node-modules`, `--skip-web-build` | 打包纯运行期目录树生成 `.tar.gz` + `.sha256`（剔除 `tests/` 与 `.git`） |
| [doctor.mjs](../../scripts/doctor.mjs) & [local-backup.mjs](../../scripts/local-backup.mjs) | `doctor --json`；`backup --keep 14` | 只读环境探活（隐藏敏感值）；使用 `node:sqlite` 原生热备份写入 `0600` `.db` 快照 |

## 2. 阶段二：原生 macOS 菜单栏 `.app` / `.dmg` (`desktop/macos/`)

1. **[PAtrickMenuBar.swift](../../desktop/macos/PAtrickMenuBar.swift)**：
   - 零外部依赖原生 `Cocoa` + `Foundation` 应用（`LSUIElement = true` 不在 Dock 留图标），支持中英文自动适配。
   - **单实例保护**：若检测到已有同 Bundle ID 实例运行，直接读取 `<dataDir>/runtime.json` 打开当前工作台地址后退出。
   - **内嵌托管进程**：优先查找随包 `Contents/Resources/app` + `Contents/Resources/node/bin/node`（回退 `~/.patrick/app` 及系统 Node），不带已移除的 `--experimental-transform-types` 参数拉起 `apps/service/src/server.ts`（开启 `PATRICK_AUTO_PORT=1`）。
   - **就绪跳转与菜单控制**：轮询 `/healthz` 就绪后请求 `/api/v1/session/local` → `/api/v1/setup/status` 自动打开 `/setup` 或 `/`；提供运行状态、打开工作台、初始引导与 AI 配置、重启服务、登录时自启开关（调用 [install-launchagent.mjs](../../scripts/install-launchagent.mjs)）、打开 Markdown 工作区、查看运行日志（`~/Library/Logs/PAtrick`）以及优雅 `SIGTERM` 退出。
2. **[build-macos-app.mjs](../../scripts/build-macos-app.mjs)**：
   - 在 macOS 上用 `/usr/bin/swiftc -swift-version 5 -O -framework Cocoa` 编译生成 `PAtrick.app/Contents/MacOS/PAtrickMenuBar`；
   - 支持 `--bundle-runtime`（复用 `stagePortableRuntimeTree`）、`--include-node-modules`、`--node-bin`、`--ad-hoc-sign` 与 `--dmg`（通过 `hdiutil` 生成带 `/Applications` 快捷方式的拖拽镜像及 `.sha256`）；同时提供 `--skip-compile` 供跨平台单测验证包骨架。

参见：[零阻断启动、Web 引导与热生效配置](../concepts/zero-block-onboarding.md)、[测试矩阵、发布证据与双平台 CI](../operations/testing-and-ci.md)。
