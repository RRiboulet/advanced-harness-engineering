---
id: "wave21-07"
status: ready
blocked-by: ["wave21-01", "wave21-02", "wave21-04", "wave21-06"]
---

# wave21-07: Prove integrated offline readiness, mandatory review, and rollback on a pinned HEAD

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R5, R6
**Blocked by:** wave21-01, wave21-02, wave21-04, wave21-06
**Status:** ready
**Conflict group:** integration/gate/docs/defaults shared with all lanes (serialize last; no overlapping timed runs; bench evidence read-only)

## Scope
Integrate the accepted changes from wave21-01/02/04/06 (including their transitive prerequisites wave21-03/05) and prove approval-free, token-free offline readiness on one pinned revision/HEAD. Run the focused R1–R6 checks and offline fixtures: full rendered-prompt matrix, stable bounded capability-aware guidance, actual metadata and same-model comparison gates, authorization preflight, and reservation/unknown/in-flight-overrun budget stops. Exercise mandatory review and security verification offline rather than deferring them to live spend. Verify production defaults remain `mode: "warn"` and `adaptiveGuidance: false`; policy authorization, permissions, worker ceilings, mandatory review/security, quality gates, and P0 closures are unchanged. Document and verify opt-in/reversible rollback (unset `PI_HARNESS_ADAPTIVE=1`, revert the commit, or restore config backups without deleting evidence). Record pinned revision, commands, results, host load, failures, and limitations; preserve dirty tickets and untracked `tools/bench/results/pilot-*` evidence. Keep the partial 5-cell pilot from being claimed as an efficiency verdict and keep full Wave 2/default promotion unapproved, consistent with [wave2-15](2026-12-28-wave-2-adaptive-execution-15-integrated-same-head-offline-proof-rollback.md), [wave2-16](2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md), and [wave2-17](2026-12-28-wave-2-adaptive-execution-17-explicit-default-promotion-approval.md).

## Exclusions
No live spend, provider/model/network calls, credentials, or live result cells; no dependence on a paid run or new live authorization. No default promotion or invented approval/efficiency verdict. No weakening safety, permissions, worker ceilings, mandatory review/security, or quality gates. No deleting/rewriting dirty tickets or untracked pilot evidence. No stale/multiple HEAD evidence, hidden failures, or untested rollback. No reopening Wave 1 P0s or running the full 12-category grid.

## Acceptance criteria
- [ ] One pinned revision/HEAD is recorded with focused R1–R6 offline tests/fixtures, mandatory offline review/security exercise, clean diff/link checks, and no live spend or authorization requirement.
- [ ] Production defaults stay `mode: "warn"` and `adaptiveGuidance: false`; safety/authorization/permissions/worker ceilings/review/quality gates are unchanged; rollback paths are documented and verified without deleting evidence; dirty tickets and untracked pilot files remain intact and are not claimed as full/efficiency evidence.
- [ ] Evidence records revision, commands, results, host load, failures, limitations, and confirms no default promotion or full Wave 2 acceptance.

## Failure conditions
- Live calls/spend occur or offline proof depends on live authorization/credentials.
- Defaults, safety, permissions, worker ceilings, review/security, or quality gates change or weaken without approval.
- Rollback is missing, unsafe, or deletes evidence; dirty tickets or pilot evidence are deleted/rewritten; hidden failures or stale/multiple HEAD are reported.
- Partial/mixed 5-cell pilot is claimed as an efficiency verdict, full Wave 2 acceptance, or a reason to promote defaults.

## Validation
```sh
git rev-parse HEAD
node tools/branch-base.mjs
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
node tools/quality-gate.mjs --stage final_gate --no-cache
node tools/bench/run.mjs --list
```
Manual: inspect rendered prompts/defaults/rollback notes and mandatory review/security exercise; run only offline stubs/fixtures; verify `git status --short` preserves dirty tickets and untracked pilot files; confirm no live command/cell and no promotion/approval claim.

## Evidence
_Pending — record pinned HEAD, commands, results, host load, failures, limitations, default/safety checks, rollback verification, and preserved-evidence check._
