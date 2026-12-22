# Live lifecycle validation (#22)

## Status and scope

This is an operator-run pilot, not a report that real Orca/omp validation has passed. The December 22, 2026 cloud test host was Linux with neither Orca nor omp installed or attached to the operator's desktop. No model credentials or actual native sessions were used. A synthetic HTTP regression test can check state and restart behavior; it cannot verify native launches, extension compatibility, focus, agent permissions or model behavior.

The goal is to establish a live baseline for the planner, worker, reviewer and feedback path, including native child execution, before adding scheduling or more autonomy. Issue #31 covers the native capability discovery; a missing capability is a recorded blocker, not a reason to synthesize child activity.

## Prepare a disposable pilot

- Use the machine that owns the actual Orca desktop and its omp CLI, with a working model account and agent status hooks. Record Forge commit, Bun version, Orca version/host, omp version and OS. On WSL use the same host as the actual omp processes.
- Create a fresh local-only Git repository containing a small source file and test (e.g. a function that doubles a value); commit the baseline. Do not configure a remote, real secrets, production MCPs or scheduled tasks. Register only the disposable repo in Orca. Use a separate process account/profile when practicable; a worktree is not a security sandbox.
- Follow the enrollment and CLI verification in [README](../README.md#1-set-up-a-real-pilot), retaining the exact project, planner session UUID and worktree IDs in a private local test log. Configure a new state directory and unique unused loopback port, rather than copying the live task database. Set concurrency to 1 initially; this covers Forge workers/reviewers, not native omp children.
- Run the pinned checkout's quality checks; build and start with `PORT=4452 bun run dist/server.js /absolute/path/to/pilot/config.json` (adjust for an unused port). Open the matching loopback dashboard. Do not point the server at a user's existing Orca projects.

## Test matrix

For each row, record pass/fail/blocked, evidence and observed versus expected. Use actual UI actions and native sessions, not direct writes to the database. Restart the Forge process only; leave Orca and omp alone.

| Step | Action | Expected evidence |
| --- | --- | --- |
| 1. Observe | Select the pilot project, open its existing planner twice. | Both jumps focus the same native session in the expected checkout; no extra session. Idle/waiting is based on actual runtime evidence, otherwise Unknown. |
| 2. Plan | Request “Add an increment function and tests for positive and zero inputs”; ask for a plan change adding negative input. | Planner uses its Forge plan tool, creates a draft, then submits a newer revision in the same conversation. It cannot implement or approve; approval is unavailable while revision is pending. |
| 3. Approve | Approve the latest plan once; refresh the page during launch. Try the old revision from a second previously opened tab only if the action is still visible. | One task/approved revision, one worker worktree, one native worker session. A stale/duplicate approval does not start another. A pending launch is not a successful delegation. |
| 4. Native child | In the worker session ask it to use a configured native omp read-only subagent to inspect test coverage and report suggestions. Inspect the native child roster/session using the installed version's supported controls (Agent Hub where available). | Record actual parent/child relation and settled result from the runtime, not inferred from a quiet terminal. Child does not approve or report the task. Worker incorporates findings, remains responsible for edits/tests and reports only when children settle. If the installed version cannot do this, record blocked and coordinate #31. |
| 5. Worker handoff | Ask worker to implement a small testable change. For the feedback exercise intentionally leave one clearly specified acceptance criterion unmet in this disposable repo, and have the worker hand off honestly with tests run and known gap. | Worker reports via `forge_worker_report`. Exact checkout opens in Orca; diff and baseline evidence are retained. The capacity slot is released on explicit handoff, not on idle. |
| 6. Review | Request manual review with the known omission still present. | Reviewer starts in a separate task-scoped native session with the approved brief and pinned patch; no worker transcript or edit capability. It reports an actionable finding via `forge_review_report` for the attempt. A model missing the known omission is a failed observation, not grounds to fabricate a finding. |
| 7. Restart | Stop only Forge and restart with the same config, port and state directory. Reload dashboard. | Same task ID, approved plan revision, worker binding, reviewer identity, findings and checkout. Original conversation focus works; acknowledged handoffs are not delivered again. No additional worktrees or controllers. Old dashboard token cannot mutate state. |
| 8. Feedback | Send the review findings to the worker. Inspect worker in Orca and ask it to fix the omitted criterion and report again. | Feedback arrives once in the original worker conversation/checkout; worker does not create a replacement checkout. The updated Git change invalidates old review evidence. A subsequent manual review can assess the new revision. |
| 9. Repeat automatic | Repeat with a fresh pilot task and enable the one-round automatic review toggle; observe changes-requested routing and second worker handoff. | One review and at most one automatic feedback routing; no implicit approval/merge and no second automatic review. If the result has no findings, the automatic round stops without feedback; use a separate task to exercise the other outcome. |
| 10. Recovery | Repeat on another disposable task. Stop Forge during a launch or review launch if possible. Before restart, inspect whether Orca created a checkout or session. | After restart, unconfirmed launches remain inspectable and fenced; no automatic duplicate launch or blind feedback retry. Do not clear fences or modify state to force a pass. If timing cannot be reproduced, record not exercised. |
| 11. Isolation | Verify the pilot is the only enrolled district. After baseline, optionally enroll a second synthetic project and attempt a wrong-project navigation/action. | No cross-project terminal or worktree navigation; no task closure implies merge, no automatic merge or worktree deletion. Real user repositories are unaffected. |

If a test fails, preserve the pilot state privately and diagnose the stage before continuing. Do not delete worktrees or transcripts automatically, clear a launch fence while ownership is uncertain, silently resend an unconfirmed inbox claim, or substitute a new session for the original one.

## Evidence report

Publish only a sanitized summary to #22 (no real IDs, absolute paths, tokens, transcripts, SQLite files or personal repository names). For each failure attach a reproducible synthetic fixture/regression where possible.

| Environment / version | Commit | Stage | Expected vs actual | Result | Follow-up |
| --- | --- | --- | --- | --- | --- |
| Example only | short SHA | 7 | Original native session opened after reload | Not run | Run on operator's test host |

Record both the live result and the exact deterministic test commands/results separately. Do not close #22 until the real lifecycle, child execution and restart/recovery checks are completed and discovered failures documented with regression coverage or tracked explicitly.
