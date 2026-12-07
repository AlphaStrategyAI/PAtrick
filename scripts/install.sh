#!/usr/bin/env bash
set -euo pipefail

# PAtrick one-click host installer (macOS / Linux / WSL, zero Docker/Lima required)
# Installs portable Node.js if needed, stages PAtrick runtime, wires ~/.local/bin/patrick,
# starts the local service, and opens the Web onboarding wizard in your browser.

INSTALL_DIR="${PATRICK_APP_DIR:-$HOME/.patrick/app}"
DATA_DIR="${PATRICK_DATA_DIR:-$HOME/.patrick/local}"
BIN_DIR="${PATRICK_BIN_DIR:-$HOME/.local/bin}"
RUNTIME_DIR="${PATRICK_RUNTIME_DIR:-$HOME/.patrick/runtime}"
NODE_VERSION="${PATRICK_NODE_VERSION:-26.13.0}"
REPO_SLUG="${PATRICK_REPO_SLUG:-AlphaStrategyAI/PAtrick}"
GIT_REF="${PATRICK_REF:-main}"
TARBALL_URL="${PATRICK_TARBALL_URL:-}"
FROM_LOCAL=""
SKIP_NPM="0"
WITH_HUB="0"
WITH_CLI=""
WITH_FEISHU="0"
NO_START="0"
NO_OPEN="0"
DRY_RUN="0"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

One-click installer for PAtrick (no Docker, Lima, or sudo required).

Options:
  --dir <path>            Application install dir (default: ~/.patrick/app)
  --data-dir <path>       PAtrick data & workspace dir (default: ~/.patrick/local)
  --bin-dir <path>        CLI shim directory (default: ~/.local/bin)
  --node-version <ver>    Portable Node.js version if system Node < 22.13 (default: 26.13.0)
  --from-local <dir>      Copy application files from a local checkout instead of downloading
  --tarball-url <url>     Download PAtrick archive from an explicit tarball URL
  --ref <branch-or-tag>   GitHub archive ref when downloading source tarball (default: main)
  --skip-npm              Skip npm ci / install steps inside install-deps
  --with-hub              Also download optional legacy agent-autoloop Hub
  --with-cli <list>       Comma-separated CLIs to install into <data-dir>/tools (codex,grok,dsh)
  --with-feishu           Install optional Feishu SDK into <data-dir>/tools
  --no-start              Do not start PAtrick after installation completes
  --no-open               Do not automatically open the browser
  --dry-run               Print resolved configuration and plan without modifying disk
  --help, -h              Show this help text
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --bin-dir=*) BIN_DIR="${1#*=}"; shift ;;
    --node-version) NODE_VERSION="$2"; shift 2 ;;
    --node-version=*) NODE_VERSION="${1#*=}"; shift ;;
    --from-local) FROM_LOCAL="$2"; shift 2 ;;
    --from-local=*) FROM_LOCAL="${1#*=}"; shift ;;
    --tarball-url) TARBALL_URL="$2"; shift 2 ;;
    --tarball-url=*) TARBALL_URL="${1#*=}"; shift ;;
    --ref) GIT_REF="$2"; shift 2 ;;
    --ref=*) GIT_REF="${1#*=}"; shift ;;
    --skip-npm) SKIP_NPM="1"; shift ;;
    --with-hub) WITH_HUB="1"; shift ;;
    --with-cli) WITH_CLI="$2"; shift 2 ;;
    --with-cli=*) WITH_CLI="${1#*=}"; shift ;;
    --with-feishu) WITH_FEISHU="1"; shift ;;
    --no-start) NO_START="1"; shift ;;
    --no-open) NO_OPEN="1"; shift ;;
    --dry-run) DRY_RUN="1"; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

detect_platform() {
  local uname_os uname_arch os_part arch_part
  uname_os="$(uname -s)"
  uname_arch="$(uname -m)"
  case "$uname_os" in
    Darwin) os_part="darwin" ;;
    Linux) os_part="linux" ;;
    *) echo "Unsupported OS: $uname_os" >&2; exit 1 ;;
  esac
  case "$uname_arch" in
    arm64|aarch64) arch_part="arm64" ;;
    x86_64|amd64) arch_part="x64" ;;
    *) echo "Unsupported CPU architecture: $uname_arch" >&2; exit 1 ;;
  esac
  printf '%s-%s' "$os_part" "$arch_part"
}

check_node_semver() {
  local node_bin="$1"
  local ver major minor
  if [ ! -x "$node_bin" ] && ! command -v "$node_bin" >/dev/null 2>&1; then
    return 1
  fi
  ver="$("$node_bin" -p 'process.versions.node' 2>/dev/null || true)"
  if [ -z "$ver" ]; then
    return 1
  fi
  major="${ver%%.*}"
  minor="${ver#*.}"
  minor="${minor%%.*}"
  if [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; }; then
    return 0
  fi
  return 1
}

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    echo "Neither curl nor wget found on PATH" >&2
    exit 1
  fi
}

PLATFORM="$(detect_platform)"

if [ "$DRY_RUN" = "1" ]; then
  cat <<EOF
