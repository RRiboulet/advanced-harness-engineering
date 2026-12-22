---
id: "uce-09"
status: ready
blocked-by: ["uce-07", "uce-12"]
---

# uce-09: Preserve delegation controls and user workflows without bypasses

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q4, Q6, Q12; preserves the safety ceilings referenced by Q19–Q23.

## What to build
Keep delegation `off`/`warn`/`enforce` as workflow-routing controls and `!direct` as a delegation-only prefix. Preserve existing user commands and observable workflows while their internals move to the central engine; compatibility does not retain legacy model-callable grant/override authority.

## Scope
- `off` disables delegation guardrails, `warn` advises, and `enforce` applies configured workflow blocks; none changes central authorization, hard protections, mode/role/repo/worker ceilings, skill locks, or safety budgets.
- Smoke `/delegation`, `/review`, `/gate`, user-invoked skills, single/plan `subagent`, worklog operations, and cost/status viewing, including single/fan-out/dependency-plan flows.
- Avoid duplicate commands or parallel decision owners. Shared command/runtime files require coordination, not artificial dependencies beyond the mode and skill contracts above.

## Exclusions
`!direct` cannot bypass sensitive approval, explicit plan/review, locked skills, repo/role/worker restrictions, hard host denies, or budgets. Do not remove user intent/workflows when legacy authority is retired in uce-17/uce-19.

## Acceptance criteria
- [ ] One workflow violation changes from allowed/off to warning/warn to configured block/enforce while the same sensitive operation follows the identical approval rule in all three modes.
- [ ] Compared at each delegation mode, `!direct` changes only the delegation cap; sensitive push, review-mode write, locked-skill read, and other non-delegation ceilings still prompt/deny.
- [ ] Every listed command and single/fan-out/dependency-plan workflow remains available with worklog read/post and cost status, without duplicates or a legacy override becoming a grant.

## Validation
Add red→green public delegation-runtime/command-entry regressions for routing and `!direct`, using fixture skills, sensitive operations, mode/role/repo/worker ceilings, and spies; run `node --test <actual-new-test-path>` before/after implementation. Separately record a manual smoke result for every Q6 entry point and workflow as pass or `not_run`, with actual commands. Include all three delegation modes and every non-delegation ceiling as negative cases.
