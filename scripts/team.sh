#!/usr/bin/env bash
# Opens tmux session 'bingewatch': Claude lead | Codex | task board | logs
set -euo pipefail
cd "$(dirname "$0")/.."; R="$PWD"; S=bingewatch
[ -z "${NOATTACH:-}" ] && command tmux has-session -t "=$S" 2>/dev/null && exec command tmux attach -t "=$S"
lead=$(command tmux new-session -d -P -F '#{pane_id}' -s $S -n team -c "$R" "claude")
codex=$(command tmux split-window -h -P -F '#{pane_id}' -t "$lead" -c "$R" "codex")
command tmux split-window -v -t "$lead" -c "$R" "while true; do clear; ls -lt .agents/tasks .agents/outbox; sleep 3; done"
command tmux split-window -v -t "$codex" -c "$R" "tail -F .agents/logs/*"
command tmux select-pane -t "$lead"
[ -n "${TMUX:-}${NOATTACH:-}" ] || exec command tmux attach -t "=$S"
