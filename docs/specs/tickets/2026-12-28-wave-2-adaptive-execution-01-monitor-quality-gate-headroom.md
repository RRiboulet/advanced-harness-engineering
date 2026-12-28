---
id: "wave2-01"
status: ready
blocked-by: []
---

# wave2-01: Monitor quality-gate runtime headroom without raising the timeout

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R1
**Blocked by:** None
**Status:** ready
**Conflict group:** quality-gate timing/config (serialize with wave2-15)

## Scope
Track reproducible full-suite test count, runtime, and margin against the retained 240s `pi-subagent-tests` timeout under recorded host load, keeping `CONS-04` Done and `require_executed_tests` intact. Document growth or the proposed >216s observation trigger (proposal only, not an accepted commitment) and follow the CONS-04 measured-fix procedure before any action.

## Exclusions
No reopening or weakening `CONS-04`; no timeout increase (such as 900s) as a fix without fresh reproducible evidence; no treating timeout/cancellation as pass; no test/concurrency changes to beat a limit; no live credentials; no executed-test/quality-gate contract changes.

## Acceptance criteria
- [ ] Evidence records revision, host load, commands, counts, duration, failures, limitations, and margin against the 229.5–235.6s record; `.agent/quality.yaml` keeps `pi-subagent-tests` at 240s with `require_executed_tests`.
- [ ] Any suite growth or proposed >216s observation trigger is documented as observation-only pending acceptance; no timeout, cancellation, or regression is hidden.

## Failure conditions
- Reopening/weakening `CONS-04`, raising the timeout as an unmeasured fix, treating a timeout/cancellation as pass, or comparing unrecorded/incomparable host loads.

## Validation
```sh
cat /proc/loadavg
node tools/quality-gate.mjs --list
node tools/quality-gate.mjs --check pi-subagent-tests --no-cache --json
```
Manual: inspect `.agent/quality.yaml`; compare counts/pass/fail/cancelled/skipped/duration/load against the recorded evidence; optionally run `timeout 600 node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` at recorded load.

## Evidence
_Pending — record revision, commands, results, host load, and limitations._
