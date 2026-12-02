#!/usr/bin/env bash
# Quick start: compile and run API server in foreground
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

echo "Building..."
npm run build 2>&1

echo "Starting API server..."
exec node dist/common/server/main.js
