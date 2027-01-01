# Post-Wave 6 audit and Wave 7 proposal

**Status:** Docs-only snapshot of clean `dev` at `71a6ce6` (branch `docs/post-wave-6-audit`), following the [vision](../vision.md) and [roadmap](../../../ROADMAP.md). Wave 7 is **proposed only**: no approval, schedule, initiative status, default promotion, live spend, or infrastructure change.

## Five lenses

### 1. Privacy (P1) — first actionable work
- **Observation (verified):** At `71a6ce6` on Node `v24.22.2`, `readDelegationConfig` in [delegation.ts](../../../.pi/extensions/orchestrator/delegation.ts) read a synthetic temporary `PI_ORCHESTRATOR_DELEGATION_CONFIG` containing exactly `{"mode":"warn","probe":INERT_7F3A}`; `readJsonSafe`'s `JSON.parse` error returned full `INERT_7F3A` in warnings. [delegation-runtime.ts](../../../.pi/extensions/orchestrator/delegation-runtime.ts) lines 685–691 pass warnings to `ctx.ui.notify`; that propagation was verified statically only. No real secrets were used.
- **Risk:** Invalid JSON in global/env or trusted project config can echo file content or credentials into user-visible warnings/logs.
- **Exit:** Fixed, bounded diagnostics naming source and error class without raw parse source; preserve lower valid layer (global survives invalid project); sentinel tests for global/env and trusted project paths prove `INERT_7F3A` never appears in warnings/`notify`.
- **Dependencies / stop:** None (existing loader/tests only); stop on any sentinel leak or changed valid-config behavior.

### 2. Reliability — Wave 6 ticket 10 transient failure
- **Observation:** In [wave6-10 evidence](../../specs/tickets/2026-12-29-wave-6-developer-experience-10-integrated-offline-proof-rollback.md) at `51da012`, the shadow full gate failed [takeover-scoped-delivery.test.ts](../../../.pi/extensions/subagent/test/takeover-scoped-delivery.test.ts) 7/8 then passed; stored diagnostics were truncated, the failing assertion was not captured. Post-merge isolated `node --test .pi/extensions/subagent/test/takeover-scoped-delivery.test.ts` passed 8/8 once at `71a6ce6`; root cause unknown.
- **Risk:** A load/order-sensitive failure is misread as fixed, and retries hide regression or lost diagnostics.
- **Exit:** Bounded diagnostic plan capturing exact assertion/stack, full relevant output, order, host load, and bounded repeats without wider retries; add deterministic regression once known, or record bounded non-reproduction with logs/limitation.
- **Dependencies / stop:** Ticket 10 logs and existing test runner; run after P1 on disjoint files; stop on retry-as-proof, unexplained failure closed as pass, or discarded evidence.

### 3. Architecture — duplicate redaction and bounds
- **Observation:** [provenance.ts](../../../.pi/extensions/orchestrator/provenance.ts) and [redaction.ts](../../../.pi/extensions/subagent/presentation/redaction.ts) implement display redaction/bounding separately with differing ANSI/control handling (local regex vs `sanitizeAnsiForTui`) and defaults/clamps (120/240-char, minimum 16/40 vs caller-supplied), while sharing partial-secret patterns.
- **Risk:** Secret handling or truncation drifts between progress/provenance and presentation surfaces; premature refactoring changes output.
- **Exit:** Test parity across both modules for secrets/partials, ANSI/OSC/control, Unicode, truncation, and option clamps; document intentional differences or consolidate behind one existing owner only after parity passes.
- **Dependencies / stop:** Privacy exit and W6 privacy fixtures (`W6-R7`, [wave6-09](../../specs/tickets/2026-12-29-wave-6-developer-experience-09-accessibility-privacy-matrix.md)); stop on any unexplained output difference; no new abstraction/store.

