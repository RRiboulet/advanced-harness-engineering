---
id: "uce-15"
status: completed
blocked-by: []
---

# uce-15: Extend runtime usage accounting with explicit unknown states

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q28's runtime accounting and deterministic usage evidence; missing/corrupt transcript failure case.

## What to build
Extend the existing session-cost footer, subagent usage, and run/plan/task/attempt records with uncached input, output, cache read/write, cost, and cache-hit rate for parent and workers. Preserve existing record owners, `usageFromLine` baselines, and shared-transcript-range deduplication; do not create another accounting database.

## Scope
- Preserve `promptTokens = uncachedInput + cacheRead + cacheWrite`; when those fields are known and the denominator is positive, report `cacheHitRate = cacheRead / promptTokens` as a ratio or explicitly labeled percent. Otherwise report `unknown`.
- Keep output and cost independently nullable/unknown; null never means free or zero. Attribute fork/resume/plan attempts and inherited context without double counting.
- Skip corrupt usage lines with a warning, preserve known baselines, and mark affected accounting incomplete. Use fixed-clock/seed fixtures and stable labels for volatile IDs.

## Exclusions
No fabricated zeroes/hit rates, inherited-context charges as worker work, parent/worker cache-sharing assumption, live CI cache threshold, or parallel task/cost store. Section 8's exact footer labels/drill-down presentation are proposals; the existing footer and run/plan reporting seams remain required.

## Acceptance criteria
- [x] Complete fixtures reconcile cache R/W, uncached input, output, cost, and hit rate across footer and run/plan/task/attempt reports for parent/workers without double counting fork/resume/retry/shared ranges.
- [x] Missing provider fields and a zero denominator report hit rate `unknown`; missing output/cost remain independently `unknown`, never zero.
- [x] Missing/corrupt transcript usage lines warn, preserve known baselines, and mark accounting incomplete without duplication or a zero claim.
- [x] Two fixed-clock/seed fixture runs produce identical canonical usage output after stable volatile-ID labeling.

## Validation
Add red→green regressions at the public usage-reader, footer, and run/plan reporting seams with synthetic complete/missing/corrupt transcript and provider-usage fixtures. Run `node --test <actual-new-test-path>` before/after implementation. Include formula/ratio checks, zero denominator, independent unknowns, nested advisor/tool-result usage, fork/resume/plan attempts, shared ranges, corrupt lines, and repeated deterministic output; record actual commands/results and defer real provider telemetry to uce-18.

## Implementation evidence (2026-12-23)

- Red before implementation: archived `c902101` to `/tmp/uce-13-15-base-red`, linked the existing `node_modules`, copied the UCE-15 regression files from `db536c9`, and ran `node --test .pi/extensions/subagent/test/runtime-usage-accounting.test.ts .pi/extensions/subagent/test/runtime-usage-reporting.test.ts .pi/extensions/subagent/test/runtime-usage-review-regressions.test.ts .pi/extensions/subagent/test/runtime-usage-rpc.test.ts .pi/extensions/subagent/test/session-cost-usage.test.ts .pi/extensions/subagent/test/session-cost-review-regressions.test.ts .pi/extensions/subagent/test/usage.test.ts` → 0 passed, 24 failed (the old reader/reporting lacked the extended buckets, unknown states, and reconciliation contract).
- Green: the same command with `--test-concurrency=1` → 56 passed, 0 failed. Coverage includes complete parent/worker/footer reconciliation, nested advisor and tool-result usage, prompt-bucket formula and hit-rate ratio, zero-denominator and independent output/cost unknowns, corrupt and null usage lines with retained baselines, fork/resume retry/shared-range deduplication, plan/task/attempt reporting, and repeatable canonical output without volatile IDs.
- Broader footer and run-report integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/session-cost.test.ts .pi/extensions/subagent/test/session-cost-lifecycle.test.ts .pi/extensions/subagent/test/finalize-notify.test.ts .pi/extensions/subagent/test/cards.test.ts` → 55 passed, 0 failed.
- Real provider telemetry capture is `not_run` here and deferred to UCE-18; no live credentials, external services, or fabricated zero/hit-rate values were used.
