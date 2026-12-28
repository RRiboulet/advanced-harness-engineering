---
id: "SUB-16"
status: done
blocked-by: ["SUB-15"]
---

# SUB-16: Finish compatibility cleanup and update architecture/test documentation

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R11, R10
**Blocked by:** SUB-15
**Status:** done

## What to build

Update the architecture and test documentation to describe the resulting subagent modules, ownership and command paths. Remove stale references to deleted modules and obsolete patch history while retaining required attribution and relevant invariants. Finish compatibility cleanup by removing migration-only internal scaffolding proven unused after test migration, while retaining the public factory, public exports and any interface whose external consumers cannot be ruled out.

Document the resulting module responsibilities, state ownership, allowed dependencies, persistence/recovery order, extension registration and test paths. For production files over 500 lines, flag each for review and document any accepted exception with its cohesive responsibility and rationale; the target is 300 lines per file (only the under-100-line entry point in R3 is a hard size failure).

Before removing compatibility scaffolding, characterize the affected boundary and confirm no remaining consumer. Keep a passing integration path, preserve required attribution/invariants and verify documentation matches the tree.

## Scope

- Relevant architecture and test documentation for the subagent extension (including `docs/harness/subagents.md`, testing references and extension documentation).
- Removal of stale module references, obsolete patch history and proven-unused migration-only internal scaffolding; retention of required attribution and relevant invariants.
- Production line-count/exception documentation and compatibility consumer review.

## Exclusions

No behavior changes, feature additions, storage migrations, RPC redesign or unrelated documentation rewrites. Do not remove the public factory/public exports or any uncertain external interface. Do not delete required attribution or relevant invariants. Do not use file size alone to justify behavior changes or hide coupling.

## Acceptance criteria

- [x] Architecture/test documentation accurately states module responsibilities, ownership of mutable state, allowed dependencies, recovery order, extension registration and test paths.
- [x] Stale references to deleted modules and obsolete patch history are removed; required attribution and relevant invariants remain.
- [x] Migration-only internal scaffolding proven unused is removed, while the public factory, public exports and uncertain external interfaces are retained.
- [x] A recursive production line-count report excluding tests is compared with documented exceptions; every production file over 500 lines has a review disposition documenting cohesive responsibility and rationale, and targets are otherwise respected.
- [x] R1 evidence shows cleanup boundaries were characterized before removal and **Suite** case inventory/results match SUB-01, accounting for moves/additions.
- [x] **Suite** and **Gate** pass.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Inspect the recursive production line-count report excluding tests and compare it with the documented exceptions and compatibility inventory.

## Evidence (SUB-16)

