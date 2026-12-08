#!/bin/sh

fail() {
  printf '\nPAtrick 启动失败：%s\n' "$1" >&2
  if [ -t 0 ]; then
    printf '按回车键关闭窗口… ' >&2
    IFS= read -r unused || :
  fi
  exit "${2:-1}"
}

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || fail '找不到启动脚本的目录。'
if [ -f "$SCRIPT_DIR/server.mjs" ]; then
  cd -- "$SCRIPT_DIR" || fail '无法进入应用目录。'
else
  cd -- "$SCRIPT_DIR/.." || fail '无法进入源码目录。'
fi

# Finder's PATH may omit Homebrew and the official Node installer directory.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH

sync_path=$(printf '%s' "$(pwd -P)/${PATRICK_DATA_DIR:-$HOME/.patrick/local}/" | tr '[:upper:]' '[:lower:]')
case "$sync_path" in
  *'/cloudstorage/'*|*'/mobile documents/'*|*'/com~apple~clouddocs/'*|*'/icloud/'*|*'/onedrive/'*|*'/onedrive - '*|*'/dropbox/'*|*'/google drive/'*|*'/nutstore/'*|*'/坚果云/'*|*'/同步空间/'*|*'/synologydrive/'*)
    printf '检测到云同步目录。建议退出 PAtrick 后迁移到本机非同步目录（例如 ~/.patrick/app 和 ~/.patrick/local）。\n' >&2
    ;;
esac

check_node() {
  "$1" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) process.exit(1); require("node:sqlite");' >/dev/null 2>&1
}

if [ -f ./server.mjs ] && [ -x ./node/bin/node ] && check_node ./node/bin/node; then
  NODE=./node/bin/node
elif command -v node >/dev/null 2>&1 && check_node node; then
  NODE=node
else
  fail '未找到支持内置 SQLite 的 Node.js（至少 22.13）。请安装推荐版本 26.13 或使用 install.sh。'
fi

export PATRICK_PROFILE=local PATRICK_AUTO_PORT=1
if [ -f ./server.mjs ]; then
  if [ -f ./scripts/patrick-cli.mjs ]; then
    "$NODE" ./scripts/patrick-cli.mjs start --open --no-auto-install
  else
    PATRICK_WEB_DIST=${PATRICK_WEB_DIST:-$PWD/web/dist} "$NODE" ./server.mjs
  fi
else
  [ -f ./scripts/patrick-cli.mjs ] && [ -f ./scripts/install-deps.mjs ] || fail '找不到 PAtrick 源码；请完整解压文件夹。'
  if [ ! -d ./node_modules ] || [ ! -f "${PATRICK_WEB_DIST:-apps/web/dist}/index.html" ]; then
    "$NODE" ./scripts/install-deps.mjs --skip-hub || fail '依赖安装失败，请检查网络后重试。' "$?"
  fi
  "$NODE" ./scripts/patrick-cli.mjs start --open
fi
code=$?
[ "$code" -eq 0 ] || fail '请查看上方日志，或在源码目录运行 npm run doctor。' "$code"
