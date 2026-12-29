---
id: "onb-13"
status: done
blocked-by: ["onb-05"]
---

# onb-13: Explain health and actionable repairs without mutation

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §12

## Scope
Implement `/onboarding status` and `/onboarding doctor` with read-only checks of effective configuration, installation and readiness.

## Exclusions
Silent repairs, external probes without consent and completion transitions.

## Acceptance criteria
- [x] Status distinguishes working, skipped, unknown and blocked items. Doctor explains fixes, masked settings and reload needs.
- [x] Invalid configuration or state yields safe guidance, not a crash, configuration rewrite or leaked secret.
- [x] Optional failures are distinguishable from required failures.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Compare healthy, malformed, environment-masked and missing-provider fixtures. Check filesystem snapshots, captured output and network spies.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Progress (health API slice)
- Added `.pi/extensions/onboarding/health.ts` exporting `inspectHealth(ctx: ExtensionContext): Promise<{lines: string[], blocked: boolean}>`.
- Health output groups `working`, `required issues (must resolve before completion)`, `optional issues (do not block completion)`, `unknown`, `skipped`, `settings detail (effective via Pi SettingsManager; secrets masked)`, `models detail`, `delegation detail`, `integrations`, and `next steps` (includes `/reload` guidance).
- Uses real readers: Pi `SettingsManager.fromStorage` with a read-only storage shim (no lock/write), `readDelegationConfig` (global/explicit path/project-trust/env precedence), `availableModelGroups` plus defensive `getProviderAuthStatus` when the mock/host exposes it, `readOnboardingState`, and local-only integration checks.
- `blocked` is true only for unresolved required failures or required unknown readiness (e.g. missing model registry); missing/malformed optional integrations never block and are listed separately.
- Redacts secret-like settings keys and secret env/settings values before output. No network, command, lock, backup or config writes; healthy/malformed/untrusted tests compare filesystem snapshots before/after and assert a fetch spy is unused.
- Follow-up completed: `flow.ts` routes `/onboarding status` (state summary + health lines) and `/onboarding doctor` (history/health with doctor header) through `inspectHealth(ctx, { agentDir, env, now })`. `inspectHealth` now accepts `InspectHealthOptions` so flow's isolated `deps.agentDir`/`deps.env`/`deps.now` are honored instead of only process env; completion in the wizard also runs `inspectHealth` and blocks completion on required failures (onb-14). Existing `inspectHealth(ctx)` callers remain compatible.

## Verification
- `node --test .pi/extensions/subagent/test/onboarding-health.test.ts` -> 5 passed, 0 failed.
- Cases covered: healthy profile + filesystem snapshot + offline fetch spy + redaction; malformed state/settings/MCP guidance with no rewrite/leak; settings/delegation precedence (env pin, explicit `PI_ORCHESTRATOR_DELEGATION_CONFIG`, trusted project override/inherit clearing, untrusted ignore); model auth failure, disappeared default, role pin failure, mock registry without `getProviderAuthStatus`, absent registry; disabled role skipped; optional integrations not blocking; untrusted project malformed files ignored; missing state not created.
- Verification after flow wiring: `node --test .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts` -> 5/5 health, 11/11 flow, 19/19 startup pass; full onboarding + extension-load 134/134 pass.
- Flow tests cover doctor/status commands with isolated `deps.agentDir`, malformed settings via doctor (safe guidance, no rewrite), explicit `PI_ORCHESTRATOR_DELEGATION_CONFIG` path/effective mode, seeded secret absence, and required health failure blocking completion.
- Limitations: live provider auth, native profile and real integration connectivity were not probed (offline requirement).
