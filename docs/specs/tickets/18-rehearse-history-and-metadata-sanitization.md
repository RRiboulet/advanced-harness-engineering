---
id: "sanitize-18"
status: blocked
blocked-by: ["sanitize-15", "sanitize-16", "sanitize-17"]
---

# 18: Rehearse full history and metadata sanitization

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R2**, **R4**
**Blocked by:** sanitize-15, sanitize-16, sanitize-17
**Status:** blocked

## Scope
- In the approved protected isolation, rehearse the owner-chosen approach across every advertised ref and all reachable commits, trees and blobs, incorporating tickets 16 and 17. Use a local-only isolated bare candidate and exact literal OIDs from an independent protected approved candidate ref/OID manifest, never a snapshot generated from the candidate itself or stale local ref names.
- Sanitize messages, author/committer metadata, tags, notes and other ref metadata. Repeat ticket 11's exact-OID object walk against that independent manifest and prove every sensitive object or contaminated history/metadata is unreachable from every rehearsed advertised ref and provider copy; verified clean unchanged content-addressed blobs/trees may retain their OIDs. Inventory and scan new content too, and rehearse safe restoration without re-exposure.

## Exclusions
No tip-only cleaning, live-remote rehearsal or other live contact, production rewrite/push, unrelated attribution change, or public release of protected log output. Do not generate the approved manifest from the candidate or prescribe destructive history/remote commands.

## Acceptance criteria
- [ ] Every rehearsed advertised ref and all reachable history and ref metadata are clean; every sensitive object or contaminated history/metadata is unreachable from every rehearsed advertised ref and provider copy, while verified clean unchanged blobs/trees may retain their OIDs and new content is scanned.
- [ ] The local-only candidate is bare, complete, non-shallow and non-partial. Its complete actual ref/OID map exactly matches the independent protected approved candidate manifest before and after the repeated exact-OID inventory walk and nonempty protected history review; extra or missing refs fail even when they share OIDs. Only redacted mismatch counts are released.
- [ ] **Failure case:** any residual trace, sensitive metadata, reachable sensitive/contaminated object, extra/missing candidate ref (including `refs/stash` or `refs/remotes/*`, even at an approved OID), approved-manifest/actual-map drift, empty history/object output, malformed manifest, missing object, pipeline error, unscanned new content, unexplained mismatch, live contact or restoration that re-exposes protected refs blocks progress.

## Validation
Before the no-contact rehearsal, the approver independently supplies `APPROVED_CANDIDATE_MANIFEST` as protected raw `git ls-remote --symref` output for the approved candidate. Manifest creation is a separate approval step; the file is not generated from the isolated candidate being tested. Extract the [shared repository validation procedure](../2026-12-21-public-repository-sanitization.md#shared-repository-validation-procedure) verbatim to a temporary file outside every repository; set `VALIDATION_PROCEDURE` to its absolute path. Provide:

- `CANDIDATE_REPO`: the absolute path of the local-only isolated bare candidate.
- `APPROVED_CANDIDATE_MANIFEST`: the absolute protected independent manifest, outside the candidate and audit directory.
- `PROTECTED_AUDIT_DIR`: a new empty absolute protected directory, outside the candidate.

Run:

```bash
VALIDATION_MODE=r4 \
CANDIDATE_REPO="$CANDIDATE_REPO" \
APPROVED_CANDIDATE_MANIFEST="$APPROVED_CANDIDATE_MANIFEST" \
AUDIT_DIR="$PROTECTED_AUDIT_DIR" \
bash "$VALIDATION_PROCEDURE"
```

This mode performs no `ls-remote`, clone or fetch and requires no origin. A nonzero status fails rehearsal. The complete actual map, including stash/remotes and symbolic HEAD target, must equal the approved manifest before and after the walk; sharing an OID does not make an extra ref acceptable. Inspect the nonempty protected `candidate.history` and `candidate.objects`, which use only validated literal approved OIDs. Manually review history/metadata, reconcile protected before/after manifests per ref, and observe the isolated restore/rollback record; publish redacted counts only.

## Safety boundary
This is a local-only isolated rehearsal, not production authorization. Use the independent approved manifest and exact literal candidate OIDs, preserve per-ref coverage, assert nonempty history/object evidence, and fail on drift, extra/missing refs, missing objects or pipeline errors. Independent rehearsal work does not authorize production action or republication of protected material.
