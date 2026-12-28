---
id: "rtk-10"
status: ready
blocked-by: ["rtk-06", "rtk-07", "rtk-09"]
---

# rtk-10: Count nested and worker invocations once

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R3, R6
**Blocked by:** rtk-06, rtk-07, rtk-09
**Status:** ready

## Scope

Feed nested and worker outcomes into the session report and reconcile child aggregates with parent observations.

## Exclusions

No changes to role authorization, transcript logging or second executions.

## Acceptance criteria

- [ ] Direct, nested, worker and worker-nested Bash have distinct attribution. Parallel calls with identical commands remain distinct; duplicate child deliveries do not inflate totals.
- [ ] Missing reports do not block settlement. No sensitive payloads are added to persisted metrics.

## Validation

Compare `/rtk` with a recording trace across all configured roles, including parallel nested calls, replayed child reports, failures and a dropped report. Inspect aggregate payloads and verify fresh-session isolation.
