---
id: "uce-04"
status: completed
blocked-by: ["uce-03"]
---

# uce-04: Deliver permissions UX and atomically scoped grants

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q10, Q13; migration §7.2; missing-UI and compaction/restart failure cases.

## What to build
Provide user-only interactive `/permissions list`, `restrict`, `reset`, and `explain`, backed by the readable versioned files from uce-03. Add once/session approval and explicit `WorkerGrant` records delivered through a protected parent/RPC authorization channel, with trusted launch-bound run/task IDs and exact repo/capability/tool/integration/worker scope.

## Scope
- `list`/`explain` show effective rules, sources, mode/role/worker intersections, and activation remedies; `restrict` adds an exact deny; confirmed `reset` removes only the selected user rule.
- Consume a once grant atomically before one execution. Session grants never cross their approved repo/capability/scope, and retries or parallel calls cannot reuse once authority.
- Parent approval does not implicitly authorize a worker. Each worker grant requires explicit user approval naming worker/run/task and remains a subset of parent, role, mode, and repo permissions.

## Exclusions
Agents cannot invoke these commands to grant/reset around restrictions or edit their own authority. Section 8's file locations and prompt defaults are not mandatory; no standing or ambient grant may weaken Q10.

## Acceptance criteria
- [x] Two racing equivalent calls consume one once grant at most once; same-scope session reuse works and different repo/tool/run/task reuse denies.
- [x] A parent-only grant does not authorize a worker; an explicitly approved narrowed worker grant works only for its named worker/run/task and cannot be amplified or replayed elsewhere.
- [x] All four commands and all three file scopes behave readably/atomically; resetting a session rule leaves a repo deny effective, agent paths cannot circumvent it, and `explain` remains available for malformed/unreadable files while capability execution stays closed with a file remedy.
- [x] Missing UI denies a sensitive call without side effects or wildcard fallback; compaction/restart does not replay completed grants.

## Validation
Add red→green public command, grant-consumption, and worker-authorization regressions using temporary policy files, concurrent fixture calls, and a fixture RPC worker with trusted launch records. Run `node --test <actual-new-test-path>` before/after implementation. Include parallel once use, cross-scope/run/task replay, broader worker requests, reset across scopes, headless denial, restart, session-file placement/symlink containment, and malformed-file `explain` negative cases; record actual commands/results.

## Verification evidence

Recorded after the final implementation pass:

- `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` — exit 0 (93/93 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/subagent-role-tools.test.ts` — exit 0 (18/18 passed; missing launch metadata no longer crashes policy reconstruction).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` — exit 0 (91/91 passed; cross-repo `cd` with spaces in the path classifies correctly).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` — exit 0 (22/22 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` — exit 0 (9/9 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/orchestrator-policy.test.ts` — exit 0 (15/15 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/context-delta-delivery.test.ts` — exit 0 (3/3 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-context-bootstrap.test.ts` — exit 0 (3/3 passed).
- `node --test --test-concurrency=1 .pi/extensions/subagent/test/worker-guardrails.test.ts` — exit 0 (14/14 passed).
- `node tools/quality-gate.mjs --stage final_gate --no-cache` — exit 0: syntax, validate-skills, rule-table, skills-index passed; self-test 32/32, pi-subagent-tests 1893/1893, rule-table-tests 49/49, tools-tests 104/104.
- `git diff --check` — exit 0 (no whitespace errors).

## Status reconciliation (2026-12-23)

- All acceptance criteria above remain checked; fresh `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` at `cc8ec64` → 93 passed, 0 failed (includes this ticket's regressions). Status updated to completed; no criteria reopened.

## Security review follow-up (2026-12-23, findings 2 and 6 scope)

- Assigned scope only: grant/request nonce binding and worker protocol; parent session policy sidecar protection. Other security-review findings and UCE-18/UCE-19 evidence remain outside this pass and unverified here.
- Red before implementation: `node --test .pi/extensions/subagent/test/uce-security-followup-worker-protocol-parent-sidecar.test.ts` → 0 passed, 4 failed. Failures reproduced missing worker request/grant nonce and approval-scope binding, cached serialized once-response replay authorizing a reconstructed child, consumed once grant-id reuse after branch reconstruction, and production launch/child hooks omitting protection for the parent session policy sidecar.
- Green after implementation: `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-followup-worker-protocol-parent-sidecar.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts` → 47 passed, 0 failed. Coverage includes fresh per-prompt request nonce, exact grant binding to request nonce and approval scope, rejection of changed scope/nonce, denial of cached once-response replay after child reconstruction (empty or restored session branch), durable consumed-once grant ids restored from the session log, and denial of actual child `write`/`bash` mutations targeting the parent session policy sidecar while the parent file remains unchanged.
- `node --check .pi/extensions/orchestrator/worker-authorization.ts && node --check .pi/extensions/orchestrator/policy.ts && node --check .pi/extensions/orchestrator/authorization.ts && node --check .pi/extensions/subagent/index.ts && node --check .pi/extensions/subagent/worker-authorization.ts` and `git diff --check` → exit 0. No full quality gate was run in this delegated scope; no real credentials or external mutations were used.

## Security review remediation evidence (findings 1, 7, 8, 9; 2026-12-23)

- Assigned scope only: shell authorization on disconnected-worker/explicit-review paths, credential-file SDK aliases, plan-artifact path resolution, and exported `GH_REPO` repository scoping. Other security-review findings (2–6, 10) and the UCE-18/UCE-19 evidence gap remain outside this pass and unverified here. Status remains completed; no acceptance criteria were reopened.
- Red before implementation: `JITI_FS_CACHE=false node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts` → 0 passed, 4 failed. Failures reproduced explicit review and disconnected workers allowing `cd … > …`/`env` without invoking the central engine, headless `@.env`/`@auth.json` bypassing credential approval, plan-mode SDK path aliases (leading/trailing ASCII spaces and POSIX backslashes) authorized as the exact artifact, and `export GH_REPO=other/repo; gh …` reusing the local session grant.
- Green after implementation: `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 59 passed, 0 failed; `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 10 passed, 0 failed. The new distinct file drives production orchestrator/subagent `tool_call` hooks (unavailable worker policy channel, headless parent, explicit plan mode, interactive GH_REPO prompts) and proves the four findings fail closed with structured rejections before side effects. No real credentials, external mutations, or live services were used.
