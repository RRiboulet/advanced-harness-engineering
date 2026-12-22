---
id: "uce-18"
status: ready
blocked-by: ["uce-10", "uce-14", "uce-16", "uce-17"]
---

# uce-18: Prove the integrated migration release before legacy cleanup

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q3, Q5, Q10, Q16, Q23–Q25, Q28, Q29; §7.8 prerequisite and §10 integrated evidence. This gate must pass before uce-19 removes compatibility code.

## What to build
Produce cross-ticket release-candidate evidence; do not add another policy owner. Exercise the integrated implementation with a real RPC worker and real serialized catalog/context/cache artifacts, and record the migration-release warnings and user conversion paths required before physical cleanup.

## Scope
- Run direct/nested calls through a real worker with an explicitly narrowed grant, busy/idle live policy updates, disconnect/reconnect, and bounded recovery/takeover behavior.
- Capture parent/worker catalog and prompt-prefix artifacts across temporary and structural changes. Capture actual provider cache read/write/uncached/output/cost data where available; missing data stays `unknown` and an unrun measurement stays `not_run`, never a claimed hit.
- Record warnings/conversion evidence for legacy parent env entries (including `*`), worker env/caller grants, override authority, and historical skill unlocks before cleanup.

## Exclusions
No real credentials, real Jira/external mutation, live CI cache threshold, assumed parent/worker cache sharing, or conversion of `not_run` into pass. Fixture-only worker/cache evidence does not satisfy the real-artifact observations.

## Acceptance criteria
- [ ] The real worker returns central decisions on direct/nested paths, cannot exceed its grant, uses the next live policy version, fails closed when stale/disconnected, and follows Q5 at recovery exhaustion.
- [ ] Real parent/worker artifacts preserve prefix/schema bytes for temporary changes, deduplicate deltas, record structural rebuild reasons, and reconcile measured cache/usage fields or explicitly report affected evidence `not_run`/`unknown`.
- [ ] **Cross-task/run replay:** replay once, session, and worker grants plus deltas across different task/run IDs and after compaction/restart; once remains atomic, every cross-run/task grant reuse denies, duplicates suppress without side effects, completed grants stay consumed, and historical skill unlocks grant nothing.
- [ ] **Unknown read-only ceiling:** in both explicit review and plan, an untrusted unknown external call with approval present denies before its spy fires; a user-trusted typed read-only fixture remains subject to normal trust/mode/repo denies.
- [ ] Migration-release warnings and user-accessible exact conversion/worker-grant/override/skill-reactivation paths are observed and recorded before uce-19; all §5 failure cases have observed evidence or an explicit `not_run` that blocks related cleanup claims.
- [ ] New public-seam regressions have recorded red→green evidence, relevant existing focused suites pass, and the pre-cleanup quality gate passes without hiding failures.

## Validation
Record exact commands, worker/run/task IDs, artifact hashes, and outcomes beside each observation. Run the actual new focused test paths identified in uce-01–uce-17, relevant existing focused extension suites, and:

```sh
node tools/quality-gate.mjs --stage final_gate --keep-going
```

Explicitly execute the cross-task/run replay and unknown-read-only scenarios above against public parent/worker seams. Any unrun real-worker, cache-artifact, replay, unknown-ceiling, or migration-warning observation keeps uce-19 blocked; do not infer provider cache usage from builder intent or reuse fixture-only evidence as real-worker proof.
