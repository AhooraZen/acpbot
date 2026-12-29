#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${ACPBOT_REPO_URL:-https://github.com/AhooraZen/acpbot.git}"
INSTALL_DIR="${ACPBOT_DIR:-$HOME/acpbot}"
AUTO_START=0
NO_PROMPT=0
CORE_MODE="ask"
AGY_AUTH_MODE="ask"
CORE_RELEASE_URL="${ACPBOT_CORE_URL:-https://github.com/AhooraZen/acpbot/releases/download/bot-core-latest}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || { echo "✗ --dir requires a path" >&2; exit 1; }
      INSTALL_DIR="$2"; shift 2 ;;
    --start)
      AUTO_START=1; shift ;;
    --with-core)
      CORE_MODE="yes"; shift ;;
    --no-core)
      CORE_MODE="no"; shift ;;
    --with-agy-auth)
      AGY_AUTH_MODE="yes"; shift ;;
    --no-agy-auth)
      AGY_AUTH_MODE="no"; shift ;;
    --yes|-y)
      NO_PROMPT=1; shift ;;
    -h|--help)
      cat <<'EOF'
acpbot installer (Linux / macOS)

Usage:
  install.sh [--dir <path>] [--with-core|--no-core] [--with-agy-auth|--no-agy-auth] [--start] [--yes]

Options:
  --dir <path>     Target directory when cloning (default: ~/acpbot)
  --with-core      Download optional native Rust libbot_core.so without asking
  --no-core        Skip downloading libbot_core.so
  --with-agy-auth  Check & install optional multi-account support (@fikrilal/agy-auth)
  --no-agy-auth    Skip optional @fikrilal/agy-auth setup
  --start          Start ./acpbot.sh daemon after setup
  --yes, -y        Skip interactive prompts (auto-install Bun if missing)
  -h, --help       Show this help
EOF
      exit 0 ;;
    *)
      echo "✗ Unknown option: $1 (try --help)" >&2
      exit 1 ;;
  esac
done

# Ensure common user toolchains are on PATH
for extra in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.cargo/bin"; do
  case ":$PATH:" in
    *":$extra:"*) ;;
    *) [ -d "$extra" ] && PATH="$extra:$PATH" ;;
  esac
done
export PATH

# Formatting (respect NO_COLOR and non-TTY)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; RESET=$'\033[0m'
  OK=$'\033[32m✓\033[0m'; WARN=$'\033[33m⚠\033[0m'; ERR=$'\033[31m✗\033[0m'
else
  BOLD=""; DIM=""; RESET=""
  OK="✓"; WARN="⚠"; ERR="✗"
fi

# Read from /dev/tty so `curl ... | bash` stays interactive
CAN_PROMPT=0
if [ "$NO_PROMPT" -eq 0 ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then
  CAN_PROMPT=1
fi

prompt_read() {
  local __var="$1" __label="$2" __default="${3:-}" __val=""
  printf '%s' "$__label" > /dev/tty
  IFS= read -r __val < /dev/tty || true
  if [ -z "$__val" ]; then __val="$__default"; fi
  printf -v "$__var" '%s' "$__val"
}

set_env_key() {
  local key="$1" val="$2" file=".env" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v v="$val" '
    BEGIN { found = 0 }
    index($0, k "=") == 1 { print k "=" v; found = 1; next }
    { print }
    END { if (!found) print k "=" v }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
  chmod 600 "$file"
}

version_ge_1_5() {
  local ver="$1" maj min
  maj="${ver%%.*}"
  min="${ver#*.}"; min="${min%%.*}"
  [[ "$maj" =~ ^[0-9]+$ && "$min" =~ ^[0-9]+$ ]] || return 1
  [ "$maj" -gt 1 ] || { [ "$maj" -eq 1 ] && [ "$min" -ge 5 ]; }
}

node_ge_18() {
  local ver maj
  ver="$(node -v 2>/dev/null | sed 's/^v//')"
  maj="${ver%%.*}"
  [[ "$maj" =~ ^[0-9]+$ ]] && [ "$maj" -ge 18 ]
}

agy_auth_vendor_binary() {
  local os_tag arch_tag bun_root vendor_dir
  case "$(uname -s 2>/dev/null || echo unknown)" in
    Linux) os_tag="linux" ;;
    Darwin) os_tag="darwin" ;;
    *) return 1 ;;
  esac
  case "$(uname -m 2>/dev/null || echo unknown)" in
    x86_64|amd64) arch_tag="x64" ;;
    aarch64|arm64) arch_tag="arm64" ;;
    *) return 1 ;;
  esac
  bun_root="${BUN_INSTALL:-$HOME/.bun}"
  vendor_dir="$bun_root/install/global/node_modules/@fikrilal/agy-auth/npm/vendor"
  if [ -f "$vendor_dir/agy-auth-${os_tag}-${arch_tag}" ]; then
    printf '%s\n' "$vendor_dir/agy-auth-${os_tag}-${arch_tag}"
    return 0
  fi
  return 1
}

