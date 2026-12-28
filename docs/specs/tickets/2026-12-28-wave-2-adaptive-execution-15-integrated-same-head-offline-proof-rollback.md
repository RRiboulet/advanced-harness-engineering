---
id: "wave2-15"
status: ready
blocked-by: ["wave2-01", "wave2-05", "wave2-08", "wave2-09", "wave2-10", "wave2-12", "wave2-13", "wave2-14"]
---

# wave2-15: Prove integrated offline readiness and rollback on one HEAD

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R10
**Blocked by:** wave2-01, wave2-05, wave2-08, wave2-09, wave2-10, wave2-12, wave2-13, wave2-14
**Status:** ready
**Conflict group:** integration/gate/timing shared with all lanes (serialize last; no overlapping timed runs)

## Scope
Integrate accepted Wave 2 changes on one recorded branch/HEAD and verify `node tools/branch-base.mjs`, focused R1–R9 checks, and the integrated quality gate on that HEAD, recording revision/commands/results/host load/failures/limitations with no hidden failures. Document and verify rollback for every user-facing/default behavior (revert/disable/config restore with backups, no irreversible data loss). Keep token-free offline work unblocked by the R2 live-spend gate, candidates opt-in/disabled until explicit approval, Wave 1 P0s closed, and `BENCH-01` truthful. No default promotion.

## Exclusions
No live spend or requiring a paid run; no default promotion without authorized R3 evidence and explicit approval (wave2-17); no hidden failures/missing cells; no stale/multiple HEAD evidence; no missing/unsafe rollback; no reopening/weakening Wave 1 P0 or safety; no background/automation infrastructure.

## Acceptance criteria
- [ ] One integrated HEAD is recorded before/after with `branch-base`, focused R1–R9 groups, and `final_gate --no-cache` passing with load/failures/limitations recorded.
- [ ] Rollback for each user-facing/default behavior is documented and verified; R2 remains blocked without authorization; offline commands run without live credentials; defaults remain opt-in/disabled and Wave 1 P0s remain closed.

## Failure conditions
- Promoting a default/inventing approval/reopening P0; live gate blocking offline work; stale/multiple HEAD; missing/unsafe rollback; hidden failures/missing cells; or live spend.

## Validation
```sh
git rev-parse HEAD
node tools/branch-base.mjs
node tools/quality-gate.mjs --stage final_gate --no-cache
```
Manual: run focused R1–R9 test/offline groups without live credentials; inspect rollback notes/tests and default config values; verify no unexpected live cells; record HEAD before/after and host load.

## Evidence
_Pending — record integrated revision, commands, results, host load, rollback checks, and limitations._
