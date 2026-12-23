---
id: "uce-03"
status: completed
blocked-by: ["uce-01"]
---

# uce-03: Add exact versioned policy files and strictest-wins precedence

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q11, Q14, Q15; migration §7.2; malformed-file and invalid-repo-rule failure cases.

## What to build
Introduce readable, versioned global/session/repo permission files with atomic updates and reload. Trusted users may add exact typed rules; repository configuration may only restrict and cannot grant, confer trust, or widen role/mode/worker ceilings. Compose all applicable ceilings by intersection so every deny beats every allow.

## Scope
- Support exact capability, tool, integration, and repo IDs and combinations that narrow a grant; validate IDs against registry/repo identity.
- Reject regexes, globs, wildcards, and a new DSL with readable warnings and no effect.
- Protect policy files and decisions from agent-authored grants, deletion, or override. Malformed/unreadable files fail capability execution closed with a file/version remedy rather than silently dropping restrictions.

## Exclusions
Do not copy policy into `workflow-schema.md` or create a second decision engine. Section 8's concrete file paths and repo-identity default are proposals; use reviewed canonical identities and locations that satisfy the Q requirements.

## Acceptance criteria
- [x] Exact capability/tool/integration/repo rules and narrowed combinations match only their named targets; `git:.*`, globs, and `*` warn and have no effect.
- [x] A trusted-user exact rule loads; repo allow/trust constructs are ignored with visible warnings while a valid exact repo deny remains effective.
- [x] Conflicting global/repo/session rules plus role, mode, hard-host, and worker ceilings all deny and report every applicable `matchedRuleIds` source.
- [x] Agent write/override attempts cannot remove a deny or grant access; malformed/unreadable files fail closed and a valid live update recovers execution.

## Validation
Add red→green regressions at the public policy-file loader and central decision seam using temporary global/session/repo fixtures. Run `node --test <actual-new-test-path>` before and after implementation, covering every exact granularity, invalid patterns, repo amplification, agent writes, conflicting layers, malformed JSON, unreadable files, valid reload, and canonical repo identity across linked worktrees and non-git directories. Record actual commands; no existing suite is presumed to cover these cases.

## Implementation evidence (2026-12-22)

- Red before implementation: `node --test .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` → 1 passed, 6 failed. The exact-match control passed; the missing loader, ceiling attribution, and production file grant failed for the expected reasons.
- Actual-hook red control: archived `c9bcb5b` to `/tmp/uce-03-base-red`, linked the existing `node_modules`, copied only the final regression file, and ran `node --test --test-name-pattern='actual parent and worker extension' .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` there → 0 passed, 1 failed. The real parent `tool_call` hook ignored the exact session-file allow and returned `parent:approval-required` despite `PI_ALLOW_CAPABILITIES=*` also being present.
- Green: `node --test .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` → 9 passed, 0 failed. Coverage includes all exact granularities and narrowed combinations, cross-target negatives, invalid patterns, repo allow/trust amplification, conflicting file and trusted role/mode/worker ceiling records, hard denies, malformed JSON, an unreadable directory fixture, atomic writes, valid live reload/recovery, linked worktrees, non-git canonical identity, agent write/delete/override negatives, and actual parent plus RPC-worker `tool_call` consumers.
- Adjacent authorization: `node --test .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts .pi/extensions/subagent/test/uce-01-central-authorization.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts` → 60 passed, 0 failed.
- Strict loading/events: `node --test .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts` → 44 passed, 0 failed.
- Preservation: UCE-10/11 plus handoff → 58 passed; UCE-13/15 context/usage files → 44 passed; delegation-runtime/loop → 125 passed. `node --check` on every changed TypeScript file and `git diff --check` passed.
- Concrete role-profile and execution-mode enforcement remains owned by UCE-06/07; this ticket proves the central trusted-ceiling composition seam and does not claim those later workflows. Full suite and live external mutations were not run, per task scope; no credentials or external services were used.

## Security review follow-up (2026-12-23, finding 6 scope)

- Assigned scope only: parent session policy sidecar path protection from worker edits. Other security-review findings remain outside this pass and unverified here.
- Red before implementation: `node --test .pi/extensions/subagent/test/uce-security-followup-worker-protocol-parent-sidecar.test.ts` → 0 passed, 4 failed. The production launch record lacked the trusted parent session policy sidecar path, and the actual child hook allowed a write targeting the parent's sidecar while blocking its own.
- Green after implementation: `node --test .pi/extensions/subagent/test/uce-security-followup-worker-protocol-parent-sidecar.test.ts` → 4 passed, 0 failed; the combined 47-test focused run recorded in `uce-04` also passed with 0 failed. The trusted launch record now carries `parentSessionPolicyFile`, and the worker policy-session protected-path inventory includes it for write/edit and shell mutation checks; the regression verifies blocked write and shell hooks with the parent file bytes unchanged.
- `git diff --check` → exit 0. No full quality gate was run in this delegated scope; no real credentials or external mutations were used.
