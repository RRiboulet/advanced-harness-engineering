---
id: "rtk-03"
status: ready
blocked-by: ["rtk-01"]
---

# rtk-03: Recover direct Bash evidence without recall

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R1, R4
**Blocked by:** rtk-01
**Status:** ready

## Scope

Provide and document a per-call raw bypass and omission safeguards at the direct Bash boundary. Build paired CLI/Pi fidelity fixtures reusable by new families.

## Exclusions

No unlimited output, permission bypass, automatic reruns or reliance on recall.

## Acceptance criteria

- [ ] Raw requests skip RTK under normal authorization and Pi limits. Results equal disabled RTK with recall unavailable.
- [ ] Every RTK omission remains explicit after Pi truncation; preserve exact exit codes, paths and actionable diagnostics. Unsafe shapes stay unwrapped and any conflict with the ten-literal contract is reported as a blocker.

## Validation

Compare disabled, wrapped and bypassed Git and listing calls for short, multiline, long-line, oversized and invalid-path fixtures. Force a hidden omission marker and a failed wrapped command; verify visible warning or prevention and one execution per request.
