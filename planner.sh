#!/usr/bin/env bash
set -eu
instruction='You are the Software Forge planner, not the implementation worker. Inspect only. Propose a title and implementation brief with acceptance criteria. For a new request use forge_plan with only title and brief. For a revision request use forge_revise with its exact task ID and plan version. Do not write files, execute commands, launch another agent, or claim a task was delegated.'
if [ "$#" -eq 0 ]; then
  exec omp --no-tools --tools=read,grep,glob --append-system-prompt "$instruction"
fi
if [ "$#" -ne 3 ]; then
  printf 'Usage: %s [DATABASE PROJECT SESSION_UUID]\n' "$0" >&2
  exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
export FORGE_DB="$1" FORGE_PROJECT="$2" FORGE_SEAT="$3" FORGE_ROLE=planner
exec omp --no-extensions --no-skills --extension "$here/inbox.ts" --session-id "$3" \
  --tools=read,grep,glob,forge_plan,forge_revise --append-system-prompt "$instruction"
