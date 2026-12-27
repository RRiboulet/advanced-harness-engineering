---
id: "SUB-17"
status: ready
blocked-by: ["SUB-16"]
---

# SUB-17: Eliminate the architecture baseline and run integrated verification

**Parent:** [Refactor the subagent extension without changing its behavior](../2026-12-26-subagent-extension-refactor.md)
**Requirements:** R1, R2, R3, R4, R5, R6, R7, R8, R9, R10, R11
**Blocked by:** SUB-16
**Status:** ready

## What to build

Remove every remaining SUB-02 migration baseline exemption and confirm the architecture checker reports zero violations for production cycles (including type-only edges and re-exports), entry-point imports, forbidden domain edges and reliably detectable lifecycle writes. There must be no remaining exemption list for these rules. Review mutation patterns that cannot be statically checked against the ownership inventory.

Before any final targeted fix or code move, characterize the affected boundary on the current code and keep a passing integration path. Run integrated verification over the resulting tree: final **Suite** case inventory compared with the SUB-01 baseline (explicitly accounting for every moved or added case), **Gate**, recursive production line counts versus documented exceptions, and review of state ownership, allowed dependencies, recovery order, extension registration and test paths. Repeat the R6 restart/recovery case and R8 scheduling/restart verification on the integrated tree. Confirm no broad replacement factory or shared mutable context hides coupling.

Close all R5 security review and R11 concurrency/security review findings before acceptance. Resolve any demonstrated conflict between current behavior and an acceptance case through an explicit scope decision rather than silently changing behavior. Ensure no test-owned workers or processes remain and no test forces the runner to exit.

## Scope

- SUB-02 architecture checker baseline/exemption list (final removal) and final graph/ownership report.
- Repository integration verification across all subagent domains and discoverable test paths.
- Final documentation/line-count/exception reconciliation and closure of recorded security and concurrency review findings.
- Targeted fixes only to resolve verification findings within the agreed behavior-preserving refactor.

## Exclusions

No new user features, authorization policy changes, storage migration, RPC redesign, replacement orchestration framework, unrelated bug fixes or repository-wide test overhaul. Do not retain exemptions for R2 rules or weaken assertions to pass. Do not silently alter an agreed contract; any behavior conflict requires an explicit scope decision first.

## Acceptance criteria

- [ ] The architecture checker reports zero violations and the migration baseline/exemption list for its rules is empty; allowed edges and ownership documentation match the final graph.
- [ ] Uncheckable mutation patterns have been reviewed against the ownership inventory, with no unowned mutable collection or broad replacement factory/shared mutable context hiding coupling.
- [ ] Final **Suite** discovers every existing and added/moved case, passes, and accounts explicitly against the SUB-01 case inventory with no lost coverage.
- [ ] **Gate** passes (`quality-gate` final stage and branch-base check) on the integrated tree.
- [ ] Recursive production line counts excluding tests match documented exceptions: target 300 lines, every >500-line file has a review disposition, and `.pi/extensions/subagent/index.ts` remains under 100 lines.
- [ ] R1–R11 acceptance evidence is complete, including R5 security review closure, R6 restart recovery, R7/R9 concurrency and shutdown review closure, R8 scheduling/restart verification, and R10/R11 documentation and compatibility checks.
- [ ] Any discrepancy found on the original or migrated code is recorded and resolved through an explicit scope decision, with no leaked test workers and no runner-exit forcing.

## Validation

Run from the repository root:

```sh
node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Inspect the final architecture graph/baseline report, recursive production line-count report excluding tests, documented exceptions, ownership inventory, and the **Suite** case inventory compared with SUB-01. Repeat the restart/recovery and scheduling barrier cases and verify process cleanup.
