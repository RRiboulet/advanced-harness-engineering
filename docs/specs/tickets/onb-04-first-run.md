---
id: "onb-04"
status: done
blocked-by: ["onb-02","onb-06"]
---

# onb-04: Invite only verified fresh installs and resume eligible sessions

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §3, §4, §5

## Scope
Connect bootstrap registration evidence to `onboarding.json` and the TUI startup handler. Preserve progress on manual entry without claiming a fresh install.

## Exclusions
Guessing freshness from missing state, version or preferences.

## Acceptance criteria
- [x] Only proven absent → installed → verified creates the private schema-v1 pending marker exclusively. Reruns, failed or ambiguous installs, malformed state and crash gaps never fabricate or replace it.
- [x] Only eligible initial TUI startup offers Start, Remind or Skip. Suppress configured or unmarked users, reloads, duplicate events, CI, workers, RPC, print and JSON.
- [x] Respect cooldown across restarts (24 hours proposed). Closing is not permanent dismissal. Resume interrupted setup; Skip and completion silence invitations, never manual access.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts` with fake commands and isolated homes. Pass its actual marker into `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts` via a shared fixture producer. Advance a fake clock and include RPC with `hasUI: true`.

The paused bootstrap draft reported 20 passing sandbox tests. Recheck coverage rather than assuming this ticket is complete.

## Verification record
- `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts`: all passed (fresh verified install, existing/unmarked silence, rerun/byte preservation, failed/unverified installs, malformed/symlink marker preservation, crash gap, marker creation failure, conflicts, platforms).
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts`: 16/16 passed, including a real `scripts/bootstrap.sh` fresh install marker fed directly into the startup handler, immediate interrupted resume at the saved step, cooldown across clock advance, closing the prompt defers without dismissal, skip/completion never re-prompt while manual `/onboarding` still opens, concurrent duplicate startup events prompt once, and RPC with `hasUI: true` stays silent.
- `node --test .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts`: all passed for scope/trust/write boundaries consumed by startup commands.
- Flow follow-up: `handleSessionStart` now also tracks in-flight prompts per context in `flow.ts`, so direct callers suppress concurrent duplicate startup prompts (regression in `onboarding-startup.test.ts`).
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts`: 19/19 passed after per-project isolation, completion health gating, revisit completion, and direct-handler duplicate coverage were added.
- **Limitation:** live native Pi startup/TUI runs and real host clock/cooldown behavior outside tests were not exercised; startup is verified with controlled clocks and fake hosts.
