---
id: "SUB-15"
status: ready
blocked-by: ["SUB-14"]
---

# SUB-15: Move subagent tests to domain boundaries and retire proven-unused internals

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R10, R2
**Blocked by:** SUB-14
**Status:** ready

## What to build

Move subagent-specific tests toward their domain boundaries without reorganizing unrelated harness checks. Keep `__test__`, the public factory, public named exports and existing import paths usable while moving. Inventory consumers, including re-exports and test helpers, before and after every symbol move; preserve equivalent assertions.

Retire only internal test exports proven unused after migration, updating their shape tests (such as `test/export.test.ts`) in the same change. If a consumer cannot be ruled out, retain the compatibility surface. Retain the public factory and public exports regardless of internal usage.

Ensure the default **Suite** command still discovers moved cases rather than only files left at old locations. Compare the discovered case inventory with SUB-01 and account explicitly for moved and added cases. Before moving tests or removing compatibility code, characterize the affected boundary and preserve a passing integration path.

## Scope

- Subagent-specific test files and harness helpers under `.pi/extensions/subagent/test/`, moved to discoverable domain-boundary locations.
- `__test__` exports, shape tests and compatibility import paths used by tests or consumers.
- Consumer/reference inventory and **Suite** case-inventory comparison against SUB-01.

## Exclusions

No changes to unrelated repository/harness checks. Do not delete any public factory or public named export. Do not retire an internal test export without proving it unused, including re-exports and test helpers, and do not leave a removed export's shape test stale. Do not weaken or delete assertions to make moves pass. No production behavior changes.

## Acceptance criteria

- [ ] A before/after consumer inventory covers direct imports, re-exports and test helpers for every moved or removed symbol.
- [ ] `__test__`, existing import paths, the public factory and public named exports remain usable during migration; only proven-unused internal test exports are retired, with shape tests updated in the same change.
- [ ] Equivalent assertions are preserved in moved subagent tests; unrelated harness checks are untouched.
- [ ] The default **Suite** command discovers every moved case, and its case inventory is compared with SUB-01 with moves/additions explicitly accounted for and no lost coverage.
- [ ] R1 evidence shows affected boundaries were characterized before test/code moves and a passing integration path remained throughout.
- [ ] **Gate** passes on the moved tree.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Record the **Suite** case inventory versus SUB-01 and list repository references checked for each retired export.
