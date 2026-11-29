#!/usr/bin/env bash
# Usage: scripts/agent-pane.sh <claude:AGENT|codex> <task-id> "<prompt>"
# Runs an agent in its own visible pane in tmux window 'agents' of session bingewatch.
set -euo pipefail
cd "$(dirname "$0")/.."; R="$PWD"; S=bingewatch
who="$1"; id="$2"; shift 2; prompt="$*"
log=".agents/logs/${id}-${who/:/-}.log"
pf=".agents/logs/.prompt-${id}"; printf '%s' "$prompt" > "$pf"
if [[ "$who" == codex ]]; then
  cmd="codex exec --approve-for-me --skip-git-repo-check -C '$R' -o .agents/outbox/${id}-codex.md \"\$(cat $pf)\" 2>&1 | tee $log; echo; echo '== codex $id DONE =='; touch .agents/logs/${id}-codex.done; exec zsh"
else
  a="${who#claude:}"
  cmd="claude --agent $a --permission-mode auto -- \"\$(cat $pf)\"; touch .agents/logs/${id}-${a}.done; exec zsh"
fi
if command tmux list-windows -t "$S:" -F '#W' | grep -qx agents; then
  pid=$(command tmux split-window -P -F '#{pane_id}' -t "$S:agents" -c "$R" "$cmd")
  command tmux select-layout -t "$S:agents" tiled
else
  pid=$(command tmux new-window -P -F "#{pane_id}" -t "$S:" -n agents -c "$R" "$cmd")
fi
command tmux select-pane -t "$pid" -T "$who $id"
command tmux set -t "$S" pane-border-status top >/dev/null
echo "launched $who in pane $pid"
