#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
exec tail -n 1 -F .agents/logs/metrics.jsonl
