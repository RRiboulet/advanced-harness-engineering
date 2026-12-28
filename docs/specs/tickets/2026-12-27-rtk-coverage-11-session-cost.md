---
id: "rtk-11"
status: ready
blocked-by: ["rtk-09"]
---

# rtk-11: Show compact RTK coverage in session-cost

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R6
**Blocked by:** rtk-09
**Status:** ready

## Scope

Render the session report in the existing session-cost footer and status fallback.

## Exclusions

No independent counting, billing changes or global gain attribution.

## Acceptance criteria

- [ ] Both surfaces match `/rtk` on the same snapshot and distinguish estimates from measured values or unavailable savings.
- [ ] Missing metrics, UI teardown and a new session leave no stale totals or broken cost display.

## Validation

Inject known family/context totals into both UI modes and compare with `/rtk`. Exercise absent metrics, reset and teardown; check commands and paths never appear.
