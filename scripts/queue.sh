#!/usr/bin/env bash
# Usage: scripts/queue.sh <wait-for-done-file> <agent> <task-id> "<prompt>"  — runs next task after previous finishes
cd "$(dirname "$0")/.."; until [ -f ".agents/logs/$1" ]; do sleep 3; done; shift; exec scripts/agent-pane.sh "$@"
