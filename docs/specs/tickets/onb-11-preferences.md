---
id: "onb-11"
status: done
blocked-by: ["onb-12"]
---

# onb-11: Discover features and edit supported preferences

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §10, §11

## Scope
Implement `/onboarding preferences` for gates/reviews, subagent limits, checkpoints/recovery, costs, context/compaction, codemode, RTK, tool integrations, skills, security and updates.

## Exclusions
New preference schemas, permission grants and silent changes to safeguards.

## Acceptance criteria
- [x] Explain current values, implications and trade-offs. Label informational entries and link to native controls.
- [x] Skipping the section changes no settings. A supported edit survives reload in its owning consumer.
- [x] No unsupported keys, trust changes or implicit weakening of gates or permissions.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Snapshot files before and after skip; confirm one supported edit, reload its consumer and compare policy decisions.

Reconciled and wired. Added `PREFERENCE_INFO_ITEMS` covering quality gates/reviews, subagent limits, checkpoints/recovery, session costs, context/compaction, codemode, RTK, tool integrations, skills, security/trust, and updates; each is informational-only with trade-offs and a native control pointer. Native preferences command and dashboard labels show current owner/saved values (including inherited global values for project scope via read-only settings owners), and selecting an info entry never mutates draft/config. Existing editable definitions remain limited to real validated Pi settings and preserve unrelated keys.

Verification:
- `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 11/11 pass (current value `codemode: on` shown, info notification has trade-off/native control, info/cancel leaves settings bytes unchanged; existing codemode edit persists and doctor re-reads `codemode.mode: only` via SettingsManager).
- `node --test .pi/extensions/subagent/test/onboarding-health.test.ts` -> 5/5 pass (effective settings via SettingsManager, secret masking, no writes).
- Limitations: a live Pi process reload after editing was not run; persistence/readback is verified with the real SettingsManager reader and isolated profiles.
