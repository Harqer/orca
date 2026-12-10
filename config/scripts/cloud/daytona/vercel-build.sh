#!/usr/bin/env bash
set -euo pipefail
npm install --prefix .cache/agentic-pnpm --no-save --no-package-lock --no-audit --no-fund pnpm@12.18.0
export PATH="$PWD/.cache/agentic-pnpm/node_modules/.bin:$PATH"
test "$(pnpm --version)" = 12.18.0
node --test config/scripts/cloud/daytona/website-control.test.mjs
VITE_AGENTIC_CLOUD=1 pnpm run build:web
