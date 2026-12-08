#!/bin/sh
set -eu

# PAtrick one-click host installer (macOS / Linux / WSL, zero Docker/Lima required)
# Installs portable Node.js if needed, stages PAtrick runtime, wires ~/.local/bin/patrick,
# starts the service, and opens the Web onboarding wizard in your browser.

INSTALL_DIR="${PATRICK_APP_DIR:-${HOME:+$HOME/.patrick/app}}"
DATA_DIR="${PATRICK_DATA_DIR:-${HOME:+$HOME/.patrick/local}}"
BIN_DIR="${PATRICK_BIN_DIR:-${HOME:+$HOME/.local/bin}}"
RUNTIME_DIR="${PATRICK_RUNTIME_DIR:-${HOME:+$HOME/.patrick/runtime}}"
NODE_VERSION="${PATRICK_NODE_VERSION:-26.13.0}"
REPO_SLUG="${PATRICK_REPO_SLUG:-PatrickFeng1024/PAtrick}"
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
MIRROR="auto"
FROM_SOURCE="0"
NO_MODIFY_PATH="0"
REPAIR="0"

log() { printf '%s\n' "$*" >&2; }
die() { log "Error: $*"; exit 1; }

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
  --mirror <mode>        Download mirror: auto (default), cn, or official
  --from-source          Download the source archive rather than a Release asset
  --no-modify-path       Do not change shell startup files
  --repair               Reinstall workspace dependencies and rebuild the web workbench
  --dry-run               Print resolved configuration and plan without modifying disk
  --help, -h              Show this help text
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir|--data-dir|--bin-dir|--node-version|--from-local|--tarball-url|--ref|--with-cli|--mirror)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"
      case "$2" in --*) die "$1 requires a value" ;; esac ;;
  esac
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
    --mirror) MIRROR="$2"; shift 2 ;;
    --mirror=*) MIRROR="${1#*=}"; shift ;;
    --from-source) FROM_SOURCE="1"; shift ;;
    --no-modify-path) NO_MODIFY_PATH="1"; shift ;;
    --repair) REPAIR="1"; shift ;;
    --dry-run) DRY_RUN="1"; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$MIRROR" in auto|cn|official) ;; *) die "Invalid --mirror: $MIRROR" ;; esac
[ "$REPAIR:$SKIP_NPM" != "1:1" ] || die "--repair cannot be combined with --skip-npm"
case "$NODE_VERSION" in ''|*[!0-9.]*) die "Invalid --node-version: $NODE_VERSION" ;; esac

detect_platform() (
  case "$(uname -s)" in
    Darwin) os_part=darwin ;;
    Linux) os_part=linux ;;
    *) die "Unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch_part=arm64 ;;
    x86_64|amd64) arch_part=x64 ;;
    *) die "Unsupported CPU architecture: $(uname -m)" ;;
  esac
  printf '%s-%s\n' "$os_part" "$arch_part"
)

PLATFORM=$(detect_platform)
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
  mirror:      $MIRROR
  from_source: $FROM_SOURCE
  modify_path_disabled: $NO_MODIFY_PATH
  repair:      $REPAIR
EOF
  exit 0
fi

