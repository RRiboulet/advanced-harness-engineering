---
id: "retro-01"
status: done
blocked-by: []
---

# retro-01: Scope workflow denials to actual skill access

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R1
**Blocked by:** None
**Status:** done

## Scope

Trace the orchestrator decision from direct and codemode requests through denial deduplication. Separate skill access from incidental mentions.

## Exclusions

No shell allowlist or change to delegation budgets.

## Acceptance criteria

- [x] With only retro active, otherwise permitted source searches, `git log` and test inventory requests must not be classified as arena access.
- [x] A denial must not poison the next unrelated request.
- [x] Actual unauthorized user-only skill access remains denied, including indirect requests.
- [x] Do not exempt shell commands wholesale.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Replay the original composite inspection and isolated commands through direct and codemode dispatch. Contrast an authorized active skill, a locked skill, and unrelated text mentioning its name. Assert decision, reason and whether execution occurred.
3. Remove the fault and record the passing result. Run `node --test .pi/extensions/subagent/test/uce-09-*.test.ts .pi/extensions/subagent/test/uce-12-*.test.ts .pi/extensions/subagent/test/orchestrator-delegation*.test.ts`

## Evidence

- Regression verification after the R6/R7 changes (policy detection unchanged): `node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts` -> 19/19 passed, including `retro-01: source inspections stay allowed through direct and codemode dispatch while real locked-skill denials remain scoped` (direct/codemode composite inspection and isolated source searches allowed; direct and nested locked-skill reads denied; denial did not poison the next request; shell skills-root search still denied; user activation scoped to the named skill).
- Indirect-access spot check through `detectLockedSkillAccess`: `bash -c "cat skills/arena/SKILL.md"`, `sh -c "cat skills/arena/SKILL.md"`, `cd skills && cat arena/SKILL.md`, `cat <skills/arena/SKILL.md`, normalized traversal, and `grep -r secret skills` all resolved to the locked skill; ordinary `git log --oneline -5 | head -20`, `rg --files | head -20`, and `grep -r arena src` returned null.
- Policy compatibility runs: `node --test .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts` -> 12/12 passed.
