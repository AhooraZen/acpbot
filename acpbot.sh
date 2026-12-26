#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$DIR/data/acpbot.pid"
LOG_FILE="$DIR/acpbot.log"
UNIT="acpbot.service"

umask 077
mkdir -p "$DIR/data"

# Ensure user-local toolchains (agy, bun, cargo) are always on PATH even under systemd-run/cron
ensure_path() {
  local extra
  for extra in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.cargo/bin" "/usr/local/bin"; do
    case ":$PATH:" in
      *":$extra:"*) ;;
      *) [ -d "$extra" ] && PATH="$extra:$PATH" ;;
    esac
  done
  export PATH
}
ensure_path

has_systemd_user() {
  command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

is_unit_active() {
  systemctl --user is-active --quiet "$UNIT" 2>/dev/null
}

is_pid_running() {
  [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

is_running() {
  if has_systemd_user && is_unit_active; then
    return 0
  fi
  is_pid_running
}

case "${1:-status}" in
  start)
    if is_running; then
      echo "acpbot already running"
      exit 0
    fi
    BUN_BIN="$(command -v bun)"
    PROXY_ALL="${ALL_PROXY:-socks5://127.0.0.1:2080}"
    PROXY_HTTP="${HTTP_PROXY:-http://127.0.0.1:2080}"
    PROXY_HTTPS="${HTTPS_PROXY:-http://127.0.0.1:2080}"
    PROXY_NONE="${NO_PROXY:-localhost,127.0.0.1,::1}"
    if has_systemd_user; then
      systemctl --user stop "$UNIT" 2>/dev/null || true
      systemctl --user reset-failed "$UNIT" 2>/dev/null || true
      systemd-run --user \
        --unit=acpbot \
        --service-type=simple \
        --working-directory="$DIR" \
        --setenv="PATH=$PATH" \
        --setenv="ALL_PROXY=$PROXY_ALL" \
        --setenv="all_proxy=$PROXY_ALL" \
        --setenv="HTTP_PROXY=$PROXY_HTTP" \
        --setenv="http_proxy=$PROXY_HTTP" \
        --setenv="HTTPS_PROXY=$PROXY_HTTPS" \
        --setenv="https_proxy=$PROXY_HTTPS" \
        --setenv="NO_PROXY=$PROXY_NONE" \
        --setenv="no_proxy=$PROXY_NONE" \
        -p "StandardOutput=append:$LOG_FILE" \
        -p "StandardError=append:$LOG_FILE" \
        -p "Restart=on-failure" \
        -p "RestartSec=3" \
        "$BUN_BIN" run src/index.ts >/dev/null
      echo "acpbot started (systemd user unit $UNIT)"
    else
      cd "$DIR"
      export ALL_PROXY="$PROXY_ALL" all_proxy="$PROXY_ALL" \
        HTTP_PROXY="$PROXY_HTTP" http_proxy="$PROXY_HTTP" \
        HTTPS_PROXY="$PROXY_HTTPS" https_proxy="$PROXY_HTTPS" \
        NO_PROXY="$PROXY_NONE" no_proxy="$PROXY_NONE"
      setsid "$BUN_BIN" run src/index.ts >> "$LOG_FILE" 2>&1 < /dev/null &
      echo $! > "$PID_FILE"
      echo "acpbot started (PID $!)"
    fi
    ;;
  stop)
    if has_systemd_user && systemctl --user status "$UNIT" >/dev/null 2>&1; then
      systemctl --user stop "$UNIT" || true
      systemctl --user reset-failed "$UNIT" 2>/dev/null || true
      rm -f "$PID_FILE"
      echo "acpbot stopped ($UNIT)"
      exit 0
    fi
    if ! is_pid_running; then
      rm -f "$PID_FILE"
      echo "acpbot not running"
      exit 0
    fi
    PID="$(cat "$PID_FILE")"
    kill -TERM "$PID"
    for _ in {1..20}; do
      if ! kill -0 "$PID" 2>/dev/null; then
        rm -f "$PID_FILE"
        echo "acpbot stopped"
        exit 0
      fi
      sleep 0.25
    done
    kill -KILL "$PID" 2>/dev/null || true
    rm -f "$PID_FILE"
    echo "acpbot killed"
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    if has_systemd_user && is_unit_active; then
      MAIN_PID="$(systemctl --user show -p MainPID --value "$UNIT" 2>/dev/null || echo "?")"
      echo "acpbot running (systemd $UNIT, PID $MAIN_PID)"
    elif is_pid_running; then
      echo "acpbot running (PID $(cat "$PID_FILE"))"
    else
      echo "acpbot stopped"
      exit 1
    fi
    ;;
  logs)
    tail -n "${2:-100}" -f "$LOG_FILE"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs [lines]}"
    exit 1
    ;;
esac
