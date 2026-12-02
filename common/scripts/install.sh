#!/usr/bin/env bash
# 安装平台依赖：server（仓库根）与 ui。
# 只负责装依赖，不构建、不启动；构建与启停见 common/scripts/server.mjs。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# 依赖指纹：package.json + lock 的内容哈希。server.mjs 用它判断"要不要重装"。
# 与 common/scripts/server.mjs 的 depsFingerprint 保持一致，改了要一起改。
# （server.sh 只是 server.mjs 的薄壳，不再自己查依赖。）
deps_fingerprint() { # $1 目录
  local dir="$1"
  { cat "$dir/package.json" 2>/dev/null; printf '\0'; cat "$dir/package-lock.json" 2>/dev/null; } | sha256sum | cut -d' ' -f1
}

# 显式 --include=dev：NODE_ENV=production 时 npm 会跳过 devDependencies，而 tsc 就在里面。
echo "Installing server deps..."
npm --prefix "$ROOT_DIR" install --include=dev

echo "Installing UI deps..."
npm --prefix "$ROOT_DIR/common/ui" install --include=dev

# 装完记下指纹。用内容而不是时间戳：lock 被无关的重写（比如一次没跑完的 install）不该
# 让 server.mjs 误判依赖过期。
for dir in "$ROOT_DIR" "$ROOT_DIR/common/ui"; do
  deps_fingerprint "$dir" > "$dir/node_modules/.deps-fingerprint"
done

echo "Done. Start with: npm start"
