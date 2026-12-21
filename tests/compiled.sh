#!/bin/sh
set -eu
dir=$(mktemp -d)
pid=
cleanup() {
  if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  rm -rf "$dir"
}
trap cleanup EXIT
bun build packages/core/entry.ts --compile --outfile "$dir/core"
bun build packages/supervisor/index.ts --compile --outfile "$dir/supervisor"
BAY_PORT=0 BAY_DATA="$dir/state" BAY_READY="$dir/ready" BAY_SAFE_MODE=1 "$dir/core" > "$dir/log" &
pid=$!
for i in $(seq 1 100); do
  if [ -f "$dir/ready" ]; then break; fi
  sleep 0.1
done
test "$(cat "$dir/ready")" = "$pid"
test -s "$dir/state/setup-token"
kill -TERM "$pid"
wait "$pid"
pid=
BAY_ROOT="$dir/empty" "$dir/core" --restore issue
test -s "$dir/empty/recovery/restore-token"
