---
id: "pr8-05"
status: ready
blocked-by: []
---

# pr8-05: Fix structural catalog startup and model-facing visibility

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R12, R13
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
Finalize the parent structural inventory after manifest-loaded extensions complete `session_start` registration (or refresh when tools register), so bundled web tools are present in normal manifest order. Apply structural filtering to the actual model-facing tool catalog: withhold structurally unavailable tools in their owning extensions across direct, `codemode`, and `deferred` exposure, and filter direct/model-only declarations through `before_agent_start.systemPromptOptions.selectedTools`. Keep `/permissions` hidden reasons and activation remedies.

## Scope / Owned files
- `.pi/extensions/orchestrator/index.ts` inventory timing and structural filtering
- `.pi/extensions/orchestrator/structural-catalog.ts` only if catalog input/filtering needs adjustment
- `.pi/extensions/orchestrator/policy.ts` structural lookup/display seam
- `.pi/extensions/web-search.ts` and `.pi/extensions/mcp-servers.ts` if owning-extension withholding is needed
- Focused tests: `uce-14-deterministic-catalog.test.ts`, `web-search.test.ts`, `codemode-catalog.test.ts`, `orchestrator-policy.test.ts`

## Exclusions
Do not re-register foreign tools as `hidden`, do not add a central registration wrapper, do not change temporary permission restrictions into structural rebuilds, and do not modify Pi.

## Acceptance criteria
- [ ] Loading the real orchestrator and web-search extensions in manifest order makes `web_search` and `web_fetch` structurally available and dispatchable after `session_start`; an actually unavailable integration remains unavailable with a user activation remedy.
- [ ] A registered tool from a structurally disabled integration is absent from the actual host active/selected model catalog and from codemode/tool-search surfaces; runtime dispatch still denies before side effects, and `/permissions list/explain` shows the reason/activation path.
- [ ] Temporary deny/grant preserves schema bytes/order and structure version; only a genuine availability change increments the version.
- [ ] Direct/model-only filtering uses `before_agent_start.selectedTools` (or equivalent documented host filtering), and no foreign tool is re-registered as `hidden`.

## Validation
Run from the repository root:

```sh
node --test \
  .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts \
  .pi/extensions/subagent/test/web-search.test.ts \
  .pi/extensions/subagent/test/codemode-catalog.test.ts \
  .pi/extensions/subagent/test/orchestrator-policy.test.ts
git diff --check
```

Shared-file note: `orchestrator/index.ts` and `policy.ts` are shared with pr8-01/02/04/06/08/14 and pr8-10; coordinate hunks or serialize.
