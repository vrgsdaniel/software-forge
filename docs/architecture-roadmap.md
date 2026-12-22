# Forge architecture guardrails and execution roadmap

Status: proposed implementation guidance for the approved backlog (2026-12-22). This document complements AGENTS.md and SPEC.md; it does not authorize implementation, deployment or merging.

## Intent

Forge is a multi-project software factory control plane, not another coding-agent runtime. The operator should approve objectives and handle exceptions rather than micromanage every worker. Preserve native session continuity and explicit, evidence-backed decisions as autonomy increases.

## Ownership boundaries

| Layer | Owns |
| --- | --- |
| Forge | Objectives, versioned briefs, task dependencies, cross-task assignments, capacity, attention queue and review evidence |
| Orca | Worktrees, workspace navigation, diffs and scheduled execution |
| omp | Native sessions, permissions, transcripts, task-local execution and subagents |
| Git / GitHub / GitLab | Commits, issues, change requests, CI and merge evidence |

Do not create a second scheduler, chat history, agent runtime or merge authority. Preserve the existing local-only security boundaries and project-scoped credentials described in AGENTS.md. Worktrees are not security sandboxes.

## Repository-host neutrality

Support GitHub, GitLab.com and configurable self-hosted GitLab projects on the same floor. Keep planning, task scheduling and agent execution independent of the repository host. Introduce a minimal provider interface only for concrete needs: issue references, PR/MR references, CI/pipeline status, review and merge evidence. Use provider-qualified project and change identifiers; avoid assuming GitHub numbering or status semantics. Scope credentials per provider/project, never expose them to the dashboard or logs, and test both providers. Represent missing, stale or inaccessible evidence explicitly. Do not equate task closure with merge or green CI with merge authorization.

## Native omp first

Use two levels of orchestration: Forge coordinates objectives and dependencies across tasks; native omp workers delegate task-local exploration, implementation and testing to subagents. Investigate actual omp capabilities before implementing adapters or custom messaging. Reuse native agent definitions, skills, configuration, communication and telemetry wherever supported.

Key risks and mitigations:

- **Concurrency amplification:** a Forge worker can spawn multiple subagents. Establish resource and concurrency policies using supported runtime controls; do not assume the worker limit bounds total model activity.
- **Checkout conflicts:** define ownership of write scopes; serialize conflicting edits or use isolated checkouts where appropriate. Do not assume subagents are isolated by default.
- **Observability:** surface parent-child relationships, activity and blockers only when supported by native evidence. Unknown is not idle or successful. Link to the original native session rather than duplicating its controller.
- **Review independence:** distinguish task-local self-review from formal revision-bound acceptance review; preserve stale-evidence invalidation and operator merge decisions.
- **Communication:** prefer native messaging for task-local work; add scoped Forge handoffs only for cross-task coordination or demonstrated gaps. Preserve sender, recipient, delivery evidence and project isolation.

The current omp API and telemetry support must be verified in #31; this document does not assert that every desired capability already exists.

## Recommended execution order

The following is a suggested sequence, not enforced GitHub issue dependencies. Independent work may proceed in parallel when interfaces are stable.

| Stage | Issues | Exit criteria |
| --- | --- | --- |
| 1 — Reliability | [#22](https://github.com/vrgsdaniel/software-forge/issues/22) | Exercise live planner → worker → reviewer → feedback, native subagents and restart recovery; document gaps and regression tests. |
| 2 — Foundations (parallel) | [#31](https://github.com/vrgsdaniel/software-forge/issues/31), [#26](https://github.com/vrgsdaniel/software-forge/issues/26) | Establish native subagent capability boundaries and minimal GitHub/GitLab provider contracts. |
| 3 — Coordination (parallel) | [#23](https://github.com/vrgsdaniel/software-forge/issues/23), [#25](https://github.com/vrgsdaniel/software-forge/issues/25) | Verified prerequisite completion, cycle prevention, capacity-aware dispatch and actionable evidence-backed attention. |
| 4 — Bounded autonomy | [#24](https://github.com/vrgsdaniel/software-forge/issues/24) | Versioned objective approval, scoped delegation and renewed approval for material changes; no automatic merge. |
| 5 — Collaboration and expansion | [#27](https://github.com/vrgsdaniel/software-forge/issues/27), [#28](https://github.com/vrgsdaniel/software-forge/issues/28), [#29](https://github.com/vrgsdaniel/software-forge/issues/29), [#30](https://github.com/vrgsdaniel/software-forge/issues/30) | Native-first handoffs, Orca schedule visibility, progressive project/subagent detail and configurable persistent roles. |

Stage 1 should establish the existing live baseline; if native subagent validation requires capability discovery from #31, coordinate that portion with stage 2 rather than blocking both. Stage 3 should consume the relevant foundation contracts; neither provider integration nor every subagent feature must be complete before independent scheduling work begins.

## Definition of done and non-goals

Use deterministic tests with injected runtime/provider responses, including missing, stale, ambiguous and cross-project evidence. Exercise relevant real integrations separately and report untested paths. Preserve existing review, dispatch and session safeguards. Follow AGENTS.md quality checks for implementation changes.

Defer a custom agent runtime, independent memory system, generic execution-backend abstraction, 3D interface and automatic merging. Resource consumption dashboards were not approved in this backlog; concurrency safety remains a requirement for subagent integration.

The linked issues are the authoritative acceptance criteria for their respective implementation scopes. This roadmap supplies cross-cutting design guidance and sequencing, not additional authorization.
