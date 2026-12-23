---
id: "uce-14"
status: completed
blocked-by: []
---

# uce-14: Make catalogs deterministic and restrictions runtime-only

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q2, Q26, and Q28's deterministic tool-order evidence; migration §7.7.

## What to build
Build tool schemas/catalog entries deterministically at parent/worker initialization with stable ordering and structural filtering for initialized role/integration availability. Use uce-13 deltas and runtime enforcement for temporary restrictions/grants instead of rewriting active schemas.

## Scope
- Structurally inaccessible entries stay absent from the model catalog while user-only `/permissions list`/`explain` show the reason and concrete activation path.
- Temporary deny/grant changes for already eligible entries preserve schema bytes/order and alter runtime decisions through deltas; grants never reveal structurally filtered entries.
- Genuine integration availability changes increment the catalog structure version and follow Q25's recorded rebuild rule; cover nested codemode and live existing workers.

## Exclusions
No temporary dynamic registration/`setActiveTools` schema rewriting, inaccessible-schema leak, or grant-based structural discovery. Section 8's exact sort tuple and canonical-hash format are optional; deterministic bytes/order and correct versions are required. Shared context/permissions files are coordination risks, not new blockers.

## Acceptance criteria
- [x] Two identical initializations produce byte-identical ordered catalogs; a disabled integration is absent from the model catalog but has a user activation remedy.
- [x] Temporary deny then grant preserves catalog schema bytes/order, emits the required delta, and changes only runtime decisions; a grant cannot reveal a filtered entry.
- [x] A real fixture availability change alone increments structure version and records a rebuild; nested and existing-worker resolution use the same catalog/version contract.
- [x] Fixed-clock/seed canonical tool-order output is stable after replacing volatile IDs with stable labels.

## Validation
Add red→green regressions at the public catalog builder and serialized-model-input seam with fixture integrations, temporary rules, nested resolution, and a controllable existing worker. Run `node --test <actual-new-test-path>` before/after implementation. Compare canonical bytes/order and decisions, and include filtered-grant, duplicate-delta, temporary-registration, structural-change, and volatile-ID negative cases; record actual commands/results.

## Implementation evidence (2026-12-23)

- Red before fixes (interrupted checkout): `node --test .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts` → 3 passed, 2 failed. Failures: hidden disabled-integration tool omitted the exact tool activation/remedy; `catalog-restriction` delta persisted a synthetic sentinel in its payload.
- Green after fixes: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts` → 6 passed, 0 failed. Added/covered deterministic byte-identical catalogs, hidden-integration reasons and `/permissions` remedy text, temporary deny/grant schema/version preservation, duplicate-delta suppression, grant-cannot-reveal-filtered-entry, parent/worker availability refresh/rebuild records, direct/nested/worker resolution, fixed-clock/seed volatile-ID labeling, and parent integration with real Pi tool inventory keeping ordinary tools (read/edit/write/bash) callable without prompts while disabled Jira denies structurally before prompting.
- Focused delta/integration regressions: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts` → 25 passed, 0 failed.
- Policy/extension-load/role-tools integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts` → 71 passed, 0 failed.
- Delegation runtime integration (includes getActiveTools-only parent hosts; ordinary tools no longer fail closed via temporary exposure): `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 91 passed, 0 failed.
- `git diff --check -- .pi/extensions/orchestrator/context-delta.ts .pi/extensions/orchestrator/index.ts docs/specs/tickets/uce-14-deterministic-catalog-restrictions.md` → exit 0.
- Focused implementation: structural catalog hidden-tool activation/remedy now includes both integration and exact tool remedies; `catalog-restriction` deltas project onto typed structural fields in `context-delta.ts` so arbitrary data/sentinels cannot persist; parent catalog capture only treats a complete `getAllTools()` inventory as structural availability, so `getActiveTools()` temporary exposure/restrictions cannot blanket-deny ordinary Pi tools. No full quality gate was run in this delegated scope.

## Security review remediation evidence (findings 3, 4, 5; 2026-12-23)

- Assigned scope only: pending approvals across restrictive mode changes, live worker role/catalog-restriction enforcement and production sync fields, and read-only role shell ceilings independent of explicit implement mode. No full quality gate was run in this pass; no real credentials, external mutations, or live services were used.
- Red before implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts` → 0 passed, 5 failed. Failures reproduced pending parent capability approval and pending worker grant approval surviving `/mode review`, live `security-reviewer` role and `catalogRestrictions: ["write"]` updates not enforced, production sync publishing `role: "parent"`/empty catalog restrictions, and explicit implement read-only role accepting `touch` shell mutation.
- Green after implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts` → 5 passed, 0 failed. The new distinct file exercises production parent/subagent hooks and worker policy sync for pending mode recheck/denial without rule installation, effective live role/catalog ceilings on the next call, production sync worker-role/catalog restriction publication, and read-only role shell denial under explicit implement while preserving ordinary read.
- Focused integration after final integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts` → 58 passed, 0 failed.
- Additional focused integration: selected `uce-01`–`uce-17` plus the new regression file → 144 passed, 0 failed; `node --test --test-concurrency=2 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/review.test.ts` → 321 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts` → 9 passed, 0 failed. No acceptance criteria were reopened.
- Implementation summary for this pass: pending parent approval contexts refresh role/mode while preserving invocation identity; pending worker grants recompute parent mode/role ceilings after the prompt; live worker policy updates apply effective role and exact catalog restrictions; production sync publishes the trusted worker launch role and structural catalog hidden IDs; trusted/explicit read-only role profiles apply a read-only shell ceiling independent of parent mode while the legacy child-env unrestricted-bash contract remains covered by existing tests.
