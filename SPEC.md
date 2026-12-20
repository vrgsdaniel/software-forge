# Live floor specification

This describes the implemented pilot, not the roadmap in the README.

## Boundaries

- Local JSON enrolls one Orca project and one or more units. A unit binds a stable ID to a worktree and an exact terminal pane. The config is read at startup; changing it requires a restart.
- Orca is authoritative for worktrees, agents, terminals and navigation. The adapter receives a command runner, so inventory and navigation behavior can be tested without an Orca installation.
- The server owns polling, freshness, local HTTP access and navigation serialization. The browser renders snapshots and requests navigation; it does not execute commands or own agent state.
- The standalone prototype is independent of the live floor.

## Observation

- Only non-archived worktrees belonging to the configured project count. A missing worktree cannot enable navigation.
- A terminal is actionable only if exactly one connected, non-orphaned, live omp terminal matches both the enrolled worktree and pane key. Activity requires exactly one matching terminal-agent report for that live pane; missing, ambiguous or unrecognized evidence is unknown.
- A successful collection provides a timestamped snapshot. Failed or stale observations must not present old activity as current; the server reports unknown units when observations are older than 20 seconds.

## Navigation and access

- The service binds to loopback and checks the request host. Navigation requires the dashboard's same origin and session token, an enrolled unit and no navigation already in progress.
- Before navigating, the adapter rechecks the worktree and, for terminal navigation, resolves the exact live pane again. A successful response requires Orca to confirm the intended target. Diff navigation targets the enrolled worktree and reports the number of opened diffs.
- The browser cannot supply an executable, arbitrary command or worktree path. An unavailable or ambiguous target is an error, not permission to guess.

## Verification

Run `bun install`, `bun run lint`, `bun run typecheck`, and `bun test`. Tests use synthetic configuration and command responses; a real Orca integration and UI focus still require the manual pilot checks in the README. Extend behavioral tests when changing the contracts above, including failure and ambiguity paths.
