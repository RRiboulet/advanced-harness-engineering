---
id: "onb-08"
status: done
blocked-by: ["onb-07","onb-12"]
---

# onb-08: Choose the main model and role overrides

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §6, §8, §11

## Scope
Connect `/onboarding models` to provider discovery and reviewed persistence. Explain explore, research, oracle, coder, reviewer and security-reviewer.

## Exclusions
Delegation policy and advanced tool controls.

## Acceptance criteria
- [x] Main model and supported thinking choices survive reload. Every role can inherit or pin a provider/model and change thinking and enablement independently.
- [x] Skipping preserves overrides. Thinking-only changes do not pin a model. One authenticated parent works for all six roles.
- [x] Revalidate before saving; reject a disappeared selection and never substitute or suggest a tier.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Exercise duplicate IDs and a registry change at preview. Reload Pi, inspect the main model and `/delegation --json`, then verify explicit project inheritance against a global pin.

Reconciled and wired. `/onboarding models` now selects main model/thinking and then exposes all six roles (model inherit/pin, thinking, enabled) via the shared role editor; the dashboard role editor covers all six roles and thinking-only/model-only edits. `planForDraft` always passes the current registry (including an empty list), and flow revalidates selected main/role models after confirmation even if the registry became empty, rejecting without substitution. `applyOnboardingPlan` receives current trust.

Verification:
- `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 11/11 pass (refresh/guidance, six roles in `/onboarding models`, stale registry emptied after confirmation, dashboard roles, project trust revoked at apply, preferences, doctor).
- `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` -> 9/9 pass (main model/thinking/role persistence, thinking-only security-reviewer, all six inherit, project inheritance clearing a global pin, real `readDelegationConfig`).
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts` -> 19/19 pass (dashboard apply persists main model; required health failure and stale registry block completion).
- Limitations: no live Pi reload/restart TUI session was run; persistence is verified through real settings/delegation readers and isolated temporary profiles. Duplicate model IDs are covered at adapter/grouping level and provider-qualified labels in flow.
