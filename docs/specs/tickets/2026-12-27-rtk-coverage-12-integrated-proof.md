---
id: "rtk-12"
status: ready
blocked-by: ["rtk-02", "rtk-04", "rtk-05", "rtk-08", "rtk-10", "rtk-11"]
---

# rtk-12: Verify coverage, savings and latency together

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R1, R2, R3, R4, R5, R6, R7
**Blocked by:** rtk-02, rtk-04, rtk-05, rtk-08, rtk-10, rtk-11
**Status:** ready

## Scope

Run the frozen paired workload against the integrated implementation and publish reproducible results and a pass/fail decision.

## Exclusions

No post hoc changes to workload weights, safety exceptions, global gain substitution or full-session billing claims.

## Acceptance criteria

- [ ] R1–R6 pass together, including warm-cache guards, raw recovery in every available context, visible omissions, exact statuses, no duplicate execution and matching UI/trace counts.
- [ ] Require at least 20% aggregate reduction using `100 × (disabled − enabled) / disabled` and at most 50 ms median paired eligible latency increase. Missing evidence, zero baseline or either miss blocks acceptance.
- [ ] Report per-family and overall totals, signed deltas, cache mix, regressions, recovery costs, trial order, versions and task evidence.

## Validation

Run `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs`. Execute the rtk-02 published command on the frozen mix. Reconcile nested worker traces and UI totals; record both thresholds and any misses without shrinking the denominator.
