---
id: "rtk-02"
status: ready
blocked-by: []
---

# rtk-02: Freeze a representative comparison workload

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R7
**Blocked by:** None
**Status:** ready

## Scope

Publish a versioned workload mix and reproducible paired runner before comparing results. Include other tools, ineligible calls, direct, nested and child Bash, errors, short and oversized output, cold/warm repeats and explicit raw recovery.

## Exclusions

No production replay, workload tuning against results or release verdict.

## Acceptance criteria

- [ ] The manifest pins inputs, expected evidence, tokenizer, environment and trial order. The runner alternates disabled/enabled order across repeated trials on one checkout and host with fixed Pi/RTK versions.
- [ ] Only final model-visible results after Pi caps and codemode filtering count, once each, including recovery. Dispatch-to-result timing includes probes.
- [ ] Synthetic pairs report counts, eligibility, rewrites, totals, signed family and aggregate deltas and median paired eligible latency. Zero baseline is N/A; missing evidence cannot pass.

## Validation

Publish the runner command and workload weights. Run a disabled/disabled control and hand-calculated synthetic cases with nested output, negative savings, zero baseline and a missing result; compare totals and timing math.
