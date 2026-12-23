---
id: "pr8-13"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-13: Preserve usage ranges and keep invalid prompt metrics unknown

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R18, R19
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Retain authoritative transcript `fromLine`/`toLine` ranges through every usage reconciliation branch, including numerical dominance returns, so shared ranges are charged once. Keep known baselines separate from metric completeness; if any contributing input/cache-read/cache-write bucket is invalid, derived `promptTokens` and `cacheHitRate` must be `null`/unknown, while known independent metrics remain visible.

## Scope / Owned files
- `.pi/extensions/subagent/usage.ts` normalization/reconciliation/derived metrics
- Consumers only if nullable prompt metrics require display/type adjustment
- Focused tests: `usage.test.ts`, `runtime-usage-accounting.test.ts`, `runtime-usage-reporting.test.ts`, `session-cost-usage.test.ts`

## Exclusions
Do not fabricate zero for missing fields, drop known independent metrics, create a new usage store, or change provider pricing/model selection. Do not weaken Q28's unknown-state contract.

## Acceptance criteria
- [ ] Reconciling a complete snapshot that dominates a cost-less transcript retains transcript range; a second observation of the same file/range charges cost and turns once.
- [ ] Resumed/inherited ranges remain deduplicated and existing valid usage totals still reconcile.
- [ ] A valid first turn plus a second turn with invalid `cacheRead` reports `promptTokens: null` and `cacheHitRate: null`, retains known independent metrics, and emits an incomplete-accounting warning.
- [ ] Fully valid buckets still compute the ratio and missing values never become numeric zero.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/usage.test.ts \
  .pi/extensions/subagent/test/runtime-usage-accounting.test.ts \
  .pi/extensions/subagent/test/runtime-usage-reporting.test.ts \
  .pi/extensions/subagent/test/session-cost-usage.test.ts
git diff --check
```
