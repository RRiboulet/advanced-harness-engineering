---
id: "wave2-09"
status: ready
blocked-by: []
---

# wave2-09: Prevent locked-skill discovery false positives while preserving locks

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R7
**Blocked by:** None
**Status:** ready
**Conflict group:** shared orchestrator policy/skill-workflow/docs/tests (serialize with wave2-06/08; consult wave2-05 audit; independent of wave2-06)

## Scope
Ensure model-invoked skills remain discoverable and auto-selected when relevant while user-only skills stay locked by frontmatter/`DEFAULT_USER_ONLY_SKILLS`, and only the current user-owned workflow unlocks its named skill. Reconstructed/history/agent/extension activation never grants authority. Preserve explicit `/skill:<name>` (and supported `/<name>`) fallback with workflow ID, status, resume/complete/abandon behavior, and structured non-retryable `workflow-denied` remedy. Allow broad read-only discovery/search patterns that merely mention skill names or scan under `skills/` unless they actually target a locked skill path or the skills root; keep adversarial traversal and actual locked-path access denied. No silent unlock/pin; any preference uses R9's confirmed path.

## Exclusions
No bypass/weakening user locks or worker skill restrictions; no blocking ordinary read-only discovery; no breaking explicit invocation or relocking after complete/abandon/restart; no model/extension unlock; no capability grants; no weakening canonical path normalization/adversarial protections; consult wave2-05 audit before policy changes; no dependency on wave2-06.

## Acceptance criteria
- [ ] Regression coverage allows broad read-only `find`/`grep` patterns mentioning skill/locked names and `skills/*` scans while still denying `skills/<locked>` and skills-root targets.
- [ ] Locks, workflow-only unlock, relock after completion/abandon/restart, history no-authority, and `/skill:<name>` activation/fallback with structured remedy remain verified; no silent unlock/pin is added.

## Failure conditions
- Weakening/bypassing locks or worker restrictions, false-denying ordinary discovery, breaking explicit invocation/relocking, allowing model/extension unlock, adding silent unlock/pin, or skipping audit consultation.

## Validation
```sh
node --test .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
```
Manual: add/observe the broad-read-only vs locked-path/skills-root regression; observe `/skill:<name>` activation/unlock/relock and no false positive in ordinary discovery.

## Evidence
_Pending — record revision, audit consultation, commands, results, and limitations._
