---
id: "onb-05"
status: done
blocked-by: []
---

# onb-05: Expose the onboarding command and section routes

**Parent:** [Assisted installation and onboarding](../2026-12-27-onboarding.md)
**Requirements:** §5, §12, §13

## Scope
Register the extension once, route the dashboard and six named subcommands and expose usage. Test dispatch with fixture handlers.

## Exclusions
Implementing individual screens or startup policy.

## Acceptance criteria
- [x] Manifest and extension discovery expose one `/onboarding` command.
- [x] Empty arguments dispatch the dashboard; `models`, `delegation`, `integrations`, `preferences`, `status` and `doctor` dispatch directly.
- [x] Unknown arguments show usage without mutation. Terminal-only controls never open outside a TUI.

## Validation
Run `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts` with the indicated UI fixtures. Check `node --test .pi/extensions/subagent/test/{package-manifest,extension-load}.test.ts` and assert dispatch counts.

Reconcile the paused draft against these criteria before adding code. Preserve working behavior and record any unverified cases.

## Verification record
- `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts`: 16/16 passed, including manifest once, one command/one `session_start` handler, argument completions, dashboard vs six direct dispatches, unknown usage without file mutation, and non-TUI RPC (`hasUI: true`)/print/JSON refusal.
- `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts`: 7/7 passed (native command flows unchanged).
- `node --test .pi/extensions/subagent/test/package-manifest.test.ts .pi/extensions/subagent/test/extension-load.test.ts`: 56/56 passed (one manifest entry, strict ESM load).
- Entry point normalizes non-TUI contexts to non-interactive because Pi RPC also reports `hasUI: true`; flow now also guards `ctx.mode === "tui"` directly in models/delegation/preferences/integrations commands and confirmations, so direct callers cannot open native prompts in RPC. Regression: `onboarding-flow.test.ts` direct flow calls in RPC (`hasUI: true`) produce zero select/confirm/custom prompts.
- Re-verified: `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-*.test.ts .pi/extensions/subagent/test/extension-load.test.ts` — all passing (134 tests in the full onboarding + extension-load run); manifest still lists one onboarding entry.
