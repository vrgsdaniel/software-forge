#!/usr/bin/env bash
set -eu
if [ "$#" -ne 2 ] && { [ "$#" -ne 3 ] || [ "$3" != resume ]; }; then
  printf 'Usage: %s CREDENTIAL_FILE SESSION_UUID [resume]\n' "$0" >&2
  exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
unset FORGE_DB FORGE_PROJECT
export FORGE_WORKER_CREDENTIALS="$1" FORGE_SEAT="$2" FORGE_ROLE=worker
if [ "${3:-}" = resume ]; then
  exec omp --extension "$here/inbox.ts" --resume "$2"
fi
exec omp --extension "$here/inbox.ts" --session-id "$2"