# Resolve existing directories physically, even when the leaf does not exist.
# Do this before mkdir or any destructive operation, including through symlinks.
physical_dir() (
  [ -n "$1" ] || die "Empty directory path (set HOME or supply explicit directories)"
  case "$1" in *'
'*) die "Newlines are not supported in directory paths" ;; esac
  case "$1" in /*) path=$1 ;; *) path="$(pwd -P)/$1" ;; esac
  while [ "$path" != "${path%/}" ] && [ "$path" != / ]; do path=${path%/}; done
  if [ -d "$path" ]; then
    cd -P "$path" && pwd -P
  elif [ -e "$path" ] || [ -L "$path" ]; then
    die "Not a usable directory: $path"
  else
    parent=$(physical_dir "${path%/*}/") || exit 1
    leaf=${path##*/}
    case "$leaf" in
      .) printf '%s\n' "$parent" ;;
      ..) parent=${parent%/*}; printf '%s\n' "${parent:-/}" ;;
      *)
        candidate="${parent%/}/$leaf"
        if [ -d "$candidate" ]; then
          cd -P "$candidate" && pwd -P
        elif [ -e "$candidate" ] || [ -L "$candidate" ]; then
          die "Not a usable directory: $candidate"
        else
          printf '%s\n' "$candidate"
        fi ;;
    esac
  fi
)

within_dir() {
  case "$1/" in "${2%/}/"*) return 0 ;; *) return 1 ;; esac
}

overlap() { within_dir "$1" "$2" || within_dir "$2" "$1"; }

INSTALL_DIR=$(physical_dir "$INSTALL_DIR")
DATA_DIR=$(physical_dir "$DATA_DIR")
BIN_DIR=$(physical_dir "$BIN_DIR")
RUNTIME_DIR=$(physical_dir "$RUNTIME_DIR")
HOME_DIR=''
if [ -n "${HOME:-}" ] && [ -d "$HOME" ]; then HOME_DIR=$(physical_dir "$HOME"); fi
[ "$INSTALL_DIR" != / ] || die 'Unsafe install directory: /'
if [ -n "$HOME_DIR" ] && within_dir "$HOME_DIR" "$INSTALL_DIR"; then
  die 'Unsafe install directory: contains HOME'
fi
if [ -n "$FROM_LOCAL" ]; then
  [ -d "$FROM_LOCAL" ] || die "--from-local directory not found: $FROM_LOCAL"
  FROM_LOCAL=$(physical_dir "$FROM_LOCAL")
fi
for protected in "$DATA_DIR" "$BIN_DIR" "$RUNTIME_DIR" "$FROM_LOCAL"; do
  if [ -n "$protected" ] && { overlap "$INSTALL_DIR" "$protected" || overlap "$INSTALL_DIR.bak" "$protected"; }; then
    die "Unsafe install directory: overlaps $protected"
  fi
done

check_node_semver() (
  ver=$("$1" -p 'process.versions.node' 2>/dev/null) || exit 1
  major=${ver%%.*}
  minor=${ver#*.}
  minor=${minor%%.*}
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; }
)

# Result 44 means an explicit HTTP 404, never a transport or integrity error.
# Each later extraction uses a file allocated by mktemp, not a download pipe.
download_file() (
  url=$1 dest=$2 attempt=0
  log "下载 / Downloading $url"
  while [ "$attempt" -le 3 ]; do
    if command -v curl >/dev/null 2>&1; then
      if code=$(curl -q -fL --progress-bar --connect-timeout 10 --max-time 180 -w '%{http_code}' -o "$dest" -- "$url"); then
        [ -s "$dest" ] && exit 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget --tries=1 --timeout=15 --server-response -O "$dest" -- "$url" 2> "$TMP_DIR/wget.log" && [ -s "$dest" ]; then
        cat "$TMP_DIR/wget.log" >&2
        exit 0
      fi
      cat "$TMP_DIR/wget.log" >&2
      code=$(awk '$1 ~ /^HTTP\// { code = $2 } END { print code }' "$TMP_DIR/wget.log")
    else
      die 'Neither curl nor wget found on PATH'
    fi
    case "$code" in
      404) exit 44 ;;
      408|429) ;;
      4??) exit 1 ;;
    esac
    attempt=$((attempt + 1))
    if [ "$attempt" -le 3 ]; then sleep "$attempt"; fi
  done
  exit 1
)

verify_sha256() (
  expected=$(awk -v name="$3" '
    { file = $2; sub(/^\*/, "", file); sub(/^\.\//, "", file) }
    file == name { hash = $1; count++ }
    END { if (count != 1 || length(hash) != 64 || hash ~ /[^0-9a-fA-F]/) exit 1; print tolower(hash) }
  ' "$2") || die "Missing or invalid SHA-256 entry for $3"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$1") || exit 1
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 < "$1") || exit 1
  else
    die 'Neither sha256sum nor shasum found on PATH'
  fi
  [ "${actual%% *}" = "$expected" ] || die "SHA-256 mismatch for $3"
)

