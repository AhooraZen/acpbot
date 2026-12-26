#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${ACPBOT_REPO_URL:-https://github.com/AhooraZen/acpbot.git}"
INSTALL_DIR="${ACPBOT_DIR:-$HOME/acpbot}"
AUTO_START=0
NO_PROMPT=0
CORE_MODE="ask"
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
    --yes|-y)
      NO_PROMPT=1; shift ;;
    -h|--help)
      cat <<'EOF'
acpbot installer (Linux / macOS)

Usage:
  install.sh [--dir <path>] [--with-core|--no-core] [--start] [--yes]

Options:
  --dir <path>  Target directory when cloning (default: ~/acpbot)
  --with-core   Download optional native Rust libbot_core.so without asking
  --no-core     Skip downloading libbot_core.so
  --start       Start ./acpbot.sh daemon after setup
  --yes, -y     Skip interactive prompts (auto-install Bun if missing)
  -h, --help    Show this help
EOF
      exit 0 ;;
    *)
      echo "✗ Unknown option: $1 (try --help)" >&2
      exit 1 ;;
  esac
done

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

printf '\n%s◈ acpbot installer%s\n' "$BOLD" "$RESET"
printf '%sGoogle Antigravity CLI -> Telegram Bot API 10.4 (MCP auto-attached per session)%s\n\n' "$DIM" "$RESET"

# [1/6] Runtime check (Bun >= 1.5)
printf '%s[1/6]%s Checking runtime...\n' "$BOLD" "$RESET"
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

# [2/6] Repo setup
printf '%s[2/6]%s Preparing repository...\n' "$BOLD" "$RESET"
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

# [3/6] Dependencies
printf '%s[3/6]%s Installing dependencies...\n' "$BOLD" "$RESET"
cd "$TARGET_DIR"
bun install --frozen-lockfile 2>/dev/null || bun install
chmod +x acpbot.sh 2>/dev/null || true
echo "  $OK Dependencies installed"

# [4/6] Optional native Rust libbot_core.so
printf '%s[4/6]%s Optional native Rust core...\n' "$BOLD" "$RESET"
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

# [5/6] Environment config
printf '%s[5/6]%s Configuring .env...\n' "$BOLD" "$RESET"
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

# [6/6] Launch or summary
printf '%s[6/6]%s Finishing up...\n' "$BOLD" "$RESET"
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
