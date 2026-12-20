#!/usr/bin/env bash
set -eu
if [ "$#" -ne 3 ] && { [ "$#" -ne 4 ] || [ "$4" != resume ]; }; then
  printf 'Usage: %s DATABASE PROJECT SESSION_UUID [resume]\n' "$0" >&2
  exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export FORGE_DB="$1" FORGE_PROJECT="$2" FORGE_SEAT="$3" FORGE_ROLE=worker
if [ "${4:-}" = resume ]; then
  exec omp --extension "$here/inbox.ts" --resume "$3"
fi
exec omp --extension "$here/inbox.ts" --session-id "$3"
