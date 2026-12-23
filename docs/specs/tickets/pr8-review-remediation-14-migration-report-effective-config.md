---
id: "pr8-14"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-14: Unify migration report, warnings, and conversion configuration

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R20
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Make the migration report resolve legacy parent configuration through the same effective accessor used by warnings and conversion, including injected host configuration. Report entries, warnings, and converted rules must agree on which `PI_ALLOW_CAPABILITIES` values are present and inert; wildcard `*` is reported but never auto-converted.

## Scope / Owned files
- `.pi/extensions/orchestrator/policy.ts` migration report and shared legacy accessor use
- Focused tests: `uce-17-migrate-ambient-authority.test.ts`, `uce-18-pre-cleanup-integrated-validation.test.ts`

## Exclusions
Do not auto-convert wildcard or worker legacy grants, do not change warning/conversion policy, do not remove legacy compatibility paths (UCE-19), and do not add a new migration store.

## Acceptance criteria
- [ ] With an injected accessor returning `git:push`, the public policy session warns and the migration report lists `git:push` as present rather than `PI_ALLOW_CAPABILITIES: absent`.
- [ ] Warnings, report, and conversion agree on effective legacy entries; wildcard `*` remains report-only and is refused for auto-conversion.
- [ ] No migration output leaks secrets; existing migration/conversion tests remain green.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts \
  .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts
git diff --check
```

Shared-file note: `policy.ts` is shared with pr8-08 and pr8-11 in Phase 2; coordinate hunks.
