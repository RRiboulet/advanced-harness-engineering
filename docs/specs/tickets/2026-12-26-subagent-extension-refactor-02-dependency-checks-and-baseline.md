---
id: "SUB-02"
status: done
blocked-by: []
---

# SUB-02: Add dependency and ownership checks with a shrinking baseline

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R2
**Blocked by:** None
**Status:** done

## What to build

Add repository-native architectural checks to the normal CI test path for the subagent extension. Reject production import cycles including type-only edges, internal imports of the extension entry point, forbidden domain edges and direct lifecycle writes outside the lifecycle owner where reliably detectable. Account for re-exports as imports.

Record every existing violation individually in a migration baseline. The check must reject any new violation even when the total violation count falls or stays the same; replacing one allowed baseline entry with a different violation is still a failure. Remove baseline entries as their violations disappear. Finish with no exemptions for these rules.

Document the allowed edges, the owner of every mutable collection and the mutation patterns that cannot be checked statically and therefore require manual review.

Before moving production behavior in later phases, use this checker and the SUB-01 characterization inventory as the guardrails, and keep the passing integration path.

## Scope

- Repository-native checker and test coverage reachable from the normal CI test path, with isolated valid/invalid fixture graphs.
- Rules for production cycles (including type-only edges and re-exports), imports of the entry point, forbidden domain edges and reliably detectable lifecycle writes.
- Per-violation migration baseline, allowed-edge/ownership documentation and the manual-review list for uncheckable mutations.

## Exclusions

No production refactoring or migration in this ticket. Do not exempt whole rule categories or suppress new violations through a count-only budget. Do not rely on static inspection for mutation patterns that cannot be reliably detected; list those for manual review instead. No unrelated repository-wide linting overhaul.

## Acceptance criteria

- [x] The checker runs in the normal CI test path and accepts a valid fixture graph, including type-only imports and re-exports.
- [x] Isolated invalid fixtures fail for each rule, including a type-only cycle, an internal entry-point import, a forbidden domain edge, a reliably detectable lifecycle write and a substituted violation with an unchanged total count.
- [x] The initial baseline records each existing violation individually and names its rule/location; removing one entry does not hide a different violation.
- [x] Allowed edges, the owner of every mutable collection and mutation patterns requiring manual review are documented.
- [x] The check and its fixtures are discovered by **Suite**, and the baseline is explicitly a shrinking list with no permanent exemptions.

## Evidence

- Checker: `tools/subagent-architecture.mjs`; baseline: `tools/subagent-architecture.baseline.json` (21 per-violation entries: 2 import-cycle edges for the type-only `cards.ts` ↔ `index.ts` cycle, 1 entry-point import `cards.ts -> index.ts`, 2 presentation→infrastructure type-only edges to `rpc-supervisor.ts`, 14 direct run-status writes and 2 direct plan-step-status writes in `index.ts`).
- Ownership and allowed-edge inventory: `docs/harness/subagent-architecture.md`.
- Focused tests: `node --test --test-concurrency=1 .pi/extensions/subagent/test/architecture.test.ts` — 9 passed, 0 failed.
- Graph/baseline report: `node tools/subagent-architecture.mjs` — PASS, 18 production files, 38 internal edges, 21 current violations matched individually to 21 baseline entries.
- Fixture coverage: valid graph (type-only imports and re-exports), type-only cycle, re-export cycle, entry-point import/type-only/re-export, forbidden domain edge, direct lifecycle write and owner allowances, baseline acceptance, substituted unchanged-count violation rejection, stale-entry rejection, repository graph, and CLI JSON mode.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
```

Also run the checker's focused fixture cases (including type-only cycle and substituted-violation controls) and inspect its baseline/graph report. Record the valid graph, each negative fixture and the current per-violation baseline.
