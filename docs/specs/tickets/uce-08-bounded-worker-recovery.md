---
id: "uce-08"
status: completed
blocked-by: ["uce-06"]
---

# uce-08: Bound worker recovery and require takeover consent

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q5; applies Q18 suppression and Q29 degradation boundaries to worker failure.

## What to build
Classify worker failure retryability and add bounded recovery only for explicitly retryable launch/unavailability failures. Preserve the same operation/grant scope and idempotency protection; after exhaustion, stop and ask explicit user permission before parent takeover.

## Scope
- Takeover denial causes no parent execution; approval permits only the original operation scope.
- Denied, hard-host, nonretryable, cancelled, and ambiguous-external-mutation outcomes never automatically retry or reroute.
- Policy-channel staleness follows Q16 fail-closed behavior rather than becoming an ambient-authority recovery path.

## Exclusions
No unlimited retry, ambiguous mutation replay, silent parent takeover, or broader grant during recovery. Section 8's proposed one-retry default is not mandatory; tests must use an explicitly configured bound.

## Acceptance criteria
- [x] A retryable fixture worker stops at the configured attempt bound with unchanged operation/grant scope and then presents a takeover prompt.
- [x] Denied takeover causes no parent call; allowed takeover executes only the original scoped operation with idempotency/once-grant protection.
- [x] Ambiguous mocked Jira failure, nonretryable failure, denial, hard-host block, and cancellation produce no automatic retry or reroute.

## Validation
Add red→green regressions at the public subagent run/plan recovery seam with a controllable fixture worker, attempt/spy counters, and mocked Jira ambiguity. Run `node --test <actual-new-test-path>` before/after implementation using a non-default configured bound to prove it is honored. Cover exhaustion, both takeover choices, parallel/retry idempotency, every nonretryable class, and stale-policy disconnect; record actual commands/results and use no real external mutation.

## Verification evidence (2026-12-23)

- Red before implementation: `node --test .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts` → 1 passed, 9 failed. Failures reproduced missing takeover consent/parent wiring after retry exhaustion, unconditional plan retries for nonretryable/ambiguous/policy-stale failures, missing worker authorization/policy-channel failure evidence tracking, and no standalone bounded recovery seam.
- Green after implementation: `node --test .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts` → 10 passed, 0 failed. Coverage drives the real subagent plan/run extension seam with a fixture RPC worker and spies: non-default bounds (`retries: 2` total 3 attempts and standalone `workerRecoveryRetryLimit: 1` total 2 attempts), unchanged scope across attempts, exhaustion consent prompt, denied takeover with zero parent calls, allowed takeover with exact original scope, parallel duplicate finalization consuming one once-grant parent execution at most once, mocked `jira_add_comment` ambiguity through RPC tool events, nonretryable settled failure, direct authorization denial/hard-host errors, real protected worker authorization denial, cancellation, and stale plus disconnected worker policy channel fail-closed behavior.
- Focused plan/lifecycle integration after implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts .pi/extensions/subagent/test/plan.test.ts .pi/extensions/subagent/test/lifecycle-plan.test.ts .pi/extensions/subagent/test/lifecycle-failures.test.ts .pi/extensions/subagent/test/lifecycle-launch.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts` → 88 passed, 0 failed. Existing plan retry tests were updated to supply an explicitly retryable launch/unavailability classification (and the orphaned-attempt test now asserts nonretryable fail-closed behavior).
- Worker/brief and lifecycle integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/handoff.test.ts` → 66 passed, 0 failed.
- RPC/lifecycle integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-failures.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts` → 21 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts .pi/extensions/subagent/test/rpc-supervisor-git-diff.test.ts` → 31 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/lifecycle-report.test.ts .pi/extensions/subagent/test/lifecycle-result.test.ts .pi/extensions/subagent/test/lifecycle-widget.test.ts .pi/extensions/subagent/test/extension-load.test.ts` → 75 passed, 0 failed.
- Authorization integration: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-10-worker-regressions.test.ts` → 19 passed, 0 failed.
- `git diff --check` → exit 0. No full quality gate was run in this delegated scope; no live credentials, real Jira/external mutations, or real services were used. Real-worker cross-ticket recovery evidence remains for UCE-18/20.
