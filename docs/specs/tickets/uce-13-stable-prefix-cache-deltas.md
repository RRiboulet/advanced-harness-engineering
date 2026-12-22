---
id: "uce-13"
status: ready
blocked-by: []
---

# uce-13: Stabilize prompt prefixes and append cache-first deltas

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q24, Q25, and Q28's deterministic prefix/delta evidence; migration §7.7; duplicate/secret/compaction failure cases.

## What to build
Create one context builder that keeps the system-prompt prefix stable and appends bounded, secret-redacted `ContextDelta` messages for mode, permission, skill, worklog, progress, and temporary catalog-restriction changes. Preserve existing worklog/compaction/delegation/advisor state ownership.

## Scope
- Each delta carries stable `deltaId`, sequence, and base structure version. A changed state emits exactly one delta per affected execution context; unchanged state emits none; replay deduplicates by ID and records suppression.
- Temporary updates never trigger structural rebuilds. SDK compaction, session-fork initialization, catalog structure-version change, or another explicit unavoidable reason must be recorded with any rebuild.
- Adapt delegation/advisor/worklog/compaction producers to the delta contract without moving their underlying state ownership.
- Use fixed clocks/seeds and stable labels for volatile IDs in deterministic serialized-input fixtures, including budgets/progress. Cache reports consume measured provider read/write/uncached data rather than inferring hits from builder intent.

## Exclusions
No stable-prefix rewriting for temporary state, duplicate delta effects, secret payloads, assumed parent/worker cache sharing, guaranteed hits, or live CI hit-rate thresholds. Section 8's exact hashing/serialization conventions are proposals; byte stability and measured behavior are required.

## Acceptance criteria
- [ ] Before/after worklog or mode input has a byte-identical original prefix and one ordered delta; replay produces no duplicate effect and no sentinel appears.
- [ ] Repeated unchanged builds preserve the serialized prefix and emit no delta; dynamic updates append without rebuild.
- [ ] Each forced permitted rebuild has a recorded reason, while temporary policy/mode/skill/progress changes have none.
- [ ] Two fixed-clock/seed runs produce identical canonical prefix/budget/progress/delta output after volatile-ID labeling; cache claims use actual usage fields or `unknown`.

## Validation
Capture serialized model input at the public context-build/delta-delivery seam with fixed fixtures, duplicate delivery, compaction/fork/structure changes, and synthetic secrets. Record red before implementation and green afterward with `node --test <actual-new-test-path>`. Include unchanged input, cross-parent/worker contexts, replay, avoidable-rebuild, and leakage negative cases. Defer real provider/cache capture to uce-18 and mark it `not_run` here rather than claiming a hit.
