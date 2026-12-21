---
id: "sanitize-13"
status: ready
blocked-by: []
---

# 13: Pin a generic scanner for untrusted CI

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R8**, untrusted-PR generic scanning
**Blocked by:** None (can start immediately)
**Status:** ready

## Observed progress (2026-12-21)
- Read-only checks found generic scanner assets on the current feature branch, but not on advertised `dev`/`main`; hosted workflows listed only `checks`. No hosted generic public PR scanner activation is verified.
- Local assets/tests are preparation only. Hand off exact scanner-only candidates and redacted local outcomes through ticket 33 to ticket 34 for independent hosted activation. This evidence note adds no blocker and does not make ticket 34 a prerequisite, preserving independent local work and an acyclic handoff.

## Scope
- Pin Gitleaks by version/digest and pin its generic configuration for untrusted PR CI.
- Generate synthetic-only positive and negative fixtures exclusively in temporary test directories, with synthetic positive fixtures never written elsewhere. Use an EXIT/signal-safe trap to remove the directory on success and every error; scan each fixture by explicit path with no path exemptions or excludes. Do not log or upload fixture contents or raw hits.
- Give untrusted jobs no secrets or protected company-match data access, and make scanner, configuration and artifact errors fail closed. Keep permissions and outcomes redacted; ticket 14 independently owns trusted private regression CI, and the isolation must remain intact.

## Exclusions
No real sensitive samples, reversible protected match lists, public/logged protected data, live secret exposure, fixture/raw-hit logging or upload, path exemptions, or reliance on generic public scanning as sole clearance. This ticket does not authorize production action.

## Acceptance criteria
- [ ] The scanner version/digest and configuration are pinned, and untrusted-PR permissions expose no secrets or protected company-match data.
- [ ] Synthetic positives alert and synthetic negatives pass in the pinned untrusted-PR job; every fixture is generated only in a temporary test directory, explicitly scanned with no path exemptions, and removed on both success and error. No fixture contents or raw hits are logged or uploaded.
- [ ] **Failure case:** an unpinned scanner/config, exposed CI secret or protected data, missed synthetic positive, path exemption, incomplete cleanup, fixture/raw-hit logging or upload, or scanner/config/artifact error treated as success blocks completion.

## Validation
Manually invoke the pinned untrusted-PR CI workflow with synthetic positive and negative fixtures generated only beneath a temporary test directory. Use cleanup such as `fixture_dir="$(mktemp -d)"` followed by `trap 'rm -rf -- "$fixture_dir"' EXIT` (plus signal-safe cleanup), pass every fixture path explicitly to the scanner with no path exemptions, and verify the directory is absent after both success and forced error. Separately force scanner, configuration and artifact failures. Inspect job permissions and redacted outcomes, and record each expected alert/pass/fail-closed result without logging or uploading fixtures or raw hits.

## Safety boundary
Use temporary synthetic fixtures and least-privilege untrusted CI only; never expose protected company-match data or secrets to that job. Independent scanner work does not authorize production action or establish historical clearance.
