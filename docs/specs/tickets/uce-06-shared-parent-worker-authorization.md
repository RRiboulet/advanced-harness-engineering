---
id: "uce-06"
status: completed
blocked-by: ["uce-02", "uce-05"]
---

# uce-06: Unify parent/worker authorization and cap role profiles

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q3; composes Q1 and Q15 across every call path.

## What to build
Use the same versioned authorization engine and decision contract in parents and workers for direct, nested codemode, MCP, extension, and delegated calls. Treat role profiles as ceilings and intersect user grants, role, execution mode, repo restrictions, and explicit worker grants.

## Scope
- Bind authorization to trusted execution/launch context, including parent tool-call identity where applicable; worker-controlled environment, parameters, tools, and capabilities cannot widen it.
- Apply the same intersection to nested delegation and existing/new workers without allowing transcript content or role briefs to grant authority.
- Keep `orchestrator/events.ts` as a cross-extension import path, not a second engine.

## Exclusions
No path-specific authorization, classifier-as-allow, role-as-grant, or worker self-amplification. Shared policy/RPC/handoff files with uce-02, uce-05, and uce-10 require hunk coordination and focused reruns, not extra ticket blockers.

## Acceptance criteria
- [x] The same fixture operation through parent, worker, nested codemode, MCP, and nested delegation returns the same central decision, versions, and matched sources for identical scopes.
- [x] A parent capability omitted from a worker or read-only role denies on every direct/nested path.
- [x] Worker requests to widen tools/capabilities or alter environment/parameters change no decision; nested delegation cannot amplify access.

## Validation
Add a red→green regression at the public parent/worker dispatch seam, invoking one instrumented fixture operation through every required path with identical and deliberately different scopes. Run `node --test <actual-new-test-path>` before/after implementation. Include worker-controlled widening, nested delegation, role/mode/repo intersections, and decision-contract comparison as negative cases; do not represent direct-only coverage as nested proof.


## Verification evidence (2026-12-23)

- Red before implementation: `node --test .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 0 passed, 4 failed. Failures reproduced missing production registry wiring for distributed fixture descriptors/classifiers, missing role/mode ceiling intersection in the shared parent/worker policy engine, parent fixture allow not reaching the same central decision, and the read-only role profile not capping worker launch loadout/brief tools.
- Green after implementation: `node --test .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 5 passed, 0 failed. Coverage drives production parent/worker extension hosts with identical fixture registries: parent direct/nested codemode, worker direct/nested, MCP direct/nested, non-MCP fixture direct/nested, actual nested delegation launch (including integration/ceiling propagation and identical decision versions/matched rule sources), role+mode+repo ceiling intersection, omitted worker capability denial across direct/nested with forged input/environment fields ignored, nested delegation capability/tool widening denial, read-only role launch/brief loadout capping, and worker unknown-MCP approval/session reuse through the protected parent grant channel.
- Focused UCE integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` → 116 passed, 0 failed. `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts` → 12 passed, 0 failed.
- Worker bootstrap and role/delegation integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 126 passed, 0 failed. `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts` → 251 passed, 0 failed.
- Lifecycle/RPC/handoff integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-launch.test.ts .pi/extensions/subagent/test/lifecycle-handoff.test.ts .pi/extensions/subagent/test/lifecycle-plan.test.ts .pi/extensions/subagent/test/handoff.test.ts .pi/extensions/subagent/test/plan.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts .pi/extensions/subagent/test/review.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts` → 156 passed, 0 failed.
- `git diff --check` → exit 0. No full quality gate was run in this delegated scope; no live credentials, real external mutations, or real services were used.

## Security review remediation evidence (findings 1, 7, 8, 9; 2026-12-23)

- Assigned scope only: shell authorization on disconnected-worker/explicit-review paths, credential-file SDK aliases, plan-artifact path resolution, and exported `GH_REPO` repository scoping. Other security-review findings (2–6, 10) and the UCE-18/UCE-19 evidence gap remain outside this pass and unverified here. Status remains completed; no acceptance criteria were reopened.
- Red before implementation: `JITI_FS_CACHE=false node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts` → 0 passed, 4 failed. Failures reproduced explicit review and disconnected workers allowing `cd … > …`/`env` without invoking the central engine, headless `@.env`/`@auth.json` bypassing credential approval, plan-mode SDK path aliases (leading/trailing ASCII spaces and POSIX backslashes) authorized as the exact artifact, and `export GH_REPO=other/repo; gh …` reusing the local session grant.
- Green after implementation: `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 59 passed, 0 failed; `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 10 passed, 0 failed. The new distinct file drives production orchestrator/subagent `tool_call` hooks (unavailable worker policy channel, headless parent, explicit plan mode, interactive GH_REPO prompts) and proves the four findings fail closed with structured rejections before side effects. No real credentials, external mutations, or live services were used.

## Security review remediation evidence (findings 3, 4, 5; 2026-12-23)

- Assigned scope only: pending approvals across restrictive mode changes, live worker role/catalog-restriction enforcement and production sync fields, and read-only role shell ceilings independent of explicit implement mode. No full quality gate was run in this pass; no real credentials, external mutations, or live services were used.
- Red before implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts` → 0 passed, 5 failed. Failures reproduced pending parent capability approval and pending worker grant approval surviving `/mode review`, live `security-reviewer` role and `catalogRestrictions: ["write"]` updates not enforced, production sync publishing `role: "parent"`/empty catalog restrictions, and explicit implement read-only role accepting `touch` shell mutation.
- Green after implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts` → 5 passed, 0 failed. The new distinct file exercises production parent/subagent hooks and worker policy sync for pending mode recheck/denial without rule installation, effective live role/catalog ceilings on the next call, production sync worker-role/catalog restriction publication, and read-only role shell denial under explicit implement while preserving ordinary read.
- Focused integration after final integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts` → 58 passed, 0 failed.
- Additional focused integration: selected `uce-01`–`uce-17` plus the new regression file → 144 passed, 0 failed; `node --test --test-concurrency=2 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/review.test.ts` → 321 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts` → 9 passed, 0 failed. No acceptance criteria were reopened.
- Implementation summary for this pass: pending parent approval contexts refresh role/mode while preserving invocation identity; pending worker grants recompute parent mode/role ceilings after the prompt; live worker policy updates apply effective role and exact catalog restrictions; production sync publishes the trusted worker launch role and structural catalog hidden IDs; trusted/explicit read-only role profiles apply a read-only shell ceiling independent of parent mode while the legacy child-env unrestricted-bash contract remains covered by existing tests.
