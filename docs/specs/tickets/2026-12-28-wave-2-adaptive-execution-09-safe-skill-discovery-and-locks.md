---
id: "wave2-09"
status: done
blocked-by: []
---

# wave2-09: Prevent locked-skill discovery false positives while preserving locks

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R7
**Blocked by:** None
**Status:** done (historical evidence at `d48c5ac`/`21df5d0`/`0fbbc25`; current metadata reconciled to canonical `done`; adaptive skill-discovery path remains opt-in and default promotion remains gated)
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

- **Revision:** initial implementation `d48c5ac` on `w2-locks`; review-fix code/test commit `21df5d07d8d057851a43fe8918e8a6d7541e6fdd` on `feature/wave2-adaptive` (base `b50c9da`; `node tools/branch-base.mjs` reported `correct`, exit 0, before the review-fix commits). This evidence edit is docs-only after the tested code revision.
- **Audit consultation (historical at `b50c9da`; wave2-05 is now `done`):** inspected wave2-05 at `b50c9da`; its restriction register was not present yet (status `ready`). Broader discovery allowances stay opt-in behind exact `PI_HARNESS_ADAPTIVE=1`; default `detectLockedSkillAccess` behavior is unchanged and no safety boundary was removed. Coordinate with wave2-05 when its register lands before any default promotion.
- **Implementation (review-fixed):** `policy.ts` now restricts the adaptive candidate exception to provable name-only, nonexecuting listings: `glob`/`find` tool name patterns such as `skills/*`, `**/*skill*`, and `**/*locked*`; shell `find`/`fd`/`ls` listings such as `find . -path 'skills/*'` and `ls skills/*` only with no executable/mutating flags (`-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `fd -x`/`-X`/`--exec*`), no shell pipeline or command/process substitution, and no global suppression across operands or brace expansions. Tool `grep` content searches and shell `grep`/`rg`/`ag`/`ack` content searches over skills paths, `skills/*`/`skills/**`/`skills/*/SKILL.md` content globs, and any `SKILL.md` catalog target fail closed. Benign search-pattern/name mentions and defaults remain allowed. No change to `skill-workflow.ts`, unlock authority, workflow persistence, or structured rejection.
- **Decision (safety wins):** the reviewer's P1 authorization bypass overrode the broad discovery allowance. Lock integrity and locked-file confidentiality win over discovery convenience: wildcards, content globs, executable listing args, pipelines, and multi-operand expansion cannot suppress a lock; only provable name-only listings stay allowed.
- **Initial red/green (d48c5ac):** `node --test --test-name-pattern='wave2-09' .pi/extensions/subagent/test/orchestrator-policy.test.ts` → 2 failed before implementation; same command → 2 passed after initial implementation.
- **Red before review fix:** same command on the reviewer-finding regression test → 2 tests, 1 passed, 1 failed; failure `expected opt-in denial for grep {"path":".","pattern":"to-spec","glob":"skills/*"} null !== 'arena'`. The updated regression also covers shell content searches, `SKILL.md` glob targets, `find`/`fd` executable args, shell pipelines, cross-operand/brace suppression, and default-off denials.
- **Green after review fix:** same command → 2 passed, 0 failed (`wave2-09: opt-in broad skill discovery avoids false positives while preserving locks and roots`; `wave2-09: adaptive opt-in preserves workflow-only unlock, relock, and structured denial`).
- **Ticket validation:** `node --test .pi/extensions/subagent/test/uce-11-skill-selection.test.ts .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts` → 54 passed, 0 failed, 0 skipped, 0 cancelled (~10.8s). `node --test .pi/extensions/subagent/test/orchestrator-policy-sec-regressions.test.ts` → 3 passed, 0 failed. Existing UCE-11 selection/mounting, UCE-12 activation/completion/abandonment/restart/history-no-authority, `/skill:<name>` structured denial, and worker guardrail coverage passed unchanged.
- **Limitations:** synthetic policy and host-hook tests only; no real Pi grep/glob tool execution or runtime stub probe, no live model/provider calls, no full suite or quality gate, no timeout edits, no capability grants, no default promotion, and no push. The adaptive path remains an opt-in candidate pending wave2-05 audit coordination and R10 authorized rollout evidence; no unlock/pin preference or silent unlock was added.
- **Metadata reconciliation (today; historical sections above retained):** frontmatter/body status reconciled from stale `completed`/`ready` to canonical `done` matching the recorded implementation/review-fix evidence. Current focused verification on today's working tree: `node --test --test-name-pattern='wave2-09' .pi/extensions/subagent/test/orchestrator-policy.test.ts` -> exit `0`, 2 tests, 2 pass, 0 fail. No approval, default promotion, or live call was added; wave2-13 remains pending approval and wave2-16/17 remain blocked.