download_node() {
  case "$MIRROR" in
    cn) download_file "$NODE_CN/$1" "$2" ;;
    official) download_file "$NODE_OFFICIAL/$1" "$2" ;;
    auto) download_file "$NODE_OFFICIAL/$1" "$2" || {
      log 'Node 官方下载失败，尝试 npmmirror。'
      download_file "$NODE_CN/$1" "$2"
    } ;;
  esac
}

# Quote literal paths for generated startup files, not just the current shell.
sh_quote() (
  quoted=$(printf '%s\n' "$1" | sed "s/'/'\\\\''/g")
  printf "'%s'" "$quoted"
)

fish_quote() (
  quoted=$(printf '%s\n' "$1" | sed -e 's/\\/\\\\/g' -e "s/'/\\\\'/g")
  printf "'%s'" "$quoted"
)

configure_path() (
  [ "$NO_MODIFY_PATH" = "0" ] && [ -z "${CI:-}" ] && [ -n "$HOME_DIR" ] && [ "$HOME_DIR" != / ] || exit 0
  shell_name=${SHELL:-}
  shell_name=${shell_name##*/}
  case "$shell_name" in
    zsh) rc="$HOME_DIR/.zshrc" ;;
    bash) rc="$HOME_DIR/.bashrc" ;;
    fish) rc="${XDG_CONFIG_HOME:-$HOME_DIR/.config}/fish/config.fish" ;;
    *) rc="$HOME_DIR/.profile" ;;
  esac
  if [ -e "$rc" ] || [ -L "$rc" ]; then
    [ -f "$rc" ] && [ -r "$rc" ] && [ -w "$rc" ] || die "Cannot update shell configuration: $rc"
    markers=$(awk '
      /# >>> PAtrick PATH >>>/ { if ($0 != "# >>> PAtrick PATH >>>" || state != 0) bad = 1; state = 1 }
      /# <<< PAtrick PATH <<</ { if ($0 != "# <<< PAtrick PATH <<<" || state != 1) bad = 1; state = 2 }
      END { print (bad || state == 1) ? "broken" : state }
    ' "$rc") || exit 1
    case "$markers" in
      2) exit 0 ;;
      broken) log "Warning: incomplete PAtrick PATH markers in $rc; leaving file unchanged."; exit 0 ;;
    esac
  else
    mkdir -p "$(dirname "$rc")" || exit 1
  fi
  if [ "$shell_name" = fish ]; then
    bin_quote=$(fish_quote "$BIN_DIR") || exit 1
    block=$(printf 'if not contains -- %s $PATH\n    fish_add_path -- %s\nend' "$bin_quote" "$bin_quote") || exit 1
  else
    bin_quote=$(sh_quote "$BIN_DIR") || exit 1
    block=$(printf 'case ":$PATH:" in\n  *:%s:*) ;;\n  *) export PATH=%s:"$PATH" ;;\nesac' "$bin_quote" "$bin_quote") || exit 1
  fi
  # Append in place to preserve symlinks and the permissions of existing files.
  printf '\n%s\n%s\n%s\n' '# >>> PAtrick PATH >>>' "$block" '# <<< PAtrick PATH <<<' >> "$rc"
)

# Source tarballs can use a branch or a tag. codeload provides a second origin
# when github.com is slow, and can be replaced by a trusted mirror of that API.
download_source_at() (
  base=$1 suffix=$2
  if download_file "$base/heads/$REF_URL$suffix" "$ARCHIVE"; then
    exit 0
  else
    [ "$?" -eq 44 ] || exit 1
  fi
  download_file "$base/tags/$REF_URL$suffix" "$ARCHIVE"
)