find_agy_auth_bin() {
  local candidate
  if command -v agy-auth >/dev/null 2>&1; then
    command -v agy-auth
    return 0
  fi
  for candidate in "$HOME/.local/bin/agy-auth" "${BUN_INSTALL:-$HOME/.bun}/bin/agy-auth" "/usr/local/bin/agy-auth"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

setup_agy_auth() {
  local want=0 ans="" has_agy=0 has_node=0 has_bin=0 bin_works=0 bin_path="" bin_ver=""
  local vendor_bin="" missing=()

  if [ "$AGY_AUTH_MODE" = "yes" ]; then
    want=1
  elif [ "$AGY_AUTH_MODE" = "no" ]; then
    want=0
  elif [ "$CAN_PROMPT" -eq 1 ]; then
    prompt_read ans "  Enable multi-account support (/account via @fikrilal/agy-auth)? [y/N] " "n"
    [[ "$ans" =~ ^[Yy]$ ]] && want=1
  fi

  if [ "$want" -ne 1 ]; then
    echo "  $DIM  Skipped (you can install later: bun add -g @fikrilal/agy-auth)$RESET"
    return 0
  fi

  # Check prerequisites
  if command -v agy >/dev/null 2>&1; then
    has_agy=1
    echo "  $OK agy CLI found ($(command -v agy))"
  else
    echo "  $WARN agy CLI missing — required for agy-auth login/add/switch"
  fi

  if command -v node >/dev/null 2>&1 && node_ge_18; then
    has_node=1
    echo "  $OK Node.js $(node -v 2>/dev/null) (shim runtime ready)"
  else
    echo "  $WARN Node.js 18+ not found — will link prebuilt native Go binary directly (no Node needed)"
  fi

  if bin_path="$(find_agy_auth_bin)"; then
    has_bin=1
    if bin_ver="$(AGY_AUTH_NO_UPDATE_CHECK=1 "$bin_path" version 2>/dev/null | head -n 1)" && [ -n "$bin_ver" ]; then
      bin_works=1
      echo "  $OK $bin_ver ($bin_path)"
    else
      echo "  $WARN Found $bin_path but it failed to run (likely missing Node.js for JS shim)"
      missing+=("direct native binary link for agy-auth")
    fi
  else
    echo "  $WARN @fikrilal/agy-auth is not installed"
    missing+=("@fikrilal/agy-auth (via bun add -g @fikrilal/agy-auth)")
  fi

  if [ "$bin_works" -eq 1 ]; then
    echo "  $OK Multi-account support (/account) is ready"
    return 0
  fi

  local do_fix=0
  if [ "$AGY_AUTH_MODE" = "yes" ] || [ "$NO_PROMPT" -eq 1 ]; then
    do_fix=1
  elif [ "$CAN_PROMPT" -eq 1 ]; then
    printf '  Missing/broken: %s\n' "${missing[*]}"
    prompt_read ans "  Install & configure @fikrilal/agy-auth now? [Y/n] " "y"
    [[ "$ans" =~ ^[Yy]$ ]] && do_fix=1
  fi

  if [ "$do_fix" -ne 1 ]; then
    echo "  $DIM  Skipped — run: bun add -g @fikrilal/agy-auth$RESET"
    return 0
  fi

  if [ "$has_bin" -eq 0 ]; then
    echo "  Installing @fikrilal/agy-auth via bun..."
    if ! bun add -g @fikrilal/agy-auth; then
      echo "  $ERR Failed to install @fikrilal/agy-auth (check network/proxy and retry)"
      return 0
    fi
    bin_path="$(find_agy_auth_bin || true)"
  fi

  # Verify execution; if JS shim fails without Node 18+, link native Go binary directly into ~/.local/bin/agy-auth
  if [ -n "$bin_path" ] && bin_ver="$(AGY_AUTH_NO_UPDATE_CHECK=1 "$bin_path" version 2>/dev/null | head -n 1)" && [ -n "$bin_ver" ]; then
    echo "  $OK Ready: $bin_ver ($bin_path)"
  elif vendor_bin="$(agy_auth_vendor_binary)"; then
    mkdir -p "$HOME/.local/bin"
    chmod 755 "$vendor_bin" 2>/dev/null || true
    ln -sf "$vendor_bin" "$HOME/.local/bin/agy-auth"
    if bin_ver="$(AGY_AUTH_NO_UPDATE_CHECK=1 "$HOME/.local/bin/agy-auth" version 2>/dev/null | head -n 1)" && [ -n "$bin_ver" ]; then
      echo "  $OK Linked native Go binary: $bin_ver ($HOME/.local/bin/agy-auth)"
    else
      echo "  $WARN Linked $vendor_bin but 'agy-auth version' failed"
    fi
  else
    echo "  $WARN Installed @fikrilal/agy-auth, but could not execute it. Install Node.js 18+ or check PATH."
  fi

  if [ "$has_agy" -eq 0 ]; then
    echo "  $WARN Remember to install & sign in to 'agy' CLI before using /account"
  else
    echo "  $DIM  Tip: run 'agy-auth add' or use /account -> + Add Current in Telegram$RESET"
  fi
}

printf '\n%s◈ acpbot installer%s\n' "$BOLD" "$RESET"
printf '%sGoogle Antigravity CLI -> Telegram Bot API 10.4 (MCP auto-attached per session)%s\n\n' "$DIM" "$RESET"

# [1/7] Runtime check (Bun >= 1.5)
printf '%s[1/7]%s Checking runtime...\n' "$BOLD" "$RESET"
if ! command -v bun >/dev/null 2>&1; then
  if [ "$NO_PROMPT" -eq 1 ]; then
    ans="y"
  elif [ "$CAN_PROMPT" -eq 1 ]; then
    prompt_read ans "  Bun not found. Install from https://bun.sh/install? [Y/n] " "y"
  else
    echo "  $ERR Bun 1.5.0+ required (https://bun.sh)" >&2
    exit 1
  fi
  if [[ "$ans" =~ ^[Yy]$ ]]; then
    curl -fsSL https://bun.sh/install | bash
    export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
    export PATH="$BUN_INSTALL/bin:$PATH"
  else
    echo "  $ERR Cancelled. Install Bun 1.5.0+ and re-run." >&2
    exit 1
  fi
fi

BUN_VER="$(bun --version 2>/dev/null || echo 0.0.0)"
if ! version_ge_1_5 "$BUN_VER"; then
  echo "  $ERR Bun $BUN_VER is too old; need 1.5.0+ (run: bun upgrade)" >&2
  exit 1
fi
echo "  $OK Bun $BUN_VER"

if command -v agy >/dev/null 2>&1; then
  AGY_LOC="$(command -v agy)"
  AGY_VER="$(agy --version 2>/dev/null | head -n 1 || echo "")"
  echo "  $OK agy ${AGY_VER:-found} ($AGY_LOC)"
else
  echo "  $WARN agy CLI not on PATH — install & sign in before starting (or set AGY_BIN in .env)"
fi

# [2/7] Repo setup
printf '%s[2/7]%s Preparing repository...\n' "$BOLD" "$RESET"
if [ -f "package.json" ] && [ -f "src/index.ts" ]; then
  TARGET_DIR="$(pwd)"
  echo "  $OK Using existing checkout: $TARGET_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
  TARGET_DIR="$(cd "$INSTALL_DIR" && pwd)"
  echo "  $OK Updating $TARGET_DIR..."
  git -C "$TARGET_DIR" pull --ff-only || echo "  $WARN Could not fast-forward; keeping local state"
else
  command -v git >/dev/null 2>&1 || { echo "  $ERR git is required to clone $REPO_URL" >&2; exit 1; }
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  TARGET_DIR="$(cd "$INSTALL_DIR" && pwd)"
  echo "  $OK Cloned to $TARGET_DIR"
fi

# [3/7] Dependencies
printf '%s[3/7]%s Installing dependencies...\n' "$BOLD" "$RESET"
cd "$TARGET_DIR"
bun install --frozen-lockfile 2>/dev/null || bun install
chmod +x acpbot.sh 2>/dev/null || true
echo "  $OK Dependencies installed"

# [4/7] Optional native Rust libbot_core.so
printf '%s[4/7]%s Optional native Rust core...\n' "$BOLD" "$RESET"
OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
ARCH_NAME="$(uname -m 2>/dev/null || echo unknown)"
CORE_ASSET=""
case "${OS_NAME}:${ARCH_NAME}" in
  Linux:x86_64|Linux:amd64) CORE_ASSET="libbot_core-linux-x86_64.so" ;;
  Linux:aarch64|Linux:arm64) CORE_ASSET="libbot_core-linux-aarch64.so" ;;
