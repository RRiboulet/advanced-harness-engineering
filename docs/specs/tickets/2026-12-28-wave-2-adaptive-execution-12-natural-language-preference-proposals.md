---
id: "wave2-12"
status: ready
blocked-by: ["wave2-11"]
---

# wave2-12: Turn natural-language requests into confirmed preference proposals

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** wave2-11
**Status:** ready
**Conflict group:** shared onboarding flow/ui/adapters/tests (serialize with wave2-11/13)

## Scope
Add natural-language preference handling that produces a validated preference plan through wave2-11's same preview/confirm/backup/apply/reversal path. Map supported keys to real owning consumers; refuse or ask for unsupported/ambiguous requests by naming the native control. Natural-language handling never writes directly and never silently personalizes behavior from usage.

## Exclusions
No direct writes from natural language; no new preference schema/store or divergent validation; no bypass of wave2-11's preview/confirm/backup/reversal; no silent personalization or weakened trust/permissions/safety; no unsupported/ambiguous silent mapping; no capability or privilege grants.

## Acceptance criteria
- [ ] Natural-language requests yield a validated plan/preview using wave2-11's shared path; confirm applies with backup/atomic write/reversal, while cancel/skip/unsupported/ambiguous requests write nothing and name the control or ask.
- [ ] No behavior changes without confirmation and no request bypasses the shared validation/backup/reversal seam.

## Failure conditions
- Direct write, divergent validation/store, silent behavior change, missing backup/reversal, bypassing confirmation, weakening safeguards, or silent unsupported/ambiguous mapping.

## Validation
```sh
node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
```
Manual: observe natural-language preview/confirm/refusal for supported, ambiguous, and unsupported requests; snapshot bytes before/after and verify the plan maps to the real owning consumer.

## Evidence
_Pending — record revision, commands, observations, byte snapshots, and limitations._
