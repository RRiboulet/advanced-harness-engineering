---
id: "SUB-14"
status: done
blocked-by: ["SUB-13"]
---

# SUB-14: Compose the entry point and compatible exports

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R3, R10, R2
**Blocked by:** SUB-13
**Status:** done

## What to build

Reduce `.pi/extensions/subagent/index.ts` to fewer than 100 lines containing only composition, registration selection and compatible exports. Compose parent and child bootstraps, runtime services and adapters; keep the default factory, public named exports and `__test__` compatibility surface usable during migration. Configuration remains read at the original time, not at module import.

Importing the entry point alone must have no registration or process side effects. Constructing isolated parent and child instances with different environments must still expose the original tool/guard surfaces, legacy child selection, defaults and environment cleanup. No broad replacement factory or shared mutable context may hide the old coupling.

Before moving remaining entry-point code, characterize the composition boundary and import/factory behavior. Add or run focused import-once and isolated-instance cases, watch new failure cases fail first where applicable, and keep the passing lifecycle integration path.

## Scope

- `.pi/extensions/subagent/index.ts` reduced to composition, parent/child registration selection and compatible re-exports.
- Default factory, public named exports, `__test__` compatibility re-exports and service/registration wiring.
- Strict ESM loading, import-side-effect, isolated parent/child instance and factory shape tests.

## Exclusions

No behavior, tool/guard surface, default, environment contract or public export changes. Do not retire any proven-unused internal test export or move tests in this ticket (SUB-15), and retain public factory/named exports regardless of internal usage. No broad replacement factory, shared mutable context or new event bus. No feature additions.

## Acceptance criteria

- [x] `wc -l .pi/extensions/subagent/index.ts` reports fewer than 100 lines, and the file contains only composition, registration selection and compatible exports.
- [x] Importing the entry point once has no registration or process side effects; isolated parent and child instances with different environments expose original tool/guard surfaces, legacy child selection, defaults and environment cleanup.
- [x] Default factory, public named exports and `__test__` compatibility re-exports remain usable and compatible.
- [x] No broad replacement factory or shared mutable context hides coupling; the SUB-02 dependency graph passes with no new violations.
- [x] R1 evidence shows composition boundaries were characterized before the move and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
wc -l .pi/extensions/subagent/index.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect the entry point for responsibilities limited to composition/registration/exports, and run strict ESM loading/factory tests and isolated parent/child instance cases.

## Evidence

- **First pass (superseded by the correction below):** `index.ts` was reduced from 4,751 to **91 lines** and the runtime was moved into `bootstrap/parent.ts`. The 91-line entry and compatibility surface are preserved. The first pass left `bootstrap/parent.ts` at 3,704 lines, a broad replacement factory forbidden by R11; that was rejected and corrected in this ticket.
- **R1 correction characterization before extraction:** added `.pi/extensions/subagent/test/parent-runtime-characterization.test.ts` (2 cases) and ran it on the unchanged tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/parent-runtime-characterization.test.ts` → **2/2 passed**. It pins the `session_switch` path clearing deferred completion notifications and failing pending deferred parent takeover delivery closed. Pre-move **Suite** with these cases plus the new structural guard: `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (loadavg 1.06; `/tmp/sub14-corr-suite-before.log`) → **2,408 tests, 2,406 passed, 2 failed**: the expected new `parent-composition.test.ts` failure on the 3,704-line parent and one unrelated load-sensitive `rpc-supervisor.test.ts` grandchild-cleanup case (which passed in the later 434-test focused batch). Previous HEAD `c17c959` was **2,405/2,405**, so this accounted exactly for the 2 new characterization cases plus the new structural guard.
- **Structural guard failure first:** added `.pi/extensions/subagent/test/parent-composition.test.ts`; on the 3,704-line `bootstrap/parent.ts` it failed with `bootstrap/parent.ts must stay under 500 lines (found 3704)`, and it passes on the 499-line composition-wiring result. The guard also asserts `bootstrap/parent.ts` defines only `registerParentExtension`, has no `class`, no `let` closure state and no `new Map`/`new Set`.
- **Decomposition (SUB-14 correction):** replaced the broad factory with cohesive per-concern owners and left `bootstrap/parent.ts` as **499 lines** of construction/registration wiring only, owning no mutable collections:
  - Entry/session/event wiring: `runtime/session-coordinator.ts` (session context, shutdown latch, parent execution mode, current-session run ids, reload restoration/GC sequencing), `runtime/session-events.ts`, `runtime/dispatch-events.ts`, `runtime/role-check.ts`, `runtime/management-tool-exposure.ts`, `runtime/plan-registry.ts`, `runtime/stream-subscriptions.ts`.
  - Launch/execution and lifecycle operations: `runtime/run-preparation.ts` (prepared launch decisions/brief/handoff writes), `runtime/run-launch-service.ts` (single-run creation/admission), `runtime/run-launch-executor.ts` (concrete RPC transport/child argv/env submission), `runtime/run-rpc-event-handlers.ts` (supervisor callback routing), `runtime/run-settlement.ts` (terminal settlement/report/usage accounting), `runtime/run-cancellation.ts`, `runtime/run-usage-capture.ts`, `runtime/plan-run-builder.ts`.
  - Recovery/takeover/queries: `runtime/failure-recovery.ts`, `runtime/parent-takeover.ts`, `runtime/plan-run-views.ts`, `runtime/parent-launch-operation.ts`, `runtime/run-wait-status-operations.ts`, `runtime/run-control-operations.ts`, `runtime/resume-operations.ts`, `runtime/clean-operations.ts`.
  - Presentation/composition: `presentation/status-widget-controller.ts` (status classifier state, widget/ticker, row ordering, TUI-only guard), `presentation/wait-abort-messages.ts`, `composition/inspector-coordinator.ts` (active/suspended inspector and worker UI prompt locks), `composition/parent-commands.ts`, `composition/parent-renderers.ts`, `composition/parent-tool-runtime.ts`.
  - Contracts/helpers moved for dependency direction: `domain/parent-tool-runtime.ts` owns the tool-runtime contract (re-exported compatibly by `adapters/tool-runtime.ts`); `domain/run-text.ts` now also owns `truncateToolText`, re-exported compatibly by `presentation/run-view.ts`. `index.ts` remains 91 lines and its responsibilities unchanged.
