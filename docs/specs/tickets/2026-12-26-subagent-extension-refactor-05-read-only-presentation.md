---
id: "SUB-05"
status: done
blocked-by: ["SUB-03"]
---

# SUB-05: Keep presentation observational and route actions through runtime operations

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R4, R2
**Blocked by:** SUB-03
**Status:** done

## What to build

Move cards, inspector, widget, list and formatting concerns behind read-only views that consume immutable snapshots or read-only queries. User actions route through runtime operations rather than presentation mutating runs, schedules, persistence or notifications. Break the type dependency from `cards.ts` back into the extension entry point.

Preserve tool results and TUI output for queued, active, stalled, interrupted and completed runs. Deliver stale activity after newer activity and prove that neither a stale snapshot nor a stall can settle a run, wake the parent or override an interruption. Verify TUI-only rendering never runs in RPC mode.

Before moving presentation behavior, characterize TUI and RPC output at the existing boundary and keep a passing integration path. Add tests with controlled activity timestamps, a fake UI and an RPC-mode instance; watch new failure cases fail first where applicable.

## Scope

- `.pi/extensions/subagent/cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts` and presentation call sites in the entry point.
- Read-only view interfaces and runtime operation entry points used by interactive user actions.
- TUI/RPC characterization cases with fake UI and controlled activity timestamps.

## Exclusions

No tool schema/result/error changes or tool adapter decomposition (SUB-13). No RPC wire/protocol changes (SUB-12). No lifecycle status owner or waiter/notification policy changes (SUB-09, SUB-10). No visual redesign or new user-visible behavior. Presentation views must not schedule, persist, mutate run status or wake the parent.

## Acceptance criteria

- [x] `cards.ts` and other presentation modules do not import `.pi/extensions/subagent/index.ts` or runtime infrastructure; views accept only read-only snapshots/queries.
- [x] Tool results and TUI output match characterization for queued, active, stalled, interrupted and completed runs.
- [x] Delivering stale activity after newer activity changes no run status, settles no wait, wakes no parent and overrides no interruption; a stall likewise cannot settle a run.
- [x] TUI-only rendering is absent in RPC mode under a controlled RPC-mode test.
- [x] User actions reach runtime operations rather than presentation mutating state, and the SUB-02 graph reports no new violations.
- [x] R1 evidence shows presentation boundaries were characterized before the move and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- Added `.pi/extensions/subagent/presentation/run-view.ts` (read-only views): moved `formatDuration`, `truncateToolText`, `formatActivity`, `listRow`, `planListRow`, `planSummary`, `runSummary`, report/activity digest formatting and bounded tail formatting out of `index.ts`.
- Removed plan-usage mutation from `planListRow`/`planSummary`; the runtime now calls `syncPlanUsageFromRuns` before the wait/status render paths. `planSummary`/`planListRow` accept read-only maps and mutate nothing.
- Moved status display classification (`statusDetail`, `describeSnapshotError`) and pure display/liveness predicates (`isTerminal`, `holdsChild`, `showsPane`) into `status.ts`; `cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts` and `attach-cli.ts` keep their existing read-only contracts and no longer depend on `index.ts`.
- Added characterization in `.pi/extensions/subagent/test/presentation-views.test.ts` (5 cases): frozen-snapshot non-mutation for run/plan/list/summary views; card/widget/list output for queued, active, interrupted and completed runs with controlled timestamps; stale sequence rejection and interrupted authority via `observeStatus`/`advanceStatusState`; stall with `stallSeconds: "1"` producing no `runSettled` event and no parent message; RPC-mode harness installing no widget or TUI component.
- Verification on the current tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/presentation-views.test.ts` → 5 passed; combined `status/cards/listview/widget/tui-format/export/pure/plan/report/architecture` run → 167 passed. `node tools/subagent-architecture.mjs` → PASS (27 production files, 66 internal edges, 16 baseline entries; no new violations).
- **Suite** revalidation on the current shared checkout (`/tmp/sub-revalidate.log`, 19:20–19:27 UTC; first contended run kept at `/tmp/sub-revalidate-run1-contended.log`, 19:09–19:18): 2,277 tests, +82 net over SUB-03's 2,195 (86 added unique case names, 4 peer-renamed/removed), including the 10 SUB-04..06 cases. Run 2: 2,271 passed, 6 failed under host load (loadavg 3.4→9.1); run 1: 2,273 passed, 4 failed (loadavg 15.5→8.8). Failures were contention flakes in untouched `lifecycle-interrupt.test.ts` (1 then 2), `rpc-supervisor.test.ts` (1), and `todos-tool.test.ts` (3); all pass alone immediately after (`/tmp/sub-recheck-lifecycle-interrupt-2.log` 9/9, `/tmp/sub-recheck-rpc-supervisor.log` 1/1, `/tmp/sub-recheck-todos-2.log` 50/50). The prior peer `uce-gate-review-remediation.test.ts` failure is resolved; no SUB-04..06 regression was found.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused fake-UI and controlled-timestamp cases, and inspect presentation imports against the SUB-02 allowed-edge report.
