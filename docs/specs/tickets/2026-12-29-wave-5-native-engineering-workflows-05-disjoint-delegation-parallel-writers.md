---
id: "wave5-05"
status: done
blocked-by: []
---

# wave5-05: Disjoint delegation for parallel writers

**Parent:** [Wave 5 native engineering workflows specification](../2026-12-29-wave-5-native-engineering-workflows.md)
**Requirements:** W5-R5
**Blocked by:** None (wave5-01 complete)
**Status:** done
**Conflict group:** Universal one writer per shared path across ALL wave5 tickets (wave5-01–10), including explicit overlaps 01 vs 09 and 06 vs 02/07; serialize shared doc/guidance/test edits, timed/bench runs, and final integration. Paths: `docs/harness/workflow-schema.md`, `docs/harness/subagents.md`, `.pi/extensions/subagent/{plan,index}.ts`, worktree/reservation guidance, delegation/plan tests (no carrier-dependent schema edits until approved)

## Scope
Carrier-neutral runnable portion after wave5-01 (W5-R5): guidance/tests for bounded partition, no concurrent mutable-file/dir overlap, serializing or isolating overlap/unproven disjointness in distinct linked `.worktrees/<slug>` with per-checkout `bin/pi-agent-dir --print`/`PI_CODING_AGENT_DIR` and explicit integration, dependency-edge ordering, shared read-only roles, advisory-only reservations, and parent ownership checking/reconciliation of out-of-scope edits. Do not choose/default/implement an ownership carrier: brief/workflow text and optional additive sanitized plan/worklog metadata are unapproved with no default. Record that open decision, but proceed with carrier-neutral criteria; stop only at carrier-dependent schema edits.

## Exclusions
No ownership-carrier choice/default/implementation or carrier-dependent schema edit; no scheduler/store/authority/parallel ownership DB; no overlapping/missing/unbounded concurrent ownership, post-conflict overlap, ignored out-of-scope edits, reservations as isolation/proof/security boundary, linked-worktree child lacking per-checkout agent dir or registering duplicate tools, serialized read-only inspection, or unreconciled merge; no ceiling/safety/permission/default change.

## Acceptance criteria
- [x] Carrier-neutral guidance/tests require bounded partition, no concurrent mutable overlap, serialize/isolate in linked `.worktrees/<slug>` with per-checkout agent dir + explicit integration; dependency edges order work; read-only roles may share paths.
- [x] Parent checks changed files vs declared ownership, surfaces out-of-scope edits, reconciles before completion; same-file two-task fixture has no concurrent writers (serialize/separate worktrees), two read-only explorers share paths, `git status`/worktrees surface out-of-scope edits.
- [x] Negative: reservations never isolation/proof; linked-worktree child lacking per-checkout agent dir or duplicate tools rejected; missing/unbounded/overlapping ownership, post-conflict overlap, serialized read-only inspection, unreconciled merge rejected.
- [x] Ownership carrier not chosen/defaulted/implemented; both unapproved options remain open; no carrier-dependent schema edit or scheduler/store/authority/default/ceiling/safety change.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/plan.test.ts
```
Manual same-file two-task fixture: no concurrent writers (serialize or separate worktrees); two read-only explorers share paths; `git status`/worktrees surface out-of-scope edits and reconciliation; reservations stay advisory; linked worktrees use per-checkout agent dir. Leave ownership carrier open/unselected; do not edit carrier-dependent plan/brief/worklog schema or choose a default; carrier-neutral checks proceed.

## Evidence

- **Red before guidance:** added regressions in `.pi/extensions/subagent/test/domain/plan.test.ts` for injected carrier-neutral fanout guidance and schema neutrality, and in `.pi/extensions/subagent/test/rpc/activity-attribution.test.ts` for out-of-scope `git status` detection with shared read-only explorer attribution. Guidance tests failed before implementation because `promptGuidelines` only carried the wait line and docs/playbook lacked the fanout/reservation contract.
- **Fixed:** added concise `SAFE_FANOUT_GUIDANCE` to the `subagent` tool `promptGuidelines` (`.pi/extensions/subagent/adapters/subagent-tool.ts`) and matching carrier-neutral guidance in `docs/harness/subagents.md` and `skills/delegation-playbook/SKILL.md`: bounded partition, declared owned mutable files/dirs, no concurrent writer overlap, serialize/isolate in linked `.worktrees/<slug>` with per-checkout `bin/pi-agent-dir --print`/`PI_CODING_AGENT_DIR` and explicit integration, duplicate-tool rejection, `dependsOn` ordering, read-only shared paths, reservations advisory only (not isolation/proof/security boundaries), changed-files-vs-declared-ownership checks with out-of-scope surfacing and reconciliation before completion. Ownership carrier remains open/unselected (both brief/workflow text and additive sanitized metadata unapproved, no default; no new ownership metadata/schema field/scheduler/store/authority change).
- **Green:** `node --test .pi/extensions/subagent/test/plan.test.ts` → 32 pass, 0 fail (including same-file serialized writers + two concurrent read-only explorers sharing the path, carrier-neutral plan step keys, injected guidance). `node --test .pi/extensions/subagent/test/activity-attribution.test.ts` → 9 pass, 0 fail (out-of-scope edit surfaced from real `git status`; shared read-only explorer stays unattributed).
- **Validation note:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/plan.test.ts` → 230 pass, 1 fail; the sole failure is the unrelated `wave21 follow-up... hugeDisabledCfg` length assertion at `orchestrator-delegation.test.ts:3514`, caused by concurrent `delegation.ts` adaptive-guidance edits outside this ticket's allowed files (`delegation.ts`/`orchestrator-delegation.test.ts` untouched by this ticket). All `plan.test.ts` cases passed.
