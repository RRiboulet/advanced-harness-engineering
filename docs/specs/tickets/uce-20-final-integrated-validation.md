---
id: "uce-20"
status: ready
blocked-by: ["uce-19"]
---

# uce-20: Run final post-cleanup integrated acceptance

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q1–Q29; migration §7.8 and final §10 verification after uce-19.

## What to build
Complete the final integrated acceptance record on the post-cleanup implementation. Re-run the new public-seam regressions and relevant existing suites, inspect real artifacts, and prove that cleanup removed legacy authority without changing any agreed requirement.

## Scope
- Exercise a real parent/RPC worker across direct/nested calls, explicit scoped grants, live policy/mode changes, disconnect/recovery, minimal briefs, and eligible/workflow-scoped skills.
- Inspect real serialized catalog/context/cost artifacts and capture actual provider cache/usage telemetry where available; preserve `unknown`/`not_run` honestly and never assume cache sharing or a hit-rate target.
- Verify uce-18's migration-release warnings/conversion evidence predates uce-19 cleanup, then verify legacy inputs and overrides cannot authorize and no dual fallback remains.

## Exclusions
No real credentials or external mutations, live CI cache threshold, fabricated zero/hit rate, new decision owner, or treatment of an unrun manual observation as passing. Section 8 proposals remain optional unless independently required by Q1–Q29.

## Acceptance criteria
- [ ] Every Q1–Q29 boundary/check has linked passing evidence or an explicit `not_run`; required real-worker, cache-artifact, migration, and failure-case observations are not silently waived.
- [ ] **Cross-task/run replay:** once/session/worker grants and deltas replayed across tasks, runs, compaction, and restart cannot amplify or repeat authority; duplicate deltas suppress, completed grants stay consumed, and old skill unlocks remain inert.
- [ ] **Unknown read-only ceiling:** untrusted unknown external calls with approval present deny before side effects in explicit review and plan; user-trusted read-only calls still follow normal mode/trust/repo policy.
- [ ] Real worker policy/grant/recovery behavior, stable prefix/catalog bytes, recorded structural rebuilds, measured-or-unknown cache/cost accounting, and all §5 failure cases reconcile across parent/worker/task/attempt records.
- [ ] Pre-cleanup warning/conversion evidence is linked, post-cleanup legacy authority is absent, existing user workflows remain available, and the final quality gate passes with failures kept visible.

## Validation
Record the actual new and existing focused test paths and red→green evidence from each implementation ticket, then rerun them on the final tree together with real parent/worker/catalog/context/cache/cost observations. Explicitly repeat the cross-task/run replay and unknown-read-only scenarios above. From the repository root run:

```sh
node tools/quality-gate.mjs --stage final_gate --keep-going
git diff --check
git status --short
```

Attach commands and outcomes to each acceptance item, mark every manual check not performed as `not_run`, and do not claim existing tests cover new behavior unless the corresponding regression was actually added and observed failing before the fix.
