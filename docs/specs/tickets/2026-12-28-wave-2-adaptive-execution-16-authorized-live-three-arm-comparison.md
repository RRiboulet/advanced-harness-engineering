---
id: "wave2-16"
status: blocked
blocked-by: ["wave2-15"]
---

# wave2-16: Run the authorized live three-arm comparison

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** wave2-15; gated by [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) authorization covering all arms
**Status:** blocked
**Conflict group:** shared bench results/runner and provider timing (serialize; no overlap with timed runs)

## Scope
Only after wave2-15 and under explicit recorded live-spend authorization (recorded through wave1-09's authorization gate, covering all three arms — vanilla, current `warn`, adaptive candidate — with scope, models/tasks, and budget), run representative live tasks across all 12 categories with an identical paired protocol. Record acceptance first then efficiency, all cells including failed/timeout/blocked, and protocol/versions/host load/failures/limitations under `tools/bench/results/`. Offline work never requires this paid run; absent authorization, stop and record blocked.

## Exclusions
No live provider/model call, token spend, network, credentials, live cells, acceptance/efficiency claim, or approval invention without explicit recorded authorization covering all arms; no hidden failures/missing cells; no post-hoc task/check/model changes; no default promotion (wave2-17); no making offline work depend on this run.

## Acceptance criteria
- [ ] Explicit authorization covering all three arms, scope/models/tasks, and budget is recorded before any live call; absent it, status stays blocked with no live call/cell.
- [ ] All authorized arm × task × category cells follow the identical paired protocol, retain failures/timeouts/blocked, record acceptance first then efficiency, and commit reproducible result JSON with revisions/versions/host load/limitations.

## Failure conditions
- Spending without/outside authorization or missing arm/scope/budget; writing live cells/inventing approval/claiming results early; protocol mismatch; hidden failures/cells; efficiency before acceptance; default promotion; or blocking offline work behind the paid run.

## Validation
```sh
find tools/bench/results -type f
node tools/bench/run.mjs --list
```
Manual preflight: paste explicit authorization in Evidence first; verify wave1-09 state and clean fixtures (`git status --short`); record host load and authorized models/tasks. Only after authorization run the exact authorized invocation (for example `node tools/bench/run.mjs --state <arm> --arm <harness|vanilla> --tasks <authorized-tasks> --models <authorized-models>`) and `node tools/bench/summarize.mjs --compare <armA> <armB>`. Otherwise record blocked without running.

## Evidence

### Current status (today) — blocked

- **Checked today's checkout:** HEAD `e406eb55b7ecefc14025f353f567ec6f96f33b48`; status remains `blocked`. No new explicit recorded live-spend authorization exists; [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains `blocked` and its structured authorizations are archived/fully used historical records. Untracked local result cells under `tools/bench/results/pilot-*` and `tools/bench/results/wave21-*` are preserved local evidence only, not committed wave2-16 all-category results and not authorization for more runs.
- **Prerequisites and non-approval:** wave2-15 is `done` (historical verification on `e738efa`), wave21-07 is `done` on committed HEAD `e406eb5`, wave2-13 remains pending approval, and wave2-17 remains `blocked`. No live run, approval, or default promotion was made; no live cells may be created absent a new recorded authorization.

### Blocked — no live-spend authorization; prerequisite wave2-15 resolved (historical at `e738efa`; current status above remains blocked)

- **Tested/checked revision:** `e738efaa29d98a9fed2ba53594f005a377e373c5` on `feature/wave2-adaptive` (clean tree before post-gate doc edits; `node tools/branch-base.mjs` correct, 42 commits). No live run, provider/model call, network install, token spend, or live result cell was performed or written.
- **Blocked reason 1 — no live-spend authorization (historical at `e738efa`; today only archived/fully-used auths exist):** [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains `status: blocked` with no current new live-spend authorization and `BENCH-01` remains In progress. No current authorization covering this all-category three-arm comparison exists; no duplicate gate or approval was added.
- **Prerequisite wave2-15 resolved:** [wave2-15](2026-12-28-wave-2-adaptive-execution-15-integrated-same-head-offline-proof-rollback.md) is now `status: done` on clean `e738efaa29d98a9fed2ba53594f005a377e373c5`: the wave2-13 relative-link fix is committed, focused R1–R9 rerun passed, and fresh uncached `final_gate --no-cache --json` passed 9/9 steps and 2,887/2,887 tests (the earlier `0fbbc25` validation failure remains recorded).
- **Offline state verified (historical clean `e738efa` worktree; current root also has untracked preserved local result cells):** `find tools/bench/results -type f` showed only `README.md` and `offline/paired-first-request.json` (no committed live/acceptance cells); `node tools/bench/run.mjs --list` lists 26 tasks (all 12 categories), 3 arms, and candidate `PI_HARNESS_ADAPTIVE=1` opt-in; clean-fixture and all-arm dry-runs exited 0 without model spawn. Offline work is not blocked by this live gate.
- **Remaining action:** record explicit authorization through wave1-09 covering scope/models/tasks/budget for all three arms, then run the exact authorized invocation; absent that authorization, status stays `blocked` and no live cells may be created.
