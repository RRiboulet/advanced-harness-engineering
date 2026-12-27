---
id: "SUB-11"
status: done
blocked-by: ["SUB-10"]
---

# SUB-11: Isolate scheduling decisions and plan execution

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R8
**Blocked by:** SUB-10
**Status:** done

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

- [x] Queue/concurrency decisions, pure plan dependency evaluation and worker transport are separated behind domain contracts, and planning rules have independent unit tests.
- [x] Saturating capacity with launch barriers and enqueueing additional runs causes no oversubscription or slot leaks; cancellation during launch leaves no unintended worker running.
- [x] Releasing two workers together starts only eligible work, and each eligible step starts once per allowed attempt with bounded retries.
- [x] Both stop and continue failure policies behave unchanged with failed dependencies; plan wait behavior and step ordering are preserved.
- [x] The restart/reload case from R6 (SUB-08) still passes.
- [x] R1 evidence shows scheduling/plan behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/scheduling-plan-characterization.test.ts` (4 cases) and ran it on the unchanged `1d2ffaf` tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/scheduling-plan-characterization.test.ts` → **4 passed, 0 failed** (`/tmp/sub11-characterization-before.log`). It pins saturated launch capacity and peak occupancy with queued-only extra runs, queued cancellation spawning no worker and leaving no slot leak/oversubscription, simultaneous two-slot release starting only eligible plan work once per attempt, both `stop` and `continue` policies with failed dependencies and bounded retries (two attempts max), plan wait resolution only after the terminal wave, and test-owned worker cleanup (every spawned fake child was killed or exited after harness shutdown).
- **Unit-first failure:** added `.pi/extensions/subagent/test/scheduling-plan-execution-owners.test.ts` (7 cases) and 2 `plan.test.ts` helper cases before the extracted modules/helpers existed. The focused runs failed first with `ERR_MODULE_NOT_FOUND` for `planning-execution.ts` (`/tmp/sub11-owners-before.log`) and `plan.ts` missing `abandonQueuedPlanStep` (`/tmp/sub11-plan-before.log`). After implementing them, the focused run over `plan.test.ts`, characterization and owner tests → **40 passed, 0 failed** (`/tmp/sub11-focused-after-extract.log`).
- **Extraction:** added `scheduler.ts` (87 lines, runtime) owning `launching`, `inFlightDrains`, capacity admission, cancelled-admission skip, shutdown cancellation and `waitForDrains` around the injected `WorkerTransport` contract in `domain/worker-transport.ts`; added `planning-execution.ts` (310 lines, runtime) owning ready-step launch, attempt preparation coordination, apply-advance, run settlement/cancellation, queued abandonment, plan notifications/takeover offering and reload reconciliation behind injected run/notification/role/takeover ports; added `rpc/worker-transport.ts` (66 lines, infrastructure) as the concrete `startRpcWorker` adapter composed by `index.ts`. Pure rules remain in `plan.ts`, which gains `cancelPreparedPlanStep` and `abandonQueuedPlanStep` so the two previously baseline planning-status writes now live in the planning owner. `index.ts` routes queue drains through `scheduler`, plan execution through `planning-execution`, and RPC worker starts through `rpc/worker-transport`; auth decisions, persistence order, lifecycle ownership, waiter/notification behavior and RPC protocol are unchanged.
- **Focused checks after extraction:** `node --test --test-concurrency=4` over `lifecycle-*.test.ts`, `plan.test.ts`, `scheduling-plan-*.test.ts`, `persistence-*.test.ts`, `architecture.test.ts`, `export.test.ts`, `extension-load.test.ts`, `subagent-wait.test.ts`, `rpc-supervisor.test.ts` and `rpc-supervisor-hardening.test.ts` (loadavg 1.01 at start) → **297 passed, 0 failed** (48.2s; `/tmp/sub11-focused-lifecycle.log`). This includes `lifecycle-plan-reload.test.ts` (R6 restart/reload case), `persistence-recovery.test.ts` and all new scheduling/plan cases.
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (37 production files, 96 internal edges, 0 current violations, 0 baseline entries, 0 stale/new violations; `/tmp/sub11-arch-final.txt`). `tools/subagent-architecture.baseline.json` is now empty; the previous 2 direct planning-write entries are gone. New edges stay within allowed layers: `scheduler.ts` (runtime) → `domain/worker-transport.ts`/`domain/run.ts`; `planning-execution.ts` (runtime) → `plan.ts`/`recovery.ts`/`domain/run.ts`; `rpc/worker-transport.ts` (infrastructure) → `rpc-supervisor.ts`; no module imports `index.ts` or creates a cycle.
- **Suite:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` was attempted three times under rising host load and each attempt hit one or two unrelated timing-sensitive failures that passed alone (`/tmp/sub11-takeover-rerun.log` 5/5, `/tmp/sub11-suite3-flakes-rerun.log` 28/28; the earlier failure was `orchestrator-reservations.test.ts`, re-run 35/35). Per the host-load rule I reduced concurrency: `node --test --test-concurrency=4 .pi/extensions/subagent/test/*.test.ts` (loadavg 1.02→6.12; `/tmp/sub11-suite4.log`, `/tmp/sub11-suite4-load.txt`, 16:02:17Z–16:06:39Z) → **2,373 tests, 2,373 passed, 0 failed** (261.8s). Inventory vs SUB-01 (2,195 tests, 2,194 passed plus 1 environmental fixture-cleanup timeout): +178 net cases including intervening SUB-03..10/peer additions; vs post-SUB-10 (2,360) the delta is **+13 exact SUB-11 cases** (4 characterization + 7 owner units + 2 plan helper cases), 0 removed/renamed. The same five intervening peer-renamed/merged baseline names remain absent and the duplicate fixture-cleanup failure now passes once; no SUB-11 or other unexpected missing case.
- **Hygiene:** `git diff --check` clean; `node tools/quality-gate.mjs --check syntax,validate-skills,rule-table,skills-index` passed 4/4. `node tools/branch-base.mjs` reports `wrong-base`: `origin/dev` is now `aa7f60e` while the shared branch point is `d6ea6ca`, an existing shared-checkout branch state unrelated to this ticket; no commit or push was made.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run focused launch-barrier, invocation-count, peak-occupancy, retry and failure-policy tests, repeat the restart case, and verify test-owned worker cleanup.
