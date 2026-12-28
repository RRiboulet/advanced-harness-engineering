---
id: "wave2-10"
status: ready
blocked-by: []
---

# wave2-10: Add progressive native progress with redacted expandable details

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R8
**Blocked by:** None
**Status:** ready
**Conflict group:** shared subagent status/inspector/presentation and onboarding UI tests (serialize with wave2-11/15)

## Scope
For non-trivial/delegated work show meaningful high-level progress in user language (current step/status/phase; waiting/question/stalled/failed/completed) proportional to complexity using native Pi surfaces (status/widget/notifications/inspector), keeping short tasks brief. Technical detail (worker policy, roles, commands, transcripts, bounded errors) is available one step away via expandable/collapsible native Pi detail or command without requiring delegation internals. Redact credentials/tokens before display/log/persist; show unavailable metrics as `unknown`, never zero; keep native steer/abort/attach controls usable.

## Exclusions
No secret leaks in progress/diagnostics/transcripts/errors; no persistent dashboard or Pi interface replacement; no progress hidden behind policy knowledge; no unexpandable/unbounded raw logs; no conflating unknown with zero; no breaking existing status/inspector controls; no new UI framework; no new privileges.

## Acceptance criteria
- [ ] Non-trivial progress renders proportionally with one-step expandable redacted bounded details; short tasks stay brief; unavailable metrics display `unknown`.
- [ ] Progress, diagnostics, transcripts, and bounded errors redact credentials/tokens; existing widget/inspector/steer/abort/attach behavior passes.

## Failure conditions
- Secret leak, persistent dashboard/interface replacement, policy-only progress, unexpandable/unbounded raw logs, unknown shown as zero, or broken native controls.

## Validation
```sh
node --test .pi/extensions/subagent/test/presentation/*.test.ts .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts .pi/extensions/subagent/test/orchestrator-compact-snapshot.test.ts .pi/extensions/subagent/test/onboarding-flow.test.ts
```
Manual: render a non-trivial progress/diagnostic case (TUI observation or existing PTY fixture) and verify one-step expansion, redaction, bounded output, unknown handling, and existing controls.

## Evidence
_Pending — record revision, commands, rendered observation, redaction checks, and limitations._
