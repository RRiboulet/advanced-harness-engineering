---
id: "SUB-03"
status: done
blocked-by: ["SUB-01", "SUB-02"]
---

# SUB-03: Extract explicit domain contracts with owned boundaries

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R2, R3, R7, R9
**Blocked by:** SUB-01, SUB-02
**Status:** ready

## What to build

Replace implicit coupling through the shared factory closure with explicit domain contracts and owners for the subagent extension: planning/scheduling rules, run identity and lifecycle state, worker ownership and launch decisions, persistence/recovery, RPC transport/messages/activity/settlement, read-only presentation views and the runtime operations tools call.

Domain types live with the domain that owns them. Only genuinely shared contracts belong in a common module, and no catch-all shared module may appear. Lower layers depend on domain contracts rather than concrete callers or the extension entry point. Do not introduce a shared writable runtime bag or a new internal event bus.

Preserve the current public extension surface, registered path, default factory, named exports, tool names/schemas/results/errors, management exposure, commands, shortcuts, event contracts and user-visible output while introducing these boundaries. Keep the SUB-02 checker green for the allowed graph and leave a passing lifecycle integration path.

Before moving types or behavior, add or confirm characterization at the affected boundary on the current code and keep the **Suite** case inventory/results accounted for. If an agreed invariant fails on the original code, record it separately instead of changing the contract.

## Scope

- Production domain contract/type modules under `.pi/extensions/subagent/` and the owner boundary between lifecycle, persistence, scheduling/plan, worker authorization/launch, RPC, presentation and tool adapters.
- Minimal contract extraction needed so lower layers import domain interfaces rather than concrete callers, the entry point or mutually dependent modules.
- Ownership/edge documentation and the **Suite** characterization relevant to extracted contracts.

## Exclusions

No full behavior migration for these domains yet; ownership implementation follows in later tickets. No catch-all shared module, shared writable context, new event bus or replacement orchestration framework. No changes to RPC wire messages, persisted formats, event contracts, tool schemas, authorization policy or Pi itself. Do not remove public exports or `__test__` compatibility here.

## Acceptance criteria

- [x] Domain contracts exist with named owners and lower-layer imports point only at contracts, not concrete callers or `.pi/extensions/subagent/index.ts`.
- [x] Production import graph passes the SUB-02 checker with no cycles (including type-only edges) and without introducing new baseline violations.
- [x] No shared writable runtime bag, catch-all shared module or new internal event bus is introduced.
- [x] Public factory, named exports, tool schemas/results/errors, management exposure, commands, shortcuts, event contracts and user-visible output are unchanged.
- [x] R1 evidence shows current behavior was characterized at the affected boundary before extraction and the **Suite** case inventory/results match SUB-01 (accounting for any added cases).

## Evidence

- Added type-only contract modules (no behavior, runtime state or event bus):
  - `.pi/extensions/subagent/contracts/rpc.ts` — owns `RpcStreamEvent`, `SubagentActivityPhase` and `SubagentActivityScope` (RPC contract; supervisor owns transport/settlement and re-exports the types for compatibility). `attach-cli.ts` and `inspector.ts` now import the contract instead of `rpc-supervisor.ts`.
  - `.pi/extensions/subagent/domain/run.ts` — owns `RunRecord`, `RunStatus`, `DeliveryState`, `RunActivity` and `ChildResult` as pure types (run identity/lifecycle-state contract). `index.ts` imports and re-exports them (`export type { ChildResult, DeliveryState, RunRecord, RunStatus }`), and `cards.ts` imports `RunRecord` from this contract instead of `index.ts`.
- Documentation: `docs/harness/subagent-architecture.md` updated with the named contract owners, removed baseline exceptions, and the remaining ownership boundaries.
- SUB-02 architecture checker: `node tools/subagent-architecture.mjs` → PASS; 20 production files, 46 internal edges, 16 current violations individually matching the shrinking baseline (only direct lifecycle/planning writes remaining in `index.ts`). Removed the 5 stale baseline entries for the fixed `cards.ts -> index.ts` cycle/entry import and the two presentation→`rpc-supervisor` type-only edges; baseline shrunk 21 → 16, no new violations and zero import cycles.
- Focused tests: `node --test --test-concurrency=1 .pi/extensions/subagent/test/architecture.test.ts .pi/extensions/subagent/test/lifecycle-characterization.test.ts .pi/extensions/subagent/test/cards.test.ts` → 24 passed, 0 failed. Broader focused run including `export`, `rpc-supervisor`, `live-inspector`, `status` → 86 passed, 0 failed.
- R1/characterization: SUB-01 evidence covers launch/status/wait/interrupt/resume/cancel/clean and public/orchestrator imports before this extraction; `lifecycle-characterization.test.ts` still passes unchanged after the contract move (public named exports and event behavior preserved).
- **Suite** after extraction: `/tmp/sub03-suite-final.txt` / `/tmp/sub03-suite-final-cases.txt` → 2,195 tests, same case inventory count as `/tmp/sub01-suite-final.txt` (no added/moved cases in SUB-03), 2,192 passed under host load (loadavg ~4.3), 3 unrelated concurrency/timeout failures: `orchestrator-reservations.test.ts` ENOTEMPTY temp cleanup and two `todos-tool.test.ts` 10s startup-barrier timeouts. Each passes alone on immediate recheck: `/tmp/sub03-recheck-workspace-lock.log` (1/1, 0.27s) and `/tmp/sub03-recheck-todos-flakes.log` (2/2, 2.1s/2.85s). Recorded as environment flakes, not behavior/invariant regressions.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect the SUB-02 graph report for zero new violations and confirm the contract imports/owners against the documented allowed edges.
