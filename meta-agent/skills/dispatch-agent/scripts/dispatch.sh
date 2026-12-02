#!/usr/bin/env bash
# dispatch-agent —— bash 入口（Unix/Git Bash 习惯）。真正的实现在 dispatch.mjs（零依赖、跨平台）。
#
# 为什么这么薄：旧版把逻辑全写在 bash 里，用到 python3——Git Bash 没有，Windows 直接不可用。
# 现在逻辑只在 .mjs；这里只负责**找到 node** 再 exec 过去。
#
# node 解析顺序：$NODE > PATH 上的 node > 平台捆绑的 $ROOT/node/node(.exe)（Windows 兜底）。
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE:-node}"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  for candidate in "${ROOT:-}/node/node.exe" "${ROOT:-}/node/node"; do
    [ -n "${ROOT:-}" ] && [ -x "$candidate" ] && NODE_BIN="$candidate" && break
  done
fi
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "✗ 找不到 node（设 \$NODE 或把 node 放进 PATH）" >&2
  exit 1
fi
exec "$NODE_BIN" "$DIR/dispatch.mjs" "$@"
