# Wave 7 — Stabilization and measurement

**Status:** Proposed specification for approval and scheduling, based on `dev` at `71a6ce6`. PR69 implemented and recorded scoped local slices and eight tickets (`wave7-01`–`wave7-08`) at `1d19893`/`384026d`; Wave 7 itself is not approved or scheduled, and no live spend, native host evidence, route change, release decision or initiative status change is implied.

[Roadmap](../../ROADMAP.md#delivery-waves) · [Vision](../strategy/vision.md) · [Post-Wave 6 audit](../strategy/assessments/post-wave-6.md) · [Wave 6 contract](2026-12-29-wave-6-developer-experience.md)

## Objective and decisions

Prevent configuration contents from reaching diagnostics, make intermittent failures diagnosable, and establish what a newcomer can actually verify and what the harness costs. Measure accepted outcomes before optimizing. The first deliverable is a safe configuration warning, not a new diagnostics framework.

**Selected direction:** Stabilize the existing Wave 6 paths. R1 comes first. R2 and R3 can then proceed independently on disjoint files. Start R4 after the R2 investigation is recorded; do not treat an unresolved investigation as a fix. Pin R5 to a stable revision after changes affecting the measurement. R6 is conditional, not a prerequisite for publishing offline findings.

**Assumptions, not approvals:** Existing loaders, test runners, native Pi surfaces and benchmark tools suffice. The repeat limits below are proposed investigation bounds, not production retry policy. A consenting repository owner, native hosts and a live budget may be unavailable. Report those gaps separately; do not substitute fixtures for missing observations.

## Local implementation status (PR69)

`1d19893` landed the local R1 diagnostics fix, R2 diagnostic-capture scaffolding and R3 display-safety fixes; `384026d` recorded ticket evidence including the pinned offline R5 run. Requirements below describe the `71a6ce6` baseline unless a ticket updates it. None of this approves or schedules Wave 7, changes defaults/routes/roadmap initiatives, proves native host support, or closes live measurement.

| Requirement | Ticket | Recorded local status |
|---|---|---|
| W7-R1 | [wave7-01](tickets/2026-12-30-wave-7-stabilization-and-measurement-01-private-delegation-diagnostics.md) | Done locally at `1d19893`: fixed logical-source/failure-class warnings; focused suites pass; no native host or live observation. |
| W7-R2 | [wave7-02](tickets/2026-12-30-wave-7-stabilization-and-measurement-02-bounded-takeover-investigation.md) | Investigation record only: bounded isolated/integrated runs at `1d19893` did not reproduce the historical failure; root cause remains unresolved, not a fix. |
| W7-R3 | [wave7-03](tickets/2026-12-30-wave-7-stabilization-and-measurement-03-display-safety-parity.md) | Done locally at `1d19893`: display-safety parity fixes with documented limits and intentional differences preserved; helpers not consolidated. |
| W7-R4 | [wave7-04](tickets/2026-12-30-wave-7-stabilization-and-measurement-04-real-first-task-verification.md), [wave7-05](tickets/2026-12-30-wave-7-stabilization-and-measurement-05-route-consistency-validation.md), [wave7-06](tickets/2026-12-30-wave-7-stabilization-and-measurement-06-native-host-evidence-reconciliation.md) | Blocked/unrun: fixture tests and route/host reconciliation recorded, but the real first task (`ONB-03`), route approval (`ONB-02`/`ONB-04`) and native host gaps (`ONB-05`) remain open; those initiatives stay Planned. |
| W7-R5 | [wave7-07](tickets/2026-12-30-wave-7-stabilization-and-measurement-07-offline-pinned-pair.md) | Done locally at `1d19893`: pinned offline paired run (two runs/arm, no failed attempts, historical file preserved); size-only observation, no winner, current-token or accepted-change claim. |
| W7-R6 | [wave7-08](tickets/2026-12-30-wave-7-stabilization-and-measurement-08-conditional-acceptance-first-comparison.md) | Blocked: no active live-spend authorization through wave1-09; zero live calls, no acceptance/cost metrics and no `BENCH-01`–`BENCH-03` closure; remains conditional and does not gate offline findings. |

## Requirements and verification

### W7-R1 — Keep malformed delegation configuration private

**Baseline behavior (`71a6ce6`).** On Node `v24.22.2`, a temporary `PI_ORCHESTRATOR_DELEGATION_CONFIG` containing `{"mode":"warn","probe":INERT_7F3A}` returned `INERT_7F3A` in `readDelegationConfig().warnings`; [wave7-01](tickets/2026-12-30-wave-7-stabilization-and-measurement-01-private-delegation-diagnostics.md) landed the local fix at `1d19893`. [readJsonSafe](../../.pi/extensions/orchestrator/delegation.ts) replaces the path but keeps the parser message. [reloadBaseConfig](../../.pi/extensions/orchestrator/delegation-runtime.ts) deduplicates and forwards those strings to `notify` (static trace, not an observed live notification).

**Acceptance.** At the loader, use fixed, bounded messages identifying the logical source and failure class (invalid JSON vs unreadable file). No file excerpts, absolute paths, raw exceptions, stacks or user values may enter the warning, deduplication state or notification. Keep `warnings: string[]`, existing source precedence and trust checks. A bad global layer leaves defaults available; a bad trusted project layer preserves valid global values. Valid layers still apply; an untrusted project file is never read. Missing optional files remain silent and a missing explicit override remains actionable.

**Boundary and check.** Use disposable agent/project directories, synthetic markers in paths and malformed contents, a controlled read error, and a capturing fake UI. Reproduce the old leak first. Assert that an actionable warning exists, neither complete nor partial markers escape, and repeated reloads deduplicate it. Exercise onboarding health and session-cost consumers, not just a redaction helper.

`node --test .pi/extensions/subagent/test/{orchestrator-delegation,onboarding-health,wave6-session-cost-visibility}.test.ts` (Bash; include the loader and notification regressions in these suites).

### W7-R2 — Diagnose takeover delivery without masking failures

**Current behavior.** [Wave 6 integration evidence](tickets/2026-12-29-wave-6-developer-experience-10-integrated-offline-proof-rollback.md) records 7/8 in `takeover-scoped-delivery.test.ts` during the shadow full lane at `51da012`. Truncated diagnostics lost the assertion. A later run passed, as did one isolated run at `71a6ce6` (8/8); the [wave7-02](tickets/2026-12-30-wave-7-stabilization-and-measurement-02-bounded-takeover-investigation.md) bounded investigation at `1d19893` also passed without reproducing the failure; root cause remains **unresolved**, not a fix.

**Acceptance.** Predeclare the revision, Node version, test order, concurrency, load and time limit. Compare at most three isolated invocations and one normal integrated invocation under the [host-load rules](../harness/testing.md). Stop at the first failure or timeout. Preserve the failing test name, sanitized assertion, relevant stack and ordering, exit, count and truncation status before any aggregation. If the assertion is unavailable, mark the evidence incomplete. Never discard a failed run in favor of a later pass.

**Boundary and check.** Use isolated fixtures and the existing runner, not live worker takeovers. Run `node --test .pi/extensions/subagent/test/takeover-scoped-delivery.test.ts`; for the integrated comparison use `node tools/shadow-verification.mjs --stage final_gate --json`. The full lane alone decides the run. Check diagnostic capture with a deliberately failing disposable fixture, including long output and an inert sentinel; the failure must remain nonzero and the marker private.

A confirmed cause requires a deterministic failing regression at the affected boundary, minimal correction and passing replay with unchanged consent and delivery scope. Otherwise report **unresolved** with attempted bounds, observations and a next probe. This completes the investigation record only. Do not extend timeouts, weaken assertions or add automatic retries to obtain green results.

### W7-R3 — Make display safety consistent without forcing identical layouts

**Current behavior.** [Orchestrator provenance](../../.pi/extensions/orchestrator/provenance.ts) and [subagent presentation](../../.pi/extensions/subagent/presentation/redaction.ts) separately handle partial secrets, controls and length limits. Different bounds are not by themselves a defect.

**Acceptance.** Run the same synthetic corpus through both helpers and representative rendered consumers. Include incomplete credentials, URL userinfo, control sequences splitting markers, ANSI/OSC, combining characters, emoji and truncation at a marker boundary. At widths 32 and 80, require no recoverable secret fragments, unsafe terminal controls, broken characters or hidden required actions. Check visible width and plain-text meaning, not byte equality. Preserve each documented limit and intentional styling difference.

**Boundary and check.** Extend the fake-terminal privacy matrix and compare themed and plain output. Document intentional differences; stop on unexplained differences. Do not consolidate helpers unless the checks protect both consumers and the existing cross-extension boundary remains intact.

`node --test .pi/extensions/subagent/test/wave6-accessibility-privacy.test.ts .pi/extensions/subagent/test/presentation/{human-progress,provenance}.test.ts`

### W7-R4 — Demonstrate a verified first task (`ONB-03`) and separate host evidence

**Current behavior.** [First task](../../.pi/extensions/onboarding/first-task.ts) can place a prompt in the editor and report a configured command outcome. Exit zero alone leaves `verified` and `satisfiesOnb03` false. Existing fixtures and partial host observations do not establish the real-repository exit.

**Acceptance.** With consent, a newcomer uses `/onboarding first-task` for a small real change in their own repository without naming skills or roles. Record the task's acceptance condition, actual changed revision or tree, the owning verification result for that same change and what the user saw. The result must distinguish fresh execution from reuse. A prompt, example, unrelated command, stale result or zero executed tests where tests are required cannot prove completion. Missing verification must yield an honest next step. Strict readiness remains separate and explicitly opt-in.

**Boundary and check.** `node --test .pi/extensions/subagent/test/{onboarding-first-task,onboarding-preference-guardrails}.test.ts` with fake UI and isolated homes covers cancellation, trust loss, refused consent and weak evidence. Separately observe the actual native journey above; record blocked if no suitable repository or authorization. Keep task state session-only. No silent writes, paid calls or network access.

For `ONB-02`/`ONB-04`, leave the [route candidate](tickets/2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md) unapplied without separate approval. If approved, manually compare the README first five minutes, onboarding docs and bootstrap behavior for one recommended path. For `ONB-05`, record fresh install, rerun and actionable failure diagnostics in disposable environments on Linux, macOS **or** WSL2, and a devcontainer. Label each native, simulated, failed or unrun; only successful native runs satisfy the host matrix. Do not infer provider access from installation.

### W7-R5 — Refresh fixed overhead offline (`BENCH-01`, `PERF-02`)

**Current behavior.** The [historical pair](../../tools/bench/results/offline/paired-first-request.json) measured 13,073 vanilla versus 28,816 harness request bytes at `05728ad`. These are neither current token usage nor evidence of a better or worse accepted change.

**Acceptance and boundary.** Use the [localhost protocol](../../tools/bench/README.md#offline-paired-first-request-baseline), isolated homes, identical archived fixture and prompt, and two runs per arm. Preserve the historical file. Record commit, tool versions, host load, arm settings, per-run request bytes and component sizes, variation and limitations. Label token estimates explicitly. Reject missing arms, mismatched snapshots, external connections or credential use; do not report a winner from a stub.

```bash
ref=$(git rev-parse --verify HEAD) && out=$(mktemp -d) &&
node tools/bench/offline-paired.mjs --ref "$ref" --runs 2 \
  --work-dir "$out/work" --out "$out/pair.json"
```

Inspect both arms in the resulting JSON, including failed attempts. A dirty checkout is not measured by `git archive`; identify the pinned commit, not uncommitted changes.

### W7-R6 — Gate live comparisons and optimization decisions (`BENCH-01`–`03`)

**Current behavior.** [Live baseline authorization](tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) is outstanding. Offline size measurements cannot close it.

**Acceptance and manual check.** Before any live call, verify recorded owner authorization, allowed provider/model, task set, budget, stop limits and data handling. Without them record **blocked** and make zero calls. If authorized, predeclare acceptance checks, sample sizes and matched vanilla/harness runs using the same model, repository snapshots and comparable host load. Map tasks to every `BENCH-02` category in the [roadmap](../../ROADMAP.md#measurement-p1); mark incomplete coverage explicitly.

Inspect recorded acceptance and check evidence before cost comparisons. Report attempts, failures, acceptance rate, rework and interventions, then median/p95 time, cost, fresh/cache/output tokens and tool/worker counts with denominators and sample limitations. Include unsuccessful work in total cost per accepted verified change; zero accepted changes makes that ratio unavailable. Unknown usage is not zero. Stop on budget exhaustion, mismatched arms or invalid evidence. Recommend `PERF-02`, `PERF-03` or `PERF-05` work only where matched evidence supports it; no automatic promotion.

#### W7-R6 readiness sequence — proposed, not authorized

**Objective.** Demonstrate that a failed or interrupted attempt is as auditable as a successful one before paying for a representative comparison. These gates refine [wave7-08](tickets/2026-12-30-wave-7-stabilization-and-measurement-08-conditional-acceptance-first-comparison.md) for [BENCH-01–03](../../ROADMAP.md#measurement-p1). The status table above describes the recorded PR slices, not later exploratory runs.

**Current evidence (working tree, not a frozen baseline).** The simple pilot finished six cells; the complex pilot stopped on attempt five when worker usage became unknown. Both scopes are closed. The new [isolated runner](../../tools/bench/README.md#isolated-cells) (`--isolated`, isolation `bwrap-workflow-v1`) has offline evidence only. Standalone runner tests passed 223/223 and supplemental tests 18/18. The latest `final_gate` stopped at the 240 s `pi-subagent-tests` limit (10 cancellations, zero assertion failures). This is not a pass or evidence of a particular root cause.

**Decisions vs assumptions.** Preserve historical results without regrading, fail closed on missing evidence, and require separate owner approval for each paid phase. The nine-cell pilot below is a proposed validation design, not an approved sample or spending limit. Reusing an Astra parent with DeepSeek workers would measure a role-split system, **not** satisfy R6's same-model comparison. The owner must select routes before freezing the experiment.

1. **Restore the repository gate (test launcher and CI boundary).** Reproduce the timeout under the [documented load conditions](../harness/testing.md), capture the slow step and cancellations, and distinguish host contention from a reproducible regression. Record the cause or remaining uncertainty and before/after timings. Do not remove coverage, silence cancellations or raise the limit merely to obtain a pass. **Accept** only a complete uncached run with all required steps successful, nonzero test counts and no failures or cancellations on the revision to freeze. Verify with `node tools/branch-base.mjs`, `node tools/quality-gate.mjs --stage final_gate --no-cache` and `node --test tools/bench/supplemental/supplemental.test.mjs`. A standalone pass does not substitute for the gate.

2. **Freeze the framework and pilot (repository and protocol boundary).** Commit the verified framework separately from historical evidence. From a clean checkout record the full commit/tree, Pi and Bubblewrap versions, fixture trees, selected model routes, delegation configuration digest, host-load rule, check definitions, the isolation marker `bwrap-workflow-v1`, the existing generic task timeout and timeout policy. Save `node tools/bench/baseline.mjs --json > "$PLAN"` outside the checkout; verify `node tools/bench/baseline.mjs --check "$PLAN"` before collection. **Accept** when a second generation matches, an altered disposable plan fails validation, and each pilot cell passes the documented `--isolated --dry-run` with its exact route and no provider calls. The plan fingerprint does not replace the revision or route pins. Drift invalidates the freeze; do not silently regenerate it mid-run.

3. **Authorize only the pilot (owner and ledger boundary).** Inspect the single [wave1-09 authorization](tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) against the frozen plan: fresh ID, expiry, scoped paths, arms, tasks, allowed models, nine-cell maximum, token target, per-cell reservation, stop conditions and private evidence handling. No `--grok-review`, controller/manual review requirement or blanket reviewer applies; native reviews run only when a cell's workflow already requests them, with the same accounting and limits. **Accept** when the owner explicitly approves this scope and the runner can reserve each eligible attempt before launch. Verify offline with `node --test tools/bench/run.test.mjs` and inspect the authorization and ledger before the first call. Missing, expired, conflicting or exhausted scope means zero new calls. Resolve historical replay conflicts through supported authorization rules or stay blocked; never delete ledgers, rename cells to evade checks or treat unknown prior usage as zero.

4. **Exercise the nine-cell pilot (live runner boundary, conditional on 1–3).** Use only the supplemental panel: `supplemental-retry-bug`, `supplemental-feature-cache`, `supplemental-audit-redaction`. Run `vanilla`, `current-warn` and `candidate` once each per task, serially in the frozen rotating order, with `--isolated` (`bwrap-workflow-v1`) on every arm. Keep the existing generic task timeout from the task definitions. **Verify manually** after each cell: reconcile reservation, parent and worker identities, resumed-session lineage, usage totals, process exit, raw check result and candidate digests against the saved record. Record failures as attempts. On timeout preserve private evidence; an incomplete capture is unknown, not a partial total. Stop on unknown usage, wrong route, missing evidence, protocol drift or budget stop. No retries, substitutions or intentional extra paid fault injections. **Accept** a completed pilot only with nine distinct reconciled attempts; otherwise publish a sanitized partial matrix distinguishing failed, stopped and unrun cells.

5. **Reconcile outcomes (evidence and reporting boundary).** For every proposed win, reconstruct the exact graded tree, inspect scope, checks and accounting, and reconcile the saved result and candidate digests. Do not require a reviewer for every cell, a controller review step or a manual detached review. Native reviews occur only when a cell's workflow already requests them, with the same accounting and authorization limits; a grader or check pass is not independent approval. **Accept** only completed cells with complete accounting, matching pre/post and reconstructed digests and a passing task check; pending, rejected, mismatched or unreconstructable work is a non-win. Keep raw sessions private and temporary; publish only sanitized counts, reasons and evidence references.

6. **Decide whether to expand (measurement and owner boundary).** Inspect the nine-row reconciliation and R6 metrics above. **Go to a new authorization request only** if all attempts are accounted for, at least one real accepted outcome is reconciled to exact result and check evidence, every claimed win is supported by that evidence and no unresolved measurement defect remains. Otherwise record the blocker and stop. A correct measurement of a failed task is not a measurement defect. Report the cache timeout investigation separately; do not pool timings across protocol versions. The pilot cannot establish a winner or authorize another call.

   **Coverage check:** inspect `node tools/bench/baseline.mjs` against the roadmap categories. The 29 tasks × three arms are 87 planned cells, not 87 coding trials. Separate 11 command-graded tasks, 12 answer probes and six ungraded diagnostics. Before expansion document isolation eligibility and scoring per task, a matched same-model route, sample sizes, treatment of pilot overlap, and fresh scoped authorization for each required task root. Unsupported tasks stay unrun unless a separately validated protocol is approved. No extrapolation from the three complex tasks to complete category coverage.

**Non-goals and risks.** No new execution platform, review workflow, default promotion, release or retrospective repair of the interrupted pilot. The model sandbox can access its selected credentials and host network; use a disposable least-privilege profile, not personal credentials. Redacted patches may prevent exact reconstruction. Unresolved host load, evidence retention, role separation, model choice, budgets and repeat policy must be settled for the applicable phase, not guessed from historical runs.

## Interfaces, constraints and remaining decisions

- Retain existing warning strings as the interface, not their unsafe text. No new config, persistence, event schema, benchmark platform or recovery mechanism. Keep `mode: "warn"`, `adaptiveGuidance: false`, explicit adaptive opt-in and shadow-only planning. No cache reuse promotion, route change, release or roadmap closure by this document.
- Record evidence in existing test, assessment or benchmark records: revision, command or observation, environment, expected vs actual outcome, sanitized evidence and limitations. Separate passed, failed, unresolved and unrun work. Never retain raw profiles, credentials or unsanitized transcripts.
- For a future integrated code change run `node tools/branch-base.mjs` and `node tools/quality-gate.mjs --stage final_gate --no-cache`. Run `node --test tools/bench/supplemental/supplemental.test.mjs` separately. A green gate cannot replace native observations or resolve a missing assertion.
- **Open decisions:** which consenting repository and hosts to use, whether to approve the install route, and whether to authorize a live protocol and budget. None blocked the completed local R1/R3 slices; they still gate R4 route/host work and R6 live comparison. A reproducible takeover cause and the value of consolidating display helpers remain unknown.
