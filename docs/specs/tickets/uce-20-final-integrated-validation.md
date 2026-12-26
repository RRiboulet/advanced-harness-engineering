---
id: "uce-20"
status: completed
blocked-by: ["uce-19"]
---

# uce-20: Run final post-cleanup integrated acceptance

**Parent:** [Unified capability execution and context architecture](../2026-12-22-unified-capability-execution-and-context-architecture.md)
**Requirements:** Q1–Q29; migration §7.8 and final §10 verification after uce-19.
**Status:** completed — post-cleanup acceptance ran offline on the final `feat/uce` cleanup head `b23f8ba` with real installed Pi 1.10.0 parent/RPC worker artifacts, all focused UCE suites, and the full final gate passing. Live remote-provider telemetry and real external mutations remain `not_run` by scope.

## What to build
Complete the final integrated acceptance record on the post-cleanup implementation. Re-run the new public-seam regressions and relevant existing suites, inspect real artifacts, and prove that cleanup removed legacy authority without changing any agreed requirement.

## Scope
- Exercise a real parent/RPC worker across direct/nested calls, explicit scoped grants, live policy/mode changes, disconnect/recovery, minimal briefs, and eligible/workflow-scoped skills.
- Inspect real serialized catalog/context/cost artifacts and capture actual provider cache/usage telemetry where available; preserve `unknown`/`not_run` honestly and never assume cache sharing or a hit-rate target.
- Verify uce-18's migration-release warnings/conversion evidence predates uce-19 cleanup, then verify legacy inputs and overrides cannot authorize and no dual fallback remains.

## Exclusions
No real credentials or external mutations, live CI cache threshold, fabricated zero/hit rate, new decision owner, or treatment of an unrun manual observation as passing. Section 8 proposals remain optional unless independently required by Q1–Q29.

## Acceptance criteria
- [x] Every Q1–Q29 boundary/check has linked passing evidence or an explicit `not_run`; required real-worker, cache-artifact, migration, and failure-case observations are not silently waived.
- [x] **Cross-task/run replay:** once/session/worker grants and deltas replayed across tasks, runs, compaction, and restart cannot amplify or repeat authority; duplicate deltas suppress, completed grants stay consumed, and old skill unlocks remain inert.
- [x] **Unknown read-only ceiling:** untrusted unknown external calls with approval present deny before side effects in explicit review and plan; user-trusted read-only calls still follow normal mode/trust/repo policy.
- [x] Real worker policy/grant/recovery behavior, stable prefix/catalog bytes, recorded structural rebuilds, measured-or-unknown cache/cost accounting, and all §5 failure cases reconcile across parent/worker/task/attempt records.
- [x] Pre-cleanup warning/conversion evidence is linked, post-cleanup legacy authority is absent, existing user workflows remain available, and the final quality gate passes with failures kept visible.

## Final post-cleanup integrated acceptance evidence (2026-12-23)

### Release / cleanup ordering

- Migration release `v5.0.0` exists before cleanup: PR #9 merge commit `6ea0c890b51c140ea3cd835459e7127dcdb7918d` on `main`/`dev`, annotated tag `v5.0.0` pushed (`393ae987…` tag object), release commit `04ff1cf` with breaking/migration `CHANGELOG.md` entry and `package.json` 5.0.0 parity.
- Pre-cleanup warning/conversion evidence is recorded in [uce-18](uce-18-pre-cleanup-integrated-validation.md) (earlier commit `d3dd354` tree / v5.0.0 release): legacy `PI_ALLOW_CAPABILITIES`/`PI_SUBAGENT_CAPABILITIES` warnings, `/permissions migration` report, reviewed exact conversion, WorkerGrant channel, `/gate override` audit, and workflow reactivation were observed before deletion.
- Cleanup landed on `feat/uce` at `b23f8ba` (`refactor(orchestrator): remove retired legacy authority paths`) after the release. Post-cleanup source/API audit finds no legacy parser/migration/override-tool exports: `PI_ALLOW_CAPABILITIES`/`PI_SUBAGENT_CAPABILITIES` are only scrubbed defensively from child environments, no production module reads them as authority, and `orchestrator_override` is not registered.

### Commands and outcomes on final tree

