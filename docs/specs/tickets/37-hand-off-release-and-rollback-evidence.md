---
id: "sanitize-37"
status: blocked
blocked-by: ["sanitize-36"]
---

# 37: Hand off release and rollback evidence

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R15**, release evidence handoff; closure remains downstream
**Blocked by:** sanitize-36
**Status:** blocked

## Scope
- Under a separate named-owner release approval, inventory and reconcile divergent `main`/`dev` and every new/changed ref since the last approved inventory, including feature, PR, tag, and other refs. Map each to a sanitized successor or approved retirement, scan all new content, preserve unrelated work, and obtain separate approval for any cleanup. Complete protected isolation and rollback rehearsal before release.
- Follow repository policy for a non-squash `dev` → `main` merge PR; retain `dev`, tag the `main` merge commit, and sync `dev`/tags/version/installed checkout only as separately approved. Prove isolated rollback without disclosure.
- Record whether the approval concerns an ordinary release or a history cutover. An ordinary release never authorizes history rewriting/cutover; a cutover never waives release policy or any existing gate. Ticket 20 owns cutover observation, and ticket 32's scope decision never silently waives R1–R14 or final R9/R10.
- **This ticket is the release evidence handoff, not R15 closure.** After handoff, ticket 21 must perform mandatory post-release R9 and ticket 22 must complete R10; those downstream checks are deliberately not prerequisites of this handoff.

## Exclusions
No self-approval, squash release, lost `dev`, unauthorized cleanup/release/tag/sync/rollback, destructive command recipe, permission grant, or republication of protected material. Do not treat an ordinary release as history cutover or use either to bypass existing sanitization, protection, same-head, post-release rescan, or clearance gates.

## Acceptance criteria
- [ ] A separate named owner approves the exact release scope and ordinary-release-versus-cutover distinction. Before release, protected inventories reconcile all divergence and every new/changed ref and blob, all new content is scanned, unrelated work is preserved, cleanup is separately approved, and isolated rollback is proven without disclosure.
- [ ] The release follows repository policy with a non-squash `dev` → `main` merge PR, retained `dev`, a tag targeting the `main` merge commit, and verified `dev`/tag/version/installed-checkout synchronization. Protected evidence binds exact dev/main/PR/merge/tag OIDs, merge parentage, divergence disposition, and redacted results.
- [ ] The handoff manifest explicitly leaves **R15 open** pending ticket 21's fresh post-release R9 all-blob report and then ticket 22's R10 16-requirement decision. Completing this handoff does not close R15; those downstream checks are not added to this ticket's blockers.
- [ ] **Negative tests/failure cases:** unreconciled divergence or new refs/changes, missing isolation/rollback evidence, unauthorized cleanup/release or self-approval, squash release, lost `dev`, wrong/missing tag or sync, disclosure during rollback, or waived gates blocks handoff; missing/failed downstream R9/R10 blocks R15 closure, not the completed handoff.

## Validation
Manually inspect the separate approval, protected before/after inventories, isolation and rollback records, release manifest, exact OIDs, merge parentage, divergence disposition, retained-`dev`, and release-sync evidence. Read-only commands to correlate approved local/remote state include:

```bash
git rev-parse "$APPROVED_DEV_HEAD" "$APPROVED_MAIN_HEAD" "$APPROVED_PR_HEAD" "$APPROVED_MERGE_HEAD" "$APPROVED_TAG_OID"
git show --no-patch --format='%H %P' "$APPROVED_MERGE_HEAD"
git diff --name-status "$APPROVED_DEV_HEAD" "$APPROVED_MERGE_HEAD"
git diff --full-index "$APPROVED_DEV_HEAD" "$APPROVED_MERGE_HEAD"
git ls-remote --symref "$APPROVED_URL"
```

Keep raw ref mappings and rollback evidence protected; manually verify the tag target and merge parents rather than inferring them from names. Reconcile every advertised/new ref and all count changes, then hand the redacted manifest to ticket 21. Ticket 21 must rerun the entire fresh-mirror R9 audit on post-release state and hand its report to ticket 22; only after that R10 review may the owner close R15. No merge, tag, sync, push, or rollback command is prescribed.

## Safety boundary
Every release, cleanup, tag, sync, cutover, and rollback action requires separate named-owner authorization. This handoff supplies no permission and no publication authorization; unresolved exposure remains **not cleared**.
