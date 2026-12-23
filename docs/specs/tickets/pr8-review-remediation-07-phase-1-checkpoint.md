---
id: "pr8-07"
status: blocked
blocked-by: ["pr8-01", "pr8-02", "pr8-03", "pr8-04", "pr8-05", "pr8-06"]
---

# pr8-07: Verify the Phase 1 remediation checkpoint

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** Phase 1 checkpoint verification only; product requirements are owned by pr8-01 through pr8-06
**Phase:** 1 checkpoint
**Blocked by:** pr8-01, pr8-02, pr8-03, pr8-04, pr8-05, pr8-06
**Status:** blocked

## What to build
Run the Phase 1 focused integration after all Phase 1 tickets land. Confirm the reproduced P1/CI blockers are fixed, the interrupt lifecycle path is deterministic, and no Phase 1 ticket changed unrelated public behavior. This is a checkpoint, not the final R21 combined-head gate.

## Scope / Owned files
No production changes are owned by this ticket. Evidence may be recorded in this ticket file; any required fix returns to its owning ticket.

## Exclusions
Do not claim R21 or Phase 2 completion. Do not run or merge unrelated UCE-19/UCE-20 work or cut a release.

## Acceptance criteria
- [ ] All Phase 1 focused suites pass on the combined Phase 1 head: authorization/roles, takeover, recovery/interrupt, workflow confirmation, structural catalog/startup, and locked-skill rejection.
- [ ] `node --test --test-concurrency=8 .pi/extensions/subagent/test/lifecycle-interrupt.test.ts` passes without widened timeout windows.
- [ ] The Phase 1 diff passes `git diff --check` and contains no Phase 2-only changes or out-of-scope UCE-19 cleanup.
- [ ] Any failure is routed back to its owning Phase 1 ticket; Phase 2 remains blocked on this checkpoint.

## Validation
Run from the repository root after all Phase 1 tickets are merged into the branch:

```sh
node --test \
  .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts \
  .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts \
  .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts \
  .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts \
  .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts \
  .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts \
  .pi/extensions/subagent/test/web-search.test.ts \
  .pi/extensions/subagent/test/codemode-catalog.test.ts \
  .pi/extensions/subagent/test/orchestrator-policy.test.ts \
  .pi/extensions/subagent/test/lifecycle-plan.test.ts \
  .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts

node --test --test-concurrency=8 \
  .pi/extensions/subagent/test/lifecycle-interrupt.test.ts

git diff --check
```
