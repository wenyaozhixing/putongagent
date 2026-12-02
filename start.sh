#!/usr/bin/env bash
# Proto Agent 快速启动（项目根）。源码检出处与发行包（payload）两种落点通用。
#
#   ./start.sh                起服务并打开浏览器
#   ./start.sh --no-browser   只起服务，打印 URL（服务器 / 容器 / 端口转发）
#   ./start.sh stop           停止
#   ./start.sh status         看状态
#   ./start.sh restart        重启
#
# 落点判定：有 tsconfig.json 即源码检出 —— 与 common/scripts/payload-guard.mjs 的
# CHECKOUT_MARKERS（`common/server/data-home.ts` 的 isSourceCheckout 同判据）一致。
# 两种落点的差别只有两处：
#   - 启动器位置：源码检出是 common/bin/proto-agent，发行包是 bin/proto-agent。
#   - 要不要先装依赖：只有源码检出需要（发行包的依赖随包发布，见 common/scripts/release.mjs）。
# 真正的启停在 common/scripts/server.mjs（跨平台）。环境变量：API_PORT（默认 8091）、PROTO_AGENT_HOME。
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/tsconfig.json" ]]; then
  LAUNCHER="$ROOT/common/bin/proto-agent"

  # 依赖是否就绪，判断口径与 common/scripts/server.mjs 一致：看 node_modules 里的内容指纹
  # （package.json + lock 的 sha256），不是时间戳。
  deps_ok() { # $1 目录
    local dir="$1" stamp="$1/node_modules/.deps-fingerprint"
    [[ -d "$dir/node_modules" && -f "$stamp" ]] || return 1
    local now
    now="$({ cat "$dir/package.json" 2>/dev/null; printf '\0'; cat "$dir/package-lock.json" 2>/dev/null; } | sha256sum | cut -d' ' -f1)"
    [[ "$now" == "$(cat "$stamp")" ]]
  }

  # stop/status/restart 不需要依赖，直接透传。
  case "${1:-}" in
    stop|status|restart) exec bash "$LAUNCHER" "$@" ;;
  esac

  if ! deps_ok "$ROOT" || ! deps_ok "$ROOT/common/ui"; then
    echo "[start.sh] 依赖缺失或已过期，先安装…"
    bash "$ROOT/common/scripts/install.sh"
  fi
else
  # 发行包：依赖随包发布，不装；启动器在 bin/proto-agent（stop/status/restart 也由它处理）。
  LAUNCHER="$ROOT/bin/proto-agent"
fi

[[ -f "$LAUNCHER" ]] || { echo "[start.sh] 安装不完整：找不到启动器 $LAUNCHER" >&2; exit 1; }
exec bash "$LAUNCHER" "$@"
