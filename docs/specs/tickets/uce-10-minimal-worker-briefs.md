---
id: "uce-10"
status: ready
blocked-by: []
---

# uce-10: Build minimal standalone worker briefs with justified inheritance

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q27; supplies worker-brief evidence for Q19 and Q3.

## What to build
Create a minimal sufficient standalone brief for every worker containing its bounded task, repo/artifact scope, role operation ceiling, exact granted capabilities, eligible skills, inputs, and completion/verification criteria. Keep parent transcript inheritance separate from authority.

## Scope
- Standalone briefs exclude unrelated parent content and secrets.
- `lineage`/`fork` inheritance requires a recorded structured justification and still includes the complete brief; transcript content never supplies grants or widens role/mode/repo/worker ceilings.
- Define the brief against logical registry/grant inputs so this vertical slice can proceed independently and integrate through public contracts later.

## Exclusions
No secret-bearing unrelated context, unjustified inheritance, inheritance-as-authorization, or brief-driven capability grant. Section 8's concrete handoff default/module choices are not additional acceptance criteria. Shared handoff-file integration is a coordination risk, not a reason to serialize the independent roots.

## Acceptance criteria
- [ ] A standalone fixture brief contains every required field and no unrelated parent content or synthetic sentinel.
- [ ] Inheritance without justification is rejected; justified inheritance retains the complete brief and exactly the same authorization ceiling.
- [ ] Worker-controlled brief/transcript input cannot widen tools, capabilities, skills, repo access, or run/task scope.

## Validation
Add a red→green regression at the public handoff-brief builder with standalone and inherited fixture transcripts, a synthetic secret, exact scope inputs, and an authorization-decision spy. Run `node --test <actual-new-test-path>` before/after implementation. Inspect both emitted briefs and include missing fields, unjustified inheritance, sentinel leakage, and attempted authority amplification as negative cases; record actual commands/results.
