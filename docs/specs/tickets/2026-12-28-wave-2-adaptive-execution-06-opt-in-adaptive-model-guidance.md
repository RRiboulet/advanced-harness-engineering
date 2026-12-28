---
id: "wave2-06"
status: done
blocked-by: ["wave2-05"]
---

# wave2-06: Add opt-in model-judged adaptive guidance

**Parent:** [Wave 2 adaptive execution and Wave 1 remainder specification](../2026-12-28-wave-2-adaptive-execution.md)
**Requirements:** R5
**Blocked by:** wave2-05
**Status:** done
**Conflict group:** shared orchestrator delegation/runtime/prompt tests (serialize with wave2-08/09)

## Scope
Replace always "Delegate by default" guidance with model-judged advice scaling simple/known-file/typo/QA work to direct proportional verification and complex/multi-file/ambiguous/high-risk work to planning, delegation, and independent review/security. Keep candidate opt-in, default mode `warn`, explicit `enforce`/`off`, `/delegation` toggles, direct bypass, roles/capabilities, mandatory safety/verification/review/security gates, and worker ceilings unchanged. No deterministic task router or regex classifier may select workflow/authority; update always-delegate and byte-identical contract tests to pin model-judgment wording and cache-stable static sections per config.

## Exclusions
No deterministic router/classifier execution choice, no forcing workers for simple tasks, no weakening/replacing mandatory checks, no changing explicit `enforce`/`off` semantics, no removing delegation mechanisms/caps, no default promotion before authorized R3 evidence/approval, no policy/auth/gate/quality-gate changes, no model call for guidance selection.

## Acceptance criteria
- [x] Guidance scales by model judgment without deterministic routing; existing turn classification remains advisory only and no always-delegate contradiction remains.
- [x] Tests pin `warn`/`enforce`/`off`/direct/role behavior and cache-stable static sections per config; the candidate stays opt-in and safety gates/ceilings are unchanged.

## Failure conditions
- Deterministic task router/classifier, forced workers for simple tasks, weakened checks/caps, changed `enforce`/`off` semantics, contradictory always-delegate text, unapproved default changes, or guidance selecting via model call.

## Validation
```sh
node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts
```
Manual: inspect mode/direct/role tests and static section hashes; grep guidance for absence of a new deterministic router; link offline R3 prep evidence from wave2-03/04/14 without treating targets as commitments.

## Evidence

### Revision, implementation, and bench interface

- **Revision:** `ee5fbfcbd9521a6e31fec3b0f0e4f6ed06d65954` on `w2-guide` (branch based on `b50c9da`; `node tools/branch-base.mjs` exit `0`: `w2-guide descends from origin/dev (315be72) and carries 16 commits of its own`). This ticket evidence edit is docs-only after the tested code/tree revision. No push, live spend, default promotion, or skill-lock-detection edit.
- **Code:** `.pi/extensions/orchestrator/delegation.ts` adds `ADAPTIVE_GUIDANCE_ENV = "PI_HARNESS_ADAPTIVE"`, an optional `DelegationConfig.adaptiveGuidance` (default `false`, loaded in `readDelegationConfig` only when the env value trimmed is exactly `1`), model-judged wording in `formatDelegationSection` (no `Delegate by default`/always-delegate, no forced coder override), an optional `adaptive` path in `formatModeDirective`, and adaptive disabled-role notes in `formatTurnDirective`. Default/`warn` guidance, explicit `enforce`/`off`, `/delegation` toggles, direct bypass, roles/capabilities, turn classification (advisory only), discovery budgets, completion/review/security gates, and worker ceilings are unchanged. No deterministic router, execution-choice classifier, or guidance model call was added.
- **Docs/interface for bench:** candidate arm is opt-in with `PI_HARNESS_ADAPTIVE=1` (unset/any other value keeps current guidance), wired for the online/offline runner as harness arm default plus `--env PI_HARNESS_ADAPTIVE=1` (e.g. `node tools/bench/run.mjs --state candidate --tasks <tasks> --models <model> --env PI_HARNESS_ADAPTIVE=1`); recorded in cell results. Documented in `tools/bench/README.md`, `docs/harness/extensions.md`, and [restriction audit](../../../docs/harness/restriction-audit.md); `tools/bench` code is unchanged and wave2-14 owns three-arm wiring. The flag is advisory only, never authority, and this evidence makes no live acceptance/efficiency claim or target commitment.

### Test-first and validation evidence

- **Red (before implementation):** `node --test --test-name-pattern="wave2-06" .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts` → both tests failed: unit test `adaptiveGuidance` was `undefined` instead of `false`; runtime test candidate section lacked `Model-judged guidance` and still contained `Delegate by default`.
- **Targeted green:** same command after implementation → exit `0`; 2 tests, 2 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo (`duration_ms 4913.495149`).
- **Ticket 06 validation:** `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts .pi/extensions/subagent/test/authorization/uce-09-delegation-and-workflow-compatibility.test.ts` → exit `0`; 312 tests, 312 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo (`duration_ms 48790.937018`).
- **Focused audit validation:** `node --test tools/quality-gate.test.mjs .pi/extensions/subagent/test/orchestrator-policy.test.ts .pi/extensions/subagent/test/orchestrator-delegation.test.ts .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts` → exit `0`; 281 tests pass; `node tools/quality-gate.mjs --check rule-table` → exit `0`. Host load recorded before focused run: `1.91 1.68 1.04 4/559 2675983`; no full suite or profiling was run for this ticket.
- **Static-section hashes (SHA-256, `formatDelegationSection` with default `warn` config):** default `2dc8e7d3c9aaf60690c3104ece597e1cf1be66d3537d649e91974edd2b85b9ef` (2347 chars); adaptive candidate `5f23fb741c620b5240a0127a274d1eecad841f136d3e5088b3ff985ee855627d` (2866 chars). Tests pin both as byte-identical across all six turn modes per config; adaptive directive hashes across modes: security `730d5beff1ae66ce5d7816d897b854b83227f14810255ae73b58b7b4e50435c6`, review `f1d093950e505d24a0a41f7eb8ba77aaedad68000cd0222c0a81d6979b740289`, debug `768bbf4a169e97472e39ef50a37c73627f06089b019133ea62fcfc9b74858263`, implement `cfc1858c9afbf8ef3b32bbb72433b70b4a74655a2f7e5fef8cfc51cf0b701a3b`, quick-fix `77a28f0ad60abb0af87c380394edafcac41ae09c80df9600e2db7d0c8935a573`, qa `517e716be0372d926aa7d0d4e3017bf90b1d6ea0edc07c35f24cd0fed3ac223a`.

### Limitations

- No R3 task/protocol/live evidence exists yet on this branch; offline prep tickets [wave2-03](2026-12-28-wave-2-adaptive-execution-03-benchmark-fixtures-12-categories.md)/[wave2-04](2026-12-28-wave-2-adaptive-execution-04-paired-scoring-failed-cells.md)/[wave2-14](2026-12-28-wave-2-adaptive-execution-14-offline-three-arm-benchmark-wiring.md) remain pending/referenced without claiming acceptance or treating proposed thresholds as commitments. Candidate stays opt-in with no promotion.
- No full suite, live model/provider/network call, credentials, or default change occurred; tests ran before this docs-only evidence edit so the tested code is exactly commit `ee5fbfc`.
