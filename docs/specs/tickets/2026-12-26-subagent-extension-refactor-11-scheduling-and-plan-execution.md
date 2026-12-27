---
id: "SUB-11"
status: ready
blocked-by: ["SUB-10"]
---

# SUB-11: Isolate scheduling decisions and plan execution

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R8
**Blocked by:** SUB-10
**Status:** ready

## What to build

Separate queue/concurrency decisions from plan dependency evaluation and worker transport. Preserve concurrency limits, retry limits, failure policies, step ordering and plan wait behavior. Keep existing pure planning rules independently testable at the planning domain boundary, and inject worker transport instead of coupling scheduling to concrete RPC/process code.

Verify capacity saturation with launch barriers and observed peak occupancy: enqueue additional runs, cancel during launch and release two workers together. No unintended worker may survive cancellation, no slot may leak or oversubscribe, and each eligible step must start once per allowed attempt. Exercise both stop and continue policies with failed dependencies and bounded retries.

Before moving scheduling or plan behavior, characterize queueing, concurrency, retries, failure policies and wait behavior. Add launch-barrier tests and failure/retry tests, watch new failure cases fail first where applicable, and keep the passing integration path plus the restart case from SUB-08.

## Scope

- Queue/concurrency scheduling and plan execution coordination currently in `.pi/extensions/subagent/index.ts`, extracted scheduling and worker-transport modules.
- Pure planning rules in `.pi/extensions/subagent/plan.ts` (dependency eligibility, retry/failure policy, step ordering) and their unit tests.
- Launch-barrier, capacity-saturation, cancellation, concurrency, retry and stop/continue policy tests.

## Exclusions

No concurrency, retry, failure-policy, step-ordering or plan-wait semantics changes. No persistence format or recovery changes (SUB-08), no lifecycle status ownership changes (SUB-09), no RPC protocol redesign (SUB-12) and no new timeout or queue feature. Do not couple pure planning rules to worker transport or persistence.

## Acceptance criteria

- [ ] Queue/concurrency decisions, pure plan dependency evaluation and worker transport are separated behind domain contracts, and planning rules have independent unit tests.
- [ ] Saturating capacity with launch barriers and enqueueing additional runs causes no oversubscription or slot leaks; cancellation during launch leaves no unintended worker running.
- [ ] Releasing two workers together starts only eligible work, and each eligible step starts once per allowed attempt with bounded retries.
- [ ] Both stop and continue failure policies behave unchanged with failed dependencies; plan wait behavior and step ordering are preserved.
- [ ] The restart/reload case from R6 (SUB-08) still passes.
- [ ] R1 evidence shows scheduling/plan behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run focused launch-barrier, invocation-count, peak-occupancy, retry and failure-policy tests, repeat the restart case, and verify test-owned worker cleanup.
