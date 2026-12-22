---
id: "uce-12"
status: completed
blocked-by: ["uce-11"]
---

# uce-12: Scope user-only skill activation to one workflow

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q23; migration §7.6; compaction/session-restart failure case.

## What to build
Replace session-wide skill unlock reconstruction with explicit user-owned workflow activation state: skill ID, workflow ID, and `active`/`completed`/`abandoned` state. Activation begins only from explicit user invocation, survives turns/compaction for that workflow, and relocks on explicit completion or abandonment.

## Scope
- A new session requires explicit user activation/resumption; historical `POLICY_SKILL_UNLOCK_ENTRY_TYPE` entries are evidence only and provide no authority.
- Activating one user-only skill never activates another; agents cannot self-activate or reconstruct unlocks from history.
- Preserve existing user-only skill names and invocation workflows while providing a clear reactivation/resumption path after upgrade.

## Exclusions
No session-wide or cross-skill unlock, automatic restart recovery of authority, or skill-based capability grant. Physical cleanup of legacy history handling must not erase user-visible history needed for audit.

## Acceptance criteria
- [x] A user-invoked named skill remains active for its workflow across a turn and compaction, then relocks on both tested terminal transitions (completion and abandonment in separate runs).
- [x] Session restart grants nothing automatically; old unlock entries require explicit user reactivation/resumption and another skill remains locked throughout.
- [x] Post-terminal read/invoke attempts and agent activation attempts deny; no historical entry becomes a grant.

## Validation
Add red→green regressions at the public skill invocation/workflow-state seam with scripted user turns, compaction, completion, abandonment, restart, and historical unlock fixtures. Run `node --test <actual-new-test-path>` before/after implementation. Include cross-workflow/cross-skill replay, agent activation, post-terminal access, and restart negative cases; record actual commands/results and do not infer safety from selector tests in uce-11.

## Implementation evidence (2026-12-22)

- Red before implementation: `node --test .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts` → 0 passed, 5 failed. The current code wrote no workflow entry, reconstructed legacy authority, and did not handle workflow commands or agent invocation attempts.
- Green: the same command → 5 passed, 0 failed. The public store and actual parent `input`, `tool_call`, and `session_compact` handlers cover fixed-clock transition records, interactive and RPC user sources, turn/compaction continuity and delta restoration, separate completion/abandonment, explicit fresh activation and resumption after restart, legacy/new history, cross-skill and cross-workflow replay, invalid commands, post-terminal access, and agent-source denial. A sensitive push still requires central approval after skill activation.
- Legacy migration: the two old assertions that required session-wide reconstruction first failed under the new contract, then were migrated to workflow entries, relock-on-restart, and explicit resumption. Final authorization/policy run: `node --test .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/uce-01-central-authorization.test.ts .pi/extensions/subagent/test/uce-03-policy-precedence.test.ts` → 65 passed, 0 failed.
- Preservation: UCE-10/11 plus handoff → 58 passed; UCE-13/15 context/usage consumers → 44 passed; delegation-runtime/loop → 125 passed; strict extension loading/events → 45 passed. `node --check` on every changed TypeScript file and `git diff --check` passed.
- `docs/harness/skills.md` now documents the exact status/resume/complete/abandon path. Legacy history is not erased. Full suite, live models, credentials, and external mutations were not used or run, per task scope.
