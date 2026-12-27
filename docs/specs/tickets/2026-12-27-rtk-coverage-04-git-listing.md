---
id: "rtk-04"
status: ready
blocked-by: ["rtk-03"]
---

# rtk-04: Support bounded Git and directory inspection

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R2, R4
**Blocked by:** rtk-03
**Status:** ready

## Scope

Enable the spec table’s path-aware diff, history and listing forms and positive decimal log counts via the shared policy.

## Exclusions

No arbitrary flags, revisions, writable Git options, shell parsing or new status forms.

## Acceptance criteria

- [ ] Only listed flag orders and single simple repository-relative paths qualify. Traversal, leading dashes, quoting, expansion, malformed counts, external diff, output options and compound syntax cause zero probes.
- [ ] Enable only forms preserving status, diagnostics, paths and visible omission notices; raw recovery remains available.

## Validation

Run `node --test .pi/extensions/subagent/test/rtk.test.ts` with positive/negative pairs for each form. Run the paired fidelity fixtures on tracked, missing, multi-file and oversized inputs and record unsupported shapes as gaps.
