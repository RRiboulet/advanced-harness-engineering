---
id: "SUB-12"
status: ready
blocked-by: ["SUB-09"]
---

# SUB-12: Decompose RPC responsibilities without changing the protocol

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R9, R7
**Blocked by:** SUB-09
**Status:** ready

## What to build

Split the RPC supervisor into clear responsibilities: worker coordination, process lifetime, JSONL transport, message contracts, activity tracking and settlement. RPC settlement reports outcomes to the lifecycle service; it must not become a second owner of run state. Preserve the wire message protocol and existing shutdown policy.

Drive a test-owned controlled child through a successful exchange, split and combined JSONL frames, early exit and a race between final result and exit; compare outcomes with characterization tests. Shut down while callbacks are pending and verify no timer re-arms, no duplicate settlement occurs, and only workers permitted by the existing shutdown policy remain. Ensure termination does not force the test runner to exit.

Before splitting `rpc-supervisor.ts`, characterize the RPC cases and pending-callback shutdown behavior. Add controlled-child RPC tests, watch new failure cases fail first where applicable, and keep a passing integration path.

## Scope

- `.pi/extensions/subagent/rpc-supervisor.ts` responsibility decomposition and its boundary with the lifecycle service.
- RPC message contracts, JSONL frame handling, process lifetime/termination, activity tracking and settlement.
- Existing RPC harness/tests (`rpc-harness.ts`, `rpc-supervisor.test.ts`, `rpc-supervisor-hardening.test.ts`, runtime usage/RPC tests) expanded where needed for controlled child cases.

## Exclusions

No RPC wire message or protocol changes, no lifecycle state ownership duplication, no new shutdown policy and no orchestration framework. Do not leave orphaned test workers or force the test runner to exit. No storage, scheduling or presentation changes.

## Acceptance criteria

- [ ] Worker coordination, process lifetime, JSONL transport, message contracts, activity tracking and settlement are separated behind domain contracts; the SUB-02 graph reports no new violations.
- [ ] RPC settlement reports outcomes to the lifecycle service rather than mutating run status as a second owner.
- [ ] Controlled child processes match characterization for a successful exchange, split and combined JSONL frames, early exit, and a final-result/exit race.
- [ ] Shutdown with pending callbacks does not re-arm a timer, settle twice or leave workers other than those allowed by existing shutdown policy.
- [ ] Test-owned child processes terminate cleanly without forcing the test runner to exit.
- [ ] R1 evidence shows RPC behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the controlled-child RPC exchange, framing, exit-race and pending-callback shutdown tests; verify worker termination and that the runner exits normally.
