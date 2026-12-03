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
      url="${url%%$'\n'*}"
      # A brand-new link takes a few seconds to exist on the internet. Opening it earlier makes
      # the Mac cache "not found" for minutes, so wait until it really answers before printing it.
      printf '\nPreparing the link (usually 10-40 s)...\n'
      local host="${url#https://}" ip= i
      for i in $(seq 1 90); do
        ip=$(dig +short @1.1.1.1 "$host" 2>/dev/null | grep -Eo '^[0-9.]+$' | head -1 || true)
        if [[ -n "$ip" ]] && curl -s -o /dev/null -m 5 --resolve "$host:443:$ip" "$url/"; then break; fi
        sleep 1
      done
      # Forget any early "not found" the Mac may already have cached (no password needed).
      dscacheutil -flushcache 2>/dev/null || true
      printf '\n============================================================\n'
      printf 'Send this link: %s\n' "$url"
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
