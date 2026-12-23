---
id: "uce-17"
status: completed
blocked-by: ["uce-09"]
---

# uce-17: Retire ambient authority with warnings and conversion paths

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q6, Q10, Q16, Q23; migration §7.3–§7.5. Physical cleanup is deferred to uce-19 after uce-18's release evidence.

## What to build
Make legacy ambient authority inert while providing a user-invoked migration report and reviewed conversion/reactivation paths. `PI_ALLOW_CAPABILITIES` (especially `*`) and `PI_SUBAGENT_CAPABILITIES`/`allowedCapabilities` must never be authorization inputs; model-facing worker capabilities may only request explicit Q10 approval. Remove `orchestrator_override` as authority over host, capability, skill, mode, repo, role, or worker decisions.

## Scope
- Ignore legacy parent entries with deprecation warnings until exact entries are reviewed into session/repo-scoped rules; never auto-convert `*`.
- Deliver explicit `WorkerGrant` records through a protected parent/RPC channel, checked against current parent/role/mode/repo policy and trusted worker/run/task binding. Disconnected workers pause capability execution; sensitive/unknown calls fail closed.
- Treat historical override/skill-unlock entries as evidence only. Any retained settlement escape requires explicit user activation, audit, and a soft-workflow-only scope.

## Exclusions
No interim legacy fallback, ambient wildcard, caller-supplied grant, auto-conversion, or dual authorization path. Do not physically delete legacy parsers/plumbing or perform §7.8 documentation cleanup before the migration-release gate; disabling their authority and warning users is this ticket's outcome.

## Acceptance criteria
- [x] Legacy parent entries including `*` cannot allow anything; warnings and the user-invoked report list exact entries, and reviewed conversion produces only the approved exact scope.
- [x] Caller-supplied worker capabilities alone prompt/deny rather than launch with authority; an explicit narrowed grant works only for its bound run/task, and disconnection fails closed until refresh.
- [x] Override attempts and historical entries bypass no host/capability/skill/mode/repo/role/worker ceiling; any retained escape is explicit-user, audited, and unable to override authorization.
- [x] Existing Q6 user workflows remain available and no old hook forms a second allow path.

## Validation
Add red→green regressions at the public legacy-config migration-report and parent/RPC authorization seams with fixture environment entries, override calls, historical unlocks, and worker launch records. Run `node --test <actual-new-test-path>` before/after implementation. Include `*`, exact-entry conversion, broader worker requests, cross-run/task replay, disconnect, every override ceiling, and fallback-path negative cases; inspect the dispatch diff for any remaining old allow hook and record actual commands/results.

## Implementation evidence (2026-12-23)

- Prerequisite UCE-09 verified: ticket status `completed` with recorded offline installed-SDK Q6 smoke evidence; its regression suite (`uce-09-delegation-and-workflow-compatibility.test.ts`) was rerun green inside the UCE aggregate below.
- Red before implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts` → 6 tests, 1 passed, 5 failed. Observed failures reproduced missing legacy-env warnings (test 1), missing exported migration-report seam (test 2), missing historical override/skill-unlock warnings and report evidence (test 3), and the override test host not registering the tool until given an actionable trusted project config (test 4); the disconnect fixture also needed its launch loadout to include `read` before measuring policy pause (test 6). The pre-existing protected WorkerGrant/channel behavior (test 5) passed red and was retained as regression coverage.
- Green after implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts` → 6 passed, 0 failed. Coverage includes `PI_ALLOW_CAPABILITIES` exact entries/`*` inert with visible warnings, `PI_SUBAGENT_CAPABILITIES` report warnings, `/permissions migration` exact entries and secret redaction, `/permissions convert parent-env <capability> <rule:ID>` reviewed exact session/repo rule plus wildcard/worker-env/missing-entry/denied/cancel/agent-source negatives, historical override/skill-unlock evidence only plus user reactivation, model `orchestrator_override` explicit confirmation/headless refusal and `/gate override` audit entries, all host/capability/skill/mode/repo/role/worker ceilings under override, protected parent-channel WorkerGrant narrowing/run/task binding/cross-run replay denial, legacy worker env fallback denial, and disconnected live-policy pause/recovery.
- Focused UCE integration: `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` → 148 passed, 0 failed.
- Override/workflow migration reruns: `node --test --test-concurrency=2 .pi/extensions/subagent/test/orchestrator-gate.test.ts .pi/extensions/subagent/test/orchestrator-loop.test.ts .pi/extensions/subagent/test/orchestrator-verify.test.ts .pi/extensions/subagent/test/worklog-lifecycle.test.ts` → 196 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation.test.ts` → 191 passed, 0 failed; `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 91 passed, 0 failed. Existing tests that exercised model-armed overrides now exercise explicit user `/gate override <reason>` activation.
- Inherited policy/worker/context regressions: `node --test --test-concurrency=2 .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts` → 111 passed, 0 failed; `node --test --test-concurrency=2 .pi/extensions/subagent/test/review.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts .pi/extensions/subagent/test/handoff.test.ts .pi/extensions/subagent/test/plan.test.ts .pi/extensions/subagent/test/lifecycle-launch.test.ts .pi/extensions/subagent/test/lifecycle-handoff.test.ts .pi/extensions/subagent/test/lifecycle-plan.test.ts` → 138 passed, 0 failed.
- Dispatch-diff inspection: `rg -n "allowedCapabilities|getAllowCapabilitiesEnv|consumeOverride|parseAllowedCapabilitiesEnv|reconstructUnlockedSkills|POLICY_SKILL_UNLOCK_ENTRY_TYPE|orchestrator_override" .pi/extensions/orchestrator/policy.ts .pi/extensions/orchestrator/index.ts .pi/extensions/subagent/index.ts .pi/extensions/orchestrator/events.ts` confirmed legacy env/option inputs now only feed warnings/reports, `allowedCapabilities` is never read as authority, historical unlock/override entries only feed evidence/reporting and reconstruction clears pending overrides, and no old hook forms a second allow path. `node --check` on `policy.ts`, `index.ts`, `events.ts`, and the new regression file → exit 0; `git diff --check` → exit 0.
- Deferred per scope: full quality gate, real RPC worker/provider/cache release artifacts, and physical deletion of legacy env/override plumbing remain for UCE-18/19; no real credentials, external mutations, or live thresholds were used.

## Review remediation evidence (2026-12-23, gate override provenance)

- Red before fix: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-gate-review-remediation.test.ts` (4-test version) → 0 passed, 4 failed. Installed SDK 1.10.0 `AgentSession.sendUserMessage("/gate override extension-sdk bypass", { expandPromptTemplates: true })` executed the registered `/gate` command and appended an override audit entry marked `activatedBy: "user"` with zero input hooks/confirmations; the fake extension host also observed `host.commands.has("gate") === true`.
- Green after fix: final 5-test `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-gate-review-remediation.test.ts` → 5 passed, 0 failed. `/gate` is now handled solely by the source-aware `input` hook, so only `interactive`/`rpc` user input can display status or arm the audited one-shot soft-workflow override; `extension` input is handled with a refusal report and no audit entry, while explicit interactive/RPC `/gate override` and `/gate --json` still work. Rerun with the ticket suite: `node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts .pi/extensions/subagent/test/uce-gate-review-remediation.test.ts` → 11 passed, 0 failed.