esac

DO_CORE=0
if [ -n "$CORE_ASSET" ]; then
  if [ "$CORE_MODE" = "yes" ]; then
    DO_CORE=1
  elif [ "$CORE_MODE" = "ask" ] && [ "$CAN_PROMPT" -eq 1 ]; then
    prompt_read core_ans "  Download optional Rust libbot_core.so ($ARCH_NAME) from GitHub release? [y/N] " "n"
    [[ "$core_ans" =~ ^[Yy]$ ]] && DO_CORE=1
  fi
else
  echo "  $WARN No prebuilt bot_core release for ${OS_NAME}/${ARCH_NAME} (TypeScript fallback works fine)"
fi

if [ "$DO_CORE" -eq 1 ]; then
  mkdir -p "$TARGET_DIR/bin"
  TMP_CORE="$(mktemp)"
  TMP_SUMS="$(mktemp)"
  if curl -fsSL "$CORE_RELEASE_URL/$CORE_ASSET" -o "$TMP_CORE"; then
    SUM_OK=0
    if ! command -v sha256sum >/dev/null 2>&1; then
      echo "  $ERR sha256sum not found — refusing unverified $CORE_ASSET"
    elif ! curl -fsSL "$CORE_RELEASE_URL/SHA256SUMS" -o "$TMP_SUMS" 2>/dev/null; then
      echo "  $ERR Could not download SHA256SUMS — refusing unverified $CORE_ASSET"
    else
      EXPECTED="$(grep -E "  ${CORE_ASSET}\$" "$TMP_SUMS" | awk '{print $1}' | head -n 1 || true)"
      ACTUAL="$(sha256sum "$TMP_CORE" | awk '{print $1}')"
      if [ -z "$EXPECTED" ]; then
        echo "  $ERR Missing SHA-256 entry for $CORE_ASSET — skipping"
      elif [ "$EXPECTED" != "$ACTUAL" ]; then
        echo "  $ERR SHA-256 mismatch for $CORE_ASSET — skipping"
      else
        SUM_OK=1
      fi
    fi
    if [ "$SUM_OK" -eq 1 ]; then
      mv "$TMP_CORE" "$TARGET_DIR/bin/libbot_core.so"
      chmod 755 "$TARGET_DIR/bin/libbot_core.so"
      echo "  $OK Installed bin/libbot_core.so ($CORE_ASSET)"
    else
      rm -f "$TMP_CORE"
    fi
  else
    rm -f "$TMP_CORE"
    echo "  $WARN Could not download $CORE_ASSET (falling back to TypeScript formatter)"
  fi
  rm -f "$TMP_SUMS"
