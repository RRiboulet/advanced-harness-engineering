---
id: "wave5-04"
status: done
blocked-by: []
---

# wave5-04: Accountable parent

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R4
**Blocked by:** None (wave5-01 complete)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `docs/harness/workflow-schema.md`, parent/delegation prompts and injected guidance, `.pi/extensions/subagent/{index,report,worker-brief}.ts` brief/report schemas, `AGENTS.md`, `instructions/AGENTS.md`, child-scope/attribution tests

## Scope
Make parent accountability explicit in prompts, skills, injected guidance, and existing brief/report schemas (W5-R4): one accountable parent owns direct and delegated work. Frame goal/done-when/scope/risks; choose direct vs delegated; brief children with inputs, scope, expected output, validation, owned files, allowed actions, skills, parent verification; wait/steer/cancel with existing tools; verify every child claim against real files/diff/commands/gate evidence before integrating. Child summaries and `scope: "child"` verdicts are data only; parent owns settlement/final report, reconciles conflicts/duplicates, protects unrelated work, and reports pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, risks, and unverified items (never "bug-free"). `workflow-schema.md` stays descriptive/not auto-loaded.

## Exclusions
No ownership registry, child settlement, new role, ownership DB, or mandatory delegation; no relayed success without artifact/diff/command checks; no dropped child/failure, unattributed edit, unexplained conflict, hidden pre-existing/partial failure, stale proof, or passive aggregation; no default/config/gate/ceiling/permission change.

## Acceptance criteria
- [x] Parent guidance/injected prompts require framing, direct-vs-delegated judgment, full child brief, wait/steer/cancel with existing tools, and verification of every child claim against real files/diff/commands/gate evidence before integration.
- [x] Child summaries/`scope: "child"` verdicts are data only; parent owns settlement/final report, reconciles conflicts/duplicates, protects unrelated work, surfaces failures/blockers/scope changes, and reports pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, and unverified risk (never "bug-free").
- [x] Negative fixture: child claims success but change is missing/check fails; parent detects gap from real diff/output, reports `failed`/`not_run`, never relays success; no live child/failure/unexplained conflict dropped.
- [x] Existing brief/report schemas and child-scope/attribution tests reflect contract; injected guidance states it; `workflow-schema.md` stays descriptive; no registry/child settlement/forced delegation added.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/domain/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/activity-attribution.test.ts
```
Manual fake child-success fixture: missing change or failing check is caught from real diff/output, reported `failed`/`not_run`, and never relayed as success; inspect rendered/injected guidance for the full brief/verification contract and child-scope report-only behavior; confirm no ownership registry, child settlement, schema default, or mandatory delegation was added.

## Evidence

- **Red before guidance:** added focused regressions in `.pi/extensions/subagent/test/domain/uce-10-worker-briefs.test.ts` (`wave5-04` injected parent guidance, schema carrier-neutrality, negative fake-success fixture) and shared fanout/guidance assertions in `domain/plan.test.ts` / `rpc/activity-attribution.test.ts`. The guidance test failed on current `promptGuidelines` (only the wait line) before implementation.
- **Fixed:** added concise parent-facing injected guidance (`PARENT_ACCOUNTABILITY_GUIDANCE`, `SAFE_FANOUT_GUIDANCE`) to the `subagent` tool `promptGuidelines` in `.pi/extensions/subagent/adapters/subagent-tool.ts`, and matching accountability contract sections to `docs/harness/subagents.md` and `skills/delegation-playbook/SKILL.md`. No ownership metadata/schema fields, registry, child settlement, default, scheduler, or forced delegation added; `worker-brief.ts` schema remains 17 carrier-neutral keys with no `owned*` fields; `delegation.ts`, `AGENTS`, `workflow-schema.md`, and `orchestrator-delegation.test.ts` untouched.
- **Green:** `node --test .pi/extensions/subagent/test/domain/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/activity-attribution.test.ts` → 21 tests, 21 pass, 0 fail. Affected adapter/codemode/composition checks (`tool-adapters`, `tool-adapters-characterization`, `codemode-catalog`, `wave2-08-compact-context`, `parent-composition`, `lifecycle-exposure`) → 28 pass, 0 fail.
- **Negative fixture:** fake child reported `status: "ok"` and claimed `src/claimed.ts` while real `git status --porcelain` was empty, file `stat` rejected, real `node --test src/claimed.test.ts` exited non-zero, attributed edits/passed commands stayed empty, and parent-facing `runSummary` showed the claim only as `reported: ok` / `report files` (never as passing attribution). Guidance requires reporting `failed`/`not_run` and verification against real files/diff/commands/gate evidence; `scope: "child"` verdicts are data only (never "bug-free").
