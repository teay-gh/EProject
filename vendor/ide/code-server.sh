#!/usr/bin/env bash
set -euo pipefail
BASE="$(cd "$(dirname "$0")/code-server" && pwd)"
if [[ ! -f "$BASE/out/node/entry.js" ]]; then
  echo "[EProject] vendor/ide/code-server missing" >&2
  exit 1
fi
# Prefer the Node 24 bundled in official code-server release tarballs.
if [[ -x "$BASE/lib/node" ]]; then
  exec "$BASE/lib/node" "$BASE/out/node/entry.js" "$@"
fi
exec node "$BASE/out/node/entry.js" "$@"
