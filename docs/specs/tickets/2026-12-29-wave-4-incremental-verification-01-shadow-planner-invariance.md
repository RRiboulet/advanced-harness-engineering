---
id: "wave4-01"
status: done
blocked-by: []
---

# wave4-01: Test-first shadow planner invariance and separate priority

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R1, W4-R2
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, `tools/run-subagent-tests.mjs`, `tools/run-subagent-tests.test.mjs`, shadow planner/ranker module

## Scope
Add the explicit local shadow planner/experiment and a pure deterministic ranker test-first. Fixtures cover pass, fail, throw, unknown, and candidate drift between snapshot/planning/execution, plus mixed required/optional checks in shuffled input orders. Run the uncached full gate (`--no-cache`) and shadow planner over one recorded candidate: the full gate alone sets verdict and exit, executes every step/group/test, and skips nothing; shadow only explains and proposes. Assert exact actual full order, required set, exit status, and counts are invariant. Emit a minimal sanitized report of full versus shadow outcomes, wall time, and comparable recorded host load, separating deterministic proposed rank/rationale from selection/cache and simulated proposed-hit counts from fresh/unknown counts; do not compare wall times unless host load is recorded and comparable. Rank only by documented risk, relevance, and failure history with stable tie-breaks. Use an explicit write-free shadow boundary so candidate gitDir env-key/receipt/lock/quarantine bytes are never created or changed. Prioritization may order proposals only and must never demote a required check to not-run or alter verdict, counts, or fingerprint identity.

## Exclusions
No real selection or skipping, cache writes or reuse, trusted storage, receipt format, sanitizer, default invocation/config change, user-facing setting, network/live spend, or wrapper test logic. No gate-contract or timeout changes.

## Acceptance criteria
- [x] Test-first pass/fail/throw/unknown/drift fixtures and mixed required/optional shuffled-order fixtures assert identical actual full order/set/exit/counts between baseline and shadow, with no explanation-for-execution substitution and deterministic sanitized full-versus-shadow output.
- [x] Shadow execution uses an explicit write-free boundary; in an isolated fixture repo, absent and preseeded env-key/receipt bytes, filenames, and presence are byte-identical before and after, while every full step/test ran.
- [x] Report emits minimal sanitized full-versus-shadow outcomes, wall time, and comparable recorded host load; wall times are compared only when host load is recorded and comparable.
- [x] Report labels proposed rank/rationale and simulated hits separately from actual fresh/unknown results, never as cached or fresh; rank uses only documented risk/relevance/failure history with stable tie-breaks across repeats and shuffled input orders, with visible rationale separate from selection/cache explanations, and required membership/verdict/actual full order remain unchanged.

## Failure conditions
- Shadow hit, rank, or selection decides the verdict, skips a test/group, or replaces execution with an explanation; mixed required/optional shuffled fixtures change required membership or actual full order.
- Actual full order/set/exit/counts differ across pass/fail/throw/unknown/drift; output is unsanitized, leaks secrets or ambient environment values, or omits full-versus-shadow outcomes; wall time is compared without comparable recorded host load; shadow writes reusable receipts or any candidate gitDir key/receipt/lock/quarantine byte; `--no-cache` alone is treated as write-free.
- Priority changes actual full execution/verdict/fingerprint, ranks by undocumented criteria, lacks stable tie-breaks or is nondeterministic, conflates priority with selection/cache, or hides a failure in a reorder.

## Validation
```sh
node --test --test-name-pattern="wave4-r1|wave4-r2" tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
```
Observe: pass/fail/throw/unknown/drift and mixed required/optional shuffled-order fixture rows show exact full order/set/exit/count invariance and all steps executed; isolated fixture gitDir snapshots match before/after both absent and preseeded; report is sanitized with full-versus-shadow outcomes, wall time, comparable recorded host load (record `cat /proc/loadavg` with timed runs and do not compare timings otherwise), and separate proposed-rank, simulated-hit, fresh, and unknown fields; rank rationale cites only documented risk/relevance/failure history with stable tie-breaks, no secrets.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** All nine shadow suites passed 100/100, including `wave4-r1` pass/fail/throw/unknown/drift invariance, sanitized report output, `wave4-r2` deterministic ranker across repeats and shuffled orders, and proposed rank/simulated hits never altering full order/set/exit/counts. Targeted probes exited 0 with `failures: []`; absent and preseeded write-free fixture gitDir snapshots were byte-identical with `freshSteps: 2`, `cachedSteps: 0`, `reuseEnabled: false`, `shadowAuthoritative: false`, all steps executed, and no skips.
- **Review/limitations:** Reviewer `25368b4d-833a-473d-8b52-c336a7b0a33a` recorded a shadow-only pass; security disposition `c9d2fd2c-e727-4640-829a-411c36f3cb09` is shadow-only and not reuse/cache-write approval. Host load was recorded per lane (~0.5–2.0 loadavg; final gate after load `1.96 4.33 2.83`), but no wall-time comparison is claimed. The actual uncached `final_gate` ran separately (exit 0, 9/9 fresh steps, 425s), not as part of the write-free shadow lane; no rollout or default change.
