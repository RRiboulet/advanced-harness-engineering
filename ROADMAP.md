# Roadmap

This is the single source of truth for the strategic direction of
`advanced-harness-engineering`. The agreed vision and design principles live in
[`docs/strategy/vision.md`](docs/strategy/vision.md), refined by the
[`51 product decisions`](docs/strategy/product-principles.md). The baseline
investigation is preserved in the
[`2026-12-27 harness assessment`](docs/strategy/assessments/2026-12-27-harness-assessment.md);
current measured evidence and the bounded next experiments are in the
[`2026-12-28 everyday engineering assessment`](docs/strategy/assessments/2026-12-28-everyday-engineering.md).

**Guiding outcome:** make the harness reliable and effective for complex
engineering work first: prioritize correctness, acceptance, regression
prevention, and the ability to complete complex tasks before optimizing time,
cost, and human interventions. Measure success by verified correctness and task
acceptance first, then by cost and elapsed time per accepted, verified change.

## Adaptive phases (effectiveness first)

Work is organized around seven adaptive phases rather than a rigid waterfall:
optimize effectiveness first, then efficiency and experience, escalating process
with task complexity and risk. Phases may overlap, but later-phase capability
work does not substitute for finishing or explicitly deferring `P0` commitments.
Phases 4–6 are strategic destinations; preserve the door for them without
pre-building their infrastructure.

| Phase | Focus | Roadmap initiatives |
|---|---|---|
| **0 — Establish reality** | Finish and consolidate existing work; verify current state with measurements and evidence. | CONS-01, CONS-02, CONS-03, CONS-04, ONB-01, BENCH-01 |
| **1 — Simplify** | One clear path; remove avoidable overhead, conflicting guidance and duplicated process. | ONB-02, ONB-04, PERF-02, PERF-04 |
| **2 — Empower** | Adaptive, risk-aware execution that is measured per accepted, verified change. | BENCH-02, BENCH-03, PERF-01, PERF-03, PERF-05 |
| **3 — Delight** | A trustworthy first experience that ends in useful, verified work. | ONB-03, ONB-05 |
| **4 — Persist** | Persistent outcomes, resumable workspaces and safe continuity (destination). | No active IDs; see product decisions 30–36 |
| **5 — Automate** | Authorized background continuation and end-to-end automation (destination). | No active IDs; see product decisions 8, 15, 34, 38 |
| **6 — Improve** | Continuous, evidence-led improvement including repository intelligence. | INTEL-01, INTEL-02, INTEL-03 |

## Delivery waves

Delivery waves are separate from the seven strategic phases above (the phases
are not renumbered). Waves 3–6 below landed as scoped, reversible implementation
slices; no wave grants approval, default promotion, release, or an initiative
status change, and the roadmap initiative statuses below are unchanged. The
[post-Wave 6 audit](docs/strategy/assessments/post-wave-6.md) informs the
[Wave 7 stabilization and measurement specification](docs/specs/2026-12-30-wave-7-stabilization-and-measurement.md),
which remains **proposed only**: not approved or scheduled. PR69 implemented
and recorded scoped local Wave 7 slices and tickets (`1d19893` code/diagnostics,
`384026d` evidence); no approval, default promotion, release, live spend, native
host evidence or initiative status change is implied.

