---
id: "uce-01"
status: completed
blocked-by: []
---

# uce-01: Establish the typed registry and central authorization dispatch

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q7; migration §7.1; supplies the decision contract for Q3 and Q15.

## What to build
Create one typed registry for capabilities, tools, integrations, repos, default operation classes, and activation remedies, plus one central authorization engine and versioned decision/rejection contract. Inventory built-in descriptors before enforcement; distributed extensions may supply classifications, but only the engine may allow or deny. Existing hooks may adapt to this engine, never form a second allow path.

## Scope
- Include canonical exact IDs, classifier source, read-only trust flag, secret-free equivalence key, policy/catalog versions, and matched rule IDs in the logical contract.
- Register the four existing capability IDs plus built-in tools/integrations, credential stores, Jira reads/writes, and MCP tools; ticket uce-02 owns their sensitive operation classifiers and external coverage.
- Route the fixture parent/worker, direct/nested, and extension calls through the same dispatch seam.

## Exclusions
No regex/glob policy language, general sandbox, skill-based authority, or ambient environment/override allow while later UX tickets land. Section 8's module layout and additional ID strings are proposals, not acceptance criteria.

## Acceptance criteria
- [x] A disposable fixture integration's typed descriptor/classification appears once and its write follows the central decision, including required approval.
- [x] A skill containing “git push is allowed” changes no decision, catalog entry, or grant.
- [x] Duplicate classifiers cannot create duplicate authorities; an unclassified operation fails closed rather than inheriting ordinary access.
- [x] Every allow/deny record contains context, policy/catalog versions, classifications, and matched rule IDs without credential contents.

## Validation
Add a focused regression at the public registry/authorization seam with a fixture classifier and decision spy. Run it before implementation to record the missing behavior as red, then after implementation as green using `node --test <actual-new-test-path>`; do not cite an existing test as coverage unless it was extended and observed red. Include duplicate-registration, skill-self-grant, and unknown-operation negative cases, and record the actual commands/results.

## Review-remediation evidence (2026-12-22)