download_source() {
  if [ -n "$TARBALL_URL" ]; then
    download_file "$TARBALL_URL" "$ARCHIVE"
    return
  fi
  source_official="https://github.com/$REPO_SLUG/archive/refs"
  source_mirror="${PATRICK_SOURCE_MIRROR:-https://codeload.github.com}/$REPO_SLUG/tar.gz/refs"
  case "$MIRROR" in
    official) download_source_at "$source_official" .tar.gz ;;
    cn) download_source_at "$source_mirror" '' ;;
    auto) download_source_at "$source_official" .tar.gz || {
      log '源码下载失败，尝试备用下载入口。'
      download_source_at "$source_mirror" ''
    } ;;
  esac
}

download_release() (
  release_api="https://api.github.com/repos/$REPO_SLUG/releases"
  if [ "$GIT_REF" = main ]; then
    release_api="$release_api/latest"
  else
    release_api="$release_api/tags/$REF_URL"
  fi
  download_file "$release_api" "$METADATA" || exit "$?"
  release_info=$("$NODE_BIN" --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [file, platform] = process.argv.slice(1);
    const { tag_name: tag, assets } = JSON.parse(readFileSync(file, "utf8"));
    if (typeof tag !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+/-]*$/.test(tag) || !Array.isArray(assets)) {
      throw new Error("Invalid GitHub Release metadata");
    }
    const version = tag.replace(/^v(?=\d)/, "");
    const names = [
      `patrick-standalone-${version}-${platform}.tar.gz`,
      `patrick-standalone-${version}.tar.gz`,
      `patrick-standalone-${tag}.tar.gz`,
    ].filter((name) => !name.includes("/"));
    if (!names.length) throw new Error("Release tag cannot identify a standalone asset");
    console.log(encodeURIComponent(tag));
    console.log(names.find((name) => assets.some((asset) => asset.name === name)) ?? names[1] ?? names[0]);
  ' "$METADATA" "$PLATFORM") || exit 1
  release_tag=$(printf '%s\n' "$release_info" | sed -n '1p')
  release_asset=$(printf '%s\n' "$release_info" | sed -n '2p')
  release_base="https://github.com/$REPO_SLUG/releases/download/$release_tag"
  download_file "$release_base/$release_asset" "$ARCHIVE" || exit "$?"
  # If the payload exists, a missing checksum is itself an integrity failure.
  download_file "$release_base/SHA256SUMS.txt" "$METADATA" || die 'Release SHA256SUMS.txt unavailable'
  verify_sha256 "$ARCHIVE" "$METADATA" "$release_asset"
)

healthy_status() {
  "$NODE_BIN" -e 'const status = JSON.parse(process.argv[1]); process.exit(status.running === true && status.healthy === true ? 0 : 1)' "$1"
}

run_old_cli() {
  if [ -x "$SHIM" ]; then
    "$SHIM" "$@"
  else
    "$NODE_BIN" "$INSTALL_DIR/scripts/patrick-cli.mjs" "$@"
  fi
}

cleanup() {
  result=$?
  trap - 0
  trap '' HUP INT TERM
  set +e
  if [ "$COMMITTED" = 0 ]; then
    if [ "$START_ATTEMPTED" = 1 ]; then
      if ! "$SHIM" stop --data-dir "$DATA_DIR"; then
        log "Rollback could not stop the new instance; preserving $BACKUP_DIR and $SHIM_TEMP for recovery."
        exit 1
      fi
    fi
    if [ "$SWITCHED" = 1 ] || { [ "$BACKUP_PENDING" = 1 ] && [ -d "$BACKUP_DIR" ]; }; then
      log '安装未完成，正在恢复旧版本。'
      if [ "$SWITCHED" = 1 ] && ! rm -rf "$INSTALL_DIR"; then
        log "Rollback could not clear $INSTALL_DIR; backup: $BACKUP_DIR"
        exit 1
      fi
      if [ "$BACKUP_PENDING" = 1 ] && [ -d "$BACKUP_DIR" ] && ! mv "$BACKUP_DIR" "$INSTALL_DIR"; then
        log "Rollback could not restore $BACKUP_DIR"
        exit 1
      fi
    fi
    if [ "$SHIM_SWITCHED" = 1 ]; then
      if [ -e "$SHIM_TEMP/previous" ] || [ -L "$SHIM_TEMP/previous" ]; then
        if ! mv -f "$SHIM_TEMP/previous" "$SHIM"; then
          log "Rollback could not restore the previous shim from $SHIM_TEMP/previous"
          exit 1
        fi
      else
        rm -f "$SHIM"
      fi
    fi
    if [ "$RESTART_OLD" = 1 ]; then
      run_old_cli start --background --no-open --data-dir "$DATA_DIR" || log 'Warning: could not restart the restored instance.'
    fi
  fi
  for temp in "$STAGE_CONTAINER" "$SHIM_TEMP" "$NODE_STAGE" "$TMP_DIR"; do
    if [ -n "$temp" ]; then rm -rf "$temp"; fi
  done
  rmdir "$LOCK_DIR"
  exit "$result"
}

