---
id: "wave6-09"
status: done
blocked-by: ["wave6-08"]
---

# wave6-09: Accessibility and privacy cross-surface matrix

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R7
**Blocked by:** wave6-08 (transitively covers wave6-01–07; cross-surface matrix runs after all changed W6 surfaces exist)
**Status:** ready
**Conflict group:** All changed W6 surfaces plus redaction owners, presentation render tests, and onboarding tests are one-owner-at-a-time; 09 owns the cross-surface matrix and seeded-sentinel fixtures only and must not modify surface owners in parallel. Dependency 08 is a handoff, not file permission; serialize with wave6-10 integration proof and preserve upstream W3/W4/W5 owners.

## Scope
Implement the measurable accessibility and privacy matrix across every new/changed W6 surface (W6-R7). Reuse existing presentation/onboarding keyboard/theme/redaction helpers/tests/seams; add a cross-surface measurable matrix and seeded-sentinel fixtures; no new UI framework/telemetry/network/credential store. Every new/changed surface must pass: (1) rendered at widths 32 and 80 with every line visible width ≤ width, no clipped controls/required actions, and controls/labels present in plain output; (2) keyboard-only traversal/selection/help/cancel through fake keybindings with no mouse/hover requirement; (3) theme-on and plain/no-color versions readable, state conveyed by text/labels/symbols not color alone, stripping SGR preserves meaning with no ANSI corruption; (4) no flicker/animation-dependent state and readable plain-text order. Seeded tokens/PATs/URL credentials/Bearer/auth-file values must yield zero occurrences in display/log/notification/persisted state/error/receipt/diagnostic/explanation/first-task output across presentation, RPC, review, and onboarding; diagnostics are bounded/truncated; onboarding persists only whitelisted safe progress; no new telemetry/network/credential store or unnecessary secret read; existing privacy tests stay green.

## Exclusions
No mouse-only or color-only control/status; no clipped narrow layout losing choices; no theme break/ANSI corruption; no unbounded detail/errors; no seeded secret in any output/state/log; no new telemetry/network/credential collection; no persisting raw input/untrusted logs; no provider auth/network needed to test; no real credentials/network/profile writes; no new UI framework; no bypassing existing redaction/privacy safeguards or editing upstream owners in parallel.

