---
id: "pr8-01"
status: ready
blocked-by: []
---

# pr8-01: Close worker grant and role-ceiling bypasses

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R1, R2, R3, R4
**Phase:** 1
**Blocked by:** None
**Status:** ready

## What to build
Harden the existing central authorization path so worker file allows cannot substitute for a parent worker grant, compound invocations revalidate every staged grant, read-only shell arguments cannot write, and all role ceiling classes are enforced in both authorization and parent grant issuance.

## Scope / Owned files
- `.pi/extensions/orchestrator/policy.ts`
- `.pi/extensions/orchestrator/policy-files.ts`
- `.pi/extensions/subagent/index.ts` only for the role-to-ceiling mapping/issuance seam
- Focused tests: `uce-04-production-worker-authorization.test.ts`, `uce-06-shared-parent-worker-authorization.test.ts`, `uce-07-execution-mode-ceilings.test.ts`, `uce-security-review-pending-live-roles.test.ts`

## Exclusions
No new policy engine, role model, capability ID, or worker protocol. Do not change unrelated policy-file parsing, delegation behavior, or mode UX. Keep parent file allows working for parent calls; exclude them only from remote-worker authority unless backed by an exact worker grant.

## Acceptance criteria
- [ ] A session-scoped file allow never authorizes a remote worker call; missing/mismatched parent/worker/run/task/session identity denies with zero parent grant prompts, while a correctly bound explicit grant still allows.
- [ ] A compound invocation denies when any staged grant was revoked/reset/expired/narrowed while another capability was pending; zero commands execute and a later standalone call remains denied.
- [ ] Read-only reviewer roles still allow `git diff --stat` and deny `git diff --output=<fixture>` and equivalent write-capable forms before file creation; `touch` remains denied.
- [ ] Ordinary custom roles cannot receive or exercise sensitive capabilities such as `git:push` or `gh:write`; central authorization and parent grant issuance return structured role-ceiling denials. A sensitive-permitting role follows normal approval.
- [ ] The focused regressions fail at `2fa9b9c` for the reproduced reasons and pass after implementation without weakening existing policy tests.

## Validation
Run from the repository root:

```sh
node --test \
  .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts \
  .pi/extensions/subagent/test/uce-security-review-pending-live-roles.test.ts
git diff --check
```

Shared-file note: `policy.ts` is also touched by pr8-02, pr8-04, pr8-05, pr8-06, pr8-08, and pr8-14. Coordinate hunks or serialize those edits; report reruns rather than claiming unrelated suites.
