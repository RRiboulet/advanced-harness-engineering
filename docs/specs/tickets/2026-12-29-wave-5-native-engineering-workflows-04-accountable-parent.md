---
id: "wave5-04"
status: blocked
blocked-by: ["wave5-01"]
---

# wave5-04: Accountable parent

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R4
**Blocked by:** [wave5-01](2026-12-29-wave-5-native-engineering-workflows-01-reuse-adapted-skills-locks-provenance.md)
**Status:** blocked
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `docs/harness/workflow-schema.md`, parent/delegation prompts and injected guidance, `.pi/extensions/subagent/{index,report,worker-brief}.ts` brief/report schemas, `AGENTS.md`, `instructions/AGENTS.md`, child-scope/attribution tests

## Scope
Make parent accountability explicit in prompts, skills, injected guidance, and existing brief/report schemas (W5-R4): one accountable parent owns direct and delegated work. Frame goal/done-when/scope/risks; choose direct vs delegated; brief children with inputs, scope, expected output, validation, owned files, allowed actions, skills, parent verification; wait/steer/cancel with existing tools; verify every child claim against real files/diff/commands/gate evidence before integrating. Child summaries and `scope: "child"` verdicts are data only; parent owns settlement/final report, reconciles conflicts/duplicates, protects unrelated work, and reports pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, risks, and unverified items (never "bug-free"). `workflow-schema.md` stays descriptive/not auto-loaded.

## Exclusions
No ownership registry, child settlement, new role, ownership DB, or mandatory delegation; no relayed success without artifact/diff/command checks; no dropped child/failure, unattributed edit, unexplained conflict, hidden pre-existing/partial failure, stale proof, or passive aggregation; no default/config/gate/ceiling/permission change.

## Acceptance criteria
- [ ] Parent guidance/injected prompts require framing, direct-vs-delegated judgment, full child brief, wait/steer/cancel with existing tools, and verification of every child claim against real files/diff/commands/gate evidence before integration.
- [ ] Child summaries/`scope: "child"` verdicts are data only; parent owns settlement/final report, reconciles conflicts/duplicates, protects unrelated work, surfaces failures/blockers/scope changes, and reports pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, and unverified risk (never "bug-free").
- [ ] Negative fixture: child claims success but change is missing/check fails; parent detects gap from real diff/output, reports `failed`/`not_run`, never relays success; no live child/failure/unexplained conflict dropped.
- [ ] Existing brief/report schemas and child-scope/attribution tests reflect contract; injected guidance states it; `workflow-schema.md` stays descriptive; no registry/child settlement/forced delegation.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/domain/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/activity-attribution.test.ts
```
Manual fake child-success fixture: missing change or failing check is caught from real diff/output, reported `failed`/`not_run`, and never relayed as success; inspect rendered/injected guidance for the full brief/verification contract and child-scope report-only behavior; confirm no ownership registry, child settlement, schema default, or mandatory delegation was added.
