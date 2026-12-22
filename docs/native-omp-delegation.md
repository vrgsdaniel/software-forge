# Native omp delegation (issue #31, first slice)

Status: upstream documentation/source investigation; the installed operator runtime and live Orca integration are not yet verified.

## Capability inventory

Reviewed upstream [task tool](https://github.com/can1357/oh-my-pi/blob/be147d68974acc08927a1f8597ede6ca68c3dc1d/docs/tools/task.md), [agent discovery](https://github.com/can1357/oh-my-pi/blob/be147d68974acc08927a1f8597ede6ca68c3dc1d/docs/task-agent-discovery.md), [Agent Hub](https://github.com/can1357/oh-my-pi/blob/be147d68974acc08927a1f8597ede6ca68c3dc1d/docs/agent-hub.md), and [extensions](https://github.com/can1357/oh-my-pi/blob/be147d68974acc08927a1f8597ede6ca68c3dc1d/docs/extensions.md) at commit `be147d6`. These describe upstream main, not a guarantee about an older installed build.

| Need | Native mechanism | Forge decision |
| --- | --- | --- |
| Agent definitions | OMP resolves project and user agent definitions, extension-provided agents and bundled roles; see native precedence in discovery docs. | Worker launcher already leaves native tools available. No Forge role registry or model override. |
| Execution and follow-up | Native `task`, asynchronous jobs and `wait`; native `agent://` messaging where enabled. | Prompt the parent worker to delegate task-local work within its approved scope and collect outputs before handoff. No new controller. |
| Activity and lineage | Agent Hub tracks native children and persisted parked agents; `history://` inspects retained history. | Use the existing exact Open omp jump, then native Agent Hub (Alt+A by default). No inferred roster from Orca terminal count or transcript scraping. |
| Extension observations | Upstream documents context agent identity, read-only async job snapshots and pre-spawn hook; task source describes child lifecycle/progress events. | Candidate for a small in-session observer after version-specific validation. Internal event names are not a stable external contract. No RPC client opened against an already-running TUI. |
| Review | Native worker-side review roles may inspect a proposed change. | Still require the separate revision-bound Forge reviewer. Child results are not approval or merge evidence. |

## Initial operating policy

Configure the operator's native runtime on a disposable project first (not the live Forge configuration). Inspect effective values using `omp config get task.maxConcurrency`, `omp config get task.maxRecursionDepth`, `omp config get task.isolation.enabled` and `omp config get task.maxRuntimeMs` in the exact task checkout. Record `omp --version`; confirm each setting is recognized and effective.

Suggested conservative pilot: native task concurrency 2, recursion depth 1, nonzero runtime limit chosen by the operator, and no parallel writes in the shared checkout. Upstream documents the concurrency semaphore as local to an owning session, not a cross-process provider quota; zero permits unlimited fan-out. Recursion depth 1 permits direct children but not grandchildren. With three simultaneous Forge worker seats, two direct children each can mean up to nine parent/child sessions computing concurrently. The Forge worker/reviewer seat limit is not a token, provider or process-wide budget. Other native background jobs and model-side auxiliary requests can add demand. If controls cannot be verified, lower the seat limit or keep delegation off.

Prefer read-only agent definitions for concurrent research; the parent consolidates results and performs serialized edits. Prompt instructions are advisory, not a security sandbox or an enforced resource bound. Native isolated tasks are opt-in, and upstream supports patch or commit/cherry-pick return paths. Do not enable them for Forge write delegation until the installed build's isolation and return behavior is checked against Forge's no-commit and checkout boundaries; preserve operator control of any change application. Never allow children to report as the parent or obtain new credentials; same-user processes and worktrees are not a security boundary.

## Live pilot and remaining work

1. On a disposable enrolled project with approved native config, dispatch a small approved task. Ask the worker to use a configured read-only subagent for repository inspection and surface the result in its original native session. Confirm exact parent and child in Agent Hub; record version and effective limits, not transcripts or secrets.
2. Run two harmless independent inspections and confirm native limit/depth enforcement. Try a follow-up with the same child through native messaging if supported. Check that results settle before the main worker reports; a worker turn ending alone is insufficient.
3. Restart Forge (not omp). Open the same parent session via Orca, confirm child associations still available natively, and verify separate review identity. If the installed native build can't expose the child, show its state as unavailable rather than idle or completed.
4. Only then prototype an optional scoped, read-only in-session telemetry adapter using supported APIs of the installed OMP version. Accept fresh observations tied to the exact enrolled main session, project and checkout; drop stale, mismatched and out-of-order observations. Expose identifiers/status and observation time only, no prompts, transcripts or credentials. Missing telemetry must be explicitly unavailable, not zero children. Do not duplicate child execution, messaging, or session restoration.
5. Add deterministic tests for stale/unavailable evidence, parent/child identity and project isolation and validate live separately with #22.

This slice changes the approved-worker prompt and tests that the guidance arrives in the existing worker inbox. It deliberately does not claim that native delegation was executed locally, enforce a global cap, or expose unverified dashboard telemetry. #31 stays open.
