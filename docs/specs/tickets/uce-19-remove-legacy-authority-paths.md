---
id: "uce-19"
status: completed
blocked-by: ["uce-18"]
---

# uce-19: Remove legacy authority paths after the migration release

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q6, Q10, Q16, Q23, Q28; migration §7.8, strictly after uce-18's warning/conversion and integrated evidence.
**Status:** completed — migration release `v5.0.0` was cut on 2026-12-23 (`6ea0c89`, PR #9) before this cleanup; retired legacy env/grant/override/migration compatibility code is removed and the four harness documents link to the parent spec.

## What to build
Remove the retired legacy environment/grant/override implementation and compatibility paths now that the migration release has emitted warnings and provided user-accessible conversion. Update `docs/harness/extensions.md`, `subagents.md`, `skills.md`, and `workflow-schema.md` to link to the parent spec rather than restate competing rules.

## Scope
- Delete only legacy authority/code made inert by uce-17; retain explicit user requests, reviewed exact rules, protected `WorkerGrant` authorization, and any model-facing capabilities parameter solely as a Q10 request.
- Preserve existing user commands/workflows, `usageFromLine` or equivalent baselines, shared-range deduplication, unknown usage states, and current todo/ticket/run/plan/worklog record ownership.
- Confirm no old hook, environment parser, override entry, or compatibility branch can become a second allow/deny authority.

## Exclusions
No cleanup before uce-18 evidence, no dual-authorization fallback, no removal of user intent or accounting baselines, and no competing policy copied into the four documentation files. This ticket does not weaken any Q ceiling to simplify deletion.

## Acceptance criteria
- [x] Recorded uce-18 evidence shows the migration-release warnings and conversion/reactivation paths existed before deletion; any required `not_run` gate remains unresolved and blocks completion.
- [x] Legacy parent/worker env grants and override code/entry points are absent as authority, legacy inputs cannot allow execution, and no compatibility fallback or second decision owner remains.
- [x] The four named harness documents link to the parent spec without competing rules; Q6 workflows and Q28 baselines/deduplication/unknown handling remain intact.

## Validation
Inspect the cleanup diff and add a focused public runtime-manifest/legacy-entry regression that is red while deprecated authority modules remain loadable and green after their removal; rerun the public legacy-input authorization regressions from uce-17 throughout with `node --test <actual-new-test-path>`. Verify all four relative doc links and run relevant existing focused suites identified from changed files. Include legacy `*`, worker caller grants, override calls, disconnected workers, and accounting-baseline negative cases; record actual commands/results rather than inventing suite names.

## Cleanup evidence (2026-12-23)

- **Release prerequisite:** `v5.0.0` annotated tag pushed on main merge commit `6ea0c890b51c140ea3cd835459e7127dcdb7918d`; release commit `04ff1cf` added the breaking/migration `CHANGELOG.md` entry, `package.json` 5.0.0 parity passed, and PR #9 merged `dev` to `main`. UCE-18 pre-cleanup evidence is recorded above and in the v5.0.0 release; live remote-provider telemetry and external mutations remain `not_run` by scope.
- **Removed compatibility code:** deleted legacy parent/worker env parsers and warnings (`PI_ALLOW_CAPABILITIES`, `PI_SUBAGENT_CAPABILITIES`, `allowedCapabilities`, migration report/convert entry points, and legacy skill-unlock parser/constant), removed the model-callable `orchestrator_override` tool while retaining explicit user `/gate override <reason>` soft-workflow activation, retained protected `WorkerGrant` authorization and model-facing capabilities only as Q10 requests, and retained `/permissions` exact rules, `/mode`, workflows, and usage baselines/deduplication/unknown states.
- **Red regression before deletion:** `node --test .pi/extensions/subagent/test/uce-19-legacy-cleanup.test.ts` → 3 tests, 1 pass, 2 fail (retired legacy exports still exposed by `events.ts` and legacy migration warnings still emitted).
- **Green focused post-cleanup run:** `node --test .pi/extensions/subagent/test/uce-19-legacy-cleanup.test.ts .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts` → 19 tests, 19 passed, 0 failed. Covers legacy `*`, caller env grant, quoted conversion rejection, removed override tool, historical override/skill-unlock inertness, protected `WorkerGrant` replay/narrowing, disconnected-worker pause/recovery, and the real RPC/pre-cleanup integrated paths.
- **Accounting/workflow regression rerun:** `node --test .pi/extensions/subagent/test/usage.test.ts .pi/extensions/subagent/test/runtime-usage-accounting.test.ts .pi/extensions/subagent/test/runtime-usage-reporting.test.ts .pi/extensions/subagent/test/session-cost-usage.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 56 tests, 56 passed, 0 failed.
- **Full extension suite:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` → 1,996 tests, 1,996 passed, 0 failed, 0 cancelled, 0 skipped.
- **Documentation links:** verified all four required relative links resolve to `docs/specs/2026-12-22-unified-capability-execution-and-context-architecture.md` (`extensions.md`, `subagents.md`, `skills.md`, `workflow-schema.md`); `git diff --check` and `node tools/branch-base.mjs` passed.
