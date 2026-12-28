---
id: "rtk-06"
status: ready
blocked-by: ["rtk-03"]
---

# rtk-06: Cover nested Bash without double rewriting

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R3, R4
**Blocked by:** rtk-03
**Status:** ready

## Scope

Apply the same policy and raw bypass to actual `tools.bash` calls in codemode. Reuse an existing dispatch hook if it already covers the path.

## Exclusions

No source rewriting, non-Bash interception or changes to permissions.

## Acceptance criteria

- [ ] Each allowed nested invocation executes once with at most one wrapper and exactly the authorized command. Prior freezes, raw and disabled requests win; denied calls never execute.
- [ ] Parallel calls remain independent. Filtered results expose RTK omissions or avoid unsafe wrapping; unobserved paths fail coverage.

## Validation

In live Pi with a recording stub compare direct and parallel nested `ls -la`, raw, disabled, oversized, denied and `read` cases under both handler orders. Inspect authorization, execution and final visible results.
