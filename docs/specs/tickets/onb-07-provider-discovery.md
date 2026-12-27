---
id: "onb-07"
status: done
blocked-by: []
---

# onb-07: Find usable provider models after authentication

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §6

## Scope
Build the provider selection interaction from Pi's live registry. Reuse Pi authentication flows and refresh without restarting setup.

## Exclusions
Persisting selections, collecting credentials, model rankings or presets.

## Acceptance criteria
- [x] No available models yields authentication guidance and a refresh path, not a dead end.
  - Adapter implemented: `buildModelAccessReport` returns `/login` guidance, `REFRESH_MODELS_ACTION_LABEL`, and warnings; `refreshModelAccess` reloads registry availability (local by default, bounded timeout, errors retained).
  - Wired end-to-end: `/onboarding models` shows access warnings/guidance, offers Refresh available models (local registry refresh, bounded), and re-prompts after refresh; dashboard model step shows the same guidance and returns a refresh action to flow. Tests cover zero models -> guidance -> refresh -> model selection.
- [x] Display only available choices grouped by provider. Preserve provider identity for duplicate model IDs.
  - Reconciled draft already groups via `availableModelGroups`; new tests cover empty/duplicate cross-provider IDs and existing flow tests cover provider-qualified option labels.
- [x] Cancellation preserves the old selection. Missing or expired access produces an actionable warning, not a silent fallback.
  - Cancellation: verified by existing `onboarding-flow.test.ts` (cancel at scope/confirm writes nothing); refresh loops never mutate selections without confirmation.
  - Missing/expired auth: `providerAuthReport`/`refreshProviderAuth` flag `configured: false, source: "stored"` as expired/unresolvable with `/login <provider>` guidance and redact secret diagnostics; flow surfaces `buildModelAccessReport` warnings/guidance before and after refresh.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts`.
- Result: `node --test .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 17 adapter/flow tests (plus new flow regressions) all pass; full onboarding suite later 134 tests including extension-load.
- Wired by flow/UI follow-up: `/onboarding models` refresh loop, dashboard refresh action, warnings/guidance, empty-registry guidance, and stale/expired provider warnings; new regression in `onboarding-flow.test.ts` covers empty registry -> Refresh -> six-role editing.
- Limitations: Pi auth flow is reused by guiding `/login <provider>` then calling registry refresh; no credentials are collected and `refreshProviderAuth` is not invoked automatically during refresh (to avoid implicit network/auth prompts). Live provider login and real network registry refresh remain unverified with stubs only.
