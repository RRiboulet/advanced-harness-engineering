---
id: "wave2-06"
status: ready
blocked-by: ["wave2-05"]
---

# wave2-06: Add opt-in model-judged adaptive guidance

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R5
**Blocked by:** wave2-05
**Status:** ready
**Conflict group:** shared orchestrator delegation/runtime/prompt tests (serialize with wave2-08/09)

## Scope
Replace always "Delegate by default" guidance with model-judged advice scaling simple/known-file/typo/QA work to direct proportional verification and complex/multi-file/ambiguous/high-risk work to planning, delegation, and independent review/security. Keep candidate opt-in, default mode `warn`, explicit `enforce`/`off`, `/delegation` toggles, direct bypass, roles/capabilities, mandatory safety/verification/review/security gates, and worker ceilings unchanged. No deterministic task router or regex classifier may select workflow/authority; update always-delegate and byte-identical contract tests to pin model-judgment wording and cache-stable static sections per config.

## Exclusions
No deterministic router/classifier execution choice, no forcing workers for simple tasks, no weakening/replacing mandatory checks, no changing explicit `enforce`/`off` semantics, no removing delegation mechanisms/caps, no default promotion before authorized R3 evidence/approval, no policy/auth/gate/quality-gate changes, no model call for guidance selection.

## Acceptance criteria
- [ ] Guidance scales by model judgment without deterministic routing; existing turn classification remains advisory only and no always-delegate contradiction remains.
- [ ] Tests pin `warn`/`enforce`/`off`/direct/role behavior and cache-stable static sections per config; the candidate stays opt-in and safety gates/ceilings are unchanged.

## Failure conditions
- Deterministic task router/classifier, forced workers for simple tasks, weakened checks/caps, changed `enforce`/`off` semantics, contradictory always-delegate text, unapproved default changes, or guidance selecting via model call.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts
```
Manual: inspect mode/direct/role tests and static section hashes; grep guidance for absence of a new deterministic router; link offline R3 prep evidence from wave2-03/04/14 without treating targets as commitments.

## Evidence
_Pending — record revision, commands, results, static-section hashes, and limitations._
