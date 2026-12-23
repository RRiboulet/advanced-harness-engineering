---
id: "pr8-09"
status: blocked
blocked-by: ["pr8-07"]
---

# pr8-09: Scope takeover idempotency keys to each durable plan operation

**Parent:** [Remediate PR #8 review blockers](../2026-12-23-pr8-review-remediation.md)
**Requirements:** R8
**Phase:** 2
**Blocked by:** pr8-07 (Phase 1 checkpoint)
**Status:** blocked

## What to build
Include the durable plan identity in takeover operation identity and idempotency keys for plan steps, alongside the stable step identity and failure equivalence class. Preserve the key across retries/restarts of one operation without colliding across independent plans.

## Scope / Owned files
- `.pi/extensions/subagent/recovery.ts` takeover/idempotency key construction
- `.pi/extensions/subagent/index.ts` plan-step request construction if plan identity is not already passed
- Focused tests: `uce-08-bounded-worker-recovery.test.ts`, `lifecycle-plan-reload.test.ts`

## Exclusions
No change to restart-safe grants, replay scope, approval UI, or unrelated recovery classification. Do not use a volatile run ID as the only stable identity.

## Acceptance criteria
- [ ] Two independent plans with the same local `step-1` and same failure classification produce different takeover idempotency keys.
- [ ] Two retries or a reload of one plan step produce the same key and at most one execution.
- [ ] Existing takeover-deny/allow and once-grant replay behavior remains unchanged.

## Validation
Run from the repository root after pr8-07:

```sh
node --test \
  .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts \
  .pi/extensions/subagent/test/lifecycle-plan-reload.test.ts
git diff --check
```

Shared-file note: `subagent/index.ts` is also changed by pr8-12; coordinate hunks.
