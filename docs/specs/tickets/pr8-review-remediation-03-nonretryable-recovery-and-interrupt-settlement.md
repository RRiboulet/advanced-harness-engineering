---
id: "pr8-03"
status: ready
blocked-by: []
---

# pr8-03: Fix nonretryable recovery classification and interrupt settlement

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R7, R11
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
Preserve typed terminal denial/cancellation/nonretryable outcomes so declined transcript inheritance and other nonretryable failures never become launch-unavailable retries. Make interrupt confirmation deterministic: set `interrupted` synchronously before async usage capture, await/handle the supervisor callback, catch usage-capture failures, and publish settlement in a deterministic order.

## Scope / Owned files
- `.pi/extensions/subagent/index.ts` plan catch, interrupt/settlement path
- `.pi/extensions/subagent/recovery.ts` classifier
- `.pi/extensions/subagent/rpc-supervisor.ts` interrupt callback path
- Focused tests: `uce-08-bounded-worker-recovery.test.ts`, `lifecycle-interrupt.test.ts`, and any focused lifecycle settlement test needed

## Exclusions
Do not widen confirmation timeouts to hide the race, do not retry explicit denials/cancellations/hard blocks/ambiguous mutations, and do not change unrelated plan status or usage accounting semantics.

## Acceptance criteria
- [ ] With retries configured, declining transcript inheritance produces one prompt, zero retries, and zero parent reroutes; the exact declined-inheritance error is never classified as launch-unavailable.
- [ ] Explicit deny, cancellation, hard-host block, ambiguous external mutation, and ordinary settled failures classify as nonretryable; only trusted pre-side-effect launch failures remain bounded-retryable.
- [ ] During a delayed/rejected usage capture, the run enters `interrupted` synchronously and does not remain `running`; the supervisor callback is awaited and handled, with no unhandled rejection.
- [ ] Subsequent completion publishes exactly one `completed` settlement after the interrupt path, and a stress/fault-injected regression passes under concurrent lifecycle tests.

## Validation
Run from the repository root:

```sh
node --test .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/lifecycle-interrupt.test.ts
git diff --check
```

Shared-file note: `subagent/index.ts` is shared with pr8-02; coordinate hunks or serialize.
