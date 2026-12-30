---
id: "wave6-02"
status: done
blocked-by: []
---

# wave6-02: Concise native progress and one-step drilldown

**Parent:** [Wave 6 developer experience planning specification](../2026-12-29-wave-6-developer-experience.md)
**Requirements:** W6-R1
**Blocked by:** wave6-01 (S1 contract handoff; transitive S1 included)
**Status:** done (R1 native progress surfaces complete; onboarding dashboard wiring explicitly deferred to wave6-08)
**Conflict group:** Shared presentation/status/inspector/widget/cards/onboarding UI paths (`presentation/*`, `status.ts`, `inspector.ts`, `widget.ts`, `cards.ts`, `onboarding/ui.ts`) are one-owner-at-a-time; 02 must not edit S1 fixtures, upstream W3/W4/W5 owners, or later tickets' files. Dependency 01 is a contract handoff, not file permission; serialize with 03–06/08–10 on shared presentation paths.

## Scope
Implement read-only concise native progress and one-step drilldown (W6-R1). Reuse `RunRecord`/`StatusSnapshot`, `humanProgressForRun`/`humanProgressForSnapshot`, widget/inspector/status/list/cards/onboarding UI, and native controls; add read-only projection/rendering fixtures and necessary view wiring only—no new workflow state, dashboard, or store. A short single-step task shows one plain headline until expanded. Non-trivial/delegated work shows proportional plain state/step/phase on widget/status, notifications, inspector, `subagent_status`, and the onboarding dashboard. Role/model/policy/commands/bounded errors/usage/attach/resume detail is one native step away (row/inspector/`d`/command) and visibly truncated at bounds: ≤10 detail lines, each ≤240 chars (headline ≤160). Missing metrics show `unknown`, never `0` or fabricated values; steer/abort/attach/status controls work. Flag-unset stays legacy-compatible; exact `PI_HARNESS_ADAPTIVE=1` opts in; no adaptive default promotion. Show owner provenance source/freshness/revision where available; never render raw untrusted logs or execute content; W5 labels are guidance only.

## Exclusions
No new workflow state/dashboard/store; no adaptive default or `adaptiveGuidance` promotion; no raw unbounded logs/untrusted content or auto-execution; no broken/modeless/policy-jargon controls; no rewriting W3/W4/W5 owners or treating W5 guidance as state; no live provider/network dependency or secret leak.

## Acceptance criteria
- [x] Short single-step task shows one plain headline until expanded; non-trivial/delegated work shows proportional plain state/step/phase on widget/status, notifications, inspector, and `subagent_status` (onboarding dashboard deferred to wave6-08 by parent instruction).
- [x] Role/model/policy/commands/bounded errors/usage/attach/resume detail is one native step away and visibly truncated at ≤10 detail lines/≤240 chars each (headline ≤160); steer/abort/attach/status controls work.
- [x] Missing metrics show `unknown`, never `0`/fabricated; owner provenance source/freshness/revision shown where available; W5 labels stay guidance only; no raw untrusted logs or auto-execution.
- [x] Flag-unset behavior remains legacy-compatible and exact `PI_HARNESS_ADAPTIVE=1` opts in; no adaptive default promotion.
- [x] Negative cases reject policy/role-hidden progress, short-task detail wall, unexpandable/policy-jargon detail, unbounded logs, missing-shown-as-zero, credential/token/URL leak, broken controls, adaptive default promotion, and a new dashboard/UI/workflow state.
- [x] Planned W6 short/non-trivial/unknown/secret/provenance fixtures pass in fake TUI/theme/keybindings isolated renders; no live provider dependency.

## Failure conditions
Any unmet criterion or exclusion above fails the ticket.

## Validation
Existing at `3006b06`:
```sh
node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts .pi/extensions/subagent/test/presentation/widget.test.ts .pi/extensions/subagent/test/presentation/live-inspector.test.ts .pi/extensions/subagent/test/presentation/status.test.ts .pi/extensions/subagent/test/presentation/listview.test.ts .pi/extensions/subagent/test/presentation/presentation-views.test.ts
```
Planned W6 fixtures (add before claiming R1 done): short/non-trivial/delegated/unknown/secret/provenance fixtures and focused test run using fake TUI/theme/keybindings isolated renders; no W6 fixtures exist at `3006b06`.

Manual: render short/non-trivial/delegated/unknown/secret fixtures in fake TUI/isolated render with flag unset and `PI_HARNESS_ADAPTIVE=1`; confirm one-step expansion, bounds, truthful labels, redaction, `unknown`, provenance, native controls, and no auto-execution.

## Evidence