- `node --test --test-concurrency=1 .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts` with `UCE18_EVIDENCE_DIR=/tmp/uce20-evidence` → **10 passed, 0 failed** (real installed Pi parent, real RPC workers, offline provider, relayed usage/cache/cost fields, recovery, replay, and post-cleanup legacy inertness). Artifacts written under `/tmp/uce20-evidence`: `parent-catalog-context.json` (`a7e4c6f7…`), `real-rpc-direct.json` (`52b6f1e5…`), `real-rpc-live-policy.json` (`1fb2f02e…`), `real-rpc-disconnect.json` (`e32db17d…`), `real-rpc-recovery-allow.json` (`897c405d…`), `real-rpc-recovery-deny.json` (`340da480…`), `real-rpc-unknown-usage.json` (`81395671…`), `replay.json` (`79b99f9a…`), `unknown-readonly-review.json` (`ec666b72…`), `unknown-readonly-plan.json` (`a215085b…`), `worker-once-restart-replay.json` (`403f1f1f…`).
- `node --test --test-concurrency=8 .pi/extensions/subagent/test/uce-*.test.ts` → **192 passed, 0 failed, 0 skipped** (all UCE implementation/security/remediation regressions including UCE-19 cleanup tests and post-cleanup UCE-17/18 scenarios).
- `node --test .pi/extensions/subagent/test/usage.test.ts .pi/extensions/subagent/test/runtime-usage-accounting.test.ts .pi/extensions/subagent/test/runtime-usage-reporting.test.ts .pi/extensions/subagent/test/session-cost-usage.test.ts .pi/extensions/subagent/test/worker-context-bootstrap.test.ts .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts .pi/extensions/subagent/test/orchestrator-policy.test.ts` → **56 passed, 0 failed** (Q28 baselines/deduplication/unknowns, Q15/Q23 workflow/context checks).
- `node tools/quality-gate.mjs --stage final_gate --keep-going` → exit 0; all eight checks passed on tree hash `f62bc53298afc4489b54587c48b4523f0829b3d5ebcc900ba9eddcf47fdd3da3` (`pi-subagent-tests`: 1,996 passed, 0 failed, 0 skipped; `rule-table-tests`: 49 passed; `tools-tests`: 104 passed; lint/validate/self-test all passed). This later ticket-only evidence edit does not change code/tests; `git diff --check` and `git status --short` were clean after the gate.
- UCE-19 red→green remains recorded in [uce-19](uce-19-remove-legacy-authority-paths.md): focused red 2 failures before removal, green 19 focused tests, doc links resolve, and full extension suite green.

### Real-artifact observations

- **Real RPC direct/nested worker:** worker/run/task `2171ae98-e82c-4664-87b3-636675f3086c`, parent `session:uce18-real-direct`; measured offline provider usage input 460, output 52, cacheRead 184, cacheWrite 46, promptTokens 690, cacheHitRate 0.26666666666666666, cost 1.1800000000000002, turns 4, `incomplete: false`.
- **Live policy delta on busy worker:** worker/run/task `477b2a20-9b1a-4d1c-87e3-8a1860aac24f`; one permission delta, worker delta audit/message count 1/1, measured usage promptTokens 990, cacheRead 264, cacheWrite 66, cost 1.6800000000000002, turns 3, `incomplete: false`.
- **Disconnect/reconnect:** rejection `worker-policy-unavailable` (`source: worker`), reconnect recovered, measured usage promptTokens 348, cost 0.52, turns 4, `incomplete: false`.
- **Bounded recovery/takeover:** deny path spawned 2 processes, 1 takeover prompt, 0 takeover calls, final `denied`; allow path spawned 2 processes, 1 takeover prompt, 1 takeover call, final `executed`.
- **Parent catalog/context:** installed Pi 1.10.0, system prompt SHA-256 `7e93c1692872934f833b89a1963a341a0519a78c39b2b4429dbb53c17ec63e51`, tool schema SHA-256 `aa5fbaa87f1e79e4d727aa3bd9a3c9ae8ba6fcc7491fef458cbd97c1dba71508`, permission delta request counts `[0,1,1,1]`; structural rebuild recorded once for `catalog-structure-version-change` (1→2) at fixed clock `1800000000000` with identical prefix SHA-256 before/after.
- **Unknown usage:** missing provider `output` remained `null` with `incomplete: true` and warnings (never fabricated zero).
- **Cross-task/run replay:** once race allowed 1 of 2, session grant reused after `session_tree`, cross-run/cross-parent replay denied (`Worker grant worker mismatch.`), duplicate delta suppressions recorded before/after compaction/restart, consumed worker once grant replay denied after child restart (`replayedSerializedResponseDenied: true`, `restartedBranchReplayDenied: true`), historical skill unlock blocked (`historicalSkillBlocked: true`).
- **Unknown read-only ceilings (review + plan):** direct engine and parent/worker seams denied unknown calls with `mode-denied` (`source: mode`), `approvals: 0`, `sideEffects: 0`; untrusted read-only declarations denied; after user trust typed read-only was allowed; repo deny overrode with `permission-denied` matched rule `rule:uce18-deny-read`.

### Q1–Q29 coverage map

| Requirements | Passing evidence / status |
|---|---|
| Q1–Q4, Q7–Q9, Q11–Q18 | `uce-01`–`uce-06`, `uce-14`, `uce-16`, `uce-17`, `uce-18`, `uce-19` focused suites above; security follow-up tests in the full gate |
| Q5, Q19–Q21 | `uce-07`, `uce-08`, `uce-18` real RPC recovery/review/plan evidence above |
| Q6, Q10, Q22–Q23 | `uce-04`, `uce-06`, `uce-09`, `uce-11`, `uce-12`, `uce-17`, `uce-18`, `uce-19` suites above; workflows remain `/gate`, `/delegation`, `/permissions`, `/mode`, `/skill-workflow`, `subagent_*` |
| Q24–Q26 | `context-delta-delivery`, `orchestrator-context-deltas`, `uce-14`, `uce-18` catalog/prefix/rebuild artifacts above |
| Q27 | `uce-10`, `uce-18` real worker brief/loadout artifacts |
| Q28–Q29 | `usage`, `runtime-usage-*`, `session-cost-usage`, `uce-15`, `uce-16`, `uce-18`, `uce-19` accounting/workflow rerun above; missing fields stay unknown |
| Manual/live checks | `not_run`: live remote-provider cache/usage telemetry, real external Jira/GitHub mutations, live CI cache-hit threshold (excluded by scope; never inferred as a hit or pass) |
