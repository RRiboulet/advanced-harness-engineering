---
id: "wave2-11"
status: ready
blocked-by: []
---

# wave2-11: Unify confirmed preference validation, backup, and restore

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** None
**Status:** ready
**Conflict group:** shared onboarding config/flow/ui/health/adapters/tests (serialize with wave2-12/13/15)

## Scope
Define one inspectable preference source of truth mapping supported keys to real owning consumers (Pi `settings.json` and/or delegation config). Make natural-language requests, `/onboarding preferences` interactive edits, and config files converge on the same validation, preview, confirmation, backup/atomic write, and reversal path. Skip/cancel/no-op writes nothing; preserve unrelated keys and file permissions; unsupported/ambiguous requests name the native control or ask rather than silently writing; informational entries stay clearly labeled; no silent personalization from usage; no preference weakens trust/permissions/safety; natural-language handling never writes directly.

## Exclusions
No competing preference stores, silent writes, missing confirmation/backup/reversal, unsupported keys, or weakened safeguards; no new preference schema without a real validated owner; no silent behavior changes; no capability or privilege grants.

## Acceptance criteria
- [ ] One source maps each supported key to its real owner; interactive, config-file, and natural-language paths share validation/preview/confirm/backup/atomic/reversal.
- [ ] Skip/cancel/no-op leaves bytes unchanged; unrelated keys/permissions are preserved; unsupported/ambiguous requests refuse or ask naming the native control; no silent personalization.

## Failure conditions
- Split/competing stores, silent write, missing confirmation/backup/reversal, unsupported key or weakened safeguard, unconfirmed behavior change, or lost unrelated keys/permissions.

## Validation
```sh
node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
```
Manual: snapshot bytes before/after skip/cancel/confirm/reversal; verify each supported preference with its owning consumer; observe unsupported/ambiguous refusal.

## Evidence
_Pending — record revision, commands, byte snapshots, results, and limitations._
