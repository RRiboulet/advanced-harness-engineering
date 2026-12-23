---
id: "pr8-06"
status: ready
blocked-by: []
---

# pr8-06: Route locked-skill denials through structured rejection and suppression

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R16
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
The locked user-only skill branch in `evaluateInvariants` currently returns a plain block. Route it through the existing structured decision/rejection-presentation path so it carries `source`, `decidedBy`, `retryable: false`, a safe `remedy`, and a stable secret-free `equivalenceKey`, logs a rejection record, and suppresses equivalent repeated attempts with a count.

## Scope / Owned files
- `.pi/extensions/orchestrator/policy.ts` locked-skill invariant branch
- `.pi/extensions/orchestrator/rejection-suppression.ts` only if needed for stable decision construction
- Focused tests: `uce-05-live-policy-and-rejection-suppression.test.ts`, `uce-12-workflow-skill-activation.test.ts`

## Exclusions
Do not change user-only skill discovery, workflow state transitions, lock semantics, or unrelated invariants. Do not reroute a locked-skill attempt to another skill or tool.

## Acceptance criteria
- [ ] A locked-skill denial returns structured `source` (workflow or correct decision source), `decidedBy`, `retryable: false`, `remedy`, and a stable secret-free `equivalenceKey`.
- [ ] The denial produces a rejection log entry and equivalent repeated attempts in the same workflow/repo/operation scope produce one visible rejection plus a recorded suppression count, with no side effect or reroute.
- [ ] Changing workflow, skill, or operation scope is evaluated independently; direct and codemode paths use the same contract.
- [ ] Existing workflow activation tests and rejection-suppression tests remain green.

## Validation
Run from the repository root:

```sh
node --test \
  .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts \
  .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts
git diff --check
```

Shared-file note: `policy.ts` is shared with pr8-01/02/04/05/08/14. Coordinate hunks or serialize.
