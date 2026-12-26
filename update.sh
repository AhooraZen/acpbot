#!/usr/bin/env bash
set -euo pipefail

CORE_LATEST_URL="${ACPBOT_CORE_URL:-https://github.com/AhooraZen/acpbot/releases/latest/download}"
CORE_FALLBACK_URL="https://github.com/AhooraZen/acpbot/releases/download/bot-core-latest"
TARGET_DIR=""
CORE_MODE="auto"
RESTART_MODE="ask"
NO_PROMPT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || { echo "✗ --dir requires a path" >&2; exit 1; }
      TARGET_DIR="$2"; shift 2 ;;
    --with-core)
      CORE_MODE="yes"; shift ;;
    --no-core)
      CORE_MODE="no"; shift ;;
    --restart)
      RESTART_MODE="yes"; shift ;;
    --no-restart)
      RESTART_MODE="no"; shift ;;
    --yes|-y)
      NO_PROMPT=1; shift ;;
    -h|--help)
      cat <<'EOF'
acpbot updater (Linux / macOS)

Usage:
  update.sh [--dir <path>] [--with-core|--no-core] [--restart|--no-restart] [--yes]

Options:
  --dir <path>    Path to existing acpbot checkout (auto-detected if omitted)
  --with-core     Always download/update Rust libbot_core.so
  --no-core       Skip updating libbot_core.so
  --restart       Restart via ./acpbot.sh restart without asking
  --no-restart    Do not restart after updating
  --yes, -y       Non-interactive defaults (skip prompts)
  -h, --help      Show this help
EOF
      exit 0 ;;
    *)
      echo "✗ Unknown option: $1 (try --help)" >&2
      exit 1 ;;
  esac
done

# Ensure user toolchains are on PATH
for extra in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.cargo/bin"; do
  case ":$PATH:" in
    *":$extra:"*) ;;
    *) [ -d "$extra" ] && PATH="$extra:$PATH" ;;
  esac
done
export PATH

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; RESET=$'\033[0m'
  OK=$'\033[32m✓\033[0m'; WARN=$'\033[33m⚠\033[0m'; ERR=$'\033[31m✗\033[0m'
else
  BOLD=""; DIM=""; RESET=""
  OK="✓"; WARN="⚠"; ERR="✗"
fi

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

is_acpbot_dir() {
  local d="$1"
  [ -n "$d" ] && [ -f "$d/package.json" ] && [ -f "$d/src/index.ts" ] && [ -d "$d/.git" ]
}

read_pkg_version() {
  local d="$1"
  grep -m1 '"version"' "$d/package.json" 2>/dev/null | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || echo "unknown"
}

# Fast discovery: no full-disk crawl
find_acpbot_dir() {
  local candidate script_dir unit_wd proc_pid proc_cwd

  if [ -n "$TARGET_DIR" ]; then
    if is_acpbot_dir "$TARGET_DIR"; then
      (cd "$TARGET_DIR" && pwd)
      return 0
    fi
    echo "$ERR Not an acpbot git checkout: $TARGET_DIR" >&2
    return 1
  fi

  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if is_acpbot_dir "$script_dir"; then echo "$script_dir"; return 0; fi
  if is_acpbot_dir "$PWD"; then pwd; return 0; fi

  # Running systemd user unit WorkingDirectory
  if command -v systemctl >/dev/null 2>&1; then
    unit_wd="$(systemctl --user show -p WorkingDirectory --value acpbot.service 2>/dev/null || true)"
    if is_acpbot_dir "$unit_wd"; then echo "$unit_wd"; return 0; fi
    proc_pid="$(systemctl --user show -p MainPID --value acpbot.service 2>/dev/null || true)"
    if [[ "$proc_pid" =~ ^[0-9]+$ ]] && [ "$proc_pid" -gt 0 ] && [ -r "/proc/$proc_pid/cwd" ]; then
      proc_cwd="$(readlink -f "/proc/$proc_pid/cwd" 2>/dev/null || true)"
      if is_acpbot_dir "$proc_cwd"; then echo "$proc_cwd"; return 0; fi
    fi
  fi

  # Running bun process cwd
  if command -v pgrep >/dev/null 2>&1; then
    while IFS= read -r proc_pid; do
      [ -r "/proc/$proc_pid/cwd" ] || continue
      proc_cwd="$(readlink -f "/proc/$proc_pid/cwd" 2>/dev/null || true)"
      if is_acpbot_dir "$proc_cwd"; then echo "$proc_cwd"; return 0; fi
    done < <(pgrep -f "bun.*src/index.ts" 2>/dev/null || true)
  fi

  # Common shallow locations
  for candidate in \
    "${ACPBOT_DIR:-}" \
    "$HOME/acpbot" \
    "$HOME/Projects/acpbot" \
    "$HOME/projects/acpbot" \
    "$HOME/src/acpbot" \
    "$HOME/dev/acpbot" \
    "$HOME/Desktop/acpbot" \
    "$HOME/Documents/acpbot" \
    "/opt/acpbot" \
    "/srv/acpbot"; do
    if is_acpbot_dir "$candidate"; then echo "$candidate"; return 0; fi
  done

  return 1
}

printf '\n%s◈ acpbot updater%s\n\n' "$BOLD" "$RESET"

# [1/4] Locate checkout
printf '%s[1/4]%s Locating acpbot...\n' "$BOLD" "$RESET"
if ! APP_DIR="$(find_acpbot_dir)"; then
  if [ "$CAN_PROMPT" -eq 1 ]; then
    prompt_read APP_DIR "  Path to acpbot checkout: " "$HOME/acpbot"
    if ! is_acpbot_dir "$APP_DIR"; then
      echo "  $ERR Not an acpbot git checkout: $APP_DIR" >&2
      exit 1
    fi
  else
    echo "  $ERR Could not locate acpbot checkout. Re-run with --dir <path>." >&2
    exit 1
  fi
