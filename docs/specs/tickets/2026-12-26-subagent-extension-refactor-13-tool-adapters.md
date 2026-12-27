---
id: "SUB-13"
status: ready
blocked-by: ["SUB-05", "SUB-11", "SUB-12"]
---

# SUB-13: Make tool adapters thin

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R4, R2
**Blocked by:** SUB-05, SUB-11, SUB-12
**Status:** ready

## What to build

Reduce tool adapters to input validation, translation to runtime operations/read-only views, and output/result translation. They must not schedule work, persist state, mutate lifecycle state or render TUI content. Route user actions through the runtime operations put in place by earlier tickets.

Preserve tool names, schemas, results, errors, management-tool exposure, commands, shortcuts, event contracts and user-visible output. Compare tool results and refusals against characterization for queued, active, stalled, interrupted and completed runs.

Before moving handlers, characterize each affected tool boundary and error/refusal surface. Add adapter-focused tests and failure cases, watch new cases fail first where applicable, and keep a passing lifecycle integration path.

## Scope

- Tool registration/handlers and management-tool/command/shortcut adapters currently in `.pi/extensions/subagent/index.ts`.
- Adapter input validation and translation to runtime operations/read-only views.
- Tool schema/result/error characterization and focused adapter tests, including stale-state refusals.

## Exclusions

No tool names, schemas, result/error shapes, management exposure, commands, shortcuts or event-contract changes. No scheduling, persistence or lifecycle transition logic in adapters. No presentation redesign (SUB-05), RPC protocol change (SUB-12) or scheduling rule change (SUB-11).

## Acceptance criteria

- [ ] Tool adapters only validate/translate inputs and outputs and invoke runtime operations or read-only views; imports follow the SUB-02 allowed graph with no new violations.
- [ ] Adapters contain no scheduling, persistence or lifecycle status mutations.
- [ ] Tool results and refusal errors match characterization for queued, active, stalled, interrupted and completed runs.
- [ ] Tool names, schemas, management-tool exposure, commands, shortcuts and event contracts remain compatible.
- [ ] R1 evidence shows tool boundaries were characterized before moving handlers and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect adapter imports against the SUB-02 report and run focused tool schema/result/error compatibility tests (including management exposure, commands, shortcuts and extension loading).
