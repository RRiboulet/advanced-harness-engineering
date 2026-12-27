---
id: "SUB-14"
status: ready
blocked-by: ["SUB-13"]
---

# SUB-14: Compose the entry point and compatible exports

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R3, R10, R2
**Blocked by:** SUB-13
**Status:** ready

## What to build

Reduce `.pi/extensions/subagent/index.ts` to fewer than 100 lines containing only composition, registration selection and compatible exports. Compose parent and child bootstraps, runtime services and adapters; keep the default factory, public named exports and `__test__` compatibility surface usable during migration. Configuration remains read at the original time, not at module import.

Importing the entry point alone must have no registration or process side effects. Constructing isolated parent and child instances with different environments must still expose the original tool/guard surfaces, legacy child selection, defaults and environment cleanup. No broad replacement factory or shared mutable context may hide the old coupling.

Before moving remaining entry-point code, characterize the composition boundary and import/factory behavior. Add or run focused import-once and isolated-instance cases, watch new failure cases fail first where applicable, and keep the passing lifecycle integration path.

## Scope

- `.pi/extensions/subagent/index.ts` reduced to composition, parent/child registration selection and compatible re-exports.
- Default factory, public named exports, `__test__` compatibility re-exports and service/registration wiring.
- Strict ESM loading, import-side-effect, isolated parent/child instance and factory shape tests.

## Exclusions

No behavior, tool/guard surface, default, environment contract or public export changes. Do not retire any proven-unused internal test export or move tests in this ticket (SUB-15), and retain public factory/named exports regardless of internal usage. No broad replacement factory, shared mutable context or new event bus. No feature additions.

## Acceptance criteria

- [ ] `wc -l .pi/extensions/subagent/index.ts` reports fewer than 100 lines, and the file contains only composition, registration selection and compatible exports.
- [ ] Importing the entry point once has no registration or process side effects; isolated parent and child instances with different environments expose original tool/guard surfaces, legacy child selection, defaults and environment cleanup.
- [ ] Default factory, public named exports and `__test__` compatibility re-exports remain usable and compatible.
- [ ] No broad replacement factory or shared mutable context hides coupling; the SUB-02 dependency graph passes with no new violations.
- [ ] R1 evidence shows composition boundaries were characterized before the move and **Suite** case inventory/results match SUB-01, accounting for added cases.

## Validation

Run from the repository root:

```sh
wc -l .pi/extensions/subagent/index.ts
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Inspect the entry point for responsibilities limited to composition/registration/exports, and run strict ESM loading/factory tests and isolated parent/child instance cases.
