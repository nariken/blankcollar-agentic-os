#!/bin/bash
# Launcher for the local LLM bridge — used by `make llm-bridge` and by the
# launchd agent so both read config from the same place (.env at repo root).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# Homebrew's node + the vendor CLIs live here; launchd starts with a bare PATH.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

# Read only the keys we need, literally. Sourcing .env would both execute it
# and expand `$`-bearing values (real secrets in there contain them).
# Later lines win, matching docker-compose's own precedence.
if [ -f .env ]; then
  while IFS= read -r line; do
    key=${line%%=*}
    value=${line#*=}
    value=${value%$'\r'}
    export "$key=$value"
  done < <(grep -E '^LLM_BRIDGE_[A-Z_]+=' .env || true)
fi

if [ -z "${LLM_BRIDGE_TOKEN:-}" ]; then
  echo "LLM_BRIDGE_TOKEN is unset (looked in $REPO_ROOT/.env)." >&2
  echo "Generate one with: openssl rand -hex 32" >&2
  exit 1
fi

exec node apps/llm-bridge/server.mjs