- **R1 pre-cleanup characterization (unchanged tree):** focused boundary batch (tool adapters + characterization, composition characterization/export, test discovery, architecture, status, presentation views, finalize-notify, worker-extension-paths, extension-load; `node --test --test-concurrency=2 ...`) → **106/106 passed** (43.3s; `/tmp/sub16-pre-focused.log`; loadavg 17.86→17.63). Post-cleanup focused batch on the same 11 files → **106/106 passed** (61.0s; `/tmp/sub16-post-focused.log`; loadavg 16.21→18.73).
- **Compatibility consumer review and cleanup:** repository grep including tests, re-exports and helpers confirmed only `test/adapters/tool-adapters.test.ts` imported the migration-only `adapters/tool-runtime.ts` re-export; it now imports `domain/parent-tool-runtime.ts` directly and the shim was deleted. Only `composition/compatibility.ts` imported the `truncateToolText` re-export from `presentation/run-view.ts`; it now imports `domain/run-text.ts` directly and the re-export was removed. The root `test/worker-startup-fixture.ts` compatibility entry had no consumer (`runtime/worker-startup-smoke.ts` and `runtime/worker-extension-paths.test.ts` already import `support/worker-startup-fixture.ts`), so it was deleted and the existing `test-discovery.test.ts` case (still 2 cases) now asserts its absence. Retained public/uncertain surfaces: `index.ts` default factory, all public named exports and the 20-key `__test__` object; `rpc-supervisor.ts` facade; original re-exports still used by production/tests (`status.ts`, `handoff.ts`, `worker-options.ts`); root test discovery entries; and root `lifecycle-harness.ts`/`rpc-harness.ts` re-exports used by unrelated root harness tests.
- **Documentation:** `docs/harness/subagent-architecture.md` now states the empty baseline and current graph (102 production files, 411 internal edges, 0 violations), retained/removed compatibility surface, named owners, allowed edges, persistence/recovery order, registration and test paths; its production line-count table records exact counts and review dispositions for every >500-line file. Removed stale module references, `lifecycle-activity.test.ts` row, malformed trailing table rows and obsolete local-patch numbering across current docs/code comments/tests while keeping vendor attribution (`mitsuhiko/agent-stuff`, `mitsupi v1.6.0`, `0865c84`) and behavioral invariants. Updated `docs/harness/subagents.md`, `docs/harness/testing.md` and `.pi/extensions/subagent/test/README.md` for the domain test layout and harness paths.
- **Line-count report (exclude `test/`):** `find .pi/extensions/subagent -type f -name '*.ts' ! -path '*/test/*' -print0 | xargs -0 ...` recursive report → **102 files, 21,725 lines**. Files over 500 (all documented as accepted cohesive exceptions): `inspector.ts` 983, `plan.ts` 952, `attach-cli.ts` 824, `report.ts` 759, `usage.ts` 632, `cards.ts` 608, `bootstrap/child.ts` 573, `handoff.ts` 516, `configuration.ts` 511. Remaining files >300 and ≤500 are listed in the architecture doc (18 files, largest `bootstrap/parent.ts` 499); `index.ts` remains 91 lines.
- **Suite case inventory:** `node --test --test-concurrency=4 .pi/extensions/subagent/test/*.test.ts` (host-load adjustment; loadavg 11.88→6.20; 230s; `/tmp/sub16-suite.log`) → **2,453 tests, 2,453 passed, 0 failed**. Previous HEAD `e847416` Suite (`/tmp/sub15-suite3.log`, 2,446) comparison: **+7 cases, 0 removed/renamed by SUB-16** — the 7 additions are concurrent peer `web_fetch` deadline/cancellation cases (`web_fetch ignores a forward wall-clock adjustment before the monotonic deadline`, `web_fetch uses monotonic elapsed time when the wall clock moves backward`, `web_fetch preserves an earlier caller abort when a transport rejection arrives after the elapsed deadline`, and delayed-timer transport/body rejection cases for direct/fallback). Vs SUB-01 (2,195; `/tmp/sub01-suite-final-cases.txt`): **+258 net** (`+251` recorded at SUB-15 plus the same 7 concurrent peer additions); no SUB-01 case is lost beyond the same five intervening peer-renamed names and the fixture-cleanup duplicate failure already recorded by earlier tickets.
- **Architecture:** `node tools/subagent-architecture.mjs` → **PASS** (102 production files, 411 internal edges, 0 current violations, 0 baseline entries). `node tools/branch-base.mjs` → **correct** (14 branch commits before this ticket's commit). `git diff --check` clean.
- **Gate:** first `node tools/quality-gate.mjs --stage final_gate` attempt (loadavg 4.08→10.28; 245s; `/tmp/sub16-gate1.log`) failed one unrelated timing-sensitive RPC process-termination assertion (`unexpected child exit kills detached grandchild holding inherited stdio and fires onUnexpectedExit`) while `rpc-supervisor.test.ts` passed **14/14** alone (`/tmp/sub16-rpc-supervisor-alone.log`); no check was weakened. Final rerun `node tools/quality-gate.mjs --stage final_gate` (loadavg 5.81→6.00; 290.6s; `/tmp/sub16-gate2.log`) → **ok=true complete=true steps=9/9 passed=9 failed=0 timeout=0**, `executed tests=2720 pass=2720 fail=0`; `node tools/branch-base.mjs` correct.
- **SUB-17 reconciliation note (2026-12-27):** the 102-file / 21,725-line snapshot above was historical to SUB-16. Post-SUB-16 security fixes and SUB-17 changed `report.ts` (839), `handoff.ts` (515), `bootstrap/parent.ts` (459) and added `composition/parent-contracts.ts` (50); the current integrated inventory is 103 production files / 21,784 lines, 416 internal edges, 0 violations, with all nine >500-line dispositions current in `docs/harness/subagent-architecture.md` and SUB-17. SUB-16's Gate pass remains historical; SUB-17 records the final integrated fresh/cached Gate.
