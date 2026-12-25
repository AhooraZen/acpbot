#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${ACPBOT_REPO_URL:-https://github.com/AhooraZen/acpbot.git}"
INSTALL_DIR="${ACPBOT_DIR:-acpbot}"

echo "◈ acpbot installer"
echo "  MCP bridge (telegram_send_file, telegram_send_media_group, telegram_send_rich_message, antigravity_get_usage)"
echo "  is started and registered automatically with every ACP session — no manual MCP config needed."
echo

if ! command -v bun >/dev/null 2>&1; then
  echo "ℹ︎ Bun not found."
  if [ -t 0 ]; then
    read -r -p "Install Bun now from https://bun.sh/install? [y/N] " ans
    if [[ "$ans" =~ ^[Yy]$ ]]; then
      curl -fsSL https://bun.sh/install | bash
      export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
      export PATH="$BUN_INSTALL/bin:$PATH"
    else
      echo "✗ Install Bun 1.5.0+ and re-run."
      exit 1
    fi
  else
    echo "✗ Install Bun 1.5.0+ first: https://bun.sh"
    exit 1
  fi
fi

echo "✓ Bun $(bun --version)"

if ! command -v agy >/dev/null 2>&1; then
  echo "⚠︎ Antigravity CLI (agy) not found on PATH. Install and sign in before running acpbot (or set AGY_BIN in .env)."
else
  echo "✓ agy found at $(command -v agy)"
fi

if [ -f "package.json" ] && [ -f "src/index.ts" ]; then
  TARGET_DIR="$(pwd)"
elif [ -d "$INSTALL_DIR/.git" ]; then
  TARGET_DIR="$(cd "$INSTALL_DIR" && pwd)"
else
  command -v git >/dev/null 2>&1 || { echo "✗ git is required to clone $REPO_URL"; exit 1; }
  git clone "$REPO_URL" "$INSTALL_DIR"
  TARGET_DIR="$(cd "$INSTALL_DIR" && pwd)"
fi

cd "$TARGET_DIR"
echo "▸ Installing dependencies in $TARGET_DIR..."
bun install

if [ ! -f ".env" ]; then
  cp .env.example .env
  chmod 600 .env
  echo "✓ Created .env from .env.example"
else
  echo "✓ Existing .env preserved"
fi

if [ -t 0 ]; then
  if grep -q '^TELEGRAM_BOT_TOKEN=\s*$\|^TELEGRAM_BOT_TOKEN=your_' .env 2>/dev/null; then
    read -r -p "TELEGRAM_BOT_TOKEN (from @BotFather, leave blank to edit later): " bot_token
    if [ -n "$bot_token" ]; then
      python3 -c '
import pathlib, re, sys
p = pathlib.Path(".env")
t = p.read_text()
val = sys.argv[1]
t = re.sub(r"^TELEGRAM_BOT_TOKEN=.*$", f"TELEGRAM_BOT_TOKEN={val}", t, flags=re.M)
p.write_text(t)
' "$bot_token"
    fi
  fi
  if grep -q '^ALLOWED_USER_IDS=\s*$\|^ALLOWED_USER_IDS=123456' .env 2>/dev/null; then
    read -r -p "ALLOWED_USER_IDS (comma-separated numeric IDs, leave blank to edit later): " user_ids
    if [ -n "$user_ids" ]; then
      python3 -c '
import pathlib, re, sys
p = pathlib.Path(".env")
t = p.read_text()
val = sys.argv[1]
t = re.sub(r"^ALLOWED_USER_IDS=.*$", f"ALLOWED_USER_IDS={val}", t, flags=re.M)
p.write_text(t)
' "$user_ids"
    fi
  fi
fi

chmod +x acpbot.sh 2>/dev/null || true

echo
echo "✓ Done! Next steps:"
echo "  1. Check .env (at minimum TELEGRAM_BOT_TOKEN and ALLOWED_USER_IDS)"
echo "  2. Start daemon: cd \"$TARGET_DIR\" && ./acpbot.sh start"
echo "  3. Check status: ./acpbot.sh status"