| Wave | Scope | Status and evidence |
|---|---|---|
| [Wave 1 foundations](docs/specs/2026-12-28-wave-1-foundations.md) | Consolidate reality and complete P0 commitments | P0 items (`CONS-01`–`CONS-04`, `ONB-01`) Done; `BENCH-01` remains In progress. |
| [Wave 2 adaptive execution](docs/specs/2026-12-28-wave-2-adaptive-execution.md) | Opt-in adaptive guidance/context, skill discovery, progress/preferences, benchmark wiring | Integrated offline scope is opt-in only; [wave2-15](docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-15-integrated-same-head-offline-proof-rollback.md) records offline proof on `e738efa`. [wave2-13](docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-13-install-route-decision-candidate.md) install-route candidate remains pending approval (staged/unapplied); [wave2-16](docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-16-authorized-live-three-arm-comparison.md) is blocked (no authorized all-category live evidence); [wave2-17](docs/specs/tickets/2026-12-28-wave-2-adaptive-execution-17-explicit-default-promotion-approval.md) is blocked (no default promotion). |
| [Wave 2.1 direct-first follow-up](docs/specs/2026-12-28-wave-2-1-direct-first-execution.md) | Direct-first advisory guidance, capability-aware bounds, honest model/budget accounting | Offline scope integrated at `e406eb5` (opt-in `PI_HARNESS_ADAPTIVE=1`); [wave21-07](docs/specs/tickets/2026-12-28-wave-2-1-direct-first-execution-07-offline-pinned-proof-and-rollback.md) is done on pinned `e406eb5`. [wave1-09](docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md) and [wave21-08](docs/specs/tickets/2026-12-28-wave-2-1-direct-first-execution-08-optional-authorized-minimal-pilot.md) remain blocked: controlled pilot evidence is partial/mixed and is not a full baseline, matched-set, same-model, or efficiency verdict, nor approval. |
| [Wave 3 production readiness](docs/specs/2026-12-29-wave-3-production-readiness.md) | Veto-first readiness, exact-final-candidate closure, controlled verifier, immutable evidence, `BENCH-03` | Landed at `290a3a0` as opt-in strict verification and independent review closure (`runStrictChange`, strict evidence/readiness); opt-in only, no default proof, release, or promotion. Evidence: [strict readiness](docs/harness/strict-readiness.md), [spec](docs/specs/2026-12-29-wave-3-production-readiness.md), [W3/W4 integration evidence](docs/specs/tickets/2026-12-29-wave-5-native-engineering-workflows-10-integrate-w3-veto-w4-shadow-rollback.md). |
| [Wave 4 incremental verification](docs/specs/2026-12-29-wave-4-incremental-verification.md) | Shadow-first delta planning, per-group closure/fingerprints, trusted storage, exact counts, full uncached fallback | Landed at `f41b1a8` as shadow-only planning (explicit local CLI against the full uncached gate); no reuse, selection, skips, cache writes, or write approvals; full gate authoritative. Evidence: [testing](docs/harness/testing.md), [wave4-10](docs/specs/tickets/2026-12-29-wave-4-incremental-verification-10-integrated-offline-proof.md). |
| [Wave 5 native workflows](docs/specs/2026-12-29-wave-5-native-engineering-workflows.md) | Native adapted skills, evidence-first/design discipline, accountable parent, disjoint delegation, independent proof, blind evaluation | Landed at `3006b06` as native engineering guidance and offline blind protocol (skills/prompts/`AGENTS.md` guidance only, not workflow state or proof); no new workflow store. Evidence: [skills](docs/harness/skills.md), [workflow schema](docs/harness/workflow-schema.md), [wave5-10](docs/specs/tickets/2026-12-29-wave-5-native-engineering-workflows-10-integrate-w3-veto-w4-shadow-rollback.md). |
| [Wave 6 developer experience](docs/specs/2026-12-29-wave-6-developer-experience.md) | Concise progress, fresh/cached transparency, readiness/recovery/cost views, guided first task (`ONB-03`), accessibility/privacy | Landed at `71a6ce6` as developer-experience projections and guided first-task flow (read-only/opt-in surfaces, session-only first task; no store/route/default change). `ONB-03` remains Planned pending a real-repository owning result. Evidence: [onboarding](docs/harness/onboarding.md), [wave6-09](docs/specs/tickets/2026-12-29-wave-6-developer-experience-09-accessibility-privacy-matrix.md), [wave6-10](docs/specs/tickets/2026-12-29-wave-6-developer-experience-10-integrated-offline-proof-rollback.md). |
| [Wave 7 stabilization and measurement](docs/specs/2026-12-30-wave-7-stabilization-and-measurement.md) | Private delegation diagnostics, display-safety parity, bounded takeover investigation, offline pinned pair; gated first-task/route/host/live comparison | **Proposed only; not approved or scheduled.** PR69 local slices (`1d19893`, evidence `384026d`): [wave7-01](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-01-private-delegation-diagnostics.md) done (R1); [wave7-02](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-02-bounded-takeover-investigation.md) investigation record only (R2 root cause unresolved, not a fix); [wave7-03](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-03-display-safety-parity.md) done (R3); [wave7-07](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-07-offline-pinned-pair.md) done (R5 offline pair only; no winner or current-token claim). [wave7-04](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-04-real-first-task-verification.md), [wave7-05](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-05-route-consistency-validation.md), [wave7-06](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-06-native-host-evidence-reconciliation.md) and [wave7-08](docs/specs/tickets/2026-12-30-wave-7-stabilization-and-measurement-08-conditional-acceptance-first-comparison.md) are blocked/unrun: no real first task, route approval, native host matrix or authorized live comparison; no `BENCH-01`–`BENCH-03` or `ONB-02`–`ONB-05` status change. |

Current defaults remain `mode: "warn"` and `adaptiveGuidance: false`; prepared
candidates remain gated on exact `PI_HARNESS_ADAPTIVE=1`; `ONB-02`–`ONB-05`
remain Planned and `BENCH-01` remains In progress.

