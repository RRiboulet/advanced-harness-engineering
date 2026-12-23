---
id: "pr8-02"
status: ready
blocked-by: []
---

# pr8-02: Bind approved parent takeover to the original operation scope

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R6
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
Replace the prompt-only parent takeover handoff with an operation-bound parent turn. The approved takeover message must carry the request identity; `before_agent_start` must bind that exact request to the run; the central policy layer must intersect parent operations with the original operation ID, repo, role, mode, tools, capabilities, and idempotency key. Record success only after the scoped execution completes.

## Scope / Owned files
- `.pi/extensions/subagent/index.ts` takeover request/approval/execution path
- `.pi/extensions/orchestrator/policy.ts` only for the scoped takeover authorization binding
- Focused tests: `uce-08-bounded-worker-recovery.test.ts`, `lifecycle-plan.test.ts`

## Exclusions
Do not add a new executor tool or subagent runner unless the operation-bound parent turn cannot satisfy acceptance. No prompt-only handoff, no broad prompt rewrite, no changes to unrelated recovery classification or plan idempotency.

## Acceptance criteria
- [ ] An approved takeover binds only the approved custom-message request to the parent run; an unrelated custom message cannot inherit takeover scope.
- [ ] The parent cannot execute outside the original tools, capabilities, role, mode, or repo while the takeover scope is active.
- [ ] Denying takeover causes zero parent execution. Approving once executes at most once for the same request; replay of the same approved request is idempotent.
- [ ] Success is recorded only after the scoped operation actually runs or completes, not at message delivery.
- [ ] The regression compares the production takeover path with the existing injected replacement; if the installed Pi event surface cannot bind the scope, stop and report the exact API blocker rather than widening the design.

## Validation
Run from the repository root:

```sh
node --test \
  .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts \
  .pi/extensions/subagent/test/lifecycle-plan.test.ts
git diff --check
```

Shared-file note: `subagent/index.ts` is shared with pr8-03; `policy.ts` is shared with pr8-01/04/05/06/08/14. Coordinate hunks or serialize.
