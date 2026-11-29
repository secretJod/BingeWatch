#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if ! command -v cloudflared >/dev/null 2>&1; then
  echo 'Install cloudflared and make sure it is on your PATH.' >&2
  exit 1
fi

# Give each background job a process group so cleanup reaches npm's children.
set -m
server_pid=
tunnel_pid=

cleanup() {
  if [[ -n "$tunnel_pid" ]]; then
    kill -TERM -- "-$tunnel_pid" 2>/dev/null || true
  fi
  if [[ -n "$server_pid" ]]; then
    kill -TERM -- "-$server_pid" 2>/dev/null || true
  fi
  wait
  # Belt and braces: nothing from the session stays on this Mac.
  rm -rf -- .runtime
  echo 'Stopped. All movie data on this Mac was deleted.' >&2
}

show_link() {
  local line url shown=
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '%s\n' "$line" >&2
    if [[ -z "$shown" ]] && url=$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' <<< "$line"); then
      printf '\n============================================================\n'
      printf 'Send this link: %s\n' "${url%%$'\n'*}"
      printf '============================================================\n\n'
      shown=1
    fi
  done
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM

PORT=8080 npm start </dev/null &
server_pid=$!

(cloudflared tunnel --url http://localhost:8080 </dev/null 2>&1 | show_link) &
tunnel_pid=$!

wait "$tunnel_pid"
