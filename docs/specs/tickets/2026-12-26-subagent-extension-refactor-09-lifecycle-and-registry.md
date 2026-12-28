---
id: "SUB-09"
status: done
blocked-by: ["SUB-07", "SUB-08"]
---

# SUB-09: Centralize lifecycle ownership and track worker occupancy

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R7
**Blocked by:** SUB-07, SUB-08
**Status:** done

## What to build

Introduce one lifecycle service that validates transitions and exclusively owns run-status mutation. The registry tracks run identity; the worker owner owns live worker handles and transcript occupancy. Expose separate answers for wait completion and worker occupancy so callers cannot confuse an interrupted wait result with a free worker slot.

Interrupting a live run must return the interrupted result to a wait while the worker still occupies its slot and its transcript remains unavailable to a second process. A rejected prompt must not mark the run running. A successful steering prompt reuses the same worker. Waiters and notifications observe transitions without mutating run status; their dedicated extraction follows in SUB-10.

Before moving lifecycle code out of the factory closure, characterize transitions, interrupt settlement order and ownership answers on the current code. Add tests with controlled prompt responses and overlapping observations, watch new failure cases fail first where applicable, and keep a passing integration path.

## Scope

- Run-status lifecycle transitions currently in `.pi/extensions/subagent/index.ts`, lifecycle service extraction and `status.ts` display classification boundary (display classification remains separate).
- Run registry identity tracking and worker owner tracking of live handles and transcript occupancy.
- Prompt/steering start, rejection and interrupt settlement paths, plus focused lifecycle/worker tests.

## Exclusions

No waiter/notification extraction or notification suppression rewrite (SUB-10). No scheduling/concurrency queue logic (SUB-11), RPC transport/protocol split (SUB-12), persistence format changes (SUB-08) or presentation changes (SUB-05). Do not let waiters, notifications, status classification or presentation mutate run status. Do not change prompt/steering semantics or cleanup policy.

## Acceptance criteria

- [x] One lifecycle service validates transitions and is the only owner of run-status mutation; the registry tracks run identity and the worker owner separately tracks live handles and transcript occupancy.
- [x] Separate observable answers report wait completion and worker occupancy.
- [x] After interrupting a live run, the wait returns the interrupted result while the worker still occupies its slot and a second process cannot open its transcript.
- [x] A rejected prompt does not mark the run running; a successful steering prompt reuses the same worker.
- [x] `status.ts` remains a display classifier and no waiter/notification path mutates run status.
- [x] R1 evidence shows lifecycle/interrupt behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/lifecycle-ownership.test.ts` and verified it on a detached worktree at pre-SUB-09 `HEAD` (`6ff3fd7`) with the test file copied in: `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-ownership.test.ts` → 2 passed, 0 failed; combined with existing `lifecycle-characterization`, `lifecycle-interrupt`, `lifecycle-handoff` and `status` (`--test-concurrency=2`) → 43 passed, 0 failed (`/tmp/sub09-precheck.log`). Cases pin overlapping waits resolving on interrupt while the child stays alive, holds its concurrency slot, leaves the queued run queued and refuses a second process on its transcript; and controlled prompt responses where a rejected prompt leaves the run `interrupted` and a successful steering prompt reuses the same RPC child.
- **Lifecycle, registry and worker owner extraction:** added `lifecycle.ts` (validated transition table + sole `RunRecord.status` mutator; `isWaitComplete` and `isSettled` separate), `registry.ts` (per-instance `id -> RunRecord` identity registry), and `worker-owner.ts` (live RPC handles, transcript claims, transcript/run-dir occupancy and `occupancy` answer separated from wait completion). `domain/run.ts` now owns pure `isTerminal`/`holdsChild`; `status.ts` remains display-only (compatibility re-export). `index.ts` routes all 14 prior run-status writes through the lifecycle service, replaces `rpcHandles`/`reservedResumes` with worker-owner operations, and leaves only the 2 out-of-scope planning `step.status` writes in the architecture baseline.
- **Focused tests after extraction:** `node --test --test-concurrency=2` over `lifecycle-ownership`, `lifecycle-service`, `lifecycle-characterization`, `lifecycle-interrupt`, `lifecycle-handoff`, `lifecycle-failures`, `lifecycle-shutdown`, `lifecycle-result`, `lifecycle-launch`, `status`, `architecture`, `export`, `extension-load`, `finalize-notify` → **150 passed, 0 failed** (`/tmp/sub09-stale-focused.log`).
- **Review follow-up — stale failure callback (SUB09-STALE-FAILURE):** added a barrier regression in `lifecycle-failures.test.ts` that pauses the first usage capture after `child.exitWith(1)`, cancels the run, releases the capture, and asserts the cancelled run keeps its status, error, `finishedAt`, `failure` and `report` clean. Verified the regression failed before the fix (`/tmp/sub09-stale-before.log`: stale error overwrite) and passes after guarding rejected lifecycle transitions in `markRunFailed`, `markRunFailedOnRecoverySetup`, `finalizeRun` and `cancelRunRecord`. `onUnexpectedExit` still detaches the worker and drains the queue; other `lifecycle.*` call sites were checked and already guard their transitions or run under non-terminal preconditions.
- **Architecture:** `node tools/subagent-architecture.mjs` → PASS (31 production files, 0 run-status lifecycle violations, 2 remaining out-of-scope planning `step.status` baseline entries updated to `index.ts:4393` and `index.ts:4462`, baseline shrunk from 16 to 2, 0 new/stale violations; `/tmp/sub09-stale-arch.txt`).
- **Suite:** fresh `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 1.62 at start; `/tmp/sub09-stale-suite.log`, `/tmp/sub09-stale-suite-load.txt`) → **2,349 tests, 2,349 passed, 0 failed** (270.2s). Inventory vs SUB-01 baseline (2,195): +154 net cases, including SUB-09's 6 new cases (2 characterization + 3 lifecycle/registry/worker unit cases + 1 cancellation-during-failure-usage-capture regression) and intervening SUB-03..08/peer additions. Six old baseline test-name occurrences are absent from the fresh output because intervening peers renamed/merged five of those tests and the sixth was the duplicate failure report of `first fixture cleanup failure`, which now passes once; no SUB-09-related case is missing.
- **Hygiene:** `git diff --check` clean; `node tools/branch-base.mjs` reports the branch descends from `origin/dev` (`d6ea6ca`). No commit or push.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run focused lifecycle/interrupt/steering tests with controlled prompt responses, checking worker occupancy and transcript access using isolated session directories and test-owned cleanup.