fi
cd "$APP_DIR"
OLD_VER="$(read_pkg_version "$APP_DIR")"
OLD_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")"
echo "  $OK Found $APP_DIR ($OLD_VER @ $OLD_SHA)"

# [2/4] Pull TypeScript/repo changes
printf '%s[2/4]%s Pulling latest code...\n' "$BOLD" "$RESET"
if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  echo "  $WARN Local tracked modifications detected; attempting fast-forward pull"
fi
if git pull --ff-only; then
  NEW_VER="$(read_pkg_version "$APP_DIR")"
  NEW_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")"
  if [ "$OLD_SHA" = "$NEW_SHA" ]; then
    echo "  $OK Already up to date ($NEW_VER @ $NEW_SHA)"
  else
    echo "  $OK Updated $OLD_VER ($OLD_SHA) -> $NEW_VER ($NEW_SHA)"
  fi
else
  NEW_VER="$OLD_VER"
  echo "  $ERR git pull --ff-only failed (resolve conflicts or stash changes first)" >&2
  exit 1
fi

chmod +x acpbot.sh update.sh install.sh 2>/dev/null || true
if command -v bun >/dev/null 2>&1; then
  if [ "$OLD_SHA" != "$NEW_SHA" ] || [ ! -d "node_modules" ]; then
    bun install --frozen-lockfile 2>/dev/null || bun install
    echo "  $OK Dependencies synced"
  fi
fi

# [3/4] Update native Rust libbot_core.so
printf '%s[3/4]%s Checking Rust libbot_core...\n' "$BOLD" "$RESET"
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
  elif [ "$CORE_MODE" = "no" ]; then
    DO_CORE=0
  elif [ -f "$APP_DIR/bin/libbot_core.so" ]; then
    DO_CORE=1
  elif [ "$CAN_PROMPT" -eq 1 ]; then
    prompt_read core_ans "  Install optional Rust libbot_core.so ($ARCH_NAME)? [y/N] " "n"
    [[ "$core_ans" =~ ^[Yy]$ ]] && DO_CORE=1
  fi
else
  echo "  $WARN No prebuilt bot_core release for ${OS_NAME}/${ARCH_NAME} (TypeScript fallback active)"
fi

if [ "$DO_CORE" -eq 1 ]; then
  mkdir -p "$APP_DIR/bin"
  TMP_CORE="$(mktemp)"
  TMP_SUMS="$(mktemp)"
  DOWNLOADED_FROM=""
  for base_url in "$CORE_LATEST_URL" "$CORE_FALLBACK_URL"; do
    if curl -fsSL "$base_url/$CORE_ASSET" -o "$TMP_CORE" 2>/dev/null; then
      DOWNLOADED_FROM="$base_url"
      break
    fi
  done

  if [ -n "$DOWNLOADED_FROM" ]; then
    SUM_OK=0
    if ! command -v sha256sum >/dev/null 2>&1; then
      echo "  $ERR sha256sum not found — keeping existing binary"
    elif ! curl -fsSL "$DOWNLOADED_FROM/SHA256SUMS" -o "$TMP_SUMS" 2>/dev/null; then
      echo "  $ERR Could not download SHA256SUMS — keeping existing binary"
    else
      EXPECTED="$(grep -E "  ${CORE_ASSET}\$" "$TMP_SUMS" | awk '{print $1}' | head -n 1 || true)"
      ACTUAL="$(sha256sum "$TMP_CORE" | awk '{print $1}')"
      if [ -z "$EXPECTED" ]; then
        echo "  $ERR Missing SHA-256 entry for $CORE_ASSET — keeping existing binary"
      elif [ "$EXPECTED" != "$ACTUAL" ]; then
        echo "  $ERR SHA-256 mismatch for $CORE_ASSET — keeping existing binary"
      else
        SUM_OK=1
      fi
    fi
    if [ "$SUM_OK" -eq 1 ]; then
      mv "$TMP_CORE" "$APP_DIR/bin/libbot_core.so"
      chmod 755 "$APP_DIR/bin/libbot_core.so"
      echo "  $OK Updated bin/libbot_core.so ($CORE_ASSET)"
    else
      rm -f "$TMP_CORE"
    fi
  else
    rm -f "$TMP_CORE"
    echo "  $WARN Could not download $CORE_ASSET — keeping existing setup"
  fi
  rm -f "$TMP_SUMS"
else
  if [ -n "$CORE_ASSET" ]; then
    echo "  $DIM  Skipped (TypeScript fallback active)$RESET"
  fi
fi

# [4/4] Optional restart
printf '%s[4/4]%s Restart daemon?\n' "$BOLD" "$RESET"
DO_RESTART=0
if [ "$RESTART_MODE" = "yes" ]; then
  DO_RESTART=1
elif [ "$RESTART_MODE" = "no" ]; then
  DO_RESTART=0
elif [ "$CAN_PROMPT" -eq 1 ]; then
  prompt_read restart_ans "  Restart acpbot now via ./acpbot.sh restart? [Y/n] " "y"
  [[ "$restart_ans" =~ ^[Yy]$ ]] && DO_RESTART=1
fi

if [ "$DO_RESTART" -eq 1 ]; then
  "$APP_DIR/acpbot.sh" restart
else
  echo "  $DIM  Skipped — run ./acpbot.sh restart when ready$RESET"
fi

printf '\n%s%s acpbot v%s update complete%s\n\n' "$BOLD" "$OK" "$NEW_VER" "$RESET"
