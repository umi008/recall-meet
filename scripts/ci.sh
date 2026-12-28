#!/bin/sh
set -eu

PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}"
export PNPM_HOME
export PATH="$HOME/.local/bin:$PNPM_HOME/bin:$PATH"

command -v uv >/dev/null || curl -LsSf https://astral.sh/uv/install.sh | sh

if [ -f pnpm-lock.yaml ]; then
  command -v pnpm >/dev/null || curl -fsSL https://get.pnpm.io/install.sh | SHELL=/bin/bash sh -
  pnpm install --frozen-lockfile
  pnpm lint
  pnpm format:check
  pnpm typecheck
  pnpm test
  pnpm audit --audit-level high
fi

uvx --python 3.15 pre-commit run secrets --all-files --hook-stage manual
