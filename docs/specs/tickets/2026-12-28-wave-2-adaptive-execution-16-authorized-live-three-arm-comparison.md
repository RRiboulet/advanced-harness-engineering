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

### Blocked — authorization and prerequisite evidence absent (checked on `0fbbc2532be673c2ddc3665f3313ee8c8b68daca`)

- **Tested/checked revision:** `0fbbc2532be673c2ddc3665f3313ee8c8b68daca` on `feature/wave2-adaptive` (clean tree; `node tools/branch-base.mjs` correct, 41 commits). No live run, provider/model call, network install, token spend, or live result cell was performed or written.
- **Blocked reason 1 — no live-spend authorization:** [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains `status: blocked` with Evidence stating no explicit live-spend authorization (no scope, models/tasks, or budget) and `BENCH-01` remains In progress. No authorization covering all three arms (vanilla/current-warn/candidate) exists; no duplicate gate or approval was added.
- **Blocked reason 2 — prerequisite wave2-15:** [wave2-15](2026-12-28-wave-2-adaptive-execution-15-integrated-same-head-offline-proof-rollback.md) is `status: blocked` pending a committed fix for the wave2-13 relative-link typo and a passing same-HEAD `final_gate` run; the single gate run on `0fbbc25` failed early at `validate-skills`.
- **Offline state verified:** `find tools/bench/results -type f` shows only `README.md` and `offline/paired-first-request.json` (no live/acceptance cells); `node tools/bench/run.mjs --list` lists 26 tasks (all 12 categories), 3 arms, and candidate `PI_HARNESS_ADAPTIVE=1` opt-in; clean-fixture and all-arm dry-runs exited 0 without model spawn. Offline work is not blocked by this live gate.
- **Remaining action:** record explicit authorization through wave1-09 covering scope/models/tasks/budget for all three arms, resolve wave2-15, then run the exact authorized invocation; absent those, status stays `blocked` and no live cells may be created.
