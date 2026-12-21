---
id: "sanitize-20"
status: blocked
blocked-by: ["sanitize-19", "sanitize-12"]
---

# 20: Observe owner-gated cutover and reconcile providers

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R4**, **R5**
**Blocked by:** sanitize-19, sanitize-12
**Status:** blocked

## Scope
- After separate explicit named-owner authorization for cutover, observe externally visible changes and reconcile every advertised ref and reachable history/metadata surface with ticket 19's candidate or an approved retirement. Use an absolute `EXTERNAL_GIT_DIR` newly provisioned as a fresh, complete, non-shallow, non-partial bare mirror; validate its exact configured `APPROVED_URL` origin and actual ref/OID maps before and after the exact-OID walk without fetching into or reusing it.
- Reconcile ticket 12's PR refs, caches, logs/artifacts, forks and other provider copies. Require sensitive objects and contaminated history/metadata to be unreachable from every copy that can serve them; verified clean unchanged content-addressed blobs/trees may remain. Escalate uncontrolled retention with redacted evidence and a tracked owner action.

## Exclusions
This ticket supplies observation and reconciliation only; it contains no push, rewrite, deletion, purge or cache-clearing instructions. Do not infer success from local rehearsal, access others' forks without authorization, or assume provider deletion is immediate.

## Acceptance criteria
- [ ] Separate explicit owner authorization for cutover is recorded; neither this ticket nor earlier independent work authorizes production action.
- [ ] External readback uses an absolute, freshly provisioned complete bare `EXTERNAL_GIT_DIR`, not a normal checkout or stale/reused mirror. Its sole configured origin exactly equals `APPROVED_URL`, and complete approved/actual ref/OID maps (including PR refs and symbolic HEAD target) match before and after the walk. Exact literal OIDs from fresh protected `git ls-remote --symref` snapshots drive the object walk; no sensitive or contaminated object/history/metadata is reachable from an advertised ref, while verified clean unchanged blobs/trees may retain their OIDs and new content is scanned.
- [ ] Every provider copy has an observed disposition; unresolved retention is logged immediately with an owner action and blocks unconditional signoff without requiring a provider purge first.
- [ ] **Failure case:** missing separate authorization, assumed or unobserved changes, relative/non-bare/shallow/partial/stale/reused external mirror, wrong origin even with identical contents, malformed snapshots, extra/missing refs, approved-or-actual ref/OID drift, missing objects, pipeline errors, residual reachable sensitive/contaminated objects or metadata, unscanned new content, unexplained provider mismatches or untracked exposure stops dependent clearance.

## Validation
Manually inspect the separate authorization. Immediately before validation, provision `EXTERNAL_GIT_DIR` at a previously nonexistent absolute path as a fresh complete bare mirror in the approved isolated read-only setting; do not reuse a path or fetch into it. Extract the [shared repository validation procedure](../2026-12-21-public-repository-sanitization.md#shared-repository-validation-procedure) verbatim to a temporary file outside every repository; set `VALIDATION_PROCEDURE` to its absolute path. Provide:

- `APPROVED_URL`: the exact approved external origin URL.
- `EXTERNAL_GIT_DIR`: the absolute path of that fresh external bare mirror.
- `PROTECTED_AUDIT_DIR`: a new empty absolute protected directory, outside the mirror.

Run:

```bash
VALIDATION_MODE=r5 \
APPROVED_URL="$APPROVED_URL" \
EXTERNAL_GIT_DIR="$EXTERNAL_GIT_DIR" \
AUDIT_DIR="$PROTECTED_AUDIT_DIR" \
bash "$VALIDATION_PROCEDURE"
```

A nonzero status fails validation. The procedure rejects a normal checkout, wrong configured origin (even with identical contents), stale content, malformed rows, shallow/partial state, extra/missing actual refs and missing objects. Repeated approved snapshots and actual `show-ref --head` maps must match before and after the walk; raw snapshots preserve per-ref coverage and only validated literal OIDs feed the walk. Never substitute stale local ref names. Then reconcile redacted external and provider API/cache/artifact/fork evidence against tickets 11, 12 and 19; `git ls-remote` alone is insufficient.

## Safety boundary
Observe only externally authorized and externally observed changes. Validation is read-only and does not clone, fetch, push, rewrite or delete. Independent preparation does not authorize production action, and no destructive operation is prescribed here.