- Red before the fix: `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 3 passed, 6 failed. The failures reproduced the incomplete inventory, cross-tool classifier allow, mutable/replayable approval, secret-bearing decision records, and production bypass probes.
- Final red control: archived `HEAD` to `/tmp/uce-01-base-red`, linked the existing `node_modules`, copied only the final regression file there, and ran `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 3 passed, 9 failed. The runtime observations recorded both parent and worker as unblocked for non-shell writes and wildcard pushes, with zero approval prompts.
- Green after the fix: `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 12 passed, 0 failed. Coverage now includes actual parent and worker `tool_call` handlers, direct and nested fixture writes, ambient wildcard denial, tool/integration-bound classifiers, descriptor-class floors, immutable request-scoped boolean approvals, secret-free records/prompts/deltas, and canonical built-in/MCP inventory. The decision contract is version 2 because approvals now carry a request-scope key. A separate caller-self-grant probe went red (11 passed, 1 failed) before request allows were separated from trusted policy-session rules, then passed.
- `node --test .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/uce-10-worker-briefs.test.ts` → 52 passed, 0 failed.
- Legacy migration integration: `node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 120 passed, 0 failed. The five stale assertions now prove that exact/wildcard environment entries, legacy worker capability requests, and `orchestrator_override` cannot bypass central authorization; the compatibility parsers, options, and override entry point remain present for the migration release, and `!direct` remains delegation-only.
- Surrounding integration: `node --test .pi/extensions/subagent/test/lifecycle-exposure.test.ts .pi/extensions/subagent/test/lifecycle-widget.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → 336 passed, 0 failed. This includes the headless `gh:write` legacy-input case and the unbound-tool-API worker-brief compatibility regression.

No live credentials or external mutations were used. The existing worker calls `createPolicySession().evaluateToolCall`, so no separate `subagent/index.ts` authorization adapter is required for this remediation.

## Review-remediation evidence (findings 1, 2, 3, 5 decision IDs, and 7)

- Red before these fixes: `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 12 passed, 9 failed. The new cases reproduced concurrent session-allow overriding explicit denial, stale approval across reconstruction, mutable validated arguments through the installed SDK, ignored bound extension classifiers, tool-wide session grants, mutable/unbound dispatch input, malformed approval precedence, credential-shaped decision IDs, and missing installed-SDK MCP resource descriptors.
- Additional edge red: `node --test --test-name-pattern='production dispatch honors|explicit denial and malformed' .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 0 passed, 2 failed. This pinned null/malformed approval precedence, hashed-alias reclassification, and hard-denied descriptor floors before those guards were added.
- Additional shell-drift red/green: `node --test --test-name-pattern='ordinary shell command drifting' .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 0 passed, 1 failed before the shell guard, then 1 passed, 0 failed. This proves an initially ordinary command cannot be changed downstream into a push before SDK execution.
- Green after the fixes: `node --test .pi/extensions/subagent/test/uce-01-central-authorization.test.ts` → 22 passed, 0 failed. The permanent regressions drive actual parent and worker handlers, concurrent prompts, session reconstruction, and Pi 1.10.0's installed `runToolCall` with a synthetic execution spy. They also enumerate the installed SDK's actual `createMcpResourceToolDefinitions()` output. No external side effects or live credentials are used.
- Loop compatibility: `node --test .pi/extensions/subagent/test/orchestrator-loop.test.ts` → 34 passed, 0 failed. Shell and non-ordinary calls are frozen before prompting/execution, while ordinary non-shell tools retain downstream metadata annotation behavior.
- Surrounding integration: `node --test .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-events.test.ts .pi/extensions/subagent/test/extension-load.test.ts .pi/extensions/subagent/test/worker-guardrails.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/context-delta-delivery.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts` → 169 passed, 0 failed.
- Approval responses now precede session allows, reconstruction generations reject stale responses before rules/deltas, and session rules bind the classified operation. The post-delegation adapter deep-freezes shell and non-ordinary validated input and binds its digest into `approvalScopeKey`; the installed SDK executed that same frozen object for both parent and worker. Unknown operations retain an unknown floor and all descriptor/classifier floors, while only bound extension operations supply extension classifications. Credential-shaped decision IDs are hashed without rejecting ordinary namespace IDs, and the three built-in MCP resource tools have a dedicated unknown-default `mcp:resources` integration.
- Trust boundary: `DispatchRequest.execute` now receives the immutable invocation snapshot as its required argument and is documented as a trusted executor. As with any in-process JavaScript callback, malicious executor code can ignore that argument and close over external mutable state; the extension hook cannot sandbox such code. The production SDK path is tested with an executor that consumes its received arguments.

## Status reconciliation (2026-12-23)

- All acceptance criteria above remain checked; fresh `node --test --test-concurrency=4 .pi/extensions/subagent/test/uce-*.test.ts` at `cc8ec64` → 93 passed, 0 failed (includes this ticket's regressions). Status updated to completed; no criteria reopened.

## Security review remediation evidence (findings 1, 7, 8, 9; 2026-12-23)

- Assigned scope only: shell authorization on disconnected-worker/explicit-review paths, credential-file SDK aliases, plan-artifact path resolution, and exported `GH_REPO` repository scoping. Other security-review findings (2–6, 10) and the UCE-18/UCE-19 evidence gap remain outside this pass and unverified here. Status remains completed; no acceptance criteria were reopened.
- Red before implementation: `JITI_FS_CACHE=false node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts` → 0 passed, 4 failed. Failures reproduced explicit review and disconnected workers allowing `cd … > …`/`env` without invoking the central engine, headless `@.env`/`@auth.json` bypassing credential approval, plan-mode SDK path aliases (leading/trailing ASCII spaces and POSIX backslashes) authorized as the exact artifact, and `export GH_REPO=other/repo; gh …` reusing the local session grant.
- Green after implementation: `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-security-review-shell-credential-plan.test.ts .pi/extensions/subagent/test/uce-02-sensitive-classification.test.ts .pi/extensions/subagent/test/uce-04-permissions-and-scoped-grants.test.ts .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts .pi/extensions/subagent/test/uce-04-worker-authorization.test.ts .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 59 passed, 0 failed; `JITI_FS_CACHE=false node --test --test-concurrency=2 .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts` → 10 passed, 0 failed. The new distinct file drives production orchestrator/subagent `tool_call` hooks (unavailable worker policy channel, headless parent, explicit plan mode, interactive GH_REPO prompts) and proves the four findings fail closed with structured rejections before side effects. No real credentials, external mutations, or live services were used.
