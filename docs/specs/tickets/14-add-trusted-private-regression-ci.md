---
id: "sanitize-14"
status: ready
blocked-by: []
---

# 14: Add trusted private regression CI

**Parent:** [Public repository sanitization](../2026-12-21-public-repository-sanitization.md)
**Covers:** **R8**, trusted private company regressions
**Blocked by:** None (can start immediately; independent synthetic tests)
**Status:** ready

## Observed progress (2026-12-21)
- Read-only checks found the private runner local/untracked with local README/test edits; synthetic local tests are not hosted trusted-CI activation. No hosted trusted private regression scanner activation is verified.
- Hand off local test/pin evidence through ticket 33 to ticket 34, which owns independent trusted bootstrap and hosted activation. This ticket remains ready for independent local preparation; the note is not a `blocked-by` edge and creates no cycle.

## Scope
- Run pinned Gitleaks and access-controlled protected company regressions only in trusted private CI; pin the scanner version/digest and protected configuration.
- Add independent synthetic tests proving protected positives alert, negatives pass, and scanner, configuration and artifact errors fail closed. Generate synthetic positive fixtures only in temporary test directories (and keep all synthetic fixtures there), explicitly scan each path with no path exemptions, and remove the directory on success and every error with an EXIT/signal-safe trap. Do not log or upload fixture contents or raw hits; keep protected data and raw results out of public jobs, tickets and logs.

## Exclusions
No real sensitive samples in fixtures, no protected data in untrusted PR CI, no path exemptions, no fixture/raw-hit logging or upload, and no treatment of generic public scanning as sufficient clearance. Do not weaken failures to make CI green; trusted private isolation from untrusted CI must remain intact.

## Acceptance criteria
- [ ] Trusted private CI applies the pinned protected regressions with access-controlled configuration, artifacts and redacted logs.
- [ ] Independently owned synthetic positive/negative tests produce the expected alert/pass results for the protected regressions; synthetic positives are generated only in temporary test directories, every fixture is explicitly scanned with no path exemptions and removed on success/error, and no fixture contents or raw hits are logged or uploaded.
- [ ] **Failure case:** an unpinned scanner/config, leaked protected data or CI secret, missed synthetic positive, path exemption, incomplete cleanup, fixture/raw-hit logging or upload, or scanner/config/artifact error treated as success blocks completion.

## Validation
Manually run the trusted private workflow and its independent synthetic test suite. Generate synthetic positives only beneath a temporary test directory, using cleanup such as `fixture_dir="$(mktemp -d)"` followed by `trap 'rm -rf -- "$fixture_dir"' EXIT` (plus signal-safe cleanup); explicitly pass every fixture path to the scanner with no path exemptions and verify removal after success and forced error. Force scanner, configuration and artifact failures. Inspect trusted-versus-untrusted permissions and redacted outcomes, and record expected alert/pass/fail-closed results without logging or uploading fixtures or raw hits.

## Safety boundary
Protected regressions remain private in trusted CI, synthetic tests contain no real exposure and use temporary cleaned-up directories, and untrusted CI receives neither protected data nor secrets. Independent CI work does not authorize production action.
