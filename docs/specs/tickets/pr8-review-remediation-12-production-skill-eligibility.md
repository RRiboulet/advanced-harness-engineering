---
id: "pr8-12"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-12: Populate production worker skill triggers and eligibility

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R17
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Replace production `triggers: []` / `eligibility: {}` descriptors with a reviewed static mapping keyed by exact canonical in-repo skill ID. Production worker selection must enforce execution mode, role, repo, and user-only restrictions without an injected test registry. Unmapped skills remain explicit/role-default only and are never automatically selected.

## Scope / Owned files
- `.pi/extensions/subagent/index.ts` default worker skill registry/descriptor construction
- `.pi/extensions/orchestrator/skill-registry.ts` only if descriptor normalization needs adjustment
- Focused tests: `uce-11-skill-selection.test.ts`, `uce-11-skill-mounting.test.ts`

## Exclusions
Do not add a repository/user metadata DSL, do not infer grants from descriptions, do not change tool authorization, and do not make user-only skills auto-loadable.

## Acceptance criteria
- [ ] Production registry descriptors carry real typed triggers/eligibility from the reviewed canonical mapping, and automatic selection works without injecting `extensionDeps.skillRegistry`.
- [ ] Eligible implementation/review/research triggers select only matching agent-loadable skills; mode, role, repo, or user-only ineligibility rejects or excludes them.
- [ ] Explicit agent references and role-default mounting preserve existing eligibility and user-only locking; no skill load changes an authorization decision.
- [ ] Unmapped skills receive no automatic trigger and remain explicit/role-default only.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/uce-11-skill-selection.test.ts \
  .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts
git diff --check
```

Shared-file note: `subagent/index.ts` is also touched by pr8-09; coordinate hunks.