## Acceptance criteria
- [x] Width matrix at 32 and 80 columns: every line visible width ≤ width, no clipped controls or required actions, and controls/labels present in plain output across every new/changed W6 surface.
- [x] Keyboard-only traversal/selection/help/cancel works via fake keybindings with no mouse/hover requirement; theme-on and plain/no-color versions stay readable, state uses text/labels/symbols not color alone, SGR stripping preserves meaning without ANSI corruption; no flicker/animation-dependent state; plain-text order readable.
- [x] Seeded tokens/PATs/URL credentials/Bearer/auth-file values yield zero occurrences in display/log/notification/persisted state/error/receipt/diagnostic/explanation/first-task output across presentation, RPC, review, and onboarding; diagnostics bounded/truncated; onboarding persists only whitelisted safe progress; no new telemetry/network/credential store or unnecessary secret read.
- [x] Negative cases reject mouse-only/color-only control/status, clipped narrow layout losing choices, theme break/ANSI corruption, unbounded detail/errors, seeded secret in any output/state/log, new telemetry/network/credential collection, persisted raw input/untrusted logs, and provider auth/network needed to test.
- [x] Existing privacy/redaction tests stay green; planned W6 seeded-sentinel/width-32/keyboard matrix passes using isolated temp profiles, fake TUI/theme/keybindings, and no real credentials/network/profile writes.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts
```
Planned W6 matrix (add before claiming R7 done): seeded-sentinel/width-32/keyboard/theme/plain matrix fixtures across all changed surfaces; no W6 matrix exists at `3006b06`.

Manual: walk every changed screen at 32/80 columns, theme-on and no-color, keyboard-only; grep captured output/state/logs/notifications for seeded sentinels (zero occurrences); confirm zero fetch/network calls via stub/spy and no real-profile writes.

## Evidence (wave6-09)

- **Revision/scope:** working tree over `3006b06` on `feat/wave-6-developer-experience` with 01–08 local integrated preserved; no commits/pushes/full gate. Added cross-surface matrix `.pi/extensions/subagent/test/wave6-accessibility-privacy.test.ts` and only minimal fixes to new W6 display code/tests surfaced by the matrix.
- **Matrix coverage (actual render/projection paths, no mocked-away renderers):**
  - Onboarding dashboard (`createOnboardingDashboardComponent`) at 32/80 columns, plain + ANSI theme, keyboard-only help/back/traversal/advanced/first-task selection/cancel, adaptive progress flag-on/off; no secrets/control chars, theme stripping preserves output, controls/options visible.
  - Widget (`renderStatusRows`), cards (`renderLifecycleResult().render(32|80)`), inspector (`createInspectorComponent`) at 32/80, plain/ANSI parity, symbol+text state (not color-only), keyboard `d`/`s`/`Esc`/`K` controls with no mouse/hover requirement; inspector footer now wraps at narrow widths so `p task/t think/o tools/e err/n tool/d details/s steer/K abort/Esc` are not clipped.
  - Verification view (`formatVerificationLines`), strict readiness/review findings (`formatStrictReadinessPresentation`/`formatReviewFindingsPresentation`), session-cost details/status/footer, recovery messages, and adaptive review/result notifications at 32/80; truthful fresh/cached/simulated/fallback/readiness/unknown labels, no false proof/ready promotion.
  - Seeded SK/PAT/GH/URL-credential/Bearer/auth-file sentinels yield zero occurrences across render output, notification data, RPC `stream.jsonl`/events/settled payload, onboarding draft/persisted state, and first-task output/editor handoff; diagnostics bounded/truncated and control/ANSI stripped; static guard rejects new network/telemetry/credential-store/write APIs in new W6 display modules.
  - Actual extension paths: `/onboarding first-task` command route + argument completion (new minimal fix added `first-task` to onboarding completions and updated existing manifest/discovery expectation), `/session-cost` command + footer/status at 32/80 with seeded degraded reader/config data, isolated temp homes/repos, fake TUI/keybindings/theme, no provider/network/real profile.
- **Defects found and minimally fixed while keeping existing tests green:**
  - `orchestrator/provenance.ts`: strips ANSI/control sequences from untrusted display input and adds `wrapDisplayLines` (re-exported through `orchestrator/events.ts` and `subagent/presentation/provenance.ts`); `readiness-presentation.ts` and `first-task.ts` honor optional `width` and no longer leak raw ANSI in readiness/first-task output.
  - `session-cost/{cost,limits,index}.ts`: status/footer/details redact secrets and strip control/ANSI; `formatSessionCostDetails`/`formatSessionCostStatus` support optional `width`; footer degraded warnings redacted; retirement/degradation notice redacted; existing `health`/`status`/`details` label provenance and unknown/not-configured semantics preserved.
  - `subagent/presentation/redaction.ts`: strips non-SGR ANSI before redaction; `recovery-message.ts`/`notification-view.ts` support optional `width` and adaptive notification/review data sanitizes findings/unresolved/revision; `inspector.ts` wraps footer controls.
  - `onboarding/index.ts`: added `first-task` to `/onboarding` completion list; `test/onboarding-startup.test.ts` updated to include the route.
- **Focused checks (all passed, no full gate/live credentials/network/real profile):**
  - `node --test .pi/extensions/subagent/test/wave6-accessibility-privacy.test.ts` → 5 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/wave6-accessibility-privacy.test.ts .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts` → 289 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/onboarding-flow.test.ts .pi/extensions/subagent/test/onboarding-config.test.ts .pi/extensions/subagent/test/onboarding-startup.test.ts .pi/extensions/subagent/test/onboarding-adapters.test.ts .pi/extensions/subagent/test/onboarding-first-task.test.ts .pi/extensions/subagent/test/onboarding-preference-guardrails.test.ts` → 80 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/session-cost.test.ts .pi/extensions/subagent/test/session-cost-usage.test.ts .pi/extensions/subagent/test/session-cost-lifecycle.test.ts .pi/extensions/subagent/test/session-cost-review-regressions.test.ts .pi/extensions/subagent/test/wave6-session-cost-visibility.test.ts .pi/extensions/subagent/test/wave6-recovery-messages.test.ts .pi/extensions/subagent/test/orchestrator-readiness-presentation.test.ts .pi/extensions/subagent/test/presentation/provenance.test.ts .pi/extensions/subagent/test/provenance.test.ts` → 101 pass, 0 fail.
  - `node --test tools/verification-view.test.mjs` → 26 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/architecture.test.ts .pi/extensions/subagent/test/test-discovery.test.ts .pi/extensions/subagent/test/extension-load.test.ts` → 60 pass, 0 fail; `node tools/subagent-architecture.mjs` → `Result: PASS` (0 violations, 0 baseline); `node tools/branch-base.mjs` → `correct`; `git diff --check` clean.
- **Isolated Linux PTY offline manual observation (real `/usr/bin/pi` 1.12.0, temp HOME/agent/repo, `PI_OFFLINE=1`, no models/auth/provider/network):**
  - `/onboarding` opened the real TUI dashboard at 80 and resized 32 columns using keyboard only; `?` opened help, Esc returned, `q` paused and wrote whitelisted isolated `onboarding.json` progress (no task/secrets); `/session-cost` displayed real read-only usage/limits including delegation defaults, project gate config, and advisor not configured; `/onboarding first-task` opened native menu and task input, Esc cancelled with “no task text was stored and nothing was executed”, and agent dir contained no task text.
  - **Unverified / limits:** no live provider/model call (environment has zero models/auth), so no provider-backed first-task handoff/verification completion or live subagent inspector/widget was observed natively in PTY; those paths are covered by isolated fake-TUI/theme/keybinding fixtures. macOS/WSL2/devcontainer native hosts were not run; no real profile was read/written; no full quality gate or commit was run.
