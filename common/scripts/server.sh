#!/usr/bin/env bash
# POSIX 薄壳：common/scripts/server.sh {start|stop|restart|status}
#
# **api 的生命周期只归 common/scripts/server.mjs**（同一份 pidfile、同一套看门狗）。
# 这里曾经自己也起一份 api、把 pid 写进 .run/，于是 `bash common/scripts/server.sh status`
# 会把正在跑的平台报成 `api stopped`（2026-11-01 实测：server.mjs 报 pid 571879 在跑，
# 本脚本报 stopped，两处 exit 0 —— 两份 pidfile 各认各的）。现在一律转给 server.mjs，
# 本脚本只额外管 vite dev server（8092，改前端时才用）。
# 端口：API_PORT 交给 server.mjs，UI_PORT 归这里的 vite。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SERVER="${ROOT_DIR}/common/scripts/server.mjs"
RUN_DIR="${ROOT_DIR}/.run"
UI_PORT="${UI_PORT:-8092}"
UI_URL="http://127.0.0.1:${UI_PORT}/"
UI_LOG="${RUN_DIR}/ui.log"
UI_PID_FILE="${RUN_DIR}/ui.pid"

mkdir -p "$RUN_DIR"

is_running() { [[ -s "$1" ]] && kill -0 "$(cat "$1")" 2>/dev/null; }

start_ui() {
  if is_running "$UI_PID_FILE"; then echo "[ui] already running (pid $(cat "$UI_PID_FILE"))"; return; fi
  # vite 以进程 cwd 为根目录，须进入 ui/；exec 保留 PID 以便按 pidfile 停止。
  ( cd "$ROOT_DIR/common/ui" && exec node "$ROOT_DIR/common/ui/node_modules/.bin/vite" --host 127.0.0.1 --port "$UI_PORT" ) >"$UI_LOG" 2>&1 < /dev/null &
  echo $! >"$UI_PID_FILE"
  echo "[ui] started (pid $!)"
}

stop_ui() {
  if ! is_running "$UI_PID_FILE"; then echo "[ui] not running"; rm -f "$UI_PID_FILE"; return; fi
  local pid; pid="$(cat "$UI_PID_FILE")"
  kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  rm -f "$UI_PID_FILE"
  echo "[ui] stopped (pid $pid)"
}

wait_ui() {
  local i
  for i in $(seq 1 60); do
    is_running "$UI_PID_FILE" || { echo "[ui] exited early — see $UI_LOG" >&2; return 1; }
    curl -fsS "$UI_URL" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "[ui] timed out at ${UI_URL} — see $UI_LOG" >&2
  return 1
}

case "${1:-start}" in
  start)
    node "$SERVER" start
    start_ui
    wait_ui
    echo "UI dev server: ${UI_URL}"
    echo "Stop it with: common/scripts/server.sh stop"
    ;;
  stop)
    stop_ui
    node "$SERVER" stop
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    node "$SERVER" status
    if is_running "$UI_PID_FILE"; then
      health=up
      curl -fsS "$UI_URL" >/dev/null 2>&1 || health=down
      printf "ui    %-5s (pid %s)\n" "$health" "$(cat "$UI_PID_FILE")"
    else
      printf "ui    stopped\n"
    fi
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}" >&2
    exit 1
    ;;
esac
