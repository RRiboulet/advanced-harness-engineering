---
id: "uce-16"
status: ready
blocked-by: ["uce-07", "uce-08", "uce-13", "uce-15"]
---

# uce-16: Degrade cache and telemetry softly without softening denies

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q29; preserves Q5 recovery and the authorization/mode boundaries in Q1, Q8–Q9, Q20–Q21.

## What to build
Add visible soft warnings and bounded recovery for cache miss/unavailability, missing telemetry, advisory budget/progress warnings, and recoverable worker failure. Otherwise authorized ordinary work may continue uncached or with affected cost/cache metrics marked `unknown`.

## Scope
- Operational degradation must not soften an authorization deny, hard-host protection, explicit mode ceiling, nonretryable rejection, user cancellation, malformed/stale authorization, or existing hard safety limit.
- Worker recovery exhaustion follows Q5's explicit takeover prompt; missing/corrupt usage follows Q28's incomplete/unknown accounting.
- Keep cache/context and usage adapters at their existing public ownership seams.

## Exclusions
No new operational hard stop, fabricated zero/hit rate, live cache threshold, automatic denial retry, or ambiguous-mutation reroute. Authorization file/version failures remain fail-closed rather than becoming Q29 warnings.

## Acceptance criteria
- [ ] With cache disabled and then the cost reader disabled, an authorized ordinary task continues with visible degraded-status warnings and affected metrics `unknown`, not invented zeroes.
- [ ] Advisory budget/progress and recoverable worker warnings remain bounded and do not stop otherwise authorized work except at Q5's explicit takeover transition.
- [ ] A denied write, review/plan mutation, hard-host command, malformed/stale policy, nonretryable failure, and cancellation still deny/stop with their original structured behavior.

## Validation
Add red→green regressions at the public cache/usage degradation adapters together with authorization and worker-recovery seams. Run `node --test <actual-new-test-path>` before/after implementation using fixture cache/cost failures and side-effect spies. Include ordinary continuation, unknown metrics, advisory bounds, every safety-deny control, recovery exhaustion, and ambiguous mutation negative cases; record actual commands/results and do not use live cache thresholds.
