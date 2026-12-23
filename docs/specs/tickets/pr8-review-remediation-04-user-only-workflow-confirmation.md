---
id: "pr8-04"
status: ready
blocked-by: []
---

# pr8-04: Require explicit confirmation for user-only workflow activation

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R9
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
Stop relying on handler order or Pi’s original `source` alone for user-only workflow activation. When a user-only workflow command is detected from user input, require an explicit `ctx.ui.confirm` naming the skill/workflow before activation. Headless/no-UI contexts must fail closed with an instruction to invoke the workflow explicitly. The same provenance rule applies to user-only command predicates, not only skills.

## Scope / Owned files
- `.pi/extensions/orchestrator/policy.ts` user input/workflow activation path
- `.pi/extensions/orchestrator/skill-workflow.ts` only if confirmation/transition metadata needs adjustment
- Focused tests: `uce-12-workflow-skill-activation.test.ts`, `uce-09-delegation-and-workflow-compatibility.test.ts`

## Exclusions
Do not add a new workflow command, do not change `/skill:<name>` expansion, do not modify Pi, and do not use extension/handler load order as the security boundary.

## Acceptance criteria
- [ ] A real-runner transform from ordinary text into `/skill:<user-only>` leaves the workflow locked unless the user explicitly confirms the named skill.
- [ ] Accepting confirmation activates only the named workflow; declining or lacking UI leaves it locked and reports a safe remedy.
- [ ] An actual untransformed user invocation follows the same confirmation rule and never activates a different skill or becomes session-wide authority.
- [ ] Completion/abandonment/restart behavior remains correct, and no confirmation or rejection leaks secrets or changed authority.

## Validation
Run from the repository root:

```sh
node --test \
  .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts \
  .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts
git diff --check
```

Shared-file note: `policy.ts` is shared with pr8-01/02/05/06/08/14. Coordinate hunks or serialize.
