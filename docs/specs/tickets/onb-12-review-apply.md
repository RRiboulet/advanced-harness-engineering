---
id: "onb-12"
status: done
blocked-by: ["onb-03","onb-05"]
---

# onb-12: Preview, confirm and recover a configuration change

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §8, §11

## Scope
Connect the common review interaction to scoped storage. Use a representative multi-file draft without waiting for every editor.

## Exclusions
Undoing already approved installs or treating multiple renames as one transaction.

## Acceptance criteria
- [x] Show exact destinations, redacted additions/replacements, masked values and separate external actions. Cancellation leaves runtime settings untouched.
- [x] Require approval and recheck targets before saving. Re-read through owning consumers and explain reload requirements.
- [x] Failure on file two reports completed writes, backup recovery and retry instructions without marking completion. Repeating the same apply converges.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` against temporary profiles. Inject cancellation, stale input and a second-write failure; inspect backup permissions, restore, retry and confirm no duplicate changes or exposed secrets.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Implementation notes (2026-12-27 storage worker)
- Implemented storage/review mechanics in `config.ts`/`fs-safe.ts`/`draft.ts`: preview redaction and add/replace labels, write-time target/trust/stale revalidation, backup-failure partial reporting (`OnboardingApplyError` with completed writes, rollback outcomes, backup paths, retry guidance), safe `restoreBackup`, idempotent repeat apply (no rewrite/new backup), and draft secret-pattern redaction.
- Command: `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` -> 9/9 pass. Injected stale second file, revoked trust, second-write backup failure, backup restore, repeat apply, and redaction assertions.
- Flow follow-up completed: both dashboard apply and native confirm paths pass current `isTrusted(ctx)` and `env` into `applyOnboardingPlan`, revalidate selected main/role models against the latest registry after confirmation (including an empty registry), format `OnboardingApplyError.details` with completed writes/backups/rollback/retry guidance without marking completion, and doctor/status use `inspectHealth` with `target.delegationRoot` for explicit global paths.
- Regression: `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 11/11 pass, including injected second-file backup failure after settings write (rollback removes new settings, report includes completed/backups/rollback/retry, delegation bytes preserved), trust revoked between preview and confirm (no project write), explicit delegation path doctor, and stale registry emptied after confirm (no write). `onboarding-config.test.ts` 9/9 pass for storage mechanics.
- Limitation: real TUI approval/cancellation and installed-profile verification were not run; flow uses fixture hosts and isolated temp profiles.
