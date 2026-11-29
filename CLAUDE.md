# BingeWatch — Claude Lead / Orchestrator Guide

This file is the single source of truth for every agent (Claude + Codex/GPT) working here.
Codex reads `AGENTS.md`, which points back to this file.

## Privacy rule (hard rule)
- All project knowledge, notes, memory, task boards and logs live **inside this folder only**:
  `./.agents/` (memory, tasks, outbox, logs). Never write project info to global locations
  (`~/.claude/projects/*/memory`, `~/.codex/memories`, Notion, Drive, gists, artifacts, etc.).
- Do not send repo code/data to external services unless the user explicitly asks.
- This folder is its own git repo (separate from the parent WorkSpace repo). No remote is configured.

## Team layout
| Agent | Runtime | Role |
|---|---|---|
| lead (this session) | Claude Code | Plans, splits work, reviews, merges |
| architect | Claude subagent `.claude/agents/architect.md` | Design/plan, no edits |
| builder | Claude subagent `.claude/agents/builder.md` | Implements features |
| tester | Claude subagent `.claude/agents/tester.md` | Writes/runs tests |
| reviewer | Claude subagent `.claude/agents/reviewer.md` | Code review, read-only |
| codex | OpenAI Codex CLI (`codex`, GPT) | Second implementer / reviewer via `scripts/ask-codex.sh` |

NOTE: `/usr/sbin/gpt` is the macOS disk partition tool — **never run `gpt`**. The GPT agent is `codex`.

## Git workflow
- Never commit to `main` directly. Each task gets its own branch from the latest `main`, named
  `feature/…`, `fix/…`, `ui/…`, `perf/…`, `docs/…` or `chore/…` (see CONTRIBUTING.md).
- Push the branch and open a pull request into `main`. Merge only after CI passes and the user approves.
- Parallel agents each work on their own branch or worktree; the lead merges.

## Coordination protocol
- Task files: `.agents/tasks/<id>-<slug>.md` (owner, status: todo|doing|done, acceptance criteria).
- Results: `.agents/outbox/<id>-<agent>.md`.
- Shared memory/decisions: `.agents/memory/*.md` (append-only decision log in `decisions.md`).
- Logs: `.agents/logs/`.
- Parallel writers use separate files or git worktrees to avoid conflicts; lead merges.

## Running the team
- `scripts/team.sh` → tmux session `bingewatch` with panes: Claude lead | Codex | task board | logs.
  Attach: `tmux attach -t bingewatch`.
- `scripts/ask-codex.sh <task-id> "<prompt>"` → non-interactive Codex run, output to outbox.

## Project
(empty — to be defined by the user's next prompt)
