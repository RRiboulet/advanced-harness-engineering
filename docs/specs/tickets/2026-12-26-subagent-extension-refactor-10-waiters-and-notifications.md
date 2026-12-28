---
id: "SUB-10"
status: done
blocked-by: ["SUB-09"]
---

# SUB-10: Observe lifecycle transitions for waiters and notifications

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R7, R4
**Blocked by:** SUB-09
**Status:** done

## What to build

Extract waiter and notification handling so both observe lifecycle transitions without mutating run status. Preserve wait results, waiter resolution ordering and existing notification suppression rules. Overlapping waiters and duplicate completion delivery must resolve the correct waiter once and obey suppression; no stale activity may wake the parent or settle a run.

Preserve observed ordering when moving awaits, especially where interrupt currently waits for the RPC result before status, announcement state, persistence and widget refresh change. Use controlled prompt responses, overlapping waiters and deterministic barriers rather than timing-sensitive repetitions.

Before moving waiter/notification behavior, characterize wait results, duplicate completion delivery, notification suppression and interrupt ordering at the existing boundary. Add controlled failure cases first, watch them fail where applicable, and keep a passing integration path.

## Scope

- Waiter registration/resolution and completion notification paths currently in `.pi/extensions/subagent/index.ts` and extracted waiter/notification modules.
- Announcement state, notification suppression records and ordering around interrupt settlement.
- Focused tests with overlapping waiters, duplicate/out-of-order completion delivery, stale activity and controlled prompt responses.

## Exclusions

No lifecycle status ownership move (SUB-09), no scheduling/plan execution changes (SUB-11), no RPC protocol split or transport redesign (SUB-12) and no presentation redesign (SUB-05). Do not change wait result shapes, notification suppression policy or interrupt ordering. Waiters/notifications must not mutate run status.

## Acceptance criteria

- [x] Waiter and notification code observes lifecycle transitions and never mutates run status.
- [x] Overlapping waiters receiving concurrent or duplicate completion delivery resolve the correct waiters once each, with existing notification suppression honored.
- [x] Moving interrupt/waiter awaits preserves observed ordering for run status, announcement state, persistence and widget refresh; no extra timer or callback re-settles a wait.
- [x] Stale activity and duplicate completions do not wake the parent, settle a run or override interruption.
- [x] Wait completion and worker occupancy remain distinct observable answers after the extraction.
- [x] R1 evidence shows waiter/notification behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/lifecycle-waiters-notifications.test.ts` (6 cases) and ran `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-waiters-notifications.test.ts` on the original `d255b68` code → **6 passed, 0 failed**. It pins overlapping run waiters under out-of-order duplicate completion delivery and notification suppression; one aborted overlapping waiter keeping the other's claim; overlapping plan waiters under out-of-order step settlement; interrupt settlement ordering (status before usage capture; persistence before announcement; announcement before waiter resolution and widget refresh) plus stale activity and repeated interrupt confirmation authority; controlled prompt response gating for rejected and successful resume (status/announcement/persistence/snapshot/widget change only after the response, rejected prompt preserves suppression); and pending completion notification dedup during an active parent turn.
- **Unit-first failure:** added `.pi/extensions/subagent/test/lifecycle-waiter-notification-owners.test.ts` (5 cases) before the owners existed; the focused run failed with `ERR_MODULE_NOT_FOUND` for `.pi/extensions/subagent/notifications.ts` (`waiters.ts` import also missing). After extraction, the first notification-owner implementation inverted the terminal guard in `releaseUnsettledClaim`; the unit test failed with `wait_claimed` instead of `unconsumed` for a running run, and the owner was corrected to preserve the original terminal-only guard.
- **Owner extraction:** added `waiters.ts` (owns `settleWaiters`, `planWaiters`, `endWaiters`, registrations/cleanup, overlap/abort/timeout/end resolution and plan waiters) and `notifications.ts` (owns `deliveryState` wait claims/consumption, pending-turn ids and `agentBusy`, operational-warning suppression, `announcedRuns`/`announcedPlans`, completion messages/review entries and run/plan/snapshot event publication). Both observe transitions and never mutate `RunRecord.status`; `index.ts` supplies persistence, widget refresh, formatting and event-host callbacks and keeps lifecycle transitions and interrupt/prompt ordering in place. No RPC, scheduling, persistence-format, presentation or lifecycle-owner behavior changed.
- **Focused checks after extraction:** `node --test --test-concurrency=1` over the two SUB-10 files → **11 passed, 0 failed**. A 21-file focused run over the new cases and `lifecycle-characterization`, `lifecycle-ownership`, `lifecycle-service`, `lifecycle-interrupt/result/failures/shutdown/plan*/widget`, `subagent-wait`, `finalize-notify`, `orchestrator-events`, `orchestrator-park-lifecycle`, `architecture`, `export` and `extension-load` (`--test-concurrency=2`) → **201 passed, 0 failed** (`/tmp/sub10-focused.log`; loadavg 0.48 at start).
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (33 production files, 86 internal edges, 0 new/stale violations; only the same 2 out-of-scope planning `step.status` baseline entries, refreshed to `index.ts:3899` and `index.ts:3968`; `/tmp/sub10-arch.txt`). `waiters.ts` and `notifications.ts` are runtime modules with no cycles, no entry-point import and no direct run-status write; `waiters.ts` has no run/plan mutation, and `notifications.ts` mutates only delivery/announcement/suppression state.
- **Suite:** fresh `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 0.53 at start, 7.01 at end; `/tmp/sub10-suite.log`, 14:37:44Z–14:42:21Z) → **2,360 tests, 2,360 passed, 0 failed** (277.1s). Inventory vs post-SUB-09 (2,349): **+11 exact SUB-10 cases** (6 characterization + 5 owner unit), 0 removed/renamed. Vs SUB-01 baseline (2,195 tests, 2,194 passed plus 1 environmental fixture-cleanup timeout): +165 net cases including intervening SUB-03..09/peer additions; the same five intervening peer-renamed/merged baseline names remain absent and the duplicate failure report now passes once; no SUB-10 or other unexpected missing case.
- **Hygiene:** `git diff --check` clean; `node tools/branch-base.mjs` reports the branch descends from `origin/dev` (`d6ea6ca`). No commit or push.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused overlapping-waiter, duplicate-completion, suppression and interrupt-ordering tests using controlled RPC peers/barriers and isolated session directories; inspect notification records and worker cleanup.
