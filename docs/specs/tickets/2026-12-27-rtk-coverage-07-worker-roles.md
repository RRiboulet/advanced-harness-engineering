---
id: "rtk-07"
status: ready
blocked-by: ["rtk-03"]
---

# rtk-07: Exercise Bash policy across worker roles

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R3, R4
**Blocked by:** rtk-03
**Status:** ready

## Scope

Use an isolated worker startup fixture (reuse retro-05 if available) to wire or verify the shared policy and per-call raw recovery in every configured role.

## Exclusions

No role grants, launcher redesign, duplicate extension registration or paid inference.

## Acceptance criteria

- [ ] For each role, allowed Bash executes the exact authorized command once, with at most one rewrite. Denied or unavailable Bash stays inaccessible; record the reason.
- [ ] Frozen, raw and disabled calls have zero rewrites. A missing hook on an available path fails validation.

## Validation

Launch isolated workers with local responses and a recording stub. Compare `ls -la`, oversized, raw and denied cases against each role's permissions and both handler orders. Run the worker integration suite.