- **Compatibility:** public factory, named exports, `__test__`, tool names/schemas/results/errors, management exposure, commands, shortcuts, event contracts, authorization/redaction, persisted formats and cleanup behavior are unchanged. No shared mutable bag, catch-all module or internal event bus was introduced; every former parent closure collection is owned by one named module documented in `docs/harness/subagent-architecture.md`.
- **Owner unit tests:** added `.pi/extensions/subagent/test/parent-runtime-owners.test.ts` (5 cases: stream subscription snapshot/unsubscribe, management exposure memo, wait-abort formatting, TUI-only status widget ordering, session reload restoration). `node --test --test-concurrency=1 .pi/extensions/subagent/test/parent-runtime-owners.test.ts` → **5/5 passed** (`/tmp/sub14-corr-owners.log`).
- **Focused checks:** `node --test --test-concurrency=4` over lifecycle/persistence/scheduling/RPC/takeover/wait/clean/tool-adapter/composition/parent/status/presentation/widget/live-inspector/export/extension-load/architecture files → **434/434 passed** (loadavg 9.08 at start; `/tmp/sub14-corr-focused-2.log`). Documentation/architecture checks (`architecture`, `coding-skills`, `package-manifest`, `changelog-structure`, `skills-index`) → **46/46 passed** (`/tmp/sub14-corr-docs-check.log`).
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (103 production files, 422 internal edges, 0 current violations, 0 baseline entries, 0 new violations, 0 stale entries). All new edges stay inside allowed layers; no internal module imports `index.ts`; no direct lifecycle/plan writes were added.
- **Suite (final tree):** `node --test --test-concurrency=4 .pi/extensions/subagent/test/*.test.ts` (host-load adjustment; loadavg 9.32→6.78; 2026-12-27T18:23:44Z–18:27:38Z; `/tmp/sub14-corr-suite-final.log`) → **2,413 tests, 2,413 passed, 0 failed** (234.6s). Inventory vs previous HEAD `c17c959`/SUB-14 (2,405): **+8 exact new cases** (2 parent-runtime characterization + 1 parent-composition guard + 5 parent-runtime-owner units), 0 removed/renamed. Vs SUB-01 (2,195): **+218 net** accounting for intervening SUB tickets/peers plus these 8.
- **Other checks:** `wc -l .pi/extensions/subagent/bootstrap/parent.ts` → `499`; `wc -l .pi/extensions/subagent/index.ts` → `91`; all new production modules are ≤463 lines; every production file over 500 lines is listed with its cohesive responsibility in `docs/harness/subagent-architecture.md`; `node tools/branch-base.mjs` → correct; `git diff --check` clean. SUB-14's validation does not require **Gate**; `final_gate` was not run in this ticket.
