---
id: "uce-04"
status: ready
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