### 4. DX — `ONB-03`, `ONB-02`/`ONB-04`, `ONB-05`
- **Observation:** [first-task.ts](../../../.pi/extensions/onboarding/first-task.ts) landed a session-only flow reporting configured command outcomes only; exit-0 keeps `verified`/`satisfiesOnb03` false and the cited evidence does not demonstrate an owning verification result end-to-end ([wave6-08](../../specs/tickets/2026-12-29-wave-6-developer-experience-08-guided-real-first-task.md)); strict readiness remains separate and opt-in, not an alternative. Wave2-13 route stays staged/unapplied; `ONB-02`/`ONB-04` await separate approval. `ONB-05` historical `onb-15` evidence includes Linux PTY and partial devcontainer runs; the current host matrix is incomplete, with macOS/WSL2/devcontainer/provider-auth/live-service cells open.
- **Risk:** Prompt text, example task, or command exit 0 is mistaken for the `ONB-03` result; route/status changes occur without approval; simulation is reported as host support.
- **Exit:** `ONB-03` — real user-repository task ends in owning verification result distinct from prompt/command output, example clearly non-satisfying, consent/redaction intact; strict readiness remains separate explicit opt-in, not an alternative. `ONB-02`/`ONB-04` — only after separate recorded route approval, align one canonical route and README first-five-minutes; otherwise unchanged/Planned. `ONB-05` — record exact Linux, macOS-or-WSL2, and devcontainer native cells with gaps explicit.
- **Dependencies / stop:** Owning gate/readiness outputs and separate route/host approvals; stop on missing approval, command-only/example claim, or simulated host pass; no new UI/store.

### 5. Performance and measurement — historical baseline
- **Observation:** [paired-first-request.json](../../../tools/bench/results/offline/paired-first-request.json) pinned to `05728ad` (historical localhost stub, prompt `Reply with only OK.`) records only historical request bytes — vanilla 13,073 vs harness 28,816 — not provider usage. It is historical, not current HEAD, and not an accepted outcome.
- **Risk:** Treating static request size as current overhead or an efficiency verdict and using it to drive `PERF-02`, `PERF-03`, `PERF-05`, or promotions.
- **Exit:** Token-free offline refresh pinned to a recorded current revision with same protocol, versions, host load, and limitations; then separately authorized `BENCH-01`–`BENCH-03` matched live baseline with acceptance first (same models/snapshots). Decide `PERF-02`/`PERF-03`/`PERF-05` only from measured accepted outcomes; no promotions; Wave 4 stays shadow-only/no reuse absent separate approval.
- **Dependencies / stop:** Existing `tools/bench` runner/gate and separate live-spend authorization ([wave1-09](../../specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md)); stop on missing live authorization, mismatched host/model/revision, unrecorded/poor acceptance, or default/route/schema promotion; no new benchmark platform.

## Prioritized Wave 7 proposal (proposed only)

1. **P1 privacy diagnostics + sentinel tests** — first, independent (exit above).
2. **Reliability diagnosis for `takeover-scoped-delivery`** — after P1; bounded evidence, no retry proof.
3. **Redaction/bounds parity tests** — parallel with 2 on disjoint files; shared refactor waits for parity.
4. **DX exits** — `ONB-03` may proceed after P1/2 on disjoint files; `ONB-02`/`ONB-04` wait for route approval; `ONB-05` waits for host evidence.
5. **Offline pinned benchmark refresh** — token-free after current revision stabilizes; matched `BENCH-01`–`BENCH-03` live baseline only after separate authorization; `PERF-02`/`PERF-03`/`PERF-05` decisions only after measured acceptance.

**Global stop conditions:** sentinel leak, failing/unexplained test treated as pass, output parity regression, `ONB-03` claim from prompt/command/example, simulated host as native pass, unaccepted/unrecorded benchmark, live spend without authorization, or default/route/schema promotion outside approval. No new infrastructure: reuse existing loaders, tests, presentation helpers, onboarding/gate/readiness owners, and `tools/bench`.