## Priorities and status

`P0` work must finish or be explicitly deferred before new capability work
starts. `P1` makes the first experience excellent. `P2` makes everyday coding
fast. `P3` improves repository intelligence. Status values are `Planned`,
`In progress`, `Blocked`, or `Done`.

| ID | Priority | Initiative | Status |
|---|---|---|---|
| CONS-01 | P0 | Consolidate outstanding worktrees | Done ([wave1-01](docs/specs/tickets/2026-12-28-wave-1-foundations-01-inventory-preserve-worktrees.md), [wave1-02](docs/specs/tickets/2026-12-28-wave-1-foundations-02-reconcile-stale-worktree-metadata.md), [wave1-10](docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md)) |
| CONS-02 | P0 | Complete Git checkpoint optimization | Done ([wave1-03](docs/specs/tickets/2026-12-28-wave-1-foundations-03-verify-checkpoint-exit-evidence.md), [wave1-10](docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md)) |
| CONS-03 | P0 | Complete shared HTTP deadlines | Done ([wave1-04](docs/specs/tickets/2026-12-28-wave-1-foundations-04-verify-http-deadline-exit-evidence.md), [wave1-10](docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md)) |
| CONS-04 | P0 | Investigate quality-gate runtime | Done ([wave1-05](docs/specs/tickets/2026-12-28-wave-1-foundations-05-reconcile-executed-test-contract.md), [wave1-06](docs/specs/tickets/2026-12-28-wave-1-foundations-06-measure-quality-gate-timeout.md), [wave1-10](docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md)) |
| ONB-01 | P0 | Complete guided onboarding | Done ([wave1-07](docs/specs/tickets/2026-12-28-wave-1-foundations-07-integrate-onboarding.md), [wave1-10](docs/specs/tickets/2026-12-28-wave-1-foundations-10-verify-same-head-integration.md)) |
| ONB-02 | P1 | Establish one canonical installation path | Planned |
| ONB-03 | P1 | Introduce guided first coding task | Planned |
| ONB-04 | P1 | Simplify README and documentation | Planned |
| ONB-05 | P1 | Validate fresh installation environments | Planned |
| BENCH-01 | P1 | Establish vanilla Pi baseline | In progress |
| BENCH-02 | P1 | Establish representative coding benchmarks | Planned |
| BENCH-03 | P1 | Measure cost per verified change | Planned |
| PERF-01 | P2 | Adaptive task execution | Planned |
| PERF-02 | P2 | Reduce fixed context overhead | Planned |
| PERF-03 | P2 | Reduce unnecessary delegation | Planned |
| PERF-04 | P2 | Reduce Git hook overhead | Planned |
| PERF-05 | P2 | Optimize verification caching | Planned |
| INTEL-01 | P3 | Evaluate repository mapping | Planned |
| INTEL-02 | P3 | Improve relevant context retrieval | Planned |
| INTEL-03 | P3 | Share bounded discovery results | Planned |

## Exit criteria

### Consolidation (P0)

- **CONS-01 — Consolidate outstanding worktrees.** All registered linked
  worktrees are classified as merged, intentionally retained, or ready to
  integrate; uncommitted work is preserved in a branch or commit; stale
  worktree metadata is repaired or pruned without deleting recoverable work; the
  remaining active branch inventory is documented and no duplicate installation
  path is introduced.
- **CONS-02 — Complete Git checkpoint optimization.** The combined `rev-parse`
  implementation passes its focused regression tests; semantic parity is
  demonstrated against the baseline on clean, duplicate, dirty, and worktree
  fixtures; paired profiling records at least one fewer launch on an ordinary
  capture with no increase in total per-turn launches; no persistent state cache
  is added.
- **CONS-03 — Complete shared HTTP deadlines.** DNS, redirects, connection,
  headers, bodies, and automatic fallback all consume one monotonic budget;
  caller cancellation wins over fallback; late completions are ignored and
  resources are released; timeout, provider, redirect, and configuration tests
  pass without live provider credentials.
- **CONS-04 — Investigate quality-gate runtime.** The reason for raising the
  `pi-subagent-tests` timeout from 240s to 900s is either removed by a measured
  performance fix or documented with reproducible evidence; the final timeout
  protects against hangs without hiding regressions; the gate fails on empty or
  skipped test suites when the contract requires tests.

### Onboarding (P0/P1)

- **ONB-01 — Complete guided onboarding.** The onboarding extension,
  bootstrap script, tests, and documentation are verified and integrated; fresh
  and existing installations behave as specified; skipped, resumed,
  noninteractive, and conflict paths are covered; the behavior is reachable
  through the documented user entry point.
