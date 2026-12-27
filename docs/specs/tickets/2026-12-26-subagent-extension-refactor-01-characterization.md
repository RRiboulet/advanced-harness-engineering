---
id: "SUB-01"
status: done
blocked-by: []
---

# SUB-01: Characterize the extension before moving behavior

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R1
**Blocked by:** None
**Status:** ready

## What to build

Record the current behavior of the registered subagent extension at the boundaries the migration will touch, before any production code moves. Capture a before-migration inventory of every case discovered by **Suite** and its result, plus the public lifecycle behavior and durable effects that each later move must preserve.

Exercise a registered extension through the lifecycle harness for launch, status, wait, interrupt, resume, cancel and clean. Compare success and refusal results, emitted events and files written. Include existing public import consumers and orchestrator integration so characterization covers more than the factory shape.

Add missing characterization cases first, in discoverable test files. Use isolated session directories, controlled RPC peers and deterministic barriers or clocks for races. Bound all waits and clean up only test-owned workers. Keep the passing integration path intact throughout migration.

Honor R1 before every later move: if an agreed invariant fails on the original code, record the discrepancy with a reproducible case and resolve it through a separate scope decision rather than silently changing the contract.

## Scope

- `.pi/extensions/subagent/test/` characterization cases and support harnesses for the registered extension, public imports, orchestrator integration and lifecycle actions.
- Recorded **Suite** case inventory and results for the pre-migration tree, including tests that are not behavioral subagent coverage.
- Isolated session directories, controlled RPC peers, deterministic barriers/clocks and test-owned worker cleanup used by those cases.

## Exclusions

No production refactoring or behavior changes in this ticket. Do not reorganize unrelated repository/harness checks or count their files as behavioral coverage. Do not silently fix a failing agreed invariant; record it as a separate discrepancy. Do not require live credentials, external mutations or timing-sensitive sleeps.

## Acceptance criteria

- [x] The pre-migration **Suite** command has a recorded case inventory and result set that later phases can compare against, accounting explicitly for moved or added cases.
- [x] A registered extension driven through the lifecycle harness covers launch, status, wait, interrupt, resume, cancel and clean, comparing success and refusal results, events and files.
- [x] Existing public import consumers and orchestrator integration are covered rather than only the factory/`__test__` shape.
- [x] Missing characterization cases are added before extraction; race cases use isolated sessions, controlled RPC peers and deterministic barriers/clocks with bounded waits and test-owned cleanup only.
- [x] Any agreed invariant that fails on the original code is recorded and reproduced separately, without changing the contract in this ticket.

## Evidence

- Pre-change **Suite** inventory/results (before the added characterization cases): `/tmp/subagent-suite-before.txt` and `/tmp/subagent-suite-before-cases.txt` — 2,183 tests, 2,182 passed, 1 failed (`todos-tool.test.ts:737` first-fixture-cleanup case, 10,216 ms). The same test passes alone in 2.0–2.1 s (`/tmp/todos-tool-alone.txt`, 50/50; targeted recheck `/tmp/todos-tool-cleanup-flake-recheck.log`, 1/1 in 2.1 s), so the Suite failure is a concurrency/host-load wall-clock timeout in an unrelated harness check, not a product invariant failure. It is recorded here as environmental and is not silently fixed or used to change production behavior.
- Post-characterization **Suite** inventory/results with this ticket's 3 lifecycle cases plus SUB-02's 9 architecture cases: `/tmp/sub01-suite-final.txt` and `/tmp/sub01-suite-final-cases.txt` — 2,195 tests, 2,194 passed, the same 1 environmental timeout failure. Difference from the pre-change baseline: +12 cases (3 SUB-01 + 9 SUB-02), 0 new failures.
- Added characterization: `.pi/extensions/subagent/test/lifecycle-characterization.test.ts` (reuses the isolated fake-RPC/lifecycle harness). Focused command `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-characterization.test.ts` → 3 passed, 0 failed. It covers:
  - registered launch refusals (empty task, missing cwd) with no worker spawned and no `runStarted`; successful launch with one child spawn, worker role env, `runStarted`, persisted run record, run dir, status list/inspect/unknown-id refusal; wait completion with result/output/report artifact, `runSettled` once, wait claim suppression and invalid wait refusals;
  - interrupt while a queued run waits behind it, wait returning interrupted while the worker keeps its slot/transcript, refused resume while live, successful steer reusing the same child, cancel killing the worker and freeing the queue, duplicate/unknown cancel refusals, settled event ordering, and `subagent_clean` file deletion/skip behavior;
  - public imported exports/constants/`__test__` shape, usage/normalizer re-export parity with `usage.ts`, wait-ref parity with `orchestrator/events.ts`, and orchestrator `subagentDispatch` integration emitting `runStarted`/`runSettled` with the run record persisted.
- Characterization finding recorded without changing production behavior: an initially launched run publishes `runStarted` from `startRun` before `drainQueue` admits it, so the initial `runStarted` payload status is `"queued"` while the persisted record immediately after launch is `"running"`. The characterization test asserts this observed sequence (the earlier draft expectation of `"running"` was a test assumption error, not an agreed-contract failure).
- Test-owned cleanup: characterization uses `withHarness`/`withTempAgentDir` isolated agent/session directories, fake RPC children only, bounded `waitFor`/tool timeouts, and harness shutdown; no test forces the runner to exit.

## Validation

Run from the repository root with the dependencies and host-load rules in [testing.md](../../harness/testing.md), before migration:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Record the discovered case count/results and the focused characterization commands added by this ticket. Re-run the same commands after each later phase and compare results explicitly.
