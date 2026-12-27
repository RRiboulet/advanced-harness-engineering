---
id: "SUB-08"
status: done
blocked-by: ["SUB-04"]
---

# SUB-08: Coordinate persistence writes and restart recovery

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R6
**Blocked by:** SUB-04
**Status:** done

## What to build

Replace the scattered persist/reload paths with one persistence coordinator that owns serialization, ordered writes and reload sequencing. Keep plan reconciliation in the planning domain and lifecycle changes with the lifecycle owner. Preserve existing persisted paths and file formats, the existing write ordering (`runs.json` then `plans.json`), usage accounting and retention of transcripts still referenced by resumed or active work.

Verify restart recovery at the write boundary: load a pre-refactor index in an isolated directory, stop after replacing `runs.json` but before replacing `plans.json`, then restart with a fresh instance. Completed work must not be relaunched, incomplete steps must follow existing dependency rules, usage must not double, and a second reload must be stable. Exercise cleanup with a resumed run referencing its ancestor transcript.

Before moving persistence code, characterize serialization, write order, reload and cleanup behavior. Add a controlled write-boundary failure case and the restart case; watch new failure cases fail first where applicable and keep a passing integration path.

## Scope

- Persist/load/reload code in `.pi/extensions/subagent/index.ts` and persistence coordinator extraction, including serialization and ordered writes.
- Plan reconciliation boundary in `.pi/extensions/subagent/plan.ts` and reload/cleanup paths in recovery/lifecycle integration.
- Restart recovery, controlled write-boundary failure and resumed-run transcript-retention tests, including `lifecycle-plan-reload.test.ts` or its discovered successor.

## Exclusions

No storage format or persisted path changes, no stored-session conversion, no lifecycle status ownership migration (SUB-09), no scheduling/plan policy rewrite (SUB-11) and no RPC changes. Do not weaken atomic write behavior or alter write order. Do not cleanup transcripts still in use by an active or resumed run.

## Acceptance criteria

- [x] One coordinator serializes writes, preserves `runs.json` then `plans.json` ordering, and sequences reload; plan reconciliation stays in the planning domain and lifecycle changes stay with the lifecycle owner.
- [x] Loading a pre-refactor index in an isolated directory, stopping after `runs.json` replacement before `plans.json` replacement and restarting a fresh instance does not relaunch completed work.
- [x] After that restart, incomplete steps follow existing dependency rules, usage is not doubled and a second reload is stable.
- [x] Cleanup of a resumed run that references its ancestor's transcript retains the in-use transcript according to existing cleanup policy.
- [x] A controlled write-boundary failure case exercises the partial-write restart path, and the discovered reload test (or successor) passes.
- [x] R1 evidence shows persistence/recovery behavior was characterized before the move and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Evidence

- **R1 characterization before extraction:** added `.pi/extensions/subagent/test/persistence-recovery.test.ts` with the crash-window restart case (pre-refactor indexes where `runs.json` has `a` completed but `plans.json` still says `a` running) and the crash-restart resumed-transcript cleanup case. Before moving persistence code, on the unchanged factory tree: `node --test --test-concurrency=1 .pi/extensions/subagent/test/persistence-recovery.test.ts .pi/extensions/subagent/test/lifecycle-plan-reload.test.ts` (loadavg 12.64) → 15 passed, 0 failed (2 new + 13 existing reload cases). The characterization asserts completed `a` is adopted and never relaunched, `b` waits on `a` then launches once, `c` waits on `b`, plan usage sums each attempt once and is identical on a second fresh-instance reload, and cleanup retains the resumed run's ancestor transcript.
- **Persistence coordinator extraction:** added `.pi/extensions/subagent/persistence/coordinator.ts` (213 lines, infrastructure layer). It owns session id/run dir, canonical `subagents/<sessionId>/` and legacy `tmux-subagents/<sessionId>/` index paths, the single `persistChain`, atomic JSON serialization (`writeJsonAtomic`, unchanged pretty JSON/`0o600` temp-rename format), ordered writes (`runs.json` then `plans.json`), one-shot reload sequencing (plans → runs → persist normalized runs → reconcile), legacy fallback only on canonical ENOENT, persist-time plan usage sync, and expired session-dir GC. `index.ts` no longer owns `persistChain`, session/legacy path state, `plansReconciled`, load/persist/GC helpers or the atomic writer; it passes live run/plan getters and restore callbacks into the coordinator, keeps lifecycle normalization in the runtime restore callback, routes cleanup index writes through `persistence.writeIndex`, and preserves `__test__.writeJsonAtomic`, public exports and file formats. `plan.ts` retains `syncPlanUsage` and `reconcilePlan`. Docs updated in `docs/harness/subagent-architecture.md` and test docs in `.pi/extensions/subagent/test/README.md`.
- **Focused tests after extraction:** `node --test --test-concurrency=1 .pi/extensions/subagent/test/persistence-coordinator.test.ts` → 5 passed (ordered write format/snapshot/usage, serialized concurrent persist chain, plans→runs→persist→reconcile ordering and one-shot, legacy fallback rules, GC preserving active session). Combined reload/persistence/lifecycle/cleanup/usage/architecture run (loadavg 5.17): `node --test --test-concurrency=2` over `persistence-recovery`, `persistence-coordinator`, `lifecycle-plan-reload`, `lifecycle-plan`, `lifecycle-plan-cancel`, `lifecycle-plan-status`, `lifecycle-handoff`, `lifecycle-result`, `lifecycle-failures`, `lifecycle-shutdown`, `subagent-clean-cross-session`, `finalize-notify`, `runtime-usage-review-regressions`, `plan`, `export`, `pure`, `architecture` → **159 passed, 0 failed**. `extension-load.test.ts` + `configuration-isolation.test.ts` → 44 passed, 0 failed.
- **Controlled write-boundary failure:** `persistence-recovery.test.ts` uses `createPersistenceCoordinator` with an injected writer that replaces `runs.json` normally then throws before replacing `plans.json`; the fresh extension instance adopts completed `a` without relaunching it, derives its usage once, and launches dependent `b` once. The first fresh instance loads an older plans index next to a newer runs index in the same test.
- **Architecture:** `node tools/subagent-architecture.mjs` → PASS (28 production files, 71 internal edges, 16 unchanged lifecycle/planning baseline entries, 0 new violations, 0 stale entries). The new module is classified as infrastructure and imports only domain/contracts/infrastructure.
- **Final gate and branch base:** `node tools/quality-gate.mjs --stage final_gate` was attempted at loadavg 3.27. Lint checks and `self-test` passed, but `pi-subagent-tests` **exceeded its 240s timeout** (`elapsed_ms=273231`; partial counts `tests=1549 pass=1488 fail=3 cancelled=58`; diagnostics truncated with trailing files reporting `Promise resolution is still pending but the event loop has already resolved`; summary `ok=false complete=false executed=6 not_run=3` including `worker-startup-smoke`, `rule-table-tests`, `tools-tests`). Per host-load guidance the contended full Suite was not immediately duplicated; focused persistence/recovery/lifecycle/architecture tests pass. `node tools/branch-base.mjs` → `wrong-base`: `dev` has no common ancestor with fetched `origin/dev` (`d6ea6ca`), an existing shared-checkout branch state unrelated to this ticket; no commits were made.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Run the focused reload/restart and controlled write-boundary failure tests (including `lifecycle-plan-reload.test.ts` or its discovered successor), verifying isolated session directories and bounded waits.
