---
id: "wave2-11"
status: done
blocked-by: []
---

# wave2-11: Unify confirmed preference validation, backup, and restore

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** None
**Status:** done
**Conflict group:** shared onboarding config/flow/ui/health/adapters/tests (serialize with wave2-12/13/15)

## Scope
Define one inspectable preference source of truth mapping supported keys to real owning consumers (Pi `settings.json` and/or delegation config). Make natural-language requests, `/onboarding preferences` interactive edits, and config files converge on the same validation, preview, confirmation, backup/atomic write, and reversal path. Skip/cancel/no-op writes nothing; preserve unrelated keys and file permissions; unsupported/ambiguous requests name the native control or ask rather than silently writing; informational entries stay clearly labeled; no silent personalization from usage; no preference weakens trust/permissions/safety; natural-language handling never writes directly.

## Exclusions
No competing preference stores, silent writes, missing confirmation/backup/reversal, unsupported keys, or weakened safeguards; no new preference schema without a real validated owner; no silent behavior changes; no capability or privilege grants.

## Acceptance criteria
- [x] One source maps each supported key to its real owner; interactive, config-file, and natural-language paths share validation/preview/confirm/backup/atomic/reversal.
- [x] Skip/cancel/no-op leaves bytes unchanged; unrelated keys/permissions are preserved; unsupported/ambiguous requests refuse or ask naming the native control; no silent personalization.

## Failure conditions
- Split/competing stores, silent write, missing confirmation/backup/reversal, unsupported key or weakened safeguard, unconfirmed behavior change, or lost unrelated keys/permissions.

## Validation
```sh
node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
```
Manual: snapshot bytes before/after skip/cancel/confirm/reversal; verify each supported preference with its owning consumer; observe unsupported/ambiguous refusal.

## Evidence

- Implementation revision: `efd1e573c66c4db96f1dec9436b9c7e4931214b7` (branch `w2-prefs`, based on `b50c9da`; `node tools/branch-base.mjs` -> `correct`, exit 0).
- Single preference source of truth: `PREFERENCE_DEFINITIONS` in `.pi/extensions/onboarding/constants.ts` now carries `owner` (`settings` or `delegation`), real `path`, allowed `values`, `scope`, `nativeControl` and natural-language `aliases`; added `delegation.mode` owned by the delegation config. `config.ts` routes settings-owned keys to `settings.json` and delegation-owned keys to the selected delegation config (`orchestrator-delegation.json` or trusted project `.pi/orchestrator.json#delegation`) through the existing `buildOnboardingPlan` / `applyOnboardingPlan` validation, preview, confirmation, backup and atomic-write path; conflicting delegation selections are refused. `flow.ts` reads current values from both owners; `health.ts` only treats settings-owned definitions as settings roots. `.pi/extensions/onboarding/preferences.ts` provides the shared proposal/validation helpers. Config files continue through the same `validateSettingsDocument` / `validateDelegationDocument` validators before any write.
- Commands/results (offline, focused, no full suite/profiling/live spend):
  - `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts` -> 103 tests, 103 pass, 0 fail, 0 cancelled, 0 skipped (~30.2s).
- Byte snapshots/observations (asserted in tests): same-value preference preview/apply is a no-op (`writes: []`, `written: []`, `backups: []`, exact original bytes); cancel leaves settings bytes and backup-directory entries unchanged; unrelated keys (`theme`, `keep`, nested `codemode`) are preserved; unrelated settings mode `0640` is preserved; delegation preference apply creates a `0600` backup and `restoreBackup` restores exact original delegation bytes and `readDelegationConfig` mode; unknown keys, unsupported values, global-only keys in project scope, conflicting delegation modes, and invalid config files are refused with zero writes.
- Limitations: interactive dashboard/prompts were driven through the existing fake TUI host, not a live Pi PTY; no live provider/model call or live reload was run. New natural-language proposals are gated behind `PI_HARNESS_ADAPTIVE=1`; no README/bootstrap changes were made.
