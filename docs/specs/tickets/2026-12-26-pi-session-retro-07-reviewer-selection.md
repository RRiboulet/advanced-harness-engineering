---
id: "retro-07"
status: done
blocked-by: []
---

# retro-07: Honor explicit model selection only within its scope

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R7
**Blocked by:** None
**Status:** done

## Scope

Exercise orchestrator model resolution against the current user request and role configuration. Keep authorization scoped to that request.

## Exclusions

No persistent configuration writes, provider changes or automatic quota fallback.

## Acceptance criteria

- [x] When the user explicitly names an unambiguous configured model for the reviewer, resolve that choice for the authorized request without changing persistent defaults.
- [x] Reject ambiguous or unauthorized overrides.
- [x] A provider quota failure is not authorization for a different model.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Compare `use grok4.7 for reviewer for now` against the configured model in a fixture, an ambiguous alias, a model named only by an agent, an unrelated role and a subsequent ordinary request. Assert the selected provider/model or actionable refusal.
3. Remove the fault and record the passing result. Run `node --test .pi/extensions/subagent/test/uce-09-*.test.ts .pi/extensions/subagent/test/uce-12-*.test.ts .pi/extensions/subagent/test/orchestrator-delegation*.test.ts`

## Evidence

- Failing fixtures before the fix: `node --test .pi/extensions/subagent/test/retro-07-reviewer-selection.test.ts .pi/extensions/subagent/test/retro-06-role-skill-validation.test.ts` -> `retro-07: generic model/provider mentions do not authorize agent model overrides` failed (`allowed` true instead of false), and `retro-07: runtime dispatch resolves a registry-only selected model through receiver-bound registry methods` failed (`example` instead of registry-only `xai` because unbound registry methods were swallowed).
- Passing result after binding registry methods to the registry receiver, limiting model authorization to verified user prompts, requiring a resolved role-scoped pair for explicit overrides, and removing generic mention authorization: same command -> 8/8 passed. The runtime test uses a registry-only model and an object whose `getAll()` reads `this.runtime`, plus an extension-originated prompt that cannot authorize an override.
- Delegation suite: `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts` -> 191/191 passed; generic model mention is now refused while explicit configured selection still resolves and resets on the next ordinary prompt.
- Policy compatibility: `node --test .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts` -> 12/12 passed. Note: `orchestrator-delegation-runtime.test.ts` currently has 4 unrelated R9-owned failures being handled by the parallel R9 worker (94/98 passed).
- Follow-up security review: unverified prompts can no longer retain `directBypass`, and negated model instructions are refused rather than auto-selected. Red/green runtime cases cover both paths and explicit configured selection remains scoped to the authorized request. Latest scoped command including this ticket passed 49/49. Integrated gate evidence remains tracked by retro-13.