exec 1>&2
BACKUP_DIR="$INSTALL_DIR.bak"
LOCK_DIR="$INSTALL_DIR.install-lock"
mkdir -p "$(dirname "$INSTALL_DIR")"
mkdir "$LOCK_DIR" || die "Cannot acquire installer lock: $LOCK_DIR"
STAGE_CONTAINER='' SHIM_TEMP='' NODE_STAGE='' TMP_DIR=''
COMMITTED=0 BACKUP_PENDING=0 SWITCHED=0 SHIM_SWITCHED=0 START_ATTEMPTED=0 RESTART_OLD=0
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
TMP_DIR=$(mktemp -d)
ARCHIVE=$(mktemp "$TMP_DIR/archive.XXXXXX")
METADATA=$(mktemp "$TMP_DIR/meta.XXXXXX")

log '[1/4] 检查 Node.js 运行环境'
NODE_TARGET="$RUNTIME_DIR/node-v${NODE_VERSION}-${PLATFORM}"
if check_node_semver node; then
  NODE_BIN=$(command -v node)
  NODE_BIN="$(physical_dir "$(dirname "$NODE_BIN")")/$(basename "$NODE_BIN")"
elif check_node_semver "$RUNTIME_DIR/node/bin/node"; then
  NODE_BIN="$RUNTIME_DIR/node/bin/node"
elif check_node_semver "$NODE_TARGET/bin/node"; then
  NODE_BIN="$NODE_TARGET/bin/node"
else
  [ ! -e "$NODE_TARGET" ] && [ ! -L "$NODE_TARGET" ] || die "Unusable Node installation: $NODE_TARGET"
  NODE_ARCHIVE="node-v${NODE_VERSION}-${PLATFORM}.tar.gz"
  NODE_OFFICIAL="${PATRICK_NODE_MIRROR:-https://nodejs.org/dist}/v${NODE_VERSION}"
  NODE_CN="https://npmmirror.com/mirrors/node/v${NODE_VERSION}"
  log "Installing portable Node.js v${NODE_VERSION} (${PLATFORM}) into $NODE_TARGET..."
  download_node "$NODE_ARCHIVE" "$ARCHIVE"
  download_node SHASUMS256.txt "$METADATA"
  verify_sha256 "$ARCHIVE" "$METADATA" "$NODE_ARCHIVE"
  mkdir -p "$RUNTIME_DIR"
  NODE_STAGE=$(mktemp -d "$RUNTIME_DIR/.node.XXXXXX")
  tar -xzf "$ARCHIVE" -C "$NODE_STAGE" --strip-components=1
  node_identity=$("$NODE_STAGE/bin/node" -p '[process.versions.node, process.platform, process.arch].join("-")')
  [ "$node_identity" = "$NODE_VERSION-$PLATFORM" ] && check_node_semver "$NODE_STAGE/bin/node" \
    || die "Unexpected Node binary: $node_identity"
  mv "$NODE_STAGE" "$NODE_TARGET"
  NODE_STAGE=''
  NODE_BIN="$NODE_TARGET/bin/node"
fi
NODE_DIR=$(dirname "$NODE_BIN")
export PATH="$NODE_DIR:$PATH"