PAtrick installer dry-run:
  platform:    $PLATFORM
  install_dir: $INSTALL_DIR
  data_dir:    $DATA_DIR
  bin_dir:     $BIN_DIR
  runtime_dir: $RUNTIME_DIR
  node_ver:    $NODE_VERSION
  source:      ${FROM_LOCAL:-${TARBALL_URL:-https://github.com/${REPO_SLUG}/archive/refs/heads/${GIT_REF}.tar.gz}}
  skip_npm:    $SKIP_NPM
  with_hub:    $WITH_HUB
  with_cli:    ${WITH_CLI:-none}
  with_feishu: $WITH_FEISHU
  no_start:    $NO_START
  no_open:     $NO_OPEN
EOF
  exit 0
fi

# 1. Resolve or install Node.js >= 22.13 without sudo
NODE_BIN=""
if check_node_semver "node"; then
  NODE_BIN="$(command -v node)"
elif check_node_semver "$RUNTIME_DIR/node/bin/node"; then
  NODE_BIN="$RUNTIME_DIR/node/bin/node"
else
  NODE_ARCHIVE="node-v${NODE_VERSION}-${PLATFORM}.tar.gz"
  NODE_URL="${PATRICK_NODE_MIRROR:-https://nodejs.org/dist}/v${NODE_VERSION}/${NODE_ARCHIVE}"
  TMP_NODE="$(mktemp -d)"
  trap 'rm -rf "$TMP_NODE"' EXIT
  echo "Installing portable Node.js v${NODE_VERSION} (${PLATFORM}) into $RUNTIME_DIR/node..."
  download_file "$NODE_URL" "$TMP_NODE/$NODE_ARCHIVE"
  mkdir -p "$RUNTIME_DIR"
  rm -rf "$RUNTIME_DIR/node.next"
  mkdir -p "$RUNTIME_DIR/node.next"
  tar -xzf "$TMP_NODE/$NODE_ARCHIVE" -C "$RUNTIME_DIR/node.next" --strip-components=1
  rm -rf "$RUNTIME_DIR/node"
  mv "$RUNTIME_DIR/node.next" "$RUNTIME_DIR/node"
  NODE_BIN="$RUNTIME_DIR/node/bin/node"
  rm -rf "$TMP_NODE"
  trap - EXIT
fi

NODE_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_DIR:$PATH"

# 2. Stage PAtrick application directory
mkdir -p "$(dirname "$INSTALL_DIR")" "$DATA_DIR" "$BIN_DIR"
STAGE_DIR="$(mktemp -d "${INSTALL_DIR}.stage.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

if [ -n "$FROM_LOCAL" ]; then
  if [ ! -d "$FROM_LOCAL" ]; then
    echo "--from-local directory not found: $FROM_LOCAL" >&2
    exit 1
  fi
  echo "Installing PAtrick from local checkout $FROM_LOCAL -> $INSTALL_DIR..."
  tar -C "$FROM_LOCAL" \
    --exclude='.git' \
    --exclude='test-results' \
    --exclude='playwright-report' \
    --exclude='docs/designs' \
    -cf - . | tar -C "$STAGE_DIR" -xf -
else
  SRC_URL="${TARBALL_URL:-https://github.com/${REPO_SLUG}/archive/refs/heads/${GIT_REF}.tar.gz}"
  echo "Downloading PAtrick archive from $SRC_URL..."
  download_file "$SRC_URL" "$STAGE_DIR/src.tar.gz"
  tar -xzf "$STAGE_DIR/src.tar.gz" -C "$STAGE_DIR" --strip-components=1
  rm -f "$STAGE_DIR/src.tar.gz"
fi

# Preserve previous node_modules if updating without --from-local node_modules
if [ -d "$INSTALL_DIR/node_modules" ] && [ ! -d "$STAGE_DIR/node_modules" ]; then
  mv "$INSTALL_DIR/node_modules" "$STAGE_DIR/node_modules"
fi

rm -rf "$INSTALL_DIR"
mv "$STAGE_DIR" "$INSTALL_DIR"
trap - EXIT

# 3. Install dependencies & build web UI (skip legacy Hub by default)
SETUP_ARGS=("--data-dir" "$DATA_DIR")
if [ "$SKIP_NPM" = "1" ]; then
  SETUP_ARGS+=("--skip-npm")
fi
if [ "$WITH_HUB" = "1" ]; then
  SETUP_ARGS+=("--with-hub")
else
  SETUP_ARGS+=("--skip-hub")
fi
if [ -n "$WITH_CLI" ]; then
  SETUP_ARGS+=("--with-cli" "$WITH_CLI")
fi
if [ "$WITH_FEISHU" = "1" ]; then
  SETUP_ARGS+=("--with-feishu")
fi

"$NODE_BIN" "$INSTALL_DIR/scripts/install-deps.mjs" "${SETUP_ARGS[@]}"

# 4. Install ~/.local/bin/patrick shim
cat > "$BIN_DIR/patrick" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PATH="$NODE_DIR:\$PATH"
export PATRICK_DATA_DIR="\${PATRICK_DATA_DIR:-$DATA_DIR}"
exec "$NODE_BIN" "$INSTALL_DIR/scripts/patrick-cli.mjs" "\$@"
EOF
chmod 0755 "$BIN_DIR/patrick"

echo "Installed CLI shim: $BIN_DIR/patrick"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "Tip: add $BIN_DIR to your shell PATH (e.g. export PATH=\"$BIN_DIR:\$PATH\")" ;;
esac

# 5. Start PAtrick & open Web onboarding unless suppressed
if [ "$NO_START" != "1" ]; then
  START_ARGS=("start" "--background" "--data-dir" "$DATA_DIR")
  if [ "$NO_OPEN" = "1" ]; then
    START_ARGS+=("--no-open")
  else
    START_ARGS+=("--open")
  fi
  "$BIN_DIR/patrick" "${START_ARGS[@]}"
else
  echo "Run '$BIN_DIR/patrick start' whenever you are ready."
fi
