---
id: "sanitize-21"
status: blocked
blocked-by: ["sanitize-13", "sanitize-14", "sanitize-20", "sanitize-37"]
---

# 21: Reconcile a fresh mirror and rescan independently

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R1**, **R9**
**Blocked by:** sanitize-13, sanitize-14, sanitize-20, sanitize-37
**Status:** blocked

## Scope
- After observed provider changes, have a second reviewer/tool use `r9-before` to create a fresh independent `git clone --mirror --no-local` in a new empty audit directory. This R9 clone is distinct from R1's authorized pre-provisioned mirror. Capture a fresh protected `git ls-remote --symref` snapshot and enumerate every advertised ref and reachable distinct blob using its exact literal OIDs, not merely tips, a stale local clone or stale local ref names.
- Perform the independent scans, then use `r9-after` on the same protected audit root to compare the fresh mirror and advertised ref/OID sets with the before-state and re-walk the same literal OIDs, without another clone or fetch, failing on drift, missing objects or pipeline errors. Repeat the before/after inventory reconciliation, mapping each old ref to a sanitized successor or approved retirement and preserving per-ref coverage. Distinguish sensitive/contaminated objects and history/metadata from verified clean unchanged content-addressed blobs/trees; rerun both generic and protected company scans using tickets 13 and 14 over all retained and new content, explain count changes, and issue a redacted report.
- Ticket 37 is only the release evidence handoff. For R15 closure, repeat this entire audit after that handoff against post-release state; earlier provider-change or pre-release scans do not satisfy mandatory post-release R9. Hand the resulting report to ticket 22, and do not close R15 in this ticket.

## Exclusions
No raw hits, sensitive mappings or leaked-content evidence links. Do not treat a clean rescan as proof of erasure from caches, forks or uncontrolled copies, or as a guarantee that no secret exists.

## Acceptance criteria
- [ ] The fresh mirror and independent reviewer/tool cover every advertised ref and every reachable distinct blob with generic and protected company scans, using exact snapshot OIDs, independent advertised-versus-mirror comparisons before and after scanning, and an after-scan exact-OID object walk that matches the before-state.
- [ ] Before/after manifests reconcile every old ref and all object/count changes per ref; sensitive/contaminated objects and history/metadata are unreachable, verified clean unchanged blobs/trees may retain OIDs, all new content is scanned, and the redacted report explains mismatches and residual provider risk.
- [ ] For R15 closure, the audit starts from ticket 37's post-release handoff and covers the exact post-release dev/main/PR/merge/tag state and every new/changed ref. Its fresh R9 report is handed to ticket 22; R15 remains open until ticket 22 completes R10. These downstream checks are not prerequisites of ticket 37's handoff.
- [ ] **Failure case:** a stale/local-only or tip-only scan, reuse of R1's mirror instead of R9's independent fresh clone, unscanned ref/blob/new content, advertised-set mismatch or drift, missing object, pipeline error, unexplained count mismatch, raw hit or leaked-content evidence link blocks clearance. A missing ticket 37 handoff or use of pre-release evidence as post-release R9 blocks R15 closure.

## Validation
For post-release R15 closure, first inspect ticket 37's handoff and exact release manifest. Extract the [shared repository validation procedure](../2026-12-21-public-repository-sanitization.md#shared-repository-validation-procedure) verbatim to a temporary file outside every repository; set `VALIDATION_PROCEDURE` to its absolute path. Provide the exact `APPROVED_URL` and a new empty absolute protected `AUDIT_ROOT`. In the approved independent second-reviewer setting, run the before-phase:

```bash
VALIDATION_MODE=r9-before \
APPROVED_URL="$APPROVED_URL" \
AUDIT_ROOT="$AUDIT_ROOT" \
bash "$VALIDATION_PROCEDURE"
```

This phase alone creates `$AUDIT_ROOT/mirror` with `clone --mirror --no-local`; it does not reuse R1's pre-provisioned mirror. Confirm a zero status, then perform and manually observe the independent all-blob generic and protected company scans over every retained and new blob. Keep raw hits and mappings protected. After those scans, run:

```bash
VALIDATION_MODE=r9-after \
APPROVED_URL="$APPROVED_URL" \
AUDIT_ROOT="$AUDIT_ROOT" \
bash "$VALIDATION_PROCEDURE"
```

The after-phase does not clone or fetch; it repeats the ref/OID comparisons and exact-OID object walk and requires the object output to match the before-state. Any nonzero status or difference during this audit is drift: stop and rerun the entire fresh-mirror audit rather than reusing stale OIDs. Expected sanitization before/after states are separate protected snapshots reconciled through R1. Raw snapshots preserve per-ref coverage; never substitute stale local ref names. Reconcile the independent scans and redacted report with the protected before/after manifests and explain all count changes. For R15, reconcile every post-release/new ref and hand the fresh report to ticket 22; this ticket does not close R15.

## Safety boundary
Use a new isolated audit directory and protect raw results. R9 alone creates an independent fresh `--no-local` mirror clone; R1 never clones or fetches. Use exact advertised OIDs, preserve per-ref coverage, independently compare mirror/advertised sets before and after scanning, and fail on drift, missing objects or pipeline errors. Independent rescanning does not authorize production action or prove uncontrolled-copy erasure.
