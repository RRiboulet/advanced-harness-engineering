---
id: "rtk-09"
status: ready
blocked-by: ["rtk-01"]
---

# rtk-09: Expose session-local coverage through /rtk

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R6
**Blocked by:** rtk-01
**Status:** ready

## Scope

Collect direct Bash lifecycle counts and expose `/rtk` grouped by family and context. Define an idempotent invocation identity usable by nested and child reports.

## Exclusions

No execution replay, billing adjustments, inferred benchmark savings or persistent sensitive telemetry.

## Acceptance criteria

- [ ] Report calls, eligible calls, accepted rewrites, successful wrapped executions, skips by reason and failures by stage. Accepted but failed execution is not success.
- [ ] Estimates require a documented basis and label; otherwise display unavailable. Session reset clears totals, duplicate events count once and absent telemetry cannot break execution.

## Validation

Compare `/rtk` against a known direct trace with disabled, rejected, failed probe, wrapped failure, success and duplicate events. Start a new session and inspect persisted metrics for command, path, output and recall-ID sentinels.
