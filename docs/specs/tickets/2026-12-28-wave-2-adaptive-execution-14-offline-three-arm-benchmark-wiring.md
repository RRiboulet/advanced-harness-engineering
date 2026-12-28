---
id: "wave2-14"
status: ready
blocked-by: ["wave2-02", "wave2-03", "wave2-04", "wave2-06"]
---

# wave2-14: Wire the offline three-arm benchmark and candidate arm

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R3
**Blocked by:** wave2-02, wave2-03, wave2-04, wave2-06
**Status:** ready
**Conflict group:** shared tools/bench runner/tasks/results/summarize (serialize with wave2-02/03/04/16)

## Scope
Wire the adaptive candidate arm into the token-free benchmark alongside vanilla (`--arm vanilla`/`--vanilla`) and current `warn` arms using wave2-03's 12-category task set, wave2-04's paired scoring and failed-cell retention, wave2-02's offline gate, and wave2-06's candidate guidance interface. All three arms use an identical paired protocol (same model, clean snapshot, prompt, permissions, acceptance check, recorded host load), acceptance first then efficiency; candidate uses a recorded paired revision or explicit reversible configuration. Offline localhost stub/dry-run must not require a paid live run.

## Exclusions
No live model/provider/network/token spend, credentials, or live result cells; no paid-run requirement for offline work; no changing tasks/checks/models/prompts/permissions between arms; no hiding failures/timeouts or missing cells; no default promotion; no new benchmark platform/schema beyond `tools/bench`; no proposed thresholds as commitments.

## Acceptance criteria
- [ ] Token-free `--list`/`--dry-run`/localhost-stub wiring covers all three arms and all 12 categories/tasks with arm/config/revision/snapshot/prompt/check/load recorded.
- [ ] Summarize comparison reports no missing changed cells and retains failed/timeout/blocked cells; acceptance precedes efficiency; candidate remains opt-in/reversible with no live spend.

## Failure conditions
- Live call/spend, missing arm/category/cell, mismatched protocol, hidden failures/timeouts, efficiency before acceptance, default promotion, requiring a paid run for offline, or post-hoc task/check changes.

## Validation
```sh
node tools/bench/run.mjs --list
node tools/bench/run.mjs --state <arm> --arm <harness|vanilla> --tasks <tasks> --models <offline-model> --dry-run
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts tools/bench/skills.test.mjs
node tools/bench/summarize.mjs --compare <armA> <armB>
```
Manual: clean-clone dry-run each arm/task without spend; inspect committed task/protocol coverage for all 12 categories; confirm no live cells; absent live authorization, record blocked live state.

## Evidence
_Pending — record revision, commands, arm/cell coverage, results, and limitations._
