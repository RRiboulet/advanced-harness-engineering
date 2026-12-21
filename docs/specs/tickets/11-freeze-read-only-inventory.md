---
id: "sanitize-11"
status: ready
blocked-by: []
---

# 11: Freeze a read-only inventory

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R1**, before-inventory phase
**Blocked by:** None (can start immediately)
**Status:** ready

## Scope
- Use a named-owner-authorized, pre-provisioned, complete, non-shallow, non-partial bare mirror of the exact approved origin. Create a protected, frozen before-manifest of every advertised branch, tag and PR head, its exact literal OID from protected `git ls-remote --symref` snapshots, and all reachable commits, trees and blobs. Compare complete approved and actual-mirror ref/OID maps before and after the walk. Deduplicate shared objects by OID only for the object walk, never ref coverage.
- Classify object IDs, messages, author/committer metadata, paths, presentation surfaces, fixtures and CI content needed by tickets 16–18. Distinguish sensitive/contaminated objects and history/metadata from verified clean unchanged content-addressed blobs/trees; carry the protected inventory forward and scan new/changed content too. Keep mappings private; publish only redacted counts, dispositions and pass/fail results.

## Exclusions
No containment, rewriting, cloning, fetching, provider mutation or feature work. The mirror must be provisioned separately under authorization; R1 never invokes R9's clone mode or reuses its mirror. Ticket 12 owns provider-copy discovery; ticket 21 owns the after-inventory and independent reconciliation.

## Acceptance criteria
- [ ] The authorized mirror's configured origin exactly equals `APPROVED_URL`; it is bare, complete, non-shallow and non-partial. The protected before-manifest records every advertised ref (including PR refs) and exact snapshot OID, matches the actual mirror ref/OID map before and after the walk, and records complete reachable-object coverage and a classification for every distinct blob, while retaining per-ref coverage for refs that share objects. Verified clean unchanged blobs/trees may retain OIDs; sensitive/contaminated objects and metadata are explicitly marked for unreachability, and new content is added to the inventory for scanning.
- [ ] Protected mappings support later ref-by-ref reconciliation, and public evidence contains no raw matched values or sensitive mappings.
- [ ] **Failure case:** an unrecorded, extra or missing ref (including a PR ref), wrong origin, normal checkout, shallow/partial state, malformed snapshot, approved-or-actual-mirror ref/OID drift, missing object, pipeline error, unexplained count change, unclassified blob or unscanned new content blocks dependent work rather than being silently normalized.

## Validation
Extract the [shared repository validation procedure](../2026-12-21-public-repository-sanitization.md#shared-repository-validation-procedure) verbatim to a temporary file outside every repository; set `VALIDATION_PROCEDURE` to its absolute path. Provide these inputs:

- `APPROVED_URL`: the exact approved origin URL.
- `PREPROVISIONED_MIRROR`: the absolute path of the separately authorized complete bare mirror.
- `PROTECTED_AUDIT_DIR`: a new empty absolute protected directory, outside the mirror.

Run:

```bash
VALIDATION_MODE=r1 \
APPROVED_URL="$APPROVED_URL" \
PREPROVISIONED_MIRROR="$PREPROVISIONED_MIRROR" \
AUDIT_DIR="$PROTECTED_AUDIT_DIR" \
bash "$VALIDATION_PROCEDURE"
```

A nonzero status fails the audit. Repeated approved snapshots and actual `show-ref --head` maps must match exactly before and after the walk, including the configured origin and symbolic HEAD target. Raw snapshots are protected per-ref manifests; only validated literal OIDs feed the walk, never stale local ref names. Manually classify the nonempty object output, reconcile the protected manifest per ref, and record only redacted totals publicly.

## Safety boundary
Inventory is read-only: no clone, fetch, rewrite or push. Use the authorized pre-provisioned mirror and exact literal OIDs from protected advertised snapshots, preserve per-ref coverage, and fail on wrong origin, drift, extra/missing refs, missing objects or pipeline errors. Independent inventory work does not authorize production action.
