---
id: "wave4-06"
status: done
blocked-by: []
---

# wave4-06: Exact counts, honest statuses, and fresh-versus-cached evidence

**Parent:** [Wave 4 incremental verification specification](../2026-12-29-wave-4-incremental-verification.md)
**Requirements:** W4-R7
**Blocked by:** None (wave4-01, wave4-04, and wave4-05 resolved)
**Status:** done
**Conflict group:** `tools/quality-gate.mjs`, `tools/quality-gate.test.mjs`, `tools/run-subagent-tests.mjs`, `tools/run-subagent-tests.test.mjs`, `.agent/quality.yaml` (serialize last after dependencies; no overlapping timed runs)

## Scope
Extend gate/shadow summary, receipt, and evidence reporting to emit exact counts per step/group and test totals: actual fresh counts, simulated proposed-hit counts clearly labeled and never cached or fresh, and unknown and cancelled counts separately. Cached counts appear only in isolated temporary-repo fixture tests or after reuse is separately authorized, and cached tests are never counted fresh. Cancelled, unknown, partial, truncated, timeout, and unreadable results are never pass and never zero-fill incomplete counts; cancellation is reported explicitly; omitted steps remain not-run; wrapper versus per-suite timeouts stay distinct; summary totals reconcile with raw suite results. `require_executed_tests` is revalidated on every cache hit, and failed/previously failing/flaky/missing-proof checks rerun rather than reusing old receipts. Supplemental tests remain outside `final_gate`, listed separately; evidence records revision, commands, results, host load, and limitations. Cache-hit and `--no-cache` repeat comparisons run only in isolated temporary repos, never as a bare-repo gate. Offline, canonical tests only, wrappers import-only; no reuse/shadow writes or default changes.

## Exclusions
No enabling reuse, cache writes, or shadow writes; no bare-repo gate or candidate-repo cache-hit/`--no-cache` repeats (isolated temporary repos only); no default/config/timeout/concurrency change; no merging supplemental tests into `final_gate`; no counting simulated hits as cached/fresh, cached as fresh, or cancelled/incomplete as pass/zero; no network, credentials, or live spend; no test logic in compatibility wrappers; no commits.

## Acceptance criteria
- [x] Gate and shadow evidence report exact per-step/group and test totals: fresh, simulated proposed hits (labeled separately, never cached/fresh), unknown, and cancelled separately; cached counts only in isolated temporary-repo fixtures or after separate authorization.
- [x] Cancelled, unknown, partial, truncated, timeout, and unreadable results are never pass and never zero-fill incomplete counts; omitted steps are not-run; wrapper versus per-suite timeouts remain distinct; totals reconcile with raw results without double counting.
- [x] `require_executed_tests` is revalidated on every hit; failed, previously failing, flaky, or missing-proof checks rerun instead of reusing stale receipts.
- [x] Supplemental tests stay outside `final_gate` and are reported separately; evidence records revision, commands, results, host load, and limitations.
- [x] No reuse/shadow writes or default changes; cache-hit and `--no-cache` repeat comparisons run only in isolated temporary repos with no bare-repo gate; compatibility wrappers remain import-only.

## Failure conditions
- Cached counts inflate fresh/executed totals, simulated hits are reported cached/fresh, or cancelled/unknown/partial/truncated/timeout/unreadable results are defaulted to zero/pass or zero-fill incomplete counts.
- Stale/failing/flaky/missing-proof results are reused, a suite is counted twice, or supplemental tests are counted as covered by a green final gate or merged into `final_gate`.
- Evidence omits failures, limitations, or cancellation; cache-hit or `--no-cache` repeat comparison runs as a bare-repo gate or against a candidate repo instead of isolated temporary repos; shadow/reuse writes occur in candidate `<gitDir>`.

## Validation
```sh
node --test --test-name-pattern="wave4-r7" tools/quality-gate.test.mjs tools/run-subagent-tests.test.mjs
node --test tools/bench/supplemental/supplemental.test.mjs
```
Isolated temporary-repo fixtures cover mixed shell/Node results, test-only cache hits, cancelled execution with incomplete counts, partial/truncated output, failures, both timeout boundaries, and cache-contract rejection; assert fresh/simulated/cached/unknown/cancelled totals reconcile with raw output totals, cancelled/unknown/partial never pass or zero-fill, simulated hits are never cached/fresh, and cache-hit/`--no-cache` repeat comparisons run only in isolated temporary repos with no bare-repo gate. Supplemental coverage is listed separately and `node --test tools/bench/supplemental/supplemental.test.mjs` runs independently without being folded into final-gate counts.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100, including seven `wave4-r7` tests for exact fresh/cached/unknown/cancelled/simulated separation, group/plan reconciliation, cache validation rejecting failing/flaky/cancelled/missing-proof/legacy receipts, redaction, cancelled incomplete counts, and unknown host load without fake zero. Gate/launcher suite passed 177/177; supplemental suite passed 13/13 separately.
- **Final-gate reconciliation:** Actual uncached `final_gate` exited 0 with 9/9 fresh steps, 0 cached, 425s, `exact.reconciliation.ok: true`, observed 3115 pass/0 fail, 4 unknown-count lint steps (`syntax`, `validate-skills`, `rule-table`, `skills-index`), and `pi-subagent-tests` `outputTruncated: true` reported honestly. Host load was recorded per lane; no clean timing comparison is claimed.
- **Review/limitations:** Shadow-only disposition (`25368b4d-833a-473d-8b52-c336a7b0a33a`, `c9d2fd2c-e727-4640-829a-411c36f3cb09`); cached counts appear only in isolated fixtures, supplemental is not merged into `final_gate`, and no reuse, rollout, or default change is authorized.
