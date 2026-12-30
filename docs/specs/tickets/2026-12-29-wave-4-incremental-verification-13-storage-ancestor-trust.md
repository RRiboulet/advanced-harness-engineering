---
id: "wave4-13"
status: done
blocked-by: []
---

# wave4-13: Reject replaceable ancestors before trusting storage

**Parent:** [Wave 4 review findings](../2026-12-29-wave-4-incremental-verification.md#review-findings--regression-requirements-for-w4-r3-and-w4-r5)
**Requirements:** W4-F3, W4-R5
**Blocked by:** None
**Status:** done
**Conflict group:** `tools/shadow-integrity.mjs`, `tools/shadow-integrity.test.mjs`

## Scope
Extend wave4-04’s `inspectTrustedStorage` boundary. Model effective control over each path component, not just the private leaf. Acceptance beneath sticky `/tmp` alone did not demonstrate replacement.

## Exclusions
No sudo, shared host directory changes, live keys, cache activation or claims of race safety from a permission snapshot. No skips, reuse, shadow writes, default changes or compatibility-wrapper test logic.

## Acceptance criteria
- [x] Deterministic filesystem and identity fixtures reject foreign-owned non-sticky `0777` parents, writable group-member paths, candidate-controlled intermediates and unsafe ancestors above the parent. Symlink substitution and unreadable metadata fail closed.
- [x] Compare candidate-owned and protected children under a sticky parent. Reject replaceable or unproven paths with `trusted: false` and a sanitized reason before trusting keys or receipts. A proven independently protected chain remains eligible for validation only.
- [x] Separate modeled from observed permissions, document platform limits and require revalidation at use before any future reuse. Preserve independent security review and separate reuse approval.

## Failure conditions
An unsafe or unverifiable chain is trusted, or storage validation authorizes reuse.

## Validation
```sh
node --test tools/shadow-integrity.test.mjs
```
Record failing and corrected fixture outcomes with candidate identity for wave4-10. Keep verification offline.

## Evidence

- **Pinned candidate:** HEAD `290a3a064dd15576d5c60ecf2a2d5897dce30dd8`, dirty tree hash `3fd18931b556d8309149b54266aa908def598d536486865052c58edd99af1e5d` (`3fd18931b556`), captured before ticket metadata reconciliation; identity before/after match. Evidence is under `/tmp/wave4-verify-20261230T093916Z`.
- **Tests/probes:** Shadow suites passed 100/100 including `W4-F3` modeled protected/sticky chains trusted for validation only, replaceable/candidate-controlled/unsafe ancestors rejected, symlinks/unreadable metadata/missing entries/invalid identity fail closed, observed symlink ancestors rejected, and caller-supplied modeled metadata unable to override observed storage trust. Targeted probes exited 0 with `failures: []`: live same-uid storage rejected `trusted-dir-same-uid`; live sticky `/tmp` → `/tmp/snap-private-tmp` observation was `trusted: true` for validation eligibility only; live candidate-owned `0777` ancestor was rejected `trusted-dir-same-uid`; modeled foreign non-sticky `0777` parent and a mocked-filesystem call through the real `inspectTrustedStorage` path rejected `trusted-dir-ancestor-writable`; modeled sticky-protected chain accepted and sticky candidate-owned child rejected `trusted-dir-ancestor-candidate-owned`.
- **Review/limitations:** Security disposition `c9d2fd2c-e727-4640-829a-411c36f3cb09` approved candidate `3fd18931b556` for the shadow boundary only, explicitly not reuse/cache-write approval; reviewer `25368b4d-833a-473d-8b52-c336a7b0a33a` recorded zero open spec/correctness/standards issues for shadow. A live foreign-owned non-sticky ancestor cannot be created without sudo and was not created; rejected via deterministic modeled fixtures and mocked-fs production-path call. Modeled and observed permissions remain separate; revalidation at use is required before any future reuse, which is not granted here.
