---
id: "wave7-08"
status: blocked
blocked-by: ["wave1-09", "wave7-15"]
---

# wave7-08: Conditional acceptance-first matched-arm comparison (W7-R6)

**Parent:** [Wave 7 stabilization and measurement specification](../2026-12-30-wave-7-stabilization-and-measurement.md)
**Requirements:** W7-R6 (BENCH-01–03)
**Blocked by:** wave1-09, wave7-15
**Status:** blocked
**External conditions:** Explicit recorded live-spend authorization through [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) is required before any live call, covering allowed provider/model, task set, budget, stop limits and data handling; it is not recorded. Guard spend with the recorded budget and stop limits. Consume existing baseline/gates and reference [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) where applicable; no duplicate authorization is implied.
**Conflict group:** `tools/bench/results/` live cells, authorization ledgers and provider timing are one-owner-at-a-time; consume wave1-09's authorization gate and existing baseline/gates read-only, serialize with any timed bench run, preserve archived authorizations/historical results, and do not edit wave7-07 offline artifacts or promote defaults/routes.

## Scope

This is the full comparison, not the readiness pilot. [wave7-15](2026-12-30-wave-7-stabilization-and-measurement-15-decide-benchmark-expansion.md) must record **go** and wave1-09 must independently authorize the expanded scope. A completed no-go decision or pilot-only grant leaves this ticket blocked. Preserve the historical blocked record below.

