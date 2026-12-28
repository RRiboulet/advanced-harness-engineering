---
id: "wave2-09"
status: completed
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
- [x] Regression coverage allows broad read-only `find`/`grep` patterns mentioning skill/locked names and `skills/*` scans while still denying `skills/<locked>` and skills-root targets.
- [x] Locks, workflow-only unlock, relock after completion/abandon/restart, history no-authority, and `/skill:<name>` activation/fallback with structured remedy remain verified; no silent unlock/pin is added.

## Failure conditions
- Weakening/bypassing locks or worker restrictions, false-denying ordinary discovery, breaking explicit invocation/relocking, allowing model/extension unlock, adding silent unlock/pin, or skipping audit consultation.

## Validation
```sh
node --test .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
```
Manual: add/observe the broad-read-only vs locked-path/skills-root regression; observe `/skill:<name>` activation/unlock/relock and no false positive in ordinary discovery.

## Evidence

- **Revision:** implementation commit `d48c5ac` on branch `w2-locks` (base `b50c9da`, `feature/wave2-adaptive`; `node tools/branch-base.mjs` → `correct`, exit 0).
- **Audit consultation:** inspected wave2-05 at `b50c9da`; its restriction register is not yet present (status `ready`). To avoid un-audited policy weakening, all broader discovery allowances are opt-in behind `PI_HARNESS_ADAPTIVE=1`; default `detectLockedSkillAccess` behavior is unchanged and no safety boundary was removed. Coordinate with wave2-05 when its register lands before any default promotion.
- **Implementation:** `policy.ts` only-opt-in broad read-only discovery/search: repo-root `find`/`glob` patterns mentioning skill words (for example `**/*skill*`, `**/*locked*`), `skills/*` scans for discovery/search readers, and grep/rg/ag/ack search-pattern tokens that merely mention locked names. Actual `skills/<locked>` paths, skills-root operands (including `grep ... skills`, `ls skills`, `find skills`), globs targeting locked skill segments or `SKILL.md`, non-discovery reads (for example `cat skills/*/SKILL.md`), brace/wildcard specifics, and traversal remain denied. No change to `skill-workflow.ts`, unlock authority, workflow persistence, or structured rejection.
- **Red before implementation:** `node --test --test-name-pattern='wave2-09' .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 2 tests, 0 passed, 2 failed. Failures reproduced the false positives (`glob {pattern: "skills/*"}` returned `arena`; host `skills/*` discovery was blocked with `workflow:user-only-skill:arena:v1`).
- **Green after implementation:** same command → 2 passed, 0 failed (`wave2-09: opt-in broad skill discovery avoids false positives while preserving locks and roots`; `wave2-09: adaptive opt-in preserves workflow-only unlock, relock, and structured denial`).
- **Ticket validation:** `node --test .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts` → 54 passed, 0 failed, 0 skipped, 0 cancelled (~13.7s). Existing UCE-11 selection/mounting, UCE-12 activation/completion/abandonment/restart/history-no-authority, `/skill:<name>` structured denial, and worker guardrail coverage passed unchanged.
- **Limitations:** focused offline tests only; no full suite, profiling, live model/provider calls, capability grants, default promotion, or push. The opt-in path remains a candidate pending wave2-05 audit coordination and R10 authorized rollout evidence. No new unlock/pin preference or silent unlock was added.
