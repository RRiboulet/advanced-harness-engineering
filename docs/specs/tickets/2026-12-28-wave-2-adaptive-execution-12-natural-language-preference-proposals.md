---
id: "wave2-12"
status: done
blocked-by: ["wave2-11"]
---

# wave2-12: Turn natural-language requests into confirmed preference proposals

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R9
**Blocked by:** wave2-11
**Status:** done
**Conflict group:** shared onboarding flow/ui/adapters/tests (serialize with wave2-11/13)

## Scope
Add natural-language preference handling that produces a validated preference plan through wave2-11's same preview/confirm/backup/apply/reversal path. Map supported keys to real owning consumers; refuse or ask for unsupported/ambiguous requests by naming the native control. Natural-language handling never writes directly and never silently personalizes behavior from usage.

## Exclusions
No direct writes from natural language; no new preference schema/store or divergent validation; no bypass of wave2-11's preview/confirm/backup/reversal; no silent personalization or weakened trust/permissions/safety; no unsupported/ambiguous silent mapping; no capability or privilege grants.

## Acceptance criteria
- [x] Natural-language requests yield a validated plan/preview using wave2-11's shared path; confirm applies with backup/atomic write/reversal, while cancel/skip/unsupported/ambiguous requests write nothing and name the control or ask.
- [x] No behavior changes without confirmation and no request bypasses the shared validation/backup/reversal seam.

## Failure conditions
- Direct write, divergent validation/store, silent behavior change, missing backup/reversal, bypassing confirmation, weakening safeguards, or silent unsupported/ambiguous mapping.

## Validation
```sh
node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
```
Manual: observe natural-language preview/confirm/refusal for supported, ambiguous, and unsupported requests; snapshot bytes before/after and verify the plan maps to the real owning consumer.

## Evidence

- Implementation revision: `efd1e573c66c4db96f1dec9436b9c7e4931214b7` (branch `w2-prefs`; `node tools/branch-base.mjs` -> `correct`, exit 0).
- Implementation: `/onboarding preferences <request>` in `.pi/extensions/onboarding/flow.ts` is opt-in behind `PI_HARNESS_ADAPTIVE=1`. `.pi/extensions/onboarding/preferences.ts` maps free-form text to validated assignments using the wave2-11 `PREFERENCE_DEFINITIONS` registry; the flow constructs a draft and uses the same `planForDraft` + `confirmAndApplyNative` preview/confirm/backup/atomic/rollback seam (never writes directly). Without the opt-in flag it refuses with a notice naming `PI_HARNESS_ADAPTIVE=1` and `/onboarding preferences`; without interactive TUI it only prints a validated preview. Unsupported/ambiguous requests and unknown values refuse before any scope prompt or write, naming the native control (or candidates). Secret-shaped input is refused without echoing.
- Commands/results (offline, focused): `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-health.test.ts .pi/extensions/subagent/test/onboarding-bootstrap.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts` -> 103 pass, 0 fail.
- Observations/byte snapshots (asserted in tests): supported `disable cache miss notices` prompts with preview containing `settings.json` / `Cache miss notices`, confirm applies `{ notices: { cacheMisses: false } }` with a backup while preserving `theme` and `codemode`; cancel (`confirm: false`) leaves settings bytes and backup entries unchanged; ambiguous `disable notices` asks naming `notices.cacheMisses` and `notices.compactionCosts` with no prompt/write; unsupported `disable project trust` names the project-trust/policy native control with no prompt/write; unsupported `set delegation mode to sometimes` names the `/delegation` native control with no prompt/write; `set delegation mode to enforce` previews and applies only `orchestrator-delegation.json` (`mode: enforce`, unrelated key preserved) and the real `readDelegationConfig` reader consumes it; non-TUI print-mode request writes nothing (settings/delegation bytes unchanged); secret-shaped text is absent from all notifications; requests without opt-in prompt nothing and write nothing.
- Limitations: natural-language mapping is deterministic phrase/alias matching over English requests with no model call, so only covered aliases/phrasings map; unmatched text is refused rather than guessed. Tests use the fake TUI host, not a live Pi PTY or live model; no README/bootstrap changes.
