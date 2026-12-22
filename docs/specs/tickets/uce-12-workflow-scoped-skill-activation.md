---
id: "uce-12"
status: ready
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
- [ ] A user-invoked named skill remains active for its workflow across a turn and compaction, then relocks on both tested terminal transitions (completion and abandonment in separate runs).
- [ ] Session restart grants nothing automatically; old unlock entries require explicit user reactivation/resumption and another skill remains locked throughout.
- [ ] Post-terminal read/invoke attempts and agent activation attempts deny; no historical entry becomes a grant.

## Validation
Add red→green regressions at the public skill invocation/workflow-state seam with scripted user turns, compaction, completion, abandonment, restart, and historical unlock fixtures. Run `node --test <actual-new-test-path>` before/after implementation. Include cross-workflow/cross-skill replay, agent activation, post-terminal access, and restart negative cases; record actual commands/results and do not infer safety from selector tests in uce-11.
