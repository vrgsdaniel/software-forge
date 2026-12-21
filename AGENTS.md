# Working in this repository

## Architecture

- `server.ts` runs the Bun HTTP service, polls Orca for observations, and serves the local dashboard API and static assets.
- `orca.ts` adapts Orca CLI inventory and navigation into unit views; `orca.test.ts` exercises it with injected CLI responses, without an Orca runtime.
- `floor.html`, `floor.css`, and `floor.js` are the live dashboard. `prototype.html` is a separate, standalone fictional prototype.
- Local JSON config enrolls Orca projects and exact terminal panes; `config.example.json` contains synthetic examples. See README for setup and operational details.

## Quality

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun test
bun run build
bun run smoke:build
bunx playwright install chromium  # local browser install, once
bun run test:browser
```

Keep tests deterministic and independent of a running Orca instance. Exercise observable behavior, including stale, missing, ambiguous, and mismatched inventory or navigation receipts; use injected calls and synthetic data rather than personal fixtures. Test narrowly while developing and run the relevant checks before shipping.

## Pull requests

Describe the user-visible behavior and security boundary changed, with the focused tests run and their results. State which browser, API, or built-distribution paths were not tested; do not imply that a passing patch-only review proves the surrounding behavior. A worker handoff, review with no findings, and green CI are evidence for a human merge decision, not an automatic merge authorization. Do not merge or deploy from an agent session without an explicit request.

## Security

The server is local-only and browser actions require the expected host, origin, and session token. Preserve these boundaries and restrict navigation to enrolled units and confirmed worktrees. Never pass browser input as shell commands or arbitrary executable arguments; keep Orca calls as fixed argument arrays. Do not treat worktrees as security sandboxes. Keep real configs, credentials, personal paths, transcripts, logs, and databases outside Git.
