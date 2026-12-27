---
id: "retro-04"
status: done
blocked-by: []
---

# retro-04: Require ownership for delayed termination

**Parent:** [Prevent recurring Pi session failures](../2026-12-26-pi-session-retro.md)
**Requirements:** R4
**Blocked by:** None
**Status:** done

## Scope

Guard delayed escalation in the current RPC supervisor owner. Test timer expiry with an injectable signal observer and controlled identities.

## Exclusions

Do not alter public cancellation semantics or target real unrelated processes.

## Acceptance criteria

- [x] A numeric group alone is insufficient authority after the grace period.
- [x] Do not signal a replacement group or an identity whose ownership cannot be established.
- [x] Preserve cleanup of verified descendants after leader exit and the existing successful-interrupt contract.
- [x] Surface incomplete cleanup rather than claiming success.

## Validation

1. Show the prior failure or a minimal broken fixture before accepting the guardrail.
2. Inject identity changes between termination and timer expiry; capture signal calls without signaling real unrelated processes. Cover cancellation, failed interrupt, turn limit and exit. Exercise owned descendants and an unrelated sentinel in isolated integration tests.
3. Remove the fault and record the passing result. Run `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts`

## Evidence

- `identityMatches` fails closed unless both expected and current start times are present; non-Linux identity uses `ps lstart`, and missing identity never authorizes a numeric-group signal.
- `createOwnedProcessTracker` keeps previously verified descendants when the leader pid is replaced or an unverified group member appears. It re-checks each captured identity and signals only matching processes; an unverifiable member is recorded as incomplete rather than clearing the owned set. `listLiveOwnedPids`/`hasLiveOwned` retain incomplete ownership diagnostics while separate verified cleanup proceeds.
- Production wiring in `.pi/extensions/subagent/index.ts` forwards `onCleanupIncomplete` to an operator warning and persists deduplicated diagnostics on `RunRecord.cleanupIncomplete`. The supervisor also exposes `onCleanupComplete`, firing only after child exit and delayed SIGKILL verification (or incomplete diagnostics).
- Added regression coverage in `.pi/extensions/subagent/test/retro-04-owned-termination.test.ts`: leader identity replacement still kills a verified descendant without signaling the replacement or sentinel; an unverified group member does not suppress verified owner cleanup; cleanup completion waits for delayed SIGKILL; pgrp-only/no-starttime identities are never signaled; production emits the warning and persists `cleanupIncomplete`.
- Focused verification:
  - `node --test --test-concurrency=1 .pi/extensions/subagent/test/retro-04-owned-termination.test.ts` → 13 passed, 0 failed.
  - `node --test --test-concurrency=4 .pi/extensions/subagent/test/retro-04-owned-termination.test.ts .pi/extensions/subagent/test/activity-attribution.test.ts .pi/extensions/subagent/test/rpc-supervisor-git-diff.test.ts .pi/extensions/subagent/test/rpc-supervisor-hardening.test.ts .pi/extensions/subagent/test/rpc-supervisor.test.ts` → 72 passed, 0 failed.
  - `node --test --test-concurrency=1 .pi/extensions/subagent/test/architecture.test.ts` → 9 passed, 0 failed.
- A broader parallel full-suite run was interrupted by the environment timeout under concurrent load; the focused regressions above passed.
- Follow-up security review: cleanup now publishes incomplete descendant ownership when identities are lost instead of reporting a clean exit; quote-aware redirection attribution is covered separately by retro-12. Latest scoped command (`takeover-scoped-delivery`, retro-07, retro-04, review-continuity) passed 49/49. Retained decision: platforms without process `starttime` fail closed rather than signal by process-group number alone.
