---
id: "SUB-06"
status: done
blocked-by: ["SUB-04"]
---

# SUB-06: Separate parent and child bootstrap and registration

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R3
**Blocked by:** SUB-04
**Status:** done

## What to build

Separate parent and child registration behind distinct bootstrap paths instead of selecting behavior inside the shared factory at invocation time. Keep configuration reads at their original time and preserve the original tool and guard surfaces, legacy child selection, defaults and launch environment cleanup. Child registration must consume and clear the launch environment variables as before.

Importing the entry point alone must have no registration or process side effects. After a single import, constructing isolated parent and child instances with different environments in the same process must produce the correct respective registration and configurations. Public factory and named exports stay compatible.

Before moving bootstrap behavior, add or confirm characterization for registration, legacy child selection, environment cleanup and import side effects. Watch new failure cases fail first where applicable and keep a passing lifecycle integration path.

## Scope

- Parent/child selection and registration code in `.pi/extensions/subagent/index.ts` and extracted bootstrap modules.
- Launch environment handling and legacy child selection used to choose registration.
- Strict ESM loading/import-side-effect tests and isolated parent/child construction tests.

## Exclusions

No completion of the under-100-line composition entry point or public-export cleanup (SUB-14, SUB-16). No worker permission decision consolidation (SUB-07), persistence changes (SUB-08), presentation changes (SUB-05) or tool adapter changes (SUB-13). Do not change tool/guard names, defaults, environment variable names or cleanup timing.

## Acceptance criteria

- [x] Importing the extension once causes no tool registration or process side effects; isolated parent and child instances can be constructed afterward with different environments.
- [x] Parent and child registration paths are separate, and each instance exposes the original tool and guard surfaces with its own configuration/defaults.
- [x] Legacy child selection is preserved, and child registration consumes/clears launch environment variables at the original time so stale launch settings are not reused.
- [x] Strict ESM loading and factory tests pass, and public factory/named export behavior is unchanged.
- [x] R1 evidence shows the bootstrap boundary was characterized before moving registration and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- Added `.pi/extensions/subagent/bootstrap/child.ts` exporting `registerChildExtension(pi, deps)` with the worker-only path moved out of `index.ts`: role/launch record latch, context-delta runtime, policy/authorization enforcement, loop breaker, turn-budget advisories, session-start role scrub and launch-env cleanup at the original points.
- Split parent registration into `registerParentExtension(pi, deps, spawnRpc)` in `index.ts`; `createSubagentExtension` keeps attach-flag handling, reads the child/legacy markers when invoked (not at import), delegates to the child bootstrap or parent registration, and keeps the default factory/public exports unchanged.
- Characterization added/extended in `.pi/extensions/subagent/test/configuration-isolation.test.ts`: legacy `PI_TMUX_SUBAGENT_CHILD` selects the child path; markers are scrubbed at child registration while `PI_SUBAGENT_ROLE`/`PI_ORCHESTRATOR_ROLE` are scrubbed at `session_start`; one import followed by separate child and parent instances in one process leaves the child with no parent tools and the parent with `subagent`/`subagent_status`.
- Verification on the current tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/configuration-isolation.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/lifecycle-characterization.test.ts` → 82 passed, 0 failed; `worker-extension-paths.test.ts` → 3 passed; combined `configuration-isolation/presentation-views/architecture/extension-load/worker-context-bootstrap/worker-guardrails/subagent-role-tools/lifecycle-characterization` run → 96 passed. `node tools/subagent-architecture.mjs` → PASS (27 production files, 66 internal edges, 16 baseline entries: 14 lifecycle + 2 planning writes, no new violations).
- **Suite** revalidation on the current shared checkout (`/tmp/sub-revalidate.log`, 19:20–19:27 UTC; first contended run kept at `/tmp/sub-revalidate-run1-contended.log`, 19:09–19:18): 2,277 tests, +82 net over SUB-03's 2,195 (86 added unique case names, 4 peer-renamed/removed), including the 10 SUB-04..06 cases. Run 2: 2,271 passed, 6 failed under host load (loadavg 3.4→9.1); run 1: 2,273 passed, 4 failed (loadavg 15.5→8.8). Failures were contention flakes in untouched `lifecycle-interrupt.test.ts` (1 then 2), `rpc-supervisor.test.ts` (1), and `todos-tool.test.ts` (3); all pass alone immediately after (`/tmp/sub-recheck-lifecycle-interrupt-2.log` 9/9, `/tmp/sub-recheck-rpc-supervisor.log` 1/1, `/tmp/sub-recheck-todos-2.log` 50/50). The prior peer `uce-gate-review-remediation.test.ts` failure is resolved; no SUB-04..06 regression was found.
- Concurrent same-file edits observed and left untouched: `.pi/extensions/subagent/index.ts` (peer retro-09 `reviewChangeKey` import and report `findings`/`revision` propagation), `.pi/extensions/subagent/report.ts` (peer `findings`/`revision` fields), and orchestrator peer files (`.pi/extensions/orchestrator/delegation.ts`, `delegation-runtime.ts`, `review-findings.ts`, etc.); peer tests were still changing after the recorded Suite run.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused import-once/isolated-instance and legacy child selection cases, including strict ESM loading and factory compatibility.
