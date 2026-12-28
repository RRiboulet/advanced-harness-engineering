---
id: "wave21-08"
status: blocked
blocked-by: ["wave21-07", "wave1-09"]
---

# wave21-08: Run the optional minimal matched pilot only under new recorded authorization

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R5
**Blocked by:** wave21-07; NEW explicit recorded live-spend authorization via [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) (currently absent)
**Status:** blocked
**Conflict group:** shared bench runner/results/provider timing and live authorization gate (serialize with wave21-07 and [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md); no overlapping timed runs)

## Scope
Optional only, and only after [wave21-07](2026-12-28-wave-2-1-direct-first-execution-07-offline-pinned-proof-and-rollback.md) is done on a pinned revision **and** a **new** explicit live-spend authorization is recorded through [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md)'s authorization gate (scope, models/tasks, budget, and required conditions). If authorized, run a minimal matched pilot: `typo` and a small-bug paired set across all three arms (vanilla, current-warn, adaptive candidate) from [wave2-14](2026-12-28-wave-2-adaptive-execution-14-offline-three-arm-benchmark-wiring.md), using identical model, prompts, permissions, and checks. Record actual parent/worker model matches or mismatches using wave21-03/04 metadata, report the no-worker rate and total calls for direct work, judge correctness/acceptance first then efficiency, and exercise mandatory review offline (not deferred to live spend). Commit reproducible cells under `tools/bench/results/` with revisions, versions, host load, failures, and limitations. The past partial 5-cell pilot is preserved as history, is not an efficiency verdict, and its exhausted 150,000 authorization permits no further live call. This is not a full Wave 2 grid and grants no promotion; default approval remains [wave2-17](2026-12-28-wave-2-adaptive-execution-17-explicit-default-promotion-approval.md)'s separate blocked gate. With no new recorded authorization, remain blocked and run only offline checks.

## Exclusions
No live provider/model/network call, credential use, token spend, or live cell without a NEW explicit recorded authorization; no live calls under the exhausted 150,000 pilot authorization; no full 12-category grid or full Wave 2 run; no retries or substitutions; no post-hoc task/check/model/permission changes; no treating mixed/missing/unknown models as same-model; no efficiency claim ordering before correctness; no deferring mandatory review to live spend; no default promotion or approval invention; no deleting/rewriting pilot evidence; no using this pilot as a full Wave 2 verdict.

## Acceptance criteria
- [ ] A NEW explicit recorded live-spend authorization with scope/models/tasks/budget/conditions is pasted in Evidence through wave1-09 before any live call; absent it, status stays `blocked` with no live call or cell. (Currently unmet: no new authorization is recorded.)
- [ ] Only if authorized, a minimal matched `typo`/small-bug paired set runs across all three arms with identical model, prompts, permissions, and checks; results record actual parent/worker model matches/mismatches, no-worker rate and total calls for direct work, correctness first then efficiency, offline-exercised mandatory review, retained failures/timeouts/blocked cells, and caller revisions/versions/load/limitations.
- [ ] Past 5-cell pilot evidence remains intact and unclaimed as an efficiency verdict; no full Wave 2/default promotion is attempted; `tools/bench/results/` cells are reproducible and no unrun cells are hidden.

## Failure conditions
- Any live call occurs under the exhausted 150,000 authorization, without a new recorded authorization, or outside authorized scope/models/tasks/budget.
- Unrun cells are hidden; partial/mixed/unknown cells are claimed as accepted efficiency or same-model evidence; the pilot is expanded into full Wave 2/full grid.
- A live pilot report omits the no-worker rate or total calls for direct work, subordinates correctness to efficiency, or defers mandatory review to live spend.
- Default promotion, approval, or ticket completion is invented, or pilot evidence is deleted/rewritten.

## Validation
```sh
find tools/bench/results -type f
node tools/bench/run.mjs --list
git status --short
```
Manual: inspect [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) and `tools/bench/results/pilot-*`; verify a NEW explicit authorization including scope/models/tasks/budget is pasted in Evidence before any live step, and that wave21-07 is done on the pinned revision; record host load/versions/authorized models/tasks. With no new recorded authorization, record blocked and do not run live commands. Only after new authorization, run the exact authorized minimal matched invocation and `node tools/bench/summarize.mjs --compare <armA> <armB>` on committed cells, preserving failures and unrun cells.

## Evidence
### Blocked — no new recorded live authorization; optional pilot not run

- **Checked revision:** `e738efaa29d98a9fed2ba53594f005a377e373c5` (`e738efa`, as recorded in the Wave 2.1 spec) on `feature/wave2-adaptive`; existing dirty tickets and untracked `tools/bench/results/pilot-*` evidence are preserved. No live call, provider request, credential use, or live cell was made or written.
- **Prerequisite not satisfied:** [wave21-07](2026-12-28-wave-2-1-direct-first-execution-07-offline-pinned-proof-and-rollback.md) is `ready` (not done), and [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains `blocked` with no NEW explicit live-spend authorization covering a minimal matched pilot; the past authorization is exhausted (`166,156` cumulative vs `150,000` soft target after 5 of 9 cells).
- **Preserved state:** `find tools/bench/results -type f` shows only `README.md`, `offline/paired-first-request.json`, and the untracked partial `pilot-candidate`/`pilot-current-warn`/`pilot-vanilla` cells; [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) and [wave2-17](2026-12-28-wave-2-adaptive-execution-17-explicit-default-promotion-approval.md) remain blocked. Defaults remain `mode: "warn"`/`adaptiveGuidance: false`; no full Wave 2 or promotion was claimed.
- **Remaining action:** after wave21-07 is done, record NEW explicit authorization through wave1-09 before any live step; otherwise stay blocked with offline checks only.
