---
id: "rtk-01"
status: ready
blocked-by: []
---

# rtk-01: Keep direct Bash rewrites safe

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R1, R2
**Blocked by:** None
**Status:** ready

## Scope

Extract the shared classifier and rewrite policy behind `.pi/extensions/rtk.ts`, initially retaining the ten literal commands.

## Exclusions

No new forms, caching or authorization changes.

## Acceptance criteria

- [ ] Only exit 0 or 3 with trimmed stdout exactly `rtk <original>` permits mutation. Disabled, blank, wrapped, frozen or non-writable inputs skip probing.
- [ ] Missing or old (<0.25.0) RTK, errors, timeout, cancellation, no equivalent, altered stdout and a freeze during probing leave input intact.
- [ ] Denial and cancellation prevent execution; wrapped failure returns once without retry.

## Validation

Extend `node --test .pi/extensions/subagent/test/rtk.test.ts` with all ten literals, both handler orders and injected failures. Compare probe, authorization and execution traces.