else
  if [ -n "$CORE_ASSET" ]; then
    echo "  $DIM  Skipped (TypeScript fallback enabled)$RESET"
  fi
fi

# [5/7] Optional multi-account support (@fikrilal/agy-auth)
printf '%s[5/7]%s Optional multi-account support (@fikrilal/agy-auth)...\n' "$BOLD" "$RESET"
setup_agy_auth

# [6/7] Environment config
printf '%s[6/7]%s Configuring .env...\n' "$BOLD" "$RESET"
if [ ! -f ".env" ]; then
  cp .env.example .env
  chmod 600 .env
  echo "  $OK Created .env (mode 0600)"
else
  chmod 600 .env 2>/dev/null || true
  echo "  $OK Existing .env preserved"
fi

CUR_TOKEN="$(grep -E '^TELEGRAM_BOT_TOKEN=' .env | head -n 1 | cut -d= -f2- || true)"
CUR_USERS="$(grep -E '^ALLOWED_USER_IDS=' .env | head -n 1 | cut -d= -f2- || true)"

if [ "$CAN_PROMPT" -eq 1 ]; then
  if [ -z "$CUR_TOKEN" ] || [[ "$CUR_TOKEN" == your_* ]]; then
    while true; do
      prompt_read val "  TELEGRAM_BOT_TOKEN (@BotFather, blank to skip): " ""
      [ -z "$val" ] && break
      if [[ "$val" =~ ^[0-9]+:[A-Za-z0-9_-]{20,}$ ]]; then
        set_env_key "TELEGRAM_BOT_TOKEN" "$val"
        echo "  $OK Saved TELEGRAM_BOT_TOKEN"
        break
      fi
      echo "  $WARN Invalid format (expected 123456:ABC...)"
    done
  fi
  if [ -z "$CUR_USERS" ] || [[ "$CUR_USERS" == 123456* ]]; then
    while true; do
      prompt_read val "  ALLOWED_USER_IDS (numeric, comma-separated, blank to skip): " ""
      [ -z "$val" ] && break
      val="${val// /}"
      if [[ "$val" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
        set_env_key "ALLOWED_USER_IDS" "$val"
        echo "  $OK Saved ALLOWED_USER_IDS"
        break
      fi
      echo "  $WARN Invalid format (expected e.g. 123456789 or 123,456)"
    done
  fi
fi

# [7/7] Launch or summary
printf '%s[7/7]%s Finishing up...\n' "$BOLD" "$RESET"
echo "  $OK Internal MCP bridge auto-starts on every ACP session (no extra config)"

if [ "$AUTO_START" -eq 1 ]; then
  ./acpbot.sh start
  ./acpbot.sh status || true
elif [ "$CAN_PROMPT" -eq 1 ]; then
  prompt_read start_now "  Start daemon now? [y/N] " "n"
  if [[ "$start_now" =~ ^[Yy]$ ]]; then
    ./acpbot.sh start
    ./acpbot.sh status || true
  fi
fi

printf '\n%s%s Ready.%s\n' "$OK" "$BOLD" "$RESET"
printf '  dir:     %s\n' "$TARGET_DIR"
printf '  config:  %s/.env\n' "$TARGET_DIR"
printf '  start:   cd "%s" && ./acpbot.sh start\n' "$TARGET_DIR"
printf '  logs:    cd "%s" && ./acpbot.sh logs 100\n\n' "$TARGET_DIR"
