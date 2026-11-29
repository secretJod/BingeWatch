#!/usr/bin/env bash
# Usage: scripts/ask-codex.sh <task-id> "<prompt>"
set -euo pipefail
cd "$(dirname "$0")/.."
id="$1"; shift
out=".agents/outbox/${id}-codex.md"
codex exec --approve-for-me --skip-git-repo-check -C "$PWD" -o "$out" "$*" \
  >> ".agents/logs/codex-${id}.log" 2>&1
echo "codex done -> $out"