- **Branch/base:** `feat/wave-6-developer-experience` at `3006b06` plus concurrent Wave6 dirty-tree files preserved; no commits. Wave6-01 blocker cleared; only ticket 02 updated.
- **TDD red:** W6-R1 fixtures in `.pi/extensions/subagent/test/presentation/human-progress.test.ts` were added first and initially failed before implementation; two fixture corrections were then needed (list row `running`→`working` mapping and live inspector fixture width/status for `s steer · K abort`).
- **Implementation (read-only presentation/wiring only):**
  - `.pi/extensions/subagent/presentation/human-progress.ts`: added 01 `presentation/provenance.ts` projection (`runProvenance`/snapshot provenance), `delegated` classification, short-vs-non-trivial headline gating, resume/attempt/mode detail, hard clamps at 10 detail lines and 240 chars/line (headline ≤160), and provenance detail line.
  - `.pi/extensions/subagent/cards.ts`: adaptive expanded cards render bounded `humanProgressForRun` details instead of raw pane/output/model-wall; legacy expanded pane/output unchanged; adaptive collapsed errors char-bounded at 240 chars; plan step adaptive details bounded.
  - `.pi/extensions/subagent/inspector.ts`: delegated/non-trivial work shows the one-step `▸ details (press d to expand)` hint while short single-step work stays brief; `d` expansion renders bounded details; existing steer/abort/navigation controls preserved.
  - `.pi/extensions/subagent/listview.ts`: opt-in adaptive plain status labels in `runHeadline`/`compactRowText` (`running` → `working`); flag-unset legacy output unchanged.
  - `.pi/extensions/subagent/notifications.ts`: opt-in adaptive completion/review notifications use plain settlement labels, bounded/redacted task/error/report fields, optional bounded plan/resume context, and redacted stored message/appendEntry data; legacy notifications unchanged.
  - `.pi/extensions/subagent/test/provenance.test.ts`: root discovery shim for the moved S1 nested test (preserves existing provenance fixtures).
- **Fixtures:** new W6-R1 cases in `human-progress.test.ts` cover short single-step headline-only + hard bounds; delegated plan/resume/attempt/mode + provenance/freshness/revision; unknown metrics not zero; seed token/GH/URL secret redaction across widget/list/cards/inspector/notifications; raw pane/output/head not rendered in adaptive cards; 32/80-col widget and 32-col inspector width fit; legacy flag-unset output; live steer/`K` abort/`d` expansion; notification legacy vs adaptive labels and stored redaction.
- **Focused checks (no full gate, no live provider/profile):**
  - `node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts .pi/extensions/subagent/test/presentation/widget.test.ts .pi/extensions/subagent/test/presentation/live-inspector.test.ts .pi/extensions/subagent/test/presentation/status.test.ts .pi/extensions/subagent/test/presentation/listview.test.ts .pi/extensions/subagent/test/presentation/presentation-views.test.ts` → exit 0, 114 pass, 0 fail, 0 skipped.
  - `node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts .pi/extensions/subagent/test/runtime/finalize-notify.test.ts .pi/extensions/subagent/test/runtime/lifecycle-waiter-notification-owners.test.ts` → exit 0, 30 pass, 0 fail.
  - `node --test .pi/extensions/subagent/test/test-discovery.test.ts .pi/extensions/subagent/test/provenance.test.ts` → exit 0, 11 pass, 0 fail.
  - `git diff --check` → clean.
- **Manual inspection:** isolated fake-theme/keybinding/inspector renders and notification-owner fixtures confirm short task stays one headline until expanded; delegated work shows one-step drilldown; detail bounds and 32/80-col fits hold; seeded secrets are absent from display/message data; `unknown` is never shown as zero; steer/abort/d controls work; flag unset preserves legacy labels/expanded pane/output; flag set is exact `PI_HARNESS_ADAPTIVE=1`.
- **Limitations / deferred:** onboarding dashboard wiring is deferred to wave6-08 per parent instruction (not edited here); onboarding UI/dashboard flows are not claimed in this ticket. No native PTY/TUI manual session, live provider/model call, full quality gate, or commit was run.
- **Security review remediation (W6-PROGRESS-FRESHNESS):** `runProvenance` and snapshot provenance in `.pi/extensions/subagent/presentation/human-progress.ts` no longer hardcode `freshness: "fresh"`; `RunRecord`/`StatusSnapshot` carry no freshness proof and supplied snapshots are not re-observed, so both report `freshness: "unknown"` while preserving owner/source/scope/revision. Regression coverage added in `.pi/extensions/subagent/test/presentation/human-progress.test.ts` (`W6-PROGRESS-FRESHNESS`): deterministic red failed on `"fresh" !== "unknown"` before the fix, then green; negative cases reject unknown-revision fresh labeling and unobserved snapshot freshness, positive case keeps owner/source/revision with unknown freshness. Focused checks: `node --test .pi/extensions/subagent/test/presentation/human-progress.test.ts` → 17 pass, 0 fail; R1 focused group → 115 pass, 0 fail; `git diff --check` clean. No live/profile/full-gate/commit run.
