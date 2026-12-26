---
id: "uce-19"
status: ready
blocked-by: ["uce-18"]
---

# uce-19: Remove legacy authority paths after the migration release

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q6, Q10, Q16, Q23, Q28; migration §7.8, strictly after uce-18's warning/conversion and integrated evidence.

## What to build
Remove the retired legacy environment/grant/override implementation and compatibility paths now that the migration release has emitted warnings and provided user-accessible conversion. Update `docs/harness/extensions.md`, `subagents.md`, `skills.md`, and `workflow-schema.md` to link to the parent spec rather than restate competing rules.

## Scope
- Delete only legacy authority/code made inert by uce-17; retain explicit user requests, reviewed exact rules, protected `WorkerGrant` authorization, and any model-facing capabilities parameter solely as a Q10 request.
- Preserve existing user commands/workflows, `usageFromLine` or equivalent baselines, shared-range deduplication, unknown usage states, and current todo/ticket/run/plan/worklog record ownership.
- Confirm no old hook, environment parser, override entry, or compatibility branch can become a second allow/deny authority.

## Exclusions
No cleanup before uce-18 evidence, no dual-authorization fallback, no removal of user intent or accounting baselines, and no competing policy copied into the four documentation files. This ticket does not weaken any Q ceiling to simplify deletion.

## Acceptance criteria
- [ ] Recorded uce-18 evidence shows the migration-release warnings and conversion/reactivation paths existed before deletion; any required `not_run` gate remains unresolved and blocks completion.
- [ ] Legacy parent/worker env grants and override code/entry points are absent as authority, legacy inputs cannot allow execution, and no compatibility fallback or second decision owner remains.
- [ ] The four named harness documents link to the parent spec without competing rules; Q6 workflows and Q28 baselines/deduplication/unknown handling remain intact.

## Validation
Inspect the cleanup diff and add a focused public runtime-manifest/legacy-entry regression that is red while deprecated authority modules remain loadable and green after their removal; rerun the public legacy-input authorization regressions from uce-17 throughout with `node --test <actual-new-test-path>`. Verify all four relative doc links and run relevant existing focused suites identified from changed files. Include legacy `*`, worker caller grants, override calls, disconnected workers, and accounting-baseline negative cases; record actual commands/results rather than inventing suite names.