Conditional only: after [wave7-07](2026-12-30-wave-7-stabilization-and-measurement-07-offline-pinned-pair.md) and recorded live-spend authorization through wave1-09, predeclare acceptance checks, sample sizes and matched vanilla/harness runs using the same model, repository snapshots and comparable host load. Map tasks to every `BENCH-02` category in the [roadmap](../../../ROADMAP.md#measurement-p1) and mark incomplete coverage explicitly. Inspect independent acceptance and verification evidence before any cost comparison. Report attempts, failures, acceptance rate, rework and interventions, then median/p95 time, cost, fresh/cache/output tokens and tool/worker counts with denominators and sample limitations. Include unsuccessful work in total cost per accepted verified change; zero accepted changes makes that ratio unavailable, and unknown usage is not zero. Guard spend and stop on budget exhaustion, mismatched arms or invalid evidence. Recommend `PERF-02`, `PERF-03` or `PERF-05` work only where matched evidence supports it. Offline findings publish without this ticket.

## Exclusions
No live call, spend, network, provider or credential use without prerecorded authorization; no duplicate authorization/gate or new promotion/default/route/schema/cache-reuse decision; no cost comparison before independent acceptance/verification evidence; no hiding failed/unsuccessful runs or cells; no unknown usage treated as zero; no total-cost-per-accepted ratio when zero changes are accepted; no winner from offline stub; no post-hoc task/check/model changes; no mismatched arms/host load; no making offline work, wave7-07 or another ticket's gate depend on this conditional comparison.

## Acceptance criteria
- [ ] Before any live call, recorded wave1-09 authorization covers owner, provider/model, task set, budget, stop limits and data handling; absent authorization, status stays blocked with zero live calls/cells and no duplicated authorization or gate.
- [ ] Existing baseline/gates are consumed; wave2-16 is referenced where applicable; predeclared acceptance checks, sample sizes and matched vanilla/harness arms use the same model, repository snapshots and comparable host load; task mapping covers every `BENCH-02` category with incomplete coverage explicit.
- [ ] Independent acceptance and verification evidence is inspected before cost metrics; reports attempts, failures, acceptance rate, rework and interventions, then median/p95 time, cost, fresh/cache/output tokens and tool/worker counts with denominators and sample limitations, including unsuccessful work in total cost per accepted verified change; zero accepted changes yields unavailable and unknown usage is never zero.
- [ ] Stop on budget exhaustion, mismatched arms or invalid evidence; recommendations are limited to PERF-02/PERF-03/PERF-05 where matched evidence supports them, with no automatic promotion; the conditional comparison never gates offline findings or a shared gate.

## Failure conditions
Any live call without prerecorded authorization or outside its scope/budget; duplicate authorization or promotion; cost comparison before acceptance/verification evidence; hidden failures/unsuccessful work; unknown usage as zero; a total-cost-per-accepted ratio with zero accepted changes; mismatched models/snapshots/host load; post-hoc task/check/model changes; or making offline work/shared gates depend on this conditional ticket.

## Validation
```sh
node tools/bench/run.mjs --list
find tools/bench/results -type f
```
Manual preflight: check wave1-09 authorization state and paste the recorded authorization reference (scope/models/tasks/budget/stop limits/data handling) before any call; verify wave7-07 pinned offline evidence and existing baseline/gates; check wave2-16 where applicable; record host load, model, snapshots and task-to-category coverage. Without authorization, make zero live calls and record blocked. Only if authorized, run the exact authorized invocation using the frozen isolation and scoring protocol for each eligible task (unsupported tasks remain unrun) and compare with `node tools/bench/summarize.mjs --compare <armA> <armB>`, inspecting acceptance and verification evidence before cost metrics and stopping on the stated limits.

## Evidence
Initial parent-spec context at `71a6ce6`: [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) remains blocked with prior structured authorizations archived/fully used, and [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) remains blocked; offline size measurements cannot close the live gate.

### Blocked record (2026-12-30; zero live calls/cells)

- **Authorization check before any live call:** [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) is still `status: blocked` and records no active live-spend authorization covering owner, allowed provider/model, task set, budget, stop limits and data handling. The six structured authorizations under `tools/bench/results/.authorization/` (`wave21-*-20261229.json`) were archived/expired on 2026-12-29; none is active on 2026-12-30T23:08Z. [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) remains `status: blocked`. No duplicate authorization, gate, or scope was invented or created.
- **Action taken:** stopped without any live model call, provider/network call, credential use, live cell, `node tools/bench/run.mjs` model run, or `summarize.mjs` live comparison; zero spend. No new files/live results/ledger entries were written under `tools/bench/results/` and no predeclaration, matched-arm comparison, acceptance evidence, or cost metrics exist because authorization is absent.
- **Offline prerequisite consumed read-only:** [wave7-07](2026-12-30-wave-7-stabilization-and-measurement-07-offline-pinned-pair.md) completed its pinned offline paired run at `1d198933f0b52f2e7b2aae715bcf67506dae149c` (vanilla 14,869 vs current-warn 31,704 first-request bytes; no winner claim; historical file preserved). That offline artifact is independent of, and cannot close, the live-spend gate.
- **Token-free validation commands run:** `node tools/bench/run.mjs --list` (exit 0; listed the task catalog and arms `vanilla, current-warn, candidate`; no cells started) and `find tools/bench/results -type f` (79 existing result/authorization files, including the preserved historical offline file; no new live cells). [wave1-09](2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) and [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) were inspected read-only.
- **Blocked reason / limitations:** missing recorded live-spend authorization through wave1-09 (provider/model, task set, budget, stop limits, data handling); no live attempts, failures, acceptance rate, rework/interventions, timing, cost, token or tool/worker counts exist, and no cost-per-accepted-change ratio is available. No `BENCH-02` category coverage was attempted or claimed, and no `PERF-02`/`PERF-03`/`PERF-05` recommendation or promotion is made.
- **Next required action:** record a valid, active, in-scope live-spend authorization through wave1-09 first; only then predeclare acceptance checks, sample sizes, task-to-`BENCH-02`-category mapping and matched vanilla/harness runs under the recorded model/snapshots/budget/stop limits, inspect independent acceptance/verification evidence before cost metrics, and stop on budget exhaustion, mismatched arms or invalid evidence. This ticket remains blocked and must not gate offline findings or shared gates.
