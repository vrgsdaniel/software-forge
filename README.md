# Software Forge

Factory Floor is an RTS-style cockpit for personal software projects. Keep native omp for conversations and execution, and Orca for worktrees, diffs and schedules. A project is a district; a planner, dispatcher or reviewer is a named role; a worker is a task session. In the live cockpit, selecting a unit will take you to the **same** omp session, not a second chat.

## Start here

[prototype.html](prototype.html) is the original click-through demo. Open it directly in a browser to try the fictional export job, review handoff, archive and schedule. It does not contact Orca. The live floor described below is separate.

The live floor observes several Orca projects on one dashboard. **All projects** shows each district; pick a project to focus its units, attention queue and orders. Each project can have its own native omp planner. Approvals start task workers in that project's Orca worktrees. Orca still owns schedules and diffs; Forge does not start schedules or merge.

Install [Bun](https://bun.com/docs/installation) and prepare an Orca-hosted project with the steps below. Save a copy of [config.example.json](config.example.json) outside Git. Set `orca` to the CLI executable available from the dashboard host: `orca-ide` on a Linux desktop, or the Windows Orca CLI path (a WSL-visible `/mnt/c/…/orca.exe` path if running the dashboard from WSL). For a WSL project, set `environment` to the distro host name reported by `orca host list --json`, usually `Ubuntu (WSL)`. Omit it for the desktop's native local runtime.

Add each district to `projects` with the repo ID from `orca repo list`, a label, and optionally `planner.worktreeId` (full ID from `orca worktree list` in that repo) and `planner.sessionId` (a unique UUID). Set `environment` on a project only if it differs from the floor's default. An optional `units` array enrolls existing omp terminals: give each unit an `id`, `label`, `role`, `lifetime` (`persistent` or `task`), exact `worktreeId`, and `paneKey` (`tabId:leafId` from `orca terminal list`). Structured Orca chats aren’t enrolled. Old single-project configs still work; when moving to `projects`, keep the Orca repo ID and planner UUID to preserve their history and conversation.

Optionally set a project's `repository` to a repository identity such as `owner/repo` or a GitHub URL for issue matching. In a legacy single-project config, put it in `project.repository`. Project IDs and labels also identify enrolled projects for routing.

Optionally configure the global `orchestrator` with `projectId`, `worktreeId`, and a unique `sessionId` UUID distinct from every planner session. Its project must be explicitly enrolled, and its worktree ID must belong to that project. Omit the object if you do not use the orchestrator. The orchestrator is one global role across the floor, not a role scoped to its checkout. Keep its session ID stable to return to the same conversation.

Send an instruction from **Global orchestrator** on the floor, or use **Open orchestrator** to talk in its native omp session. The floor shows recent instruction delivery states; replies and questions stay in omp. A queued instruction waits for the session to become available. An unconfirmed delivery must be inspected in the native session before resending. If the orchestrator was started before the instruction inbox was added, stop that session in Orca and open it again from Forge.

The orchestrator identifies the project and hands the request to that project's planner; it does not create, approve or dispatch an order. The global list shows queued, delivered, failed and uncertain handoffs. Open the selected project's read-only planner to review its conversation and Orders to review the resulting plan. Issue text is treated as untrusted task data; Forge does not fetch issues.

An unconfirmed native launch is fenced against automatic relaunch, including after a dashboard restart. Inspect the exact session and worktree in Orca before taking recovery action; a handoff marked uncertain is not automatically resent. To release a launch fence, stop Forge, confirm the session has no live controller or in-flight launch, back up `forge.sqlite`, and remove only that session's row from `forge_native_launches`. Restart Forge afterward. Never clear a fence while the session's state is unknown.

```bash
bun run server.ts "$HOME/.local/state/software-forge/local.json"
```

Open [http://127.0.0.1:4451](http://127.0.0.1:4451). Select a unit → **Open omp** or **Open diff**. Confirm that Orca shows the same pane or worktree. A new clone or a pane without status evidence may show **Unknown**. The map only marks **Needs you** when Orca reports a waiting/blocked state for that exact live pane. Reading an idle badge does not mean the task is done. To run the adapter checks: `bun test orca.test.ts`.

## Development setup and checks

Install [Bun](https://bun.com/docs/installation) 1.3.5 or newer, then install the pinned development dependencies from the repository root:

```bash
bun install --frozen-lockfile
```

Run the project checks from the same directory:

```bash
bun run lint          # TypeScript and browser JavaScript, including inline prototype scripts
bun run typecheck     # TypeScript, including tests
bun test              # isolated application and HTTP integration tests
bun run build         # create dist/ without starting the service
bun run smoke:build   # boot dist/server.js with synthetic state; check API and dashboard assets
bunx playwright install chromium  # local browser install, once
bun run test:browser  # live dashboard interactions with synthetic API responses
```

`bun run setup` is an alternative to the frozen install command. CI runs the frozen install and every check above (including a Chromium install) on pull requests and pushes to the default branch. The protected `main` branch requires the up-to-date `checks` job, including for administrators; it does not require an approving review. The build needs neither Orca nor a local config. It produces `dist/server.js`, dashboard assets and launch dependencies; `dist/` is generated and ignored by Git. Run the distribution with Bun and a local config:

```bash
bun run dist/server.js "$HOME/.local/state/software-forge/local.json"
```

The direct `bun run server.ts` workflow remains available. Running either server requires the configured Orca runtime for live operations.

### Plan → approve → hand off

1. Select a project and enter a task title and acceptance criteria under **Orders**, then click **Request plan**. The read-only planner saves its proposal to **Orders**. **Request plan changes** sends feedback to the same conversation and disables approval until it submits a new version. **Open read-only planner** is available for questions; **Save draft** is available for a brief you already have.
2. Before or during work, optionally enable **Automatically review once and return requested changes** on the task. **Approve & dispatch** queues the approved plan for a fresh native omp worker in a dedicated Orca worktree. A single `concurrency` budget (default `3`) covers workers and reviewers across districts. A worker’s turn ending is not evidence that the task is done.
3. When finished, a current managed worker records its handoff with `forge_worker_report`, freeing its slot. For an older worker without that tool, open its conversation and use **Record handoff**. If automatic review is enabled, Forge starts one review when evidence and capacity permit. Otherwise, request review manually. **Request implementation changes** still queues a follow-up to the original conversation and checkout.
4. For a manual review, select **Request review** on a reported task. Forge captures the approved plan and a pinned Git change, including committed, staged, unstaged and untracked changes, then opens a task-scoped reviewer. Automatic review uses the same handoff. The reviewer receives the plan and pinned change, not the worker's conversation or report. The review is patch-only: the approved brief is the available issue context, and baseline files are not accessible to the reviewer. Include necessary issue details in the brief. Open its exact session from **Reviews**; **Open worktree diff** opens Orca's current changed-file view, which may not show commits or the complete pinned patch.
5. Review findings and their evidence status remain in **Reviews**. For a manual review, **Send findings to worker** queues requested changes for the original worker session and checkout; the automatic round sends them without that click. A changed revision makes the earlier review stale. Unknown evidence, an unconfirmed launch or delivery, and unavailable sessions require inspection in Orca rather than an automatic retry.

The toggle runs **one** review round per task: actionable findings are queued to the original worker for one iteration; a no-findings result ends the round. The worker reports again after iterating, but Forge does not start another review automatically. Turning the toggle off pauses future automatic review and feedback routing; feedback already queued continues through the worker inbox. Turning it on again resumes the same round, not a new one. A blocked or unconfirmed round needs operator inspection and is not silently retried. Manual review remains available. No review or iteration merges changes or deletes a checkout or conversation.

Reviewers are project-scoped managed sessions; no reviewer session ID is needed in the synthetic `config.example.json`. Forge captures the clean Git baseline when it starts a new worker. Older tasks, replaced checkouts, ambiguous sessions, unsupported Git state and changes that cannot be captured cannot be reviewed until their evidence can be established; Forge does not infer a baseline. Ignored files are not included. Reviewer and worker slots share the configured concurrency budget.

Plans, revisions, approval claims and reports persist in `forge.sqlite` beside the local config. Workers use a loopback inbox with a credential for their own session and checkout; the worker launcher does not need the dashboard token or SQLite path. Run Forge on the same Unix/WSL host as omp. Before requesting feedback on a worker launched by an older Forge version, stop that old worker so Forge can resume it with the current launcher. If a launch is unconfirmed, inspect the named worktree in Orca before closing it; Forge does not silently retry.

### Develop Forge with Forge

Enroll the Forge repo as another district. Run the dashboard from a pinned, operator-controlled checkout or snapshot outside the Orca task worktrees. Approve a Forge task as normal, then review the worker’s diff and decide when to merge and restart the dashboard. Use an alternate `PORT` and a config in a separate state directory to preview a worker’s changes. Never point a preview at the live task database. Worktrees and per-seat credentials do not isolate processes that run as the same OS user.

## 1. Set up a real pilot

1. Pick a small personal repo where a task can produce a short diff. Register it in Orca. Keep work repos, their credentials and their existing schedules out of this pilot. Use one host and one Orca runtime first.
2. In Orca, enable the omp agent and agent status hooks; choose CLI mode for omp. Start a persistent planner from Orca’s agent picker, plus a separate task worktree with an omp worker. Use your normal omp tools, model and skills. Test a known approval/question and a settled turn. Check what the installed Orca build actually reports; a terminal agent may not appear in inventory until it first reports, and a quiet terminal is not proof of an idle agent.
3. Register the [Orca CLI](https://orca.dev/docs/cli/reference#verify-the-runtime). From the host where the dashboard’s adapter will run, check that it sees that exact project, checkout and agent. On WSL/Windows, start with the CLI connected to the desktop that owns the UI; do not assume the WSL side can focus a Windows window. If inventory works but focus does not, keep the metadata collector in WSL only if needed and run the focus action on the desktop-owning host, or keep the whole adapter there. Avoid a cross-host bridge until proven necessary.

   Bash examples; on native Windows use `orca`, and run the equivalent commands in PowerShell. Substitute the repo ID, absolute worktree path and returned terminal handle before running the relevant lines. The last two commands open existing surfaces; the others only inspect them.

   ```bash
   orca_cli=orca                         # macOS; use orca-ide on Linux
   omp --version
   "$orca_cli" status --json
   "$orca_cli" agent hooks status
   "$orca_cli" repo list --json
   "$orca_cli" worktree list --repo 'id:REPO_ID_FROM_REPO_LIST' --json
   "$orca_cli" agent list --json
   "$orca_cli" terminal list --worktree 'path:/absolute/path/to/checkout' --json
   "$orca_cli" terminal switch --terminal 'HANDLE_FROM_TERMINAL_LIST' --json
   "$orca_cli" file open-changed --worktree 'path:/absolute/path/to/checkout' --mode diff --focus --json
   ```

4. Treat the jump as a go/no-go check: select the worker while another worktree is active, then focus its terminal and verify the same ongoing conversation and exact checkout. Make a harmless local edit in the pilot so the diff jump has a real target. Verify that focus still works after re-resolving handles on restart. If a chat mode or remote host cannot expose an exact, supported jump, show **Open workspace** or a specific unavailable reason. Don’t use UI scraping or a guessed terminal handle as a fallback.

## 2. Build the first live slice

The live floor uses TypeScript on Bun with plain HTML/CSS and a single server-side Orca poller. Local JSON enrollment survives restarts, while [Bun SQLite](https://bun.com/docs/runtime/sqlite) owns draft, approval and handoff state. The prototype’s clock and scripted replies do not carry over.

| Authority | Owns | The floor records |
| --- | --- | --- |
| Orca | Repo/worktree inventory, workspace setup, terminal/editor focus, schedules | Host-qualified repo and worktree IDs, workspace path as a lookup hint, provider identifiers where available |
| omp | Sessions, approval UX, transcripts, native child agents | Session reference, last observed activity, optional parent session reference; no transcript copies |
| Factory Floor | Briefs, assignments, decision queue and reports | Stable project, unit, task and attempt IDs; original request link, lifecycle policy, explicit transitions and handoff evidence |
| Git/PR host | Branch, reviewed revision, CI and merge result | Links and last confirmed facts; the floor does not merge or delete worktrees initially |

A unit is a role, not a PID, and one task can have several attempts. Use `(host, worktree)` and `(host, session)` to join inventory; store Orca and native omp session identifiers separately. Don’t hard-code host-specific names, paths or model IDs into the app. A terminal handle is a short-lived navigation target, not a database key. If a worktree contains several agents and the exact session cannot be identified, surface that ambiguity instead of opening the wrong one.

Use three independent fields in the UI:

| Field | Example values | Rule |
| --- | --- | --- |
| Agent activity | `working`, `idle`, `waiting`, `unknown`, `offline` | `idle` needs positive runtime evidence. Missing or stale inventory is `unknown`; confirmed stop is `offline`. |
| Task state | `queued`, `building`, `needs_decision`, `in_review`, `ready_to_merge`, `done` | Turn completion is not task completion. Review readiness is an explicit handoff. |
| Unit lifetime | `persistent`, `task_scoped`, `helper` | Keep persistent roles visible when idle; fold helpers under parents; hide archived workers without losing their handoff. |

Keep the prototype’s map and inspector: **Needs you** as a list above the map, then the project districts, then **Orders / Open omp / Open diff**. Have the inspector show a short brief and a real action before adding live transcripts. Use text labels as well as color. Animate real state changes, not simulated progress. At first, register the resident planner and bind a manually launched worker; leave worker creation to Orca.

Bind only to `127.0.0.1`. Before adding browser-triggered mutations, protect them with same-origin checks and an unguessable local session token, and restrict operations to enrolled repo IDs. Dispatch fixed executable/argument arrays; never accept arbitrary commands, paths or browser-supplied shell fragments. Store state outside the project, e.g. `${XDG_STATE_HOME:-$HOME/.local/state}/omp-factory/` on Linux/WSL. Scope agent credentials to the pilot where possible; a Git worktree is not a security sandbox.

**Accept:** Reopening the browser preserves assignments. Killing and restarting only the dashboard does not stop or start omp. A stale Orca source and an agent who is waiting for CI cannot produce an “idle and available” or “needs you” lie. The exact live-session and diff jumps still work with two tabs open.

## 3. Add orders and a single scheduled workflow

1. **Dispatch.** The managed planner proposes and revises briefs, but never approves or implements them. Human approvals are pinned to a plan version, and worker changes reuse the task’s native omp session.
2. **Attention.** Use observed Orca events first. If they cannot distinguish questions, approvals and idle turns, load one [omp extension](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md) for missing lifecycle events and use explicit `report` calls for a user decision, review candidate, or result. Opt in with `omp --extension /absolute/path/to/factory-reporter.ts` **once that module exists**; use [documented project-scoped loading](https://github.com/can1357/oh-my-pi/blob/main/docs/extension-loading.md) when confirmed, not a global hook. The live question remains in omp; the floor links to it. Do not invent a response from transcript text or reject a native omp turn when the floor is down. Deduplicate events and reject late events from superseded attempts.
3. **Review.** The worker reports its change, tests run and diff/PR link. Give the reviewer the task and exact patch revision. A newer commit invalidates the old review. Open the diff in Orca and let the user merge there; mark merged only from confirmed Git/PR evidence. Archiving a floor card is not permission to stop the session or remove the checkout. Preserve the final report and conversation link.
4. **Schedule.** Keep one [Orca automation](https://orca.dev/docs/cli/automations) as the clock. Give it a read-only job (e.g. dependency digest) and have it register its run and result with the floor. Start by using **Run now** manually, then enable the cadence. Dedupe on automation ID plus a verified scheduled occurrence or another stable source-run ID. If the installed automation cannot supply a stable identifier or run in the correct context, leave it manual while solving that integration; don’t add a second clock. The report ending is not an implicit merge or code change.

**Accept:** On one real task, issue a brief with Dispatch → watch the project worker → answer a real question in omp → inspect an exact revision in Orca → see the outcome in history. Replay the same scheduled occurrence without a second run. Restart during a dispatch, lose a CLI reply and reconnect the dashboard; no duplicate checkout, lost decision, or hidden dirty tree. Only then add a second personal repo.

## 4. Expand only where daily use justifies it

- If **Open omp** is good enough, keep it. If switching windows is the remaining friction, try an Orca [panel](https://orca.dev/docs/plugins/overview) with a thin, scoped adapter. Don’t give a browser frame unrestricted host command execution.
- If inline chat is worth owning, compare embedding the native terminal with hosting `omp --mode rpc` or `rpc-ui` using [the omp protocol](https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md). Verify your actual permissions, dialogs, skills, steering, session resume, and subagent visibility before changing the controller for a real session. Never have two controllers write to one session. Until then, inspect native children via [Agent Hub](https://github.com/can1357/oh-my-pi/blob/main/docs/agent-hub.md). See [native delegation operating policy and pilot](docs/native-omp-delegation.md).
- If maintaining any integration seems worse than losing the map, run the same pilot in [Agent Orchestrator](https://docs.orchestrator.inc/dashboard/) using a separate clone. It’s a benchmark, not another runtime to run against the same checkout or schedule.

## Repository and handoff

Software Forge is a tool across projects, not app-specific config. Keep its source here and use a separate personal repo as the live pilot’s execution target.

- Keep the standalone prototype as the interaction baseline while the live app evolves separately.
- This repository is public. Track source, example config with synthetic IDs, SQLite migrations, and sanitized Orca fixtures. Keep real credentials, transcript JSONL, SQLite files and sidecars, worktree paths, logs and personal repo bindings outside Git.
- Keep issues small: **live map + exact jump**, **task/attempt persistence**, **review + decision handoff**, **scheduled report**. Put durable decisions and shipped run commands here as code lands; don’t report planned integrations as implemented. If useful, add the second and third milestones only after the first real loop feels better than the existing workflow.
