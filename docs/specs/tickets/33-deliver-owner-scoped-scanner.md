---
id: "sanitize-33"
status: blocked
blocked-by: ["sanitize-32"]
---

# 33: Deliver the owner-scoped scanner-only change

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R11**
**Blocked by:** sanitize-32
**Status:** blocked

## Scope
- After ticket 32's dated scope decision, obtain a named owner's separate approval for the exact scanner-only paths, `dev` base, feature branch, and proposed commit/push. Stage only those approved paths.
- **Local verification is a precondition to commit/push and has no hosted-CI dependency.** Two reviewers must protectively compare staged name-status/full diffs, committed blobs, exact before/after OIDs, and the eventually pushed tip with that approval; scan every new blob and retain redacted clean/negative evidence. Hosted bootstrap/activation is downstream ticket 34, not a prerequisite here.
- Confirm that the staged, committed, and pushed content contains only the approval: no protected rules, live digests, credentials, internal/PII data, inventories, raw hits, or other out-of-scope material.

## Exclusions
Never push `dev`/`main`, merge or release, bootstrap hosted trust, activate protection, or grant access under this ticket. Do not include protected inputs in code, PRs, logs, or artifacts; do not use hosted CI to waive local review/scanning or allow a PR to approve itself.

## Acceptance criteria
- [ ] The named owner's approval binds the exact scanner-only path set, `dev` base OID, feature branch, and proposed head; local tests, protected diff review, and scanning of every new blob pass before any commit/push. No hosted CI result is required or treated as a substitute.
- [ ] Two reviewers reconcile protected staged and committed name-status/full diffs and exact before/after OIDs with the approval. After the separately authorized push, readback proves the approved feature-branch tip exactly matches the reviewed commit; only redacted clean/negative evidence is retained.
- [ ] **Negative tests/failure cases:** an unapproved path/base/branch, out-of-scope or unscanned blob, protected datum, raw evidence, local verification failure, missing independent review, or pushed-head mismatch stops delivery. A green hosted check, same-named check, or self-approval cannot cure any of these failures.

## Validation
Before commit/push, run the relevant existing tests and local pinned synthetic positive/negative/fail-closed scanner checks in the approved isolated checkout; tickets 13 and 14 remain independent local preparation and ticket 34 owns hosted evidence. Manually inspect the staged diff with:

```bash
git diff --cached --name-status
git diff --cached --full-index
```

After commit, compare the exact approved endpoints using read-only commands:

```bash
git rev-parse "$APPROVED_DEV_BASE" "$APPROVED_FEATURE_HEAD"
git diff --name-status "$APPROVED_DEV_BASE" "$APPROVED_FEATURE_HEAD"
git diff --full-index "$APPROVED_DEV_BASE" "$APPROVED_FEATURE_HEAD"
```

Scan every new/changed blob by its validated literal OID and exercise local negative review cases for an extra path, unscanned blob, protected datum, and head mismatch. Keep raw diff/command output in the protected review setting and record only redacted comparisons. After separate push authorization, use read-only `git ls-remote --symref "$APPROVED_URL" "$APPROVED_FEATURE_REF"` for branch-tip readback; keep raw output protected and record only the redacted OID comparison.

## Safety boundary
This ticket describes proposed, separately owner-approved work only; it executes and authorizes no push or permission grant. Local verification does not establish hosted trust, historical clearance, merge approval, or release approval.
