---
id: "uce-08"
status: ready
blocked-by: ["uce-06"]
---

# uce-08: Bound worker recovery and require takeover consent

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q5; applies Q18 suppression and Q29 degradation boundaries to worker failure.

## What to build
Classify worker failure retryability and add bounded recovery only for explicitly retryable launch/unavailability failures. Preserve the same operation/grant scope and idempotency protection; after exhaustion, stop and ask explicit user permission before parent takeover.

## Scope
- Takeover denial causes no parent execution; approval permits only the original operation scope.
- Denied, hard-host, nonretryable, cancelled, and ambiguous-external-mutation outcomes never automatically retry or reroute.
- Policy-channel staleness follows Q16 fail-closed behavior rather than becoming an ambient-authority recovery path.

## Exclusions
No unlimited retry, ambiguous mutation replay, silent parent takeover, or broader grant during recovery. Section 8's proposed one-retry default is not mandatory; tests must use an explicitly configured bound.

## Acceptance criteria
- [ ] A retryable fixture worker stops at the configured attempt bound with unchanged operation/grant scope and then presents a takeover prompt.
- [ ] Denied takeover causes no parent call; allowed takeover executes only the original scoped operation with idempotency/once-grant protection.
- [ ] Ambiguous mocked Jira failure, nonretryable failure, denial, hard-host block, and cancellation produce no automatic retry or reroute.

## Validation
Add red→green regressions at the public subagent run/plan recovery seam with a controllable fixture worker, attempt/spy counters, and mocked Jira ambiguity. Run `node --test <actual-new-test-path>` before/after implementation using a non-default configured bound to prove it is honored. Cover exhaustion, both takeover choices, parallel/retry idempotency, every nonretryable class, and stale-policy disconnect; record actual commands/results and use no real external mutation.