SHIM="$BIN_DIR/patrick"
[ ! -d "$SHIM" ] || die "CLI shim path is a directory: $SHIM"
if [ -e "$BACKUP_DIR" ] || [ -L "$BACKUP_DIR" ]; then
  # A previous --no-start upgrade can be retired once the installed version is healthy.
  # Never overwrite an unverified backup (including a symlink or non-directory).
  if [ -d "$BACKUP_DIR" ] && [ ! -L "$BACKUP_DIR" ] && [ -d "$INSTALL_DIR" ] \
    && [ -f "$DATA_DIR/runtime.json" ] && prior_status=$(run_old_cli status --json --data-dir "$DATA_DIR") \
    && healthy_status "$prior_status"; then
    rm -rf "$BACKUP_DIR"
  else
    die "Backup already exists: $BACKUP_DIR (retain it until the current installation is healthy)"
  fi
fi

log '[2/4] 准备 PAtrick 安装文件'
STAGE_CONTAINER=$(mktemp -d "${INSTALL_DIR}.stage.XXXXXX")
STAGE_DIR="$STAGE_CONTAINER/app"
mkdir "$STAGE_DIR"
if [ -n "$FROM_LOCAL" ]; then
  log "Installing PAtrick from checkout $FROM_LOCAL -> $INSTALL_DIR..."
  tar -C "$FROM_LOCAL" --exclude='.git' --exclude='node_modules' --exclude='test-results' \
    --exclude='playwright-report' --exclude='./docs/designs' -cf "$ARCHIVE" .
  tar -xf "$ARCHIVE" -C "$STAGE_DIR"
