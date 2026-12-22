---
id: "sanitize-35"
status: blocked
blocked-by: ["sanitize-34"]
---

# 35: Protect branches and prove required-check identity

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R13**
**Blocked by:** sanitize-34
**Status:** blocked

## Scope
- Under separate owner/organization approval, protect both `dev` and `main` and require relevant CI plus the external trusted scanner checks activated by ticket 34.
- Every satisfying record must bind repository, base branch, exact head SHA, event, workflow path, and trusted source revision/digest, together with check-run ID/attempt metadata. Missing, wrong-source, stale, failed, optional, or bypassable checks cannot satisfy enforcement.
- Keep configuration and run evidence protected where sensitive; publish only redacted enforcement and identity outcomes.

## Exclusions
Protection is separately approved configuration, not a permission grant or sanitization. Local check success, a same-named check, or CODEOWNERS alone proves neither trusted source identity nor enforcement. No branch protection, bypass, merge, or release is authorized by this ticket or by a feature PR.

## Acceptance criteria
- [ ] Readback proves owner/organization protection covers both `dev` and `main` and requires relevant CI and each external trusted scanner check. Each satisfying check record matches the repository, base branch, exact head SHA, event, workflow path, and trusted source revision/digest.
- [ ] Owner-observed negative evidence at the exact head records denial for absent, failed, stale, and wrong-source/same-name checks, and demonstrates that optional or bypassable paths cannot satisfy the gate.
- [ ] **Negative tests/failure cases:** an unprotected branch, missing required check, optional/bypassable enforcement, same-name spoiler, untrusted/PR-controlled source, identity mismatch, or absent negative test blocks merges and release.

## Validation
Manually read back branch protection, repository/parent rulesets, required-check configuration, and run/attempt metadata. Read-only hosted queries can supplement that review:

```bash
gh api --method GET "repos/$APPROVED_REPOSITORY/branches/$BASE_BRANCH/protection"
gh api --method GET "repos/$APPROVED_REPOSITORY/rulesets"
gh api --method GET "repos/$APPROVED_REPOSITORY/commits/$EXACT_HEAD_SHA/check-runs"
```

Repeat for each approved base and exact head; investigate any parent ruleset or alternate enforcement path rather than assuming the repository query is complete. In an owner-approved disposable setting, attempt absent, failed, stale, wrong-source, and same-name check cases and record the denial event/run/attempt metadata. Do not attempt bypasses on production without separate authorization; never infer enforcement from a green check alone.

## Safety boundary
Only separately approved owner/organization configuration can establish protection. This ticket grants no permission or exception and does not authorize a feature merge or release.
