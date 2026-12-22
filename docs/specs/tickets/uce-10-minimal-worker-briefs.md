---
id: "uce-10"
status: in-progress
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
- [x] A standalone fixture brief contains every required field and no unrelated parent content or synthetic sentinel.
- [x] Inheritance without justification is rejected; justified inheritance retains the complete brief and exactly the same authorization ceiling.
- [x] Worker-controlled brief/transcript input cannot widen tools, capabilities, skills, repo access, or run/task scope.

## Validation
Add a red→green regression at the public handoff-brief builder with standalone and inherited fixture transcripts, a synthetic secret, exact scope inputs, and an authorization-decision spy. Run `node --test <actual-new-test-path>` before/after implementation. Inspect both emitted briefs and include missing fields, unjustified inheritance, sentinel leakage, and attempted authority amplification as negative cases; record actual commands/results.

## Review-remediation evidence (2026-12-22)

- Red control: archived `HEAD` to `/tmp/uce-10-11-base-red`, linked the existing `node_modules`, copied only the final UCE-10/11 regression files, and ran `node --test .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts` there. UCE-10 went 0 passed / 9 failed; the runtime failures included raw task-prompt and forked-transcript sentinel leaks, missing plan/resume briefs, and accepted unjustified single/plan inheritance.
- Green: the same command on the fixed tree passed 15/15 across UCE-10/11 (9/9 UCE-10). `node --test .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/handoff.test.ts .pi/extensions/subagent/test/report.test.ts` passed 65/65. The lifecycle launch/handoff/report/plan-cancel/plan command passed 71/71, and strict extension-load/event checks passed 43/43.
- Production coverage now inspects the actual RPC `prompt` command and `task.md`/`brief.json` for single, plan, and resume launches. Lineage/fork requires an interactive user-recorded, exact-scope justification before session-file writes; justified forks preserve the live branch but sanitize password, session-cookie, OAuth access/refresh, and query-token sentinels. Nested authority keys are rejected, and requested capabilities are recorded as `capabilityCeiling`, never as grants.
- Legacy migration integration: the worker/policy/delegation-runtime command recorded in UCE-01 passed 120/120. Legacy `allowedCapabilities` and environment entries now remain compatibility inputs but cannot suppress central approval; explicit worker-grant enforcement remains with UCE-06/17. The surrounding six-suite integration command passed 336/336, including an unbound `getActiveTools()` launch that now uses a conservative empty tool snapshot instead of failing.
- Focused UCE-01/10/11 rerun after integration: `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts .pi/extensions/subagent/test/uce-11-skill-selection.test.ts` → 27 passed, 0 failed. No live credentials or external mutations were used.

Protected grant delivery and live execution-mode propagation remain later-ticket integrations (UCE-06/07). Until then production briefs conservatively record empty granted capabilities, the legacy request ceiling separately, a repo-root artifact scope, and the derived role mode; task or transcript text cannot widen them.
