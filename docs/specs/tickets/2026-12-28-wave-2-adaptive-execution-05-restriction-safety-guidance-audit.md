---
id: "wave2-05"
status: ready
blocked-by: []
---

# wave2-05: Audit restrictions and separate safety from guidance

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R4
**Blocked by:** None
**Status:** ready
**Conflict group:** restriction audit and policy/delegation review (serialize with wave2-06/09/15)

## Scope
Produce a committed inspection register covering every current restriction, injected instruction, mandatory workflow, extension, skill, or command affecting execution, with location, purpose, classification (`essential`/`contextual`/`advanced`/`redundant`/`unjustified`), safety-vs-guidance distinction, evidence, disposition, and owner/test. Retain or tighten safety items (authorization/permissions, host integrity, user-only skill locks, trust boundaries, protected paths, mandatory verification/review/security gates, secret redaction, executed-test/quality gates, worker/sandbox ceilings); change guidance only with recorded evidence and updated tests. Starts read-only; consult the register before policy changes.

## Exclusions
No weakening/removing safety or mandatory checks; no guidance removal without evidence/tests; no static list without enforcement/review ownership; not a general docs copy edit; no capability grants or new privileges.

## Acceptance criteria
- [ ] The register enumerates all sources found by repository inspection and classifies each with safety/guidance, disposition, evidence, owner, and test; safety items are retained or tightened.
- [ ] Every disposition has an owner/test; every proposed change has before/after evidence and updated focused tests; review cadence is recorded.

## Failure conditions
- Unclassified restriction, safety treated as guidance, weakened/removed safety or mandatory check, guidance removed without evidence/tests, or register lacking enforcement/owner.

## Validation
```sh
node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
node tools/quality-gate.mjs --check rule-table
```
Manual: inspect the register and enumerate repository instruction/runtime sources with read/grep inspection; verify every row's location, evidence, disposition, owner/test, and before/after proof for removals.

## Evidence
_Pending — record revision, register location, commands, results, and limitations._
