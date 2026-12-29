---
id: "onb-03"
status: done
blocked-by: []
---

# onb-03: Save a scoped change without damaging existing configuration

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §8, §11

## Scope
Exercise one explicit setting through the draft storage boundary and the real configuration reader. Own safe path resolution, backups and per-file replacement.

## Exclusions
Dashboard, cross-file orchestration and changes to trust policy.

## Acceptance criteria
- [x] Default to the active global profile; resolve explicit delegation paths. Project overrides require explicit scope and trust at write time.
- [x] Preserve unrelated keys and top-level gate settings. Reject malformed, stale or unsafe targets. Make a private backup before atomic replacement; no-op writes create nothing.
- [x] Project inheritance clears a global pin only in that trusted project. Report environment masking without editing the environment.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` against temporary profiles. Test alternate directories, revoked trust, symlinks, concurrent edits, backup failure, restoration and repeat apply through `readDelegationConfig`.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Implementation notes (2026-12-27 storage worker)
- Reconciled `config.ts`, `fs-safe.ts`, `draft.ts`: explicit global delegation path via `PI_ORCHESTRATOR_DELEGATION_CONFIG`, `PI_CODING_AGENT_DIR` resolution, write-time project trust and target revalidation, idempotent repeat apply, private 0600 backups/0700 dirs, rollback from backups with `OnboardingApplyError` details, safe `restoreBackup`, environment masking notice, preview add/replace labels and redaction.
- Command: `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` -> 9/9 pass (temporary profiles; alternate agent dir, explicit path, symlinks, revoked trust, concurrent second-file change, backup failure/rollback/restore/retry, repeat apply, `readDelegationConfig`).
- Adjacent check: `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 7/7 pass.
- Workflow need resolved by flow/health wiring: flow passes current `trusted` at apply time, passes `env` to target resolution/plans, and status/doctor use `inspectHealth` with `target.delegationRoot` for explicit delegation paths. Regression tests: `onboarding-flow.test.ts` (trust revoked at apply, explicit delegation config doctor, partial apply recovery). Unverified: real Pi profile installs and live tools.
