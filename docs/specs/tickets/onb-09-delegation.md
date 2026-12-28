---
id: "onb-09"
status: done
blocked-by: ["onb-12"]
---

# onb-09: Choose a delegation mode and advanced role controls

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §7, §8, §11

## Scope
Wire `/onboarding delegation` to persistent mode and supported advanced role fields. Coordinate shared role fields with onb-08.

## Exclusions
Changing policy ceilings, inventing unsupported fields or choosing models.

## Acceptance criteria
- [x] Explain off, warn and enforce before selection. No selection preserves current behavior.
- [x] Advanced choices expose only supported tool/skill controls; identify policy-owned restrictions. Preserve unrelated role fields and gate configuration.
- [x] Show effective environment precedence and distinguish persisted settings from session overrides.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` against temporary profiles. Run `/onboarding delegation` for each mode, reload and compare `/delegation --json` with trusted/untrusted and environment-pinned fixtures. Confirm restricted actions remain denied.

Reconciled and wired. Modes show descriptions and keep-current; role editor exposes model/thinking/enabled/tools, displays baseline skills as informational, and read-only roles prompt with the allowed tool set (config still enforces `READ_ONLY_WORKER_TOOL_SET`). Native command reports the persisted target path, notes session-only `/delegation` changes are not saved, and warns when `PI_ORCHESTRATOR_DELEGATION` masks saved mode changes; dashboard, plan preview, and `inspectHealth` show effective precedence similarly. Config preserves unrelated role fields and orchestrator gate keys.

Verification:
- `node --test .pi/extensions/subagent/test/onboarding-config.test.ts` -> 9/9 pass (mode/role edits through real reader, project gate preservation, read-only tool constraints, explicit delegation path, env masking without mutating env).
- `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` -> 11/11 pass (off/warn/enforce flow, env-pinned mode: saved file off but `readDelegationConfig` effective enforce, persisted vs session notice, dashboard read-only tools).
- Limitations: `/delegation --json` was not invoked in a live Pi session; effective behavior is verified through the real `readDelegationConfig` reader and JSON files. Native prompt `/delegation` session overrides are described, not persisted by onboarding.
