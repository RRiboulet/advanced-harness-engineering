---
id: "SUB-12"
status: done
blocked-by: ["SUB-09"]
---

# SUB-12: Decompose RPC responsibilities without changing the protocol

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R9, R7
**Blocked by:** SUB-09
**Status:** done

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

- [x] Worker coordination, process lifetime, JSONL transport, message contracts, activity tracking and settlement are separated behind domain contracts; the SUB-02 graph reports no new violations.
- [x] RPC settlement reports outcomes to the lifecycle service rather than mutating run status as a second owner.
- [x] Controlled child processes match characterization for a successful exchange, split and combined JSONL frames, early exit, and a final-result/exit race.
- [x] Shutdown with pending callbacks does not re-arm a timer, settle twice or leave workers other than those allowed by existing shutdown policy.
- [x] Test-owned child processes terminate cleanly without forcing the test runner to exit.
- [x] R1 evidence shows RPC behavior was characterized before extraction and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/rpc-decomposition-characterization.test.ts` (5 cases) and ran it on the unchanged pre-extraction tree (`b57942a`): `node --test --test-concurrency=1 .pi/extensions/subagent/test/rpc-decomposition-characterization.test.ts` → **5 passed, 0 failed** (`/tmp/sub12-characterization-before.log`). It drives test-owned real child processes for a successful exchange and clean termination, split/combined JSONL frames including a mid-UTF-8 byte split and U+2028, early exit with stderr tail, and the final-result/exit race (settles once, no unexpected exit); a controlled fake peer covers shutdown while `onSettled` is pending (no timer re-arm, one settlement, one cleanup report, no duplicate settlement after callback release).
- **Unit-first failure and owner units:** added `.pi/extensions/subagent/test/rpc-owners.test.ts` (8 cases) before the extracted modules existed; the focused run failed first with `ERR_MODULE_NOT_FOUND` for `rpc/failure-state.ts` (`/tmp/sub12-owners-before.log`). After extraction `node --test --test-concurrency=1 .pi/extensions/subagent/test/rpc-decomposition-characterization.test.ts .pi/extensions/subagent/test/rpc-owners.test.ts` → **13 passed, 0 failed** (`/tmp/sub12-new-tests-after-clean.log`). New owner tests cover JSONL parser split/combined/CRLF/malformed/oversized frames, transport request correlation and close rejection, stream journal sequencing/sanitization/flush, usage accumulation and aggregate replacement, settlement gate once/cancel and payload redaction/failure/maxTurns, failure-state snapshot flags, and settled activity summary merging.
- **Extraction:** `rpc-supervisor.ts` is now a 26-line compatibility facade re-exporting the original public types/functions to `rpc/messages.ts`; responsibilities are split across `rpc/jsonl-transport.ts` (JSONL framing, stdin writes, pending commands/timeouts), `rpc/stream-journal.ts` (envelope normalization, streaming redaction, seq/ts, `stream.jsonl`), `rpc/process-lifetime.ts` (spawn, owned process group/termination escalation, cleanup timers/reports), `rpc/activity-tracker.ts`/`rpc/activity-summary.ts`/`rpc/shell-command-classification.ts`/`rpc/shell-mutation-paths.ts`/`rpc/git-snapshot.ts`/`rpc/paths.ts` (activity evidence and attribution), `rpc/usage-tracker.ts`, `rpc/failure-state.ts`, `rpc/worker-security-channel.ts`, `rpc/ui-prompt-bridge.ts`, `rpc/message-handler.ts`, `rpc/settlement.ts` (once-only gate and payload builder) and `rpc/worker-coordinator.ts` (composition and `RpcWorkerHandle`). Each RPC owner is instance-scoped (largest new module 440 lines; no new module over 500). No wire messages, protocol behavior, shutdown policy, or cleanup policy changed. Settlement outcomes flow through `onSettled`/`onUnexpectedExit`/`onInterrupted` to the existing `index.ts` callbacks (`finalizeRun`, `markRunFailed`, `lifecycle.interrupt`); `rpc/*` has no run-status mutation and its graph has no lifecycle/entry-point edge.
- **Focused checks after extraction:** `node --test --test-concurrency=2` over `rpc-supervisor.test.ts`, `rpc-supervisor-hardening.test.ts` and `rpc-stream-redaction.test.ts` → **32 passed, 0 failed** (`/tmp/sub12-rpc-focused.log`). Related RPC/activity/usage/guardrail/load/export/architecture set (`rpc-supervisor-git-diff`, `activity-attribution`, `runtime-usage-rpc`, `runtime-usage-accounting`, `retro-04-owned-termination`, `worker-guardrails`, `worker-startup-fixture`, `extension-load`, `export`, `architecture`, `subagent-role-tools`) → **140 passed, 0 failed** (`/tmp/sub12-focused-rpc-related.log`). Lifecycle/authorization set (`lifecycle-result`, `lifecycle-failures`, `lifecycle-interrupt`, `lifecycle-shutdown`, `lifecycle-ownership`, `lifecycle-waiters-notifications`, `uce-04-worker-authorization`, `uce-04-production-worker-authorization`, `uce-05-live-policy-and-rejection-suppression`) → **70 passed, 0 failed** (`/tmp/sub12-focused-lifecycle-rpc.log`). This includes the controlled child termination, frame/race, pending-callback shutdown, interrupted-slot, duplicate-settlement, and fail-closed authorization cases.
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (55 production files, 152 internal edges, 0 current violations, 0 baseline entries, 0 stale/new violations; `/tmp/sub12-arch-final.txt`). New `rpc/*` edges stay within `infrastructure -> {contracts, domain, infrastructure}`; no cycle and no `index.ts` import.
- **Suite:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 0.95→11.40; `/tmp/sub12-suite.log`, `/tmp/sub12-suite-load.txt`, 16:35:55Z–16:40:06Z) → **2,386 tests, 2,386 passed, 0 failed** (251.2s). Inventory vs previous HEAD/SUB-11 (2,373): **+13 exact new cases** (5 characterization + 8 owner unit cases), 0 removed/renamed. Vs SUB-01 (2,195 tests): +191 net accounting for intervening SUB-03..11/peer additions plus these 13; no unexpected missing case.
- **Hygiene:** `git diff --check` clean; `node tools/quality-gate.mjs --check syntax,validate-skills,rule-table,skills-index` passed 4/4; `node tools/branch-base.mjs` correct (descends from `origin/dev` `aa7f60e`). No push.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the controlled-child RPC exchange, framing, exit-race and pending-callback shutdown tests; verify worker termination and that the runner exits normally.