- **ONB-02 — Establish one canonical installation path.** A new user has one
  clearly recommended install command (with project-local installation
  documented as an intentional variant), no contradictory package-versus-checkout
  instructions, and a clear route from installation to onboarding.
- **ONB-03 — Introduce guided first coding task.** After configuration, a
  newcomer can choose a small real task in their own repository, receive an
  appropriate workflow, and see a verified result without knowing skill names or
  delegation internals.
- **ONB-04 — Simplify README and documentation.** The README leads with the
  first five minutes, keeps advanced setup and contributor details behind
  dedicated links, and the documented commands match tested behavior.
- **ONB-05 — Validate fresh installation environments.** At least Linux host,
  macOS or WSL2, and devcontainer installation checks are recorded for the
  supported path; failures produce actionable diagnostics; unsupported
  platforms are explicitly stated.

### Measurement (P1)

- **BENCH-01 — Establish vanilla Pi baseline.** A reproducible baseline records
  fixed prompt/instruction overhead, setup time, and representative task
  results for vanilla Pi with the same models and repository snapshots.
- **BENCH-02 — Establish representative coding benchmarks.** A committed
  benchmark set covers explanation, typo, single-file bug, regression test,
  cross-file change, refactor, diagnosis, multi-ticket feature, review, resume,
  onboarding, and large-repository work; protocol, versions, failures, and
  limitations are recorded.
- **BENCH-03 — Measure cost per verified change.** Median and p95 wall time,
  fresh/cached/output tokens, monetary cost, worker and tool counts, acceptance
  pass rate, rework, and human interventions are compared per accepted change;
  results drive roadmap decisions rather than raw request counts.

### Performance (P2)

- **PERF-01 — Adaptive task execution.** Task complexity and risk select a
  direct or delegated workflow; small changes can complete without unnecessary
  workers or specs; security and risk-based review remain independently
  enforceable; measured overhead for small tasks is within the agreed budget.
- **PERF-02 — Reduce fixed context overhead.** The default harness overhead is
  measured and reduced from the vanilla Pi baseline without losing required
  safety or workflow guarantees; large strategy documents are routed rather
  than injected into every session.
- **PERF-03 — Reduce unnecessary delegation.** Parent and workers avoid repeated
  discovery; worker launches produce measurable value for the task category;
  budget and settlement policies are explained by evidence rather than assumed.
- **PERF-04 — Reduce Git hook overhead.** Redundant repository identity and
  state queries across checkpoint, review, and Bash hooks are consolidated where
  observation validity is proven; total per-turn Git launches decrease without
  stale review evidence or missed mutations.
- **PERF-05 — Optimize verification caching.** Cache reuse preserves correctness
  across changed trees, environments, and invalidation inputs; cache hit and
  miss costs are measured; unrelated environment changes do not cause
  avoidable full-suite misses.

### Repository intelligence (P3)

- **INTEL-01 — Evaluate repository mapping.** Existing Pi and language-server
  options are compared against a bounded symbol/repository map; adoption is
  based on measured context savings or accuracy gains, not novelty.
- **INTEL-02 — Improve relevant context retrieval.** File and symbol ranking
  uses imports, tests, recent changes, and architectural boundaries; measured
  retrieval quality or token cost improves on representative tasks.
- **INTEL-03 — Share bounded discovery results.** Parent and workers can reuse
  verified discovery facts with provenance and staleness checks, reducing
  repeated reads and searches; sensitive or unbounded transcript content is not
  shared.

## Workflow and evidence

```text
ROADMAP.md
    ↓
GitHub issue
    ↓
/skill:to-spec
    ↓
/skill:to-tickets
    ↓
/skill:implement-spec
    ↓
Verification and benchmark evidence
    ↓
Update ROADMAP.md status
```

- Put the roadmap ID in the specification and issue title, for example
  `ONB-03 — guided first coding task`.
- Record acceptance evidence (commands, benchmark outputs, screenshots or
  observations, limitations) in the issue or specification before marking an
  initiative `Done`.
- Move an initiative to `Done` only when the exit criteria above are met and
  completion evidence is recorded. Other status changes (such as moving to
  `In progress` when work starts or `Blocked` when progress is impeded) are
  allowed without meeting exit criteria. If an initiative is deliberately
  deferred, keep its ID and record why.
- Prefer deepening the existing harness skills and extensions over adding new
  abstractions. Every substantial feature must state which roadmap outcome it
  advances and how it will be measured.
- Keep the original assessment as a historical snapshot. Add a new dated
  assessment rather than rewriting history when assumptions change.
