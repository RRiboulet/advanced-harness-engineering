---
id: "uce-05"
status: completed
blocked-by: ["uce-04"]
---

# uce-05: Propagate live policy and structure rejection suppression

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q16, Q18; stale-worker, disconnected-channel, and duplicate-attempt failure cases.

## What to build
Propagate permission, mode, role, skill, and catalog-restriction versions to the next parent and existing idle/busy RPC worker execution, including nested calls and compaction. Add structured rejections and workflow/repo/operation-scoped duplicate suppression without rerouting.

## Scope
- Never rewrite in-flight/completed action records. A worker that cannot obtain the new version pauses capability execution with a structured update remedy and recovers on a valid update.
- Every rejection records `source`, `decidedBy`, `retryable`, `remedy`, and a secret-free `equivalenceKey` excluding volatile call/run IDs.
- Suppress equivalent nonretryable rejections after the first visible rejection and record a suppression count. Changed operation classes are evaluated independently; only explicitly retryable failures may use Q5's bounded workflow.

## Exclusions
Suppression never retries a denial, hard-host block, or ambiguous mutation and never automatically selects another tool, shell, worker, or the parent. Stale/malformed authorization is not soft operational degradation.

## Acceptance criteria
- [x] After a live repo deny, prior records remain unchanged and the parent's and existing worker's next direct/nested calls use the new policy version.
- [x] An unreachable/stale worker fails closed with an update remedy rather than using stale approval; a valid update removes the pause.
- [x] Equivalent direct and nested denials with different volatile IDs produce one visible structured rejection, a recorded suppression count, no spy side effects, and no reroute; a changed operation class is decided independently.

## Validation
Exercise the public policy-channel and decision/rejection-log seams with a controllable fixture RPC worker, busy/idle transitions, nested calls, compaction, and spies. Capture red before implementation and green afterward via `node --test <actual-new-test-path>`. Include stale version, disconnect/reconnect, duplicate direct/nested delivery, changed-class, secret-redaction, and forbidden-reroute/retry negative cases; identify any real-worker check as deferred to uce-18 rather than claiming it here.

## Implementation evidence (2026-12-23)

- Red before fixes: `node --test .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts` → 3 passed, 2 failed. Suppression mutated the earlier visible record to `suppressed` (so parent visible history disappeared and live suppression counts broke). After fixing suppression accounting, the changed-class fixture still exposed untrusted integration classification as `unknown`; the UCE-05 fixture now uses an exact local classification so the regression measures rejection suppression/changed-class independence rather than UCE-02 trust.
- Green: `node --test .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts` → 5 passed, 0 failed. Coverage includes live repo/session deny propagation to parent and existing worker direct/nested calls, immutable prior decisions, busy-call version pinning, stale/disconnected/malformed policy failures with update remedies and valid-update recovery, duplicate suppression with counts and no prompt/reroute/spy side effects, changed-class independence, synthetic-secret redaction, compaction retention, and production parent/RPC wire-up.
- Inherited focused suite: `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts .pi/extensions/subagent/test/rpc-supervisor-git-diff.test.ts .pi/extensions/subagent/test/lifecycle-launch.test.ts .pi/extensions/subagent/test/handoff.test.ts .pi/extensions/subagent/test/lifecycle-handoff.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts` → 140 passed, 0 failed.
- `git diff --check` → exit 0.
- Real-worker live policy propagation is `not_run` here and deferred to UCE-18; the production test uses the fixture RPC worker and injected policy channel, with no real credentials or external mutation.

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
