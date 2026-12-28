---
id: "wave2-10"
status: done
blocked-by: []
---

# wave2-10: Add progressive native progress with redacted expandable details

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R8
**Blocked by:** None
**Status:** done
**Conflict group:** shared subagent status/inspector/presentation and onboarding UI tests (serialize with wave2-11/15)

## Scope
For non-trivial/delegated work show meaningful high-level progress in user language (current step/status/phase; waiting/question/stalled/failed/completed) proportional to complexity using native Pi surfaces (status/widget/notifications/inspector), keeping short tasks brief. Technical detail (worker policy, roles, commands, transcripts, bounded errors) is available one step away via expandable/collapsible native Pi detail or command without requiring delegation internals. Redact credentials/tokens before display/log/persist; show unavailable metrics as `unknown`, never zero; keep native steer/abort/attach controls usable.

## Exclusions
No secret leaks in progress/diagnostics/transcripts/errors; no persistent dashboard or Pi interface replacement; no progress hidden behind policy knowledge; no unexpandable/unbounded raw logs; no conflating unknown with zero; no breaking existing status/inspector controls; no new UI framework; no new privileges.

## Acceptance criteria
- [x] Non-trivial progress renders proportionally with one-step expandable redacted bounded details; short tasks stay brief; unavailable metrics display `unknown`.
- [x] Progress, diagnostics, transcripts, and bounded errors redact credentials/tokens; existing widget/inspector/steer/abort/attach behavior passes.

## Failure conditions
- Secret leak, persistent dashboard/interface replacement, policy-only progress, unexpandable/unbounded raw logs, unknown shown as zero, or broken native controls.

## Validation
```sh
node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts
```
Manual: render a non-trivial progress/diagnostic case (TUI observation or existing PTY fixture) and verify one-step expansion, redaction, bounded output, unknown handling, and existing controls.

## Evidence

- **Implementation revision:** `c3f458c6b7897b4df48169c266cc60445f85fc26` on branch `w2-ux` (base `b50c9da`; `node tools/branch-base.mjs` reported correct descendant of `origin/dev`). Behavior is opt-in behind `PI_HARNESS_ADAPTIVE=1`; default output stays unchanged.
- **Validation command:** `node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts` — **229 tests, 229 pass, 0 fail** (about 32.8s).
- **Focused layout/architecture checks:** `node --test .pi/extensions/subagent/test/architecture.test.ts .pi/extensions/subagent/test/test-discovery.test.ts` — **11 tests, 11 pass, 0 fail**; `git diff --check` clean.
- **Rendered observation:** offline `createInspectorComponent` render (fake TUI/theme, no live model or terminal) with `PI_HARNESS_ADAPTIVE=1` on a non-trivial running `coder` run containing `sk-`/`ghp_`/URL credentials. Collapsed frame showed `working`, `turns unknown`, `cost unknown`, `[FOLLOW]`, redacted task/model, `▸ details (press d to expand)`, `d details`, and `s steer · K abort · Esc`. Pressing `d` expanded bounded lines `role: coder`, `worker: example/model-[redacted] (high)`, `policy: warn (config)`, `usage: turns unknown · tokens unknown · cost unknown`, `attach: ... token=[redacted]`, and pressing `d` collapsed them again. Secrets were absent from both frames; existing widget/inspector/steer/abort/attach tests passed.
- **Coverage added:** `test/presentation/human-progress.test.ts` (root discovery shim `test/human-progress.test.ts`) pins opt-in gating, user-language labels, brief short tasks, `unknown` vs real zero metrics, credential/token redaction, bounded detail lines, widget/run-summary/card/list-row behavior, model/error/attach redaction, and one-step inspector expansion.
- **Limitations:** no real interactive TUI/PTY observation and no full suite or profiling run (per delegated task bounds); onboarding dashboard and notification-owner UI were not modified because this lane owns subagent presentation/status/inspector only. The adaptive behavior remains opt-in and is not promoted as a default.
