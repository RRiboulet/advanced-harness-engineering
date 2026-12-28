---
id: "retro-06"
status: done
blocked-by: []
---

# retro-06: Validate skill references at the correct boundary

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R6
**Blocked by:** None
**Status:** done

## Scope

Locate the failing validation step between role resolution and worker preparation. Distinguish default role skills from malformed explicit inputs.

## Exclusions

No changes to model selection or user-only activation rules.

## Acceptance criteria

- [x] Valid reviewer and explore requests using configured role defaults work individually and in a task plan without supplying skill descriptions.
- [x] A malformed explicit skill reference identifies the offending input and starts no unauthorized worker.
- [x] Preserve user-only restrictions.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Replay the December 26 role-only requests at dispatch and worker preparation. Compare valid defaults, valid explicit references, invalid metadata and locked skills.
3. Remove the fault and record the passing result. Run `node --test .pi/extensions/subagent/test/uce-09-*.test.ts .pi/extensions/subagent/test/uce-12-*.test.ts .pi/extensions/subagent/test/orchestrator-delegation*.test.ts` Also run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`

## Evidence

- Failing fixture before the fix: `node --test .pi/extensions/subagent/test/retro-07-reviewer-selection.test.ts .pi/extensions/subagent/test/retro-06-role-skill-validation.test.ts` -> `retro-06: nonexistent explicit skill paths are rejected instead of resolving a catalog skill` failed with `Missing expected rejection` for `/missing/review-change/SKILL.md` (catalog fallback mounted `review-change`).
- Passing result after restricting catalog fallback to bare skill IDs and preserving exact-path resolution: same command -> 8/8 passed. Bare `tdd` still mounts; missing absolute and relative paths identify the offending reference, start no worker, and create no plan.
- Related skill suites: `node --test .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/subagent-role-tools.test.ts` -> 44/44 passed.
- Policy compatibility: `node --test .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts` -> 12/12 passed.
