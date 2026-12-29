---
id: "wave21-04"
status: done
blocked-by: ["wave21-03"]
---

# wave21-04: Restrict same-model comparisons to verified matching cells

**Parent:** [Wave 2.1 direct-first adaptive execution specification](../2026-12-28-wave-2-1-direct-first-execution.md)
**Requirements:** R3
**Blocked by:** wave21-03
**Status:** done
**Conflict group:** shared tools/bench summarize/comparison/fixtures/tests (serialize with wave21-03/06/07; starts after wave21-03)

## Scope
Consume [wave21-03](2026-12-28-wave-2-1-direct-first-execution-03-benchmark-actual-model-accounting-metadata.md)'s actual parent/worker metadata in the existing [wave2-14](2026-12-28-wave-2-adaptive-execution-14-offline-three-arm-benchmark-wiring.md) summarize/comparison path. Allow same-model claims or head-to-head comparisons only when the captured actual provider/model for parent and workers is verified matching and identical across compared cells; mixed, missing, unknown, or legacy cells lacking the required actual fields are marked and excluded rather than silently included. Retain failed/timeout/blocked cells, acceptance-first ordering, protocol mismatch reporting, and backwards-compatible reads of old v1 cells.

## Exclusions
No assuming protocol model equals worker model; no silently aggregating or comparing mixed/missing/unknown/legacy-missing cells as same-model; no hiding failed/timeout/blocked cells; no post-hoc edits to protocol, tasks, checks, or historical result cells; no schema rewrite or parallel store; no live spend or default promotion.

## Acceptance criteria
- [x] Same-model claims/comparisons occur only for cells whose captured actual parent/worker provider/model values are verified equal and matched; mixed, missing, unknown, or legacy-missing cells are visibly marked and excluded from those claims.
- [x] Offline fixtures cover verified match, mixed worker mismatch, missing/unknown fields, legacy v1 loading, and secret redaction; summaries keep acceptance before efficiency and never silently drop failed/timeout/blocked cells.

## Failure conditions
- Protocol model is used as worker model, or mixed/missing/unknown/legacy cells still produce same-model claims or head-to-head comparisons.
- Legacy v1 files crash or fail to load, or fixtures are silently aggregated.
- Failed/timeout/blocked cells are hidden, historical cells are edited, live spend occurs, or defaults change.

## Validation
```sh
node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
```
Manual: inspect summarize output for fixtures covering verified match, worker mismatch, missing/unknown fields, and legacy v1; run `node tools/bench/summarize.mjs --compare <fixture-armA> <fixture-armB> --results-dir <fixture-dir>` on offline fixtures; verify excluded/marked cells and acceptance-first reporting, and confirm no live calls or result edits.

## Evidence
### wave21-04 implementation evidence

- **Tested revision:** `e738efa` current checkout with uncommitted wave21-03/04 changes (no branch switch, no commit, no live/provider call, no historical result/pilot edits).
- **Changed files:** `tools/bench/summarize.mjs`, `tools/bench/lib/events.mjs` (shared `evaluateModelVerification`/`totalUsageSignal`), `tools/bench/run.test.mjs`, `.pi/extensions/subagent/test/bench.test.ts`, `tools/bench/README.md`, `tools/bench/fixtures/accounting/results/*` (verified/mixed/missing/legacy/crossmismatch arms) + fixture README; ticket evidence.
- **Comparison gating:** `summarize.mjs` now evaluates each cell's captured accounting (`evaluateModelVerification`). Same-model/efficiency claims require both compared cells' captured actual parent/worker identities verified equal and matching each other; mixed, missing, unknown, legacy-missing, malformed, or usage-unknown cells are marked (`modelVerification`, `modelComparison`, `summary.modelExcludedCells`, `modelVerification.excluded`, Markdown model-verification section) and excluded from efficiency deltas/medians (`excludedUnverifiedModelCells`, comparable `no (..., model excluded)`). Verified identities differing across arms produce a `capturedModel:mismatch` protocol mismatch and fail the gate. Acceptance is still reported first for every cell; failed/timeout/blocked cells remain in acceptance and denominators; protocol-mismatch and missing-cell behavior is retained.
- **Offline fixture/summary outputs (all writes under `/tmp`, fixture cells under `tools/bench/fixtures/accounting/results`):**
  - `--compare verified-current-warn verified-candidate` -> exit `0`; `sameModelVerified: true`, `efficiencyComparable: true`, `delta.tokens: +40`, `matchedAcceptedCells: 1`, `modelExcludedCells: 0`.
  - `--compare mixed-current-warn mixed-candidate` -> exit `0`; status `mixed`, `sameModelVerified: false`, `efficiencyComparable: false`, `delta: null`, `matchedAcceptedCells: 0`, `modelExcludedCells: 1`; acceptance retained.
  - `--compare missing-current-warn missing-candidate` -> exit `0`; status `missing`, excluded, tokens unknown; acceptance retained.
  - `--compare legacy-current-warn legacy-candidate` -> exit `0`; both legacy v1 cells load and summarize (`legacy-missing`), excluded from efficiency/same-model claims; acceptance retained.
  - `--compare crossmismatch-current-warn crossmismatch-candidate` -> exit `1`; `capturedModel:mismatch` in `protocolMismatches`, `zeroRegressionGate: false`, efficiency excluded.
  - `--state legacy-current-warn --results-dir tools/bench/fixtures/accounting/results --out /tmp/wave21-legacy.json` -> exit `0`, legacy v1 cell readable with `legacy-missing (legacy-missing-accounting)`.
- **Tests/verification:** `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` -> exit `0`, 91 tests, 91 pass, 0 fail (includes new runner/redaction/subagent-accounting tests and summarize fixture/gating tests); `git diff --check` clean.
- **Limitations:** cells created before wave21-03 lack accounting and therefore can no longer be compared as same-model/efficiency evidence (deliberately excluded; acceptance still visible). Same-model verification requires captured actual fields from pi traces/sessions; non-pi runners or missing/malformed traces remain unknown. Fixtures are synthetic offline data, not live benchmark evidence; no default promotion, no new live spend, no full gate.

### Metadata reconciliation (today; historical sections above retained)

- Historical evidence above was recorded on the `e738efa` working tree and is preserved unchanged; the code landed in `033b220` and later HEAD `e406eb5`.
- Current focused verification on today's working tree: `node --test tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts` -> exit `0`, 135 tests (`run.test.mjs` 92 + `bench.test.ts` 43), 135 pass, 0 fail/cancelled/skipped/todo.
- Body `**Status:**` reconciled from stale `ready` to `done` (frontmatter was already `done`). Same-model exclusions remain enforced; no live calls, result edits, approvals, or default promotion were made.
