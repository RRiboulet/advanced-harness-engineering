---
id: "wave4-02"
status: done
blocked-by: []
---

# wave4-02: Conservative old/new dependency closure and unknown fallback

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R3
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, closure module and fixtures

## Scope
Implement a pure batch-level closure module/test boundary over both old (base) and new (candidate) dependency graphs, with no production write or execution authority. Walk both graphs so removed imports/edges, reverted lines, and any deleted relationship remain in scope. Conservatively include configs, fixtures, generated or unmodeled inputs, dynamic imports/child processes, and negative file/glob dependencies, including a currently empty glob that a new file would match. Record the changed file, edge, negative dependency, or fallback reason for every proposed inclusion or exclusion. Unknown, dynamic, generated, or incomplete graph information falls back to the full uncached gate. Every inclusion, exclusion, or hit in this phase is a simulated shadow proposal only and neither skips execution nor authorizes reuse; real reuse remains blocked on W4-R5/R6 and separate approval.

## Exclusions
No real selection, test skipping, cache writes, trusted storage, receipt/integrity changes, sanitizer implementation, reuse authorization, defaults, network/live spend, or wrapper test logic.

## Acceptance criteria
- [x] Fixture tests cover a reverted line, removed import/old edge, modified config, modified fixture, newly created file matching an empty negative glob, spawned child process, and dynamic/unmodeled import.
- [x] Both old and new graphs are walked; negative dependencies and conservative inputs are included or routed to full uncached fallback with an explicit reason.
- [x] Every proposed inclusion/exclusion records its changed file/edge/negative dependency or fallback reason; nothing is marked cached/reused and no execution is skipped in shadow reports.

## Failure conditions
- Only the new graph is walked, so a deleted import, old edge, or reverted line is missed; a new file matching a previously empty glob does not invalidate.
- Configs, fixtures, dynamic imports, child processes, or generated/unmodeled inputs are assumed absent; unknown/partial graph coverage is treated as empty/clean/complete prooflessly.
- A simulated proposal skips execution, is labeled cached/reused, or authorizes reuse without security closure and separate approval.

## Validation
```sh
node --test --test-name-pattern="wave4-r3" tools/quality-gate.test.mjs
```
Observe each fixture row in temporary repos: reverted line/removed edge included, config/fixture/generated/unmodeled/child-process/dynamic cases included or full uncached fallback with reason, newly created file matching empty negative glob invalidates, and all shadow hits are labeled simulated only.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100, including `wave4-r3` old/new graph walking with reverted lines and removed old imports, config/fixture inclusion, generated/unmodeled fallback, empty negative glob invalidation, child-process/dynamic/unmodeled-import fallback, and proposal reasons that never skip, cache, or authorize reuse. Targeted probes exited 0 with `failures: []` and reported sanitized graph-edge/fallback reasons.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); no reuse, cache-write, rollout, or default-promotion approval. Actual uncached `final_gate` evidence is separate from the write-free shadow lane.
