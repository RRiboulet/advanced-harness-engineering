---
id: "sanitize-36"
status: blocked
blocked-by: ["sanitize-35"]
---

# 36: Merge one authorized feature PR with same-head verification

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R14**
**Blocked by:** sanitize-35
**Status:** blocked

## Scope
- Obtain a named owner's authorization for exactly one feature PR from the approved `dev`-based scanner branch. Independent review and every required check must pass on that exact PR head SHA before an authorized squash into `dev`.
- After the squash, verify the resulting `dev` head, approved diff, tests, and scans. Correlate protected approval, PR head, check-run IDs/SHAs/events, trusted workflow identities, squash OID, and postmerge `dev` OID; publish only redacted outcomes.

## Exclusions
The feature PR cannot authorize its own bootstrap, protection, review, merge, or release. No direct `dev`/`main` push, non-squash feature integration, unrelated feature work, stale/old/merge-commit-only check substitution, or protected data in PR/logs/artifacts is allowed.

## Acceptance criteria
- [ ] A named owner authorizes one PR with the approved `dev` base and feature head; independent review and all required trusted checks pass on that exact PR head SHA and event, with no foreign commits or unrelated diff.
- [ ] The authorized integration is a squash into `dev`. Postmerge readback verifies the resulting `dev` head, exact approved change, tests, and generic/protected scans, with redacted evidence linking premerge and postmerge OIDs.
- [ ] **Negative tests/failure cases:** wrong/stale base, foreign commits, missing approval/review, old or merge-commit-only or wrong-source green checks, non-squash integration, unrelated diff, head/identity mismatch, or postmerge test/scan failure blocks completion.

## Validation
Manually correlate the approval, PR metadata, same-head reviews, required check-run IDs/SHAs/events, and trusted source identities. Read-only inspection commands include:

```bash
gh api --method GET "repos/$APPROVED_REPOSITORY/pulls/$APPROVED_PR_NUMBER"
gh api --method GET "repos/$APPROVED_REPOSITORY/commits/$APPROVED_PR_HEAD_SHA/check-runs"
git rev-parse "$APPROVED_DEV_BASE" "$APPROVED_PR_HEAD" "$RESULTING_DEV_HEAD"
git diff --name-status "$APPROVED_DEV_BASE" "$APPROVED_PR_HEAD"
git diff --full-index "$APPROVED_DEV_BASE" "$APPROVED_PR_HEAD"
git show --no-patch --format='%H %P' "$RESULTING_DEV_HEAD"
```

Compare the approved change with the postmerge `dev` diff and manually observe postmerge CI/scan outcomes. Keep raw command output protected and publish only redacted correlations. Use protected records or an owner-approved disposable PR for negative cases involving stale heads, wrong base/source, foreign commits, and non-squash topology; each must stop integration. No merge command is prescribed here.

## Safety boundary
This is proposed separately authorized work only. Same-head green checks do not authorize release, waive sanitization gates, or permit self-approval.
