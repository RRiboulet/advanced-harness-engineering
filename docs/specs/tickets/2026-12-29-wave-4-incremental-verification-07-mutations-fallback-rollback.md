---
id: "wave4-07"
status: done
blocked-by: []
---

# wave4-07: Prove seeded mutations, safe fallback, and rollback

**Parent:** [Wave 4 incremental verification planning specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R8
**Blocked by:** None (wave4-03, wave4-06, and transitive wave4-01–wave4-06 resolved)
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/run-subagent-tests.mjs`, `.agent/quality.yaml`, canonical `tools/quality-gate.test.mjs` and `tools/run-subagent-tests.test.mjs`, mutation/shadow fixtures (serialize edits and timed runs)

## Scope
Extend the shadow experiment and canonical fixtures to prove W4-R8 on isolated temporary Git repos offline: seeded mutants, reverted fixes, modified configs/fixtures, new files matching empty negative globs, child processes, dynamic/unmodeled inputs, stateful cross-file effects, and untracked-content edits must be caught by the uncached full gate and detected, explained, or full-fallback by the shadow planner. Any missed failure, unexplained skip, corrupted receipt, environment mismatch, or unverifiable result stops the trial and falls back to the full uncached gate. Rollback disables the shadow/incremental path and ignores/deletes only local cache without deleting evidence or changing defaults; after rollback a clean fixture passes and a seeded fault still fails the uncached full gate. Use separate integration, verification, and independent security review agents; serialize timed runs; canonical tests only with wrappers import-only; no rollout.

## Exclusions
No actual reuse, reusable cache writes, or shadow writes to candidate `.git`; no environment key, receipt, lock, or quarantine bytes written by shadow runs. No gate, timeout, permission, worker-ceiling, review/security, or `.agent/quality.yaml` weakening; no live spend, network, or credentials; no rollout, release, default promotion, or approval/implementation claim; no deleting or rewriting prior evidence; no test logic in import-only compatibility wrappers.

## Acceptance criteria
- [x] Canonical fixtures cover every seeded mutation and negative case; the uncached full gate catches each fault and the shadow planner labels detection, explanation, or full fallback without skips.
- [x] Any miss, skip, corruption, environment mismatch, or unverifiable result stops immediately and falls back to the full uncached gate; fallback never reports cached or simulated proof as executed.
- [x] Rollback preserves evidence, disables shadow/incremental behavior, leaves defaults unchanged; clean fixture passes and seeded-fault fixture still fails the uncached full gate after rollback.
- [x] Validation records concrete fixture observations and offline scope; wrappers remain import-only and canonical suites carry real assertions.

## Failure conditions
- A seeded fault escapes while the trial continues; fallback skips checks or reports cached/simulated proof as executed; no stop condition on miss, corruption, or environment mismatch.
- Rollback deletes evidence, weakens gates, masks a seeded fault, makes a failing fixture pass, or leaves a default path enabled.
- Live spend/network is needed; any actual reuse or shadow write occurs; defaults, gates, or timeouts change; rollout or approval is claimed.

## Validation
```sh
node --test --test-name-pattern="wave4-R8|mutation|rollback|fallback" tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
node --test .pi/extensions/subagent/test/review-continuity.test.ts .pi/extensions/subagent/test/strict-controller.test.ts
git status --short && git diff --stat
```
Manual fixture observations: in isolated temporary Git repos run the documented seeded-mutation/negative commands and record each seed failing the uncached full gate with shadow detection, explanation, or full fallback (never a skip or reuse). Disable the shadow path and run `node tools/quality-gate.mjs --cwd <fixture> --stage final_gate --no-cache` on clean and seeded-fault fixtures: clean passes, seeded fault still fails; confirm evidence bytes and defaults unchanged.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100, including `wave4-R8` seeded mutants, reverted fixes, modified configs/fixtures, stateful effects, empty negative globs, untracked-content edits, dynamic/child/unmodeled inputs, planner throw/drift/missed-failure/unknown/environment-mismatch stops, corrupted preseeded receipts, and rollback preserving evidence/defaults with clean pass and seeded-fault failure. Targeted probes exited 0 with `failures: []`; timed runs were serialized per lane with recorded host load.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); offline isolated fixtures only; no rollout, reuse, cache-write, or default approval. The direct uncached `final_gate` run is preserved separately as integration evidence (exit 0, 9/9 fresh steps, 0 cached).
