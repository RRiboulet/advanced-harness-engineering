---
id: "uce-14"
status: ready
blocked-by: ["uce-04", "uce-13"]
---

# uce-14: Make catalogs deterministic and restrictions runtime-only

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q2, Q26, and Q28's deterministic tool-order evidence; migration §7.7.

## What to build
Build tool schemas/catalog entries deterministically at parent/worker initialization with stable ordering and structural filtering for initialized role/integration availability. Use uce-13 deltas and runtime enforcement for temporary restrictions/grants instead of rewriting active schemas.

## Scope
- Structurally inaccessible entries stay absent from the model catalog while user-only `/permissions list`/`explain` show the reason and concrete activation path.
- Temporary deny/grant changes for already eligible entries preserve schema bytes/order and alter runtime decisions through deltas; grants never reveal structurally filtered entries.
- Genuine integration availability changes increment the catalog structure version and follow Q25's recorded rebuild rule; cover nested codemode and live existing workers.

## Exclusions
No temporary dynamic registration/`setActiveTools` schema rewriting, inaccessible-schema leak, or grant-based structural discovery. Section 8's exact sort tuple and canonical-hash format are optional; deterministic bytes/order and correct versions are required. Shared context/permissions files are coordination risks, not new blockers.

## Acceptance criteria
- [ ] Two identical initializations produce byte-identical ordered catalogs; a disabled integration is absent from the model catalog but has a user activation remedy.
- [ ] Temporary deny then grant preserves catalog schema bytes/order, emits the required delta, and changes only runtime decisions; a grant cannot reveal a filtered entry.
- [ ] A real fixture availability change alone increments structure version and records a rebuild; nested and existing-worker resolution use the same catalog/version contract.
- [ ] Fixed-clock/seed canonical tool-order output is stable after replacing volatile IDs with stable labels.

## Validation
Add red→green regressions at the public catalog builder and serialized-model-input seam with fixture integrations, temporary rules, nested resolution, and a controllable existing worker. Run `node --test <actual-new-test-path>` before/after implementation. Compare canonical bytes/order and decisions, and include filtered-grant, duplicate-delta, temporary-registration, structural-change, and volatile-ID negative cases; record actual commands/results.
