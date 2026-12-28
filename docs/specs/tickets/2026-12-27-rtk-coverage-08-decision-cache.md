---
id: "rtk-08"
status: ready
blocked-by: ["rtk-03"]
---

# rtk-08: Reuse validated decisions within a session

**Parent:** [RTK coverage in ordinary Pi sessions](../2026-12-27-rtk-coverage.md)
**Requirements:** R1, R5
**Blocked by:** rtk-03
**Status:** ready

## Scope

Add a bounded in-memory decision cache. Document capacity, eviction and invalidation. Match exact command, cwd, binary/version and effective configuration; bypass uncertain context.

## Exclusions

No cached output, authorization, transient errors or cross-session reuse.

## Acceptance criteria

- [ ] Warm repeats skip the rewrite probe but execute afresh. Context change, eviction and session end invalidate reuse.
- [ ] Reapply eligibility, raw, disable, cancellation, freeze and authorization checks even on hits. A transient failure cannot suppress a later successful probe.

## Validation

Count probes and executions in `node --test .pi/extensions/subagent/test/rtk.test.ts` for repeats, each changed key, capacity plus one, new session, transient failure then success and warm calls followed by each guard or denial.
