---
id: "wave2-05"
status: done
blocked-by: []
---

# wave2-05: Audit restrictions and separate safety from guidance

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R4
**Blocked by:** None
**Status:** done
**Conflict group:** restriction audit and policy/delegation review (serialize with wave2-06/09/15)

## Scope
Produce a committed inspection register covering every current restriction, injected instruction, mandatory workflow, extension, skill, or command affecting execution, with location, purpose, classification (`essential`/`contextual`/`advanced`/`redundant`/`unjustified`), safety-vs-guidance distinction, evidence, disposition, and owner/test. Retain or tighten safety items (authorization/permissions, host integrity, user-only skill locks, trust boundaries, protected paths, mandatory verification/review/security gates, secret redaction, executed-test/quality gates, worker/sandbox ceilings); change guidance only with recorded evidence and updated tests. Starts read-only; consult the register before policy changes.

## Exclusions
No weakening/removing safety or mandatory checks; no guidance removal without evidence/tests; no static list without enforcement/review ownership; not a general docs copy edit; no capability grants or new privileges.

## Acceptance criteria
- [x] The register enumerates all sources found by repository inspection and classifies each with safety/guidance, disposition, evidence, owner, and test; safety items are retained or tightened.
- [x] Every disposition has an owner/test; every proposed change has before/after evidence and updated focused tests; review cadence is recorded.

## Failure conditions
- Unclassified restriction, safety treated as guidance, weakened/removed safety or mandatory check, guidance removed without evidence/tests, or register lacking enforcement/owner.

## Validation
```sh
node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
node tools/quality-gate.mjs --check rule-table
```
Manual: inspect the register and enumerate repository instruction/runtime sources with read/grep inspection; verify every row's location, evidence, disposition, owner/test, and before/after proof for removals.

## Evidence

### Register, revision, and scope

- **Register:** [`docs/harness/restriction-audit.md`](../../../docs/harness/restriction-audit.md) (16 safety-boundary rows S1–S16, 15 guidance/injected-instruction rows G1–G15, 11 manifest extensions, all 31 skills, 14 user-facing command/script rows). Every row records location, purpose, classification (`essential`/`contextual`/`advanced`), safety-versus-guidance, disposition, owner, and focused test; review cadence (each roadmap phase exit / PR touching owner files) is recorded at the top.
- **Audited baseline:** `b50c9dab25a5c2facccbf56455c29d8e645c15fd` on `w2-guide`; implementation/audit commit `ee5fbfcbd9521a6e31fec3b0f0e4f6ed06d65954` (branch based on `b50c9da`; `node tools/branch-base.mjs` exit `0`: `w2-guide descends from origin/dev (315be72) and carries 16 commits of its own`). This evidence edit is docs-only after the tested code/tree revision.
- **Manual inspection sources:** `AGENTS.md`, `instructions/AGENTS.md`, `REVIEW_GUIDELINES.md`, `.agent/quality.yaml`, `.pi/settings.json`, `package.json` manifest, `docs/harness/extensions.md`, `docs/harness/skills.md`, all 11 extension entry points/registrations, runtime restriction owners (`policy.ts`, `authorization.ts`, `delegation.ts`, `delegation-runtime.ts`, `gate.ts`, `execution-mode.ts`, `skill-registry.ts`, `skill-workflow.ts`, `worker-*.ts`, `workspace*.ts`, `todos.ts`, `git-checkpoint.ts`, `rtk.ts`, `web-search.ts`, `jira`, `onboarding`), and focused test names. No skill lock detection was edited.
- **Safety dispositions:** all safety rows are `retain` (no weakening/removal of authorization, host integrity, user-only skill locks, trust boundaries, protected paths, verification/review/security gates, redaction, executed-test/quality gate, or worker ceilings). Guidance dispositions retain current behavior except the wave2-06 candidate opt-in (G1/G2/G14) with before/after tests; no guidance was removed from the default path.
- **Before/after evidence and tests:** wave2-06 candidate test first failed on the audited tree (`adaptiveGuidance` undefined, candidate wording absent); after implementation it passes and pins opt-in `PI_HARNESS_ADAPTIVE=1` semantics, model-judged wording, cache-stability per config, and unchanged roles/gates/caps. See [wave2-06](2026-12-28-wave-2-adaptive-execution-06-opt-in-adaptive-model-guidance.md) Evidence. R3 prep links ([wave2-03](2026-12-28-wave-2-adaptive-execution-03-benchmark-fixtures-12-categories.md), [wave2-04](2026-12-28-wave-2-adaptive-execution-04-paired-scoring-failed-cells.md), [wave2-14](2026-12-28-wave-2-adaptive-execution-14-offline-three-arm-benchmark-wiring.md)) are references only; no proposed threshold is treated as a commitment and no live result is claimed.

### Validation commands and results

- `node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts` → exit `0`; 281 tests, 281 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo (`duration_ms 52548.254442`).
- `node tools/quality-gate.mjs --check rule-table` → exit `0`; `ok=true complete=true steps=1 required=1 executed=1 passed=1 failed=0 timeout=0` (`elapsed_ms 125`).
- Host load recorded before the focused run: `1.91 1.68 1.04 4/559 2675983`. These were focused offline unit checks, not a full suite or timed profiling run; the other focused command (wave2-06 four-file validation) also exited `0` (312 tests passed) in the same verification pass.

### Limitations

- Static inspection register, not a live benchmark/token measurement; R3 live evidence remains blocked without authorization (`BENCH-01` open). No live model/provider/network call, credentials, or spend occurred.
- No full suite or quality-gate final stage was run; verification used the focused commands above. Skill bodies were audited through the manifest/router/policy contract and docs without editing skill lock detection or skill files. Code/tree revision tested is `ee5fbfc`; only ticket evidence/status docs were edited afterward.