else
  REF_URL=$("$NODE_BIN" -p 'encodeURIComponent(process.argv[1])' -- "$GIT_REF")
  if [ -z "$TARBALL_URL" ] && [ "$FROM_SOURCE" = 0 ]; then
    if download_release; then
      RELEASE_ASSET=1
    else
      [ "$?" -eq 44 ] || die 'Could not download or verify the standalone Release'
      log 'Release 未提供独立安装包 (HTTP 404)，改用源码归档。'
      download_source
      RELEASE_ASSET=0
    fi
  else
    download_source
    RELEASE_ASSET=0
  fi
  tar -xzf "$ARCHIVE" -C "$STAGE_DIR"
  # GitHub source archives are wrapped; portable archives can be flat.
  if [ ! -f "$STAGE_DIR/scripts/patrick-cli.mjs" ]; then
    ARCHIVE_ROOT=''
    set -- "$STAGE_DIR"/* "$STAGE_DIR"/.[!.]* "$STAGE_DIR"/..?*
    for entry do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
      [ -z "${ARCHIVE_ROOT:-}" ] || die 'Archive has no unambiguous application root'
      ARCHIVE_ROOT=$entry
    done
    [ -n "${ARCHIVE_ROOT:-}" ] && [ -d "$ARCHIVE_ROOT" ] && [ ! -L "$ARCHIVE_ROOT" ] \
      || die 'Archive does not contain an application directory'
    STAGE_DIR=$ARCHIVE_ROOT
  fi
  if [ "$RELEASE_ASSET" = 1 ]; then
    [ -f "$STAGE_DIR/server.mjs" ] || die 'Release is missing server.mjs'
  fi
fi

log '[3/4] 安装依赖并校验新版本'
[ -f "$STAGE_DIR/scripts/patrick-cli.mjs" ] && [ -f "$STAGE_DIR/scripts/install-deps.mjs" ] \
  || die 'Missing PAtrick CLI or setup entry point'
set -- --data-dir "$DATA_DIR"
if [ -f "$STAGE_DIR/server.mjs" ]; then
  [ -f "$STAGE_DIR/web/dist/index.html" ] || die 'Standalone workbench is missing index.html'
  # A verified standalone install already ships its built runtime and workbench.
  set -- "$@" --skip-npm --skip-web-build
else
  if [ "$NO_START" = 0 ]; then
    [ -f "$STAGE_DIR/apps/service/src/server.ts" ] && [ -f "$STAGE_DIR/scripts/ts-loader.mjs" ] \
      || die 'Missing source service entry point or loader'
  fi
  if [ "$SKIP_NPM" = 1 ]; then set -- "$@" --skip-npm; fi
  if [ "$REPAIR" = 1 ]; then set -- "$@" --repair; fi
fi
if [ "$WITH_HUB" = 1 ]; then set -- "$@" --with-hub; else set -- "$@" --skip-hub; fi
if [ -n "$WITH_CLI" ]; then set -- "$@" --with-cli "$WITH_CLI"; fi
if [ "$WITH_FEISHU" = 1 ]; then set -- "$@" --with-feishu; fi
(cd "$STAGE_DIR" && "$NODE_BIN" scripts/install-deps.mjs "$@")
(cd "$STAGE_DIR" && "$NODE_BIN" scripts/patrick-cli.mjs --version)

log '[4/4] 切换版本并检查服务'
mkdir -p "$BIN_DIR"
SHIM_TEMP=$(mktemp -d "$BIN_DIR/.patrick.XXXXXX")
node_quote=$(sh_quote "$NODE_BIN")
path_quote=$(sh_quote "$NODE_DIR")
data_quote=$(sh_quote "$DATA_DIR")
cli_quote=$(sh_quote "$INSTALL_DIR/scripts/patrick-cli.mjs")
cat > "$SHIM_TEMP/patrick" <<EOF
#!/bin/sh
set -eu
export PATH=$path_quote:\$PATH
export PATRICK_DATA_DIR=\${PATRICK_DATA_DIR:-$data_quote}
exec $node_quote $cli_quote "\$@"
EOF
chmod 0755 "$SHIM_TEMP/patrick"
if [ -e "$SHIM" ] || [ -L "$SHIM" ]; then cp -P "$SHIM" "$SHIM_TEMP/previous"; fi

if [ -x "$SHIM" ] || [ -f "$INSTALL_DIR/scripts/patrick-cli.mjs" ]; then
  if [ -f "$DATA_DIR/runtime.json" ]; then
    if old_status=$(run_old_cli status --json --data-dir "$DATA_DIR") &&
      "$NODE_BIN" -e 'process.exit(JSON.parse(process.argv[1]).pidAlive === false ? 0 : 1)' "$old_status"; then
      RESTART_OLD=0
    else
      RESTART_OLD=1
    fi
  fi
  run_old_cli stop --data-dir "$DATA_DIR"
elif [ -f "$DATA_DIR/runtime.json" ]; then
  die 'Found existing runtime metadata but no CLI to stop it safely'
fi
if [ -d "$INSTALL_DIR" ]; then
  BACKUP_PENDING=1
  mv "$INSTALL_DIR" "$BACKUP_DIR"
fi
SWITCHED=1
mv "$STAGE_DIR" "$INSTALL_DIR"
SHIM_SWITCHED=1
mv -f "$SHIM_TEMP/patrick" "$SHIM"
if [ "$NO_START" = 0 ]; then
  START_ATTEMPTED=1
  "$SHIM" start --background --no-open --no-auto-install --data-dir "$DATA_DIR"
  status=$("$SHIM" status --json --data-dir "$DATA_DIR")
  healthy_status "$status" || die 'The new PAtrick instance is not healthy'
fi
COMMITTED=1
if [ -d "$BACKUP_DIR" ]; then
  if [ "$NO_START" = 0 ]; then
    rm -rf "$BACKUP_DIR"
  else
    log "尚未启动，保留备份 $BACKUP_DIR；确认新版本健康后再删除。"
  fi
fi
log "Installed CLI shim: $SHIM"
configure_path || log "Warning: PATH was not updated; you can run $SHIM directly."
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) log "Tip: add $BIN_DIR to your shell PATH or run $SHIM directly." ;;
esac
if [ "$NO_START" = 1 ]; then
  log "Run '$SHIM start' whenever you are ready."
elif [ "$NO_OPEN" = 0 ]; then
  "$SHIM" open --data-dir "$DATA_DIR" || log 'Warning: could not open the PAtrick workbench.'
fi
