---
id: "pr8-10"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-10: Consume `/delegation direct` only for the next verified user turn

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R10
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Bind the one-turn direct bypass to a verified user input/turn rather than any string prompt. Extension-generated `sendUserMessage` prompts and synthetic continuations must not consume it; the next verified user turn consumes it exactly once.

## Scope / Owned files
- `.pi/extensions/orchestrator/delegation-runtime.ts` pending direct turn lifecycle and `before_agent_start` classification
- `.pi/extensions/orchestrator/policy.ts` only if the verified input provenance helper is shared with R9
- Focused tests: `orchestrator-delegation-runtime.test.ts`

## Exclusions
Do not change what `/delegation direct` bypasses (delegation guardrails only), and do not let an intervening extension prompt widen or clear user authority implicitly. No new command syntax.

## Acceptance criteria
- [ ] After `/delegation direct`, an installed-SDK `sendUserMessage` prompt with `source: "extension"` reports no direct bypass and leaves the user bypass unconsumed.
- [ ] The next verified user prompt consumes the bypass exactly once; a further prompt does not inherit it.
- [ ] Tool-result/automatic continuations and custom-message runs do not consume the pending user bypass.
- [ ] The direct bypass still does not bypass central authorization, role/mode/repo ceilings, worker grants, hard protections, or locked skills.

## Validation
Run from the repository root after pr8-07:

```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts
git diff --check
```

Shared-file note: `orchestrator/index.ts`/`policy.ts` are shared with Phase 1 provenance/catalog tickets; coordinate hunks.
