---
id: "SUB-04"
status: done
blocked-by: ["SUB-03"]
---

# SUB-04: Separate configuration reads and pure helpers

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R3, R8
**Blocked by:** SUB-03
**Status:** done

## What to build

Move configuration and pure decision helpers out of the entry-point closure and catch-all code into owner modules. Configuration is read at the original time, not during module import, so importing a module alone has no registration, environment capture or process side effects. Separate instances constructed in the same process with different environments must see their own values.

Extract pure helpers without creating a catch-all shared module. Keep plan dependency/retry/failure-policy rules, status display classification and other pure transformations independently unit-testable against their domain boundaries. Pure helpers must not perform I/O or mutate runtime state. Presentational rendering stays with presentation (SUB-05); launch authorization decisions stay with worker launch (SUB-07).

Preserve role/model selection, environment defaults, legacy child environment selection, launch environment cleanup timing and timing-sensitive behavior. Add or confirm characterization at each affected boundary before extraction, then unit tests for the extracted helpers. Watch new failure/structural cases fail first where applicable and keep a passing integration path.

## Scope

- Configuration/environment readers currently captured or evaluated in `.pi/extensions/subagent/index.ts`, including parent/child and launch-related defaults.
- Pure helper extraction from the entry point and existing helper modules such as plan/status/turn-budget logic into owner modules without introducing shared mutable state.
- Focused unit tests for pure helpers and configuration-read timing.

## Exclusions

No change to configuration keys, defaults, precedence, environment cleanup, role/model selection or timing. No new catch-all shared module. Do not move presentation views (SUB-05), worker authorization policy (SUB-07), persistence ownership (SUB-08) or scheduling coordination (SUB-11) into this ticket. Do not read configuration at module import time.

## Acceptance criteria

- [x] Importing configuration and helper modules once performs no registration and no process side effects; environment/default reads occur when the original code read them.
- [x] Two isolated instances constructed in one process with different environments receive their respective defaults and configuration without cross-contamination.
- [x] Extracted pure planning/dependency/retry/failure-policy and status-classification helpers have unit tests at their domain boundary and perform no I/O or runtime mutation.
- [x] Role/model selection, environment defaults and legacy child selection are unchanged; characterization covers environment cleanup timing.
- [x] R1 evidence shows characterization at each moved boundary before extraction and **Suite** case inventory/results match SUB-01, accounting for added unit cases.

## Evidence

- Owner modules extracted from `index.ts`:
  - `.pi/extensions/subagent/configuration.ts` — env readers with optional explicit env, frozen parent configuration snapshot (`readParentConfiguration` called at the original post-child-branch point), child launch environment latch/cleanup and role scrub helpers, worker-extension parsing, model selection env precedence and validation. No module-import environment reads or side effects.
  - `.pi/extensions/subagent/worker-options.ts` — pure role/tool/skill/capability input sanitization.
  - `.pi/extensions/subagent/turn-budget.ts` — moved `SUBAGENT_MAX_TURNS_MARGIN`, `applyMaxTurnsMargin` and `resolveMaxTurns` next to turn-budget parsing; index re-exports the existing public names.
  - `.pi/extensions/subagent/status.ts` — moved `statusDetail`, `describeSnapshotError` and the pure `isTerminal`/`holdsChild`/`showsPane` status predicates; public `__test__` exports preserved.
  - `.pi/extensions/subagent/domain/status-limits.ts` — shared stall defaults imported by status and configuration.
- Characterization/unit coverage added in `.pi/extensions/subagent/test/configuration-isolation.test.ts` (5 cases): isolated env readers and defaults; real legacy `PI_TMUX_SUBAGENT_CHILD` selection with marker scrubbing before `session_start` and role scrubbing at `session_start`; two parent instances constructed in one process with `PI_SUBAGENT_MAX_CONCURRENT` 1 vs 2 (queued vs both running); child+parent isolated instances after one module import; direct domain-boundary tests for status detail, turn-budget margins/rejection and option sanitizers.
- Verification on the current tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/configuration-isolation.test.ts` → 5 passed; combined `status/cards/listview/widget/tui-format/export/pure/plan/report/architecture` run → 167 passed. `node tools/subagent-architecture.mjs` → PASS (27 production files, 66 internal edges, 16 baseline entries: 14 lifecycle + 2 planning writes, no new violations).
- **Suite** revalidation on the current shared checkout (`/tmp/sub-revalidate.log`, 19:20–19:27 UTC; first contended run kept at `/tmp/sub-revalidate-run1-contended.log`, 19:09–19:18): 2,277 tests, +82 net over SUB-03's 2,195 (86 added unique case names, 4 peer-renamed/removed), including the 10 SUB-04..06 cases. Run 2: 2,271 passed, 6 failed under host load (loadavg 3.4→9.1); run 1: 2,273 passed, 4 failed (loadavg 15.5→8.8). Failures were contention flakes in untouched `lifecycle-interrupt.test.ts` (1 then 2), `rpc-supervisor.test.ts` (1), and `todos-tool.test.ts` (3); all pass alone immediately after (`/tmp/sub-recheck-lifecycle-interrupt-2.log` 9/9, `/tmp/sub-recheck-rpc-supervisor.log` 1/1, `/tmp/sub-recheck-todos-2.log` 50/50). The prior peer `uce-gate-review-remediation.test.ts` failure is resolved; no SUB-04..06 regression was found.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused configuration-timing and pure-helper tests added here, and compare **Suite** discovered cases/results with SUB-01.
