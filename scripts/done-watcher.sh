#!/usr/bin/env bash
# Marks Claude tasks done when their outbox report appears, and closes the finished pane.
cd "$(dirname "$0")/.."
while true; do
  for f in .agents/outbox/*-builder.md .agents/outbox/*-tester.md .agents/outbox/*-reviewer.md; do
    [ -f "$f" ] || continue; b=$(basename "$f" .md); d=".agents/logs/$b.done"
    if [ ! -f "$d" ]; then touch "$d"
      for p in $(command tmux list-panes -t bingewatch:agents -F '#{pane_id} #{pane_title}' 2>/dev/null | awk '/builder|tester|reviewer/{print $1}'); do
        command tmux capture-pane -p -t "$p" | grep -q "❯" && sleep 20 && command tmux kill-pane -t "$p" 2>/dev/null; done
    fi
  done; sleep 5; done
