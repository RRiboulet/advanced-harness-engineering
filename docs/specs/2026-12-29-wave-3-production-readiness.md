# Wave 3 production readiness for adaptive execution

**Status:** Docs-only contract based on `e406eb5` plus the preserved dirty
working tree (uncommitted ticket edits and untracked pilot evidence); not
implementation, tickets, release approval, or a default change. It builds on
the [research note](../strategy/incremental-verification-and-review.md),
[Wave 2](2026-12-28-wave-2-adaptive-execution.md),
[Wave 2.1](2026-12-28-wave-2-1-direct-first-execution.md), the
[vision](../strategy/vision.md), [`ROADMAP.md`](../../ROADMAP.md) `PERF-01`/
`BENCH-03`, and [wave21-08 evidence](tickets/2026-12-28-wave-2-1-direct-first-execution-08-optional-authorized-minimal-pilot.md).
Sibling contracts: [Wave 4](2026-12-29-wave-4-incremental-verification.md) owns
incremental verification, [Wave 5](2026-12-29-wave-5-native-engineering-workflows.md)
consumes these readiness vetoes, and [Wave 6](2026-12-29-wave-6-developer-experience.md)
presents readiness read-only. It proposes an opt-in strict path; it adopts
nothing and authorizes no release, default flip, or live spend.

## Objective

Define how an adaptive delegated change becomes trustworthy for production
under `PERF-01` and measurable under `BENCH-03`: mandatory independent closure
of blocking findings against the exact final patch (including untracked
content and policy), verification through a controlled verifier without
granting a reviewer arbitrary shell, immutable reproducible local evidence
separate from sanitized diagnostics, progress/stall/spend controls without
arbitrary review timeouts or weakened safety, and a veto-first readiness report
that keeps readiness, release approval, and the default `warn` mode distinct.
The final security pilot is a permanent regression scenario.

## Verified behavior vs decisions and assumptions

**Observed at `e406eb5` plus working-tree/untracked evidence (dirty evidence is not committed at `e406eb5`):**

- **Defaults and finding semantics.** `DEFAULT_DELEGATION_CONFIG` in
  `.pi/extensions/orchestrator/delegation.ts` is `mode: "warn"`,
  `adaptiveGuidance: false`. `warn` guidance is advisory; `enforce` carries
  the hard gates. In `review-findings.ts`, open `P0`–`P2` findings block, open
  `P3` findings do not (`findingIsBlocking` is `disposition === "open" &&
  severity !== "P3"`), severity cannot be downgraded, `fixed`/`disproved`
  need supporting evidence, and only explicit user acceptance
  (`--accept-findings <id>... -- <reason>` or `/gate override <reason>`)
  defers risk. Overrides are user-triggered and recorded in gate verdicts.
- **Revision/closure gap.** `reviewRevision` in `review-findings.ts` hashes
  `HEAD`, porcelain status, and `git diff HEAD`. Untracked files contribute
  only status text, so edits inside an untracked file do not change the
  digest. The ledger preserves original evidence/revision and blocks on open
  findings, but `fixed`/`disproved` is not bound to a final whole-candidate
  fingerprint and is not revalidated when later edits change the patch.
- **Verifier/reviewer boundary.** `verify.ts` qualifies weak commands,
  zero-test output, unavailable/truncated/timed-out runs; its qualified/
  inconclusive statuses (`timed-out`, `truncated`, `unavailable`,
  `weak-command`, `inconclusive`) are fail-open in the existing settlement gate
  (never `passed`); `failed` still blocks. Reviewer and
  `security-reviewer` roles are read-only under the policy shell ceiling; in
  the final pilot the reviewer's shell checks were denied, so it could not
  run the focused tests itself.
- **Proof and artifact gap.** `tools/quality-gate.mjs` hashes `HEAD`, staged,
  unstaged, and untracked content (files, symlinks, submodules) per Git
  directory and caches per-worktree receipts. Its global tree hash is safe
  invalidation, not final signoff. `tools/bench/supplemental/supplemental.test.mjs`
  exists but is absent from `.agent/quality.yaml`, so a green `final_gate`
  alone does not prove supplemental coverage.
- **Wave21-08 final security pilot (uncommitted working-tree evidence).** The
  final audit-redaction candidate passed its automated check (6/6 tests,
  `302.1 s`), but the independent
  `security-reviewer` returned **blocked** with open `SR-001` P2 (prefixed/
  compound sensitive-key redaction bypass) and `SR-002` P3 (trailing
  punctuation swallowed). The parent fixed files afterward without
  re-invoking the reviewer, so there is no final signoff. The stored diff is
  textually applicable but not functionally reproducible: sanitization
  replaced source/test tokens with `[REDACTED]` (regex prefix and test values),
  so `node --check`/tests fail from that shareable artifact.
- **Progress/stall/spend.** `subagent/status.ts` classifies stalls for display
  only; `context-delta.ts` emits bounded progress deltas; subagent usage and
  `tools/bench` authorization ledgers track known/unknown usage, reservations,
  soft stops, and overruns. The same working-tree pilot evidence includes a
  `420.13 s` `SIGKILL` timeout after an automated check pass with an incomplete
  review and no report (`usage-unknown`, resumed-session capture uncertainty);
  no timeout increase is an accepted remedy.
- **BENCH-03 limit.** Pilot cells record acceptance first, models, no-worker
  rate, calls, tokens, and cost, but mixed-model/unknown cells are not
  same-model evidence, and partial or corrupted-artifact pilots cannot yield
  a cost-per-verified-change claim.

**Decisions (this spec):** the strict path is new, explicit, and opt-in;
safety, correctness, mandatory review, and verification are absolute vetoes;
signoff binds every blocking finding and verification claim to the exact final
candidate including untracked content, base, and policy; the controlled
verifier executes only declared commands and never gives the reviewer shell or
write access; reproduction uses an immutable local artifact, never redacted
diagnostics; time/stall/spend stops never clear findings or disable safety;
`P0`–`P2` blocking, `P3` non-blocking, no-downgrade, and explicit user override
semantics are preserved; readiness, release, and default promotion remain
separate.

**Assumptions (revisitable):** trusted local storage under the user/Git
directory is available and untrusted workers cannot populate it; verification
commands live in trusted profile/config data; an incomplete review can pause,
resume, or escalate instead of being killed by an arbitrary wall cutoff;
strict execution stays offline in this wave without separate recorded live
authorization; unknown usage/models/outcomes stay `unknown`, never zero or
proof.

## Requirements and verification

Extend the named existing suites with the new cases after implementation. Each
command below is concrete, offline, and runnable; manual checks are explicit.

### W3-R1 — Independent blocking-finding closure against the exact final candidate

- **Acceptance:** One candidate identity binds base revision, `HEAD`, staged
  and unstaged tracked changes, actual bytes/modes/symlinks of every untracked
  file (including edits to an existing untracked file), deletions, and the
  policy/verifier config version. Every open `P0`–`P2` finding must be
  revalidated against this exact identity by an independent reviewer (or
  controlled-verifier attestation bound to it); a finding fixed only on an
  earlier revision is stale and blocking. Missing accounting, prior-revision
  evidence, incomplete report, timeout, truncation, unavailable run, or
  attempt cap leaves it open. `fixed`/`disproved` names evidence bound to the
  final identity and is invalidated by any later mutation. Open `P3` stays
  non-blocking and visible; severity cannot be downgraded; only explicit user
  acceptance through the existing trusted channel may defer exact ids. Self
  review and `warn` text never close findings.
- **Failure:** status-only untracked identity; earlier-revision fix accepted
  on the final patch; later edit still treated as signed; model/reviewer
  downgrades or clears a finding; `P3` auto-blocking or blockers downgraded to
  `P3`; timeout/truncation/attempt cap treated as fixed; widened/implicit
  override; self-review or warn-only signoff; policy/base change reusing old
  closure.
- **Test boundary:** `review-findings.ts`, delegation review settlement,
  candidate-identity helper, review tests; preserve `P3`/override behavior.
- **Verify:**
  ```bash
  node --test .pi/extensions/subagent/test/review-continuity.test.ts \
    .pi/extensions/subagent/test/review.test.ts \
    .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts
  ```
  Manual: in a disposable copy change tracked and untracked files (including
  untracked bytes without status changes), confirm identity changes and old
  closure is rejected; compare with `git status --porcelain=v1 --untracked-files=all`.

### W3-R2 — Controlled verifier without reviewer arbitrary shell

- **Acceptance:** The strict controller runs only declared verification
  commands (fixed executable/argv or command spec, cwd, timeout, bounded
  output, expected tests/pattern) in a clean controlled environment with a
  minimal environment digest, isolated temp/home and no ambient credentials,
  against a disposable copy that cannot mutate the retained patch/cache. The
  reviewer receives an attestation naming command/config digest, candidate
  identity, exit/status, output digest, and a bounded redacted excerpt. It may
  request only named checks through the controller, never general shell,
  arbitrary commands, secrets, or writes; its read-only role ceiling stays.
  Undeclared commands, path/symlink escapes, injection, workspace mutation,
  and untrusted result publication are rejected. Any non-pass status
  (`timed-out`, `truncated`, `unavailable`, `weak-command`, `inconclusive`,
  non-zero exit, missing expected tests) is `unverified`, never `passed` or
  finding closure.
- **Failure:** granting reviewer `bash`/ordinary shell; running reviewer-authored
  commands; inherited secrets; verifier mutating patch/workspace; unbound
  output accepted; timeout/zero-test/weak output treated as pass; weakening
  roles/policy to make verification succeed; claiming an OS sandbox without
  isolation.
- **Test boundary:** `verify.ts`, `policy.ts`, worker authorization and
  delegation tool ceilings, strict controller/environment handling.
- **Verify:**
  ```bash
  node --test .pi/extensions/subagent/test/orchestrator-verify.test.ts \
    .pi/extensions/subagent/test/orchestrator-delegation.test.ts \
    .pi/extensions/subagent/test/orchestrator-policy.test.ts \
    .pi/extensions/subagent/test/authorization/worker-guardrails.test.ts
  ```
  Manual: run a declared check through the controller and confirm only its
  bounded attestation reaches the reviewer; attempt an undeclared command and
  reviewer shell use and confirm denial without policy widening; confirm the
  retained tree hash is unchanged afterward.

### W3-R3 — Immutable reproducible artifact vs sanitized diagnostics

- **Acceptance:** Retain one write-once local artifact for the exact final
  candidate: base revision, candidate identity, full patch bytes for tracked
  and untracked files (new files, deletions, modes, symlink targets), file
  hashes, declared command specs, runtime/tool/policy versions, environment
  digest (no raw secrets), load observations, and verdicts. Re-applying it to
  the recorded base in a clean disposable checkout must reproduce the identity
  and focused verification result. Reviewer/verifier cannot rewrite or delete
  it; storage is trusted and permission-restricted with no credentials.
  Produce a separate bounded redacted diagnostic artifact for sharing/logs;
  it must contain no secrets and is explicitly not a replay source. Validate
  artifact integrity before reuse; reject and quarantine-report corrupted,
  truncated, mismatched, or stale artifacts; never silently repair them. A
  redacted diff must never source a patch (as with the final pilot's corrupted
  saved diff).
- **Failure:** using a redacted diff as patch source; omitting untracked/binary/
  symlink/mode content; storing credentials or raw environment values; mutable
  or verifier-chosen artifacts; trusting stale receipts; accepting corrupt
  artifacts; treating sanitized diagnostics as authoritative.
- **Test boundary:** quality-gate hash/receipt integrity, review/RPC redaction
  helpers, strict artifact store and replay/quarantine tooling; reuse trusted
  local stores.
- **Verify:**
  ```bash
  node --test tools/quality-gate.test.mjs \
    .pi/extensions/subagent/test/orchestrator-redaction-review.test.ts \
    .pi/extensions/subagent/test/rpc/rpc-stream-redaction.test.ts \
    .pi/extensions/subagent/test/review.test.ts
  ```
  Manual: retain an artifact containing a new untracked file, replay it in a
  disposable copy, and confirm identity/checks reproduce; corrupt a byte or
  attempt overwrite and confirm rejection; inspect the sanitized diagnostic
  for secret absence and confirm it cannot apply as the patch.

### W3-R4 — Progress, stall, and spend without arbitrary review timeout

- **Acceptance:** Emit bounded, redacted milestones for review dispatch,
  candidate pinning, verification start/result, each finding opened/
  revalidated/closed/blocked, stall detection, budget reservation/commit, and
  stop/escalation. Progress reflects useful work (edits, verification,
  findings), not turn count alone. Enforce explicit user-authorized token,
  time, worker, and stall budgets with preflight reservations, known/unknown
  usage (unknown never zero), truthful overrun flags, and cancellation/
  escalation that preserves artifacts and resumable state. No arbitrary
  wall-clock review deadline may kill or clear a review; process/tool timeouts
  remain safety boundaries yielding `unverified`, never closure. Do not raise
  a timeout to hide a stall or disable review, verification, authorization,
  redaction, or worker ceilings to finish faster. A stop records reason,
  unrun work, and `unknown` usage and never counts as passing review.
- **Failure:** fixed review timeout decides pass/fail or clears findings;
  timeout increase as remedy; killed review loses findings; unknown usage zero/
  hidden; starting beyond a soft stop; unbounded spend; safety/review disabled
  to avoid stall; progress leaks secrets or only shows raw logs; stop destroys
  evidence or cannot resume.
- **Test boundary:** `status.ts`, human-progress/context-delta events, usage
  and bench authorization ledgers, strict budget/progress handling; keep
  existing default stall display unless strict profile is selected.
- **Verify:**
  ```bash
  node --test .pi/extensions/subagent/test/status.test.ts \
    .pi/extensions/subagent/test/human-progress.test.ts \
    tools/bench/run.test.mjs \
    .pi/extensions/subagent/test/bench.test.ts
  ```
  Manual: inspect a stopped synthetic run's `model-stop.json` and ledger for
  unknown usage, unrun work, and preserved state; drive a synthetic stalled/
  over-budget strict run and confirm milestones/escalation and that no finding
  was cleared; inspect redacted bounded progress output.

### W3-R5 — Veto-first readiness report and preserved semantics

- **Acceptance:** The strict report has ordered gates: (1) correctness/
  acceptance, (2) safety/security and policy ceilings, (3) mandatory
  independent review plus blocking-finding closure on the exact final
  candidate, (4) reproducible verification proof, then (5) efficiency/cost
  (`BENCH-03`). Any absolute failure, missing proof, stale/corrupt artifact, or
  unknown required result is a **veto**: report `not ready` and omit efficiency
  rankings; speed/cost never offsets a veto. A passing report names exact
  candidate identity, profile/policy version, artifact digest, commands/
  results, coverage, limitations, and unresolved non-blocking `P3` findings.
  Explicitly separate strict-profile **readiness**, **release** approval, and
  default **promotion**; this spec grants neither. Keep production defaults
  `mode: "warn"`, `adaptiveGuidance: false`; the strict path is opt-in only.
  Preserve `P0`–`P2` blocking, `P3` non-blocking, no-downgrade, and explicit
  user override semantics.
- **Failure:** efficiency ranking after a failed safety/correctness gate;
  averaging vetoes; claiming release/default promotion from readiness; flipping
  `warn` or implicitly enabling strict mode; hiding unrun/unknown work or open
  findings; treating warn guidance as enforcement; changing `P3`/override
  semantics; omitting identity/policy/artifact digest.
- **Test boundary:** strict report generation/rendering, gate/delegation/bench
  summary tests; additive report data only.
- **Verify:**
  ```bash
  node --test .pi/extensions/subagent/test/orchestrator-gate.test.ts \
    .pi/extensions/subagent/test/review-continuity.test.ts \
    .pi/extensions/subagent/test/orchestrator-delegation.test.ts \
    tools/bench/run.test.mjs .pi/extensions/subagent/test/bench.test.ts
  grep -n 'mode: "warn"\|adaptiveGuidance: false' .pi/extensions/orchestrator/delegation.ts
  ```
  Manual: render reports for a passing candidate and for candidates with one
  open `P2`, missing review, stale artifact, or failed check; confirm failures
  veto before any efficiency section, passing reports keep readiness distinct
  from release/default promotion, and `git diff` shows no default change.

### W3-R6 — Cost per accepted, verified change (`BENCH-03`)

- **Acceptance:** Report acceptance/verified status before per-accepted-
  verified-change metrics: median/p95 wall time, fresh/cached/cache-write/
  output tokens, monetary cost, parent/worker/tool counts, acceptance pass
  rate, rework, and human interventions, with protocol, revisions, models,
  host load, versions, all failures/timeouts/unrun cells, and limitations.
  Mixed/unknown worker or model usage is flagged and excluded from same-model
  comparisons, not aggregated silently; unknown cost/tokens stay `unknown`.
  Cached tokens/reused proof are reported separately, never as fresh work or
  signoff. Partial pilots or post-hoc task/check changes cannot become an
  efficiency verdict; results inform roadmap decisions and change no defaults.
- **Failure:** cost per request/passing check instead of accepted verified
  change; hiding failures/unrun/rework; hiding parent/worker splits; unknown
  or mixed cells treated as zero/same-model; cached tests counted fresh;
  claiming targets from partial pilots; changing tasks/checks/models to improve
  results; using efficiency to justify release/default promotion.
- **Test boundary:** `tools/bench/run.mjs`, result/summary schema and focused
  bench tests; reuse existing results and authorization ledger.
- **Verify:**
  ```bash
  node --test tools/bench/run.test.mjs \
    tools/bench/supplemental/supplemental.test.mjs \
    .pi/extensions/subagent/test/bench.test.ts
  ```
  Manual: inspect result JSON/summary for acceptance-first ordering, parent/
  worker/token/cost breakdown, unknown/mixed flags, and retained failures/
  unrun cells; confirm these tests make no live provider call.

### W3-R7 — Final security pilot as permanent regression

- **Acceptance:** Add an offline, synthetic regression from the
  `wave21-final-audit-20261229` audit-redaction pilot (no live calls). It
  reproduces on an earlier revision the blocked review with `SR-001` P2
  (prefixed/compound sensitive-key redaction bypass) and `SR-002` P3
  (trailing-punctuation over-consumption), shows remediation passing on the
  exact final candidate through the controlled verifier, requires independent
  re-review/signoff on that candidate, and records `SR-002` as non-blocking
  `P3`. It also regresses the evidence failure: the redacted saved diff is not
  a replayable patch, the authoritative artifact stays intact and replayable,
  historical artifacts are not reconstructed/repaired, and an automated check
  pass without independent closure is `not ready`. Historical wave21-08
  evidence remains unchanged and blocked.
- **Failure:** check pass treated as signoff; parent post-review edit clearing
  `SR-001` without final independent review; granting reviewer shell; ignoring
  `SR-002` or blocking on `P3` by default; replaying the `[REDACTED]` patch;
  deleting/rewriting history; requiring a live call; claiming wave21-08
  unblocked.
- **Test boundary:** `tools/bench/supplemental/supplemental.test.mjs`, tasks/
  oracles/fixtures, and offline evidence helpers; historical results read-only.
- **Verify:**
  ```bash
  node --test tools/bench/supplemental/supplemental.test.mjs
  ```
  Manual: inspect the wave21-08 final audit-redaction section and the
  regression's earlier-versus-final behavior; confirm both `SR-001`/`SR-002`
  cases, required final independent closure, intrinsic/redacted separation,
  unchanged historical evidence (`git status --short`), and no live/credential
  command.

## Interfaces and data

- **Strict selection:** explicit user-selected local profile or one-shot
  invocation, opt-in only; distinct from `warn`/`enforce`/`off`/direct and
  changes none of their defaults. Exact selector is open.
- **Candidate identity:** base revision, `HEAD`, index/staged state, tracked
  diff, untracked bytes/modes/symlinks, deletions, policy/verifier config
  version; stable digest keying closure, attestations, artifacts, reports.
  Porcelain status alone is insufficient.
- **Finding closure:** extend the existing review ledger with candidate-bound
  closure (using existing `id`, `severity`, original `evidence`/`revision`,
  `disposition`, `supportingEvidence`); preserve original evidence,
  `P3`/override semantics; invalidate closure on any mutation.
- **Verification request/attestation:** declared command spec, clean
  environment digest, isolated workspace reference, candidate identity,
  verifier identity/version, status/exit, result digest, bounded redacted
  excerpt. Reviewer sees no shell capability or credentials.
- **Evidence store:** write-once local restricted artifact (patch bytes,
  hashes, identity, commands, environment digest, versions, load, results)
  plus separate bounded redacted diagnostics; reuse existing quality-gate/
  review/bench stores and redaction helpers.
- **Progress/stall/spend:** monotonic redacted milestones plus explicit
  reservations, known/unknown usage, stop/escalation reason and preserved
  state, integrated with existing status/context-delta/usage/authorization.
- **Readiness report:** ordered veto gates and evidence refs; efficiency only
  after gates pass; distinct from release approval and default promotion.

## Non-goals

- No implementation, tickets, commits, branch/PR actions, live calls,
  credentials, or spend in this docs-only task.
- No adoption/default flip, release approval, Wave 2/2.1 promotion, or
  reopening completed Wave 1 P0s.
- No impact selection, dependency caching, shadow planner, or cache-reuse
  authorization; this wave defines trust/closure prerequisites only.
- No OS-sandbox claim, external plugin, Pi runtime/UI replacement, new
  benchmark platform, or Waves 4–6 persistence/automation/intelligence.
- No weakening/relabeling of `P0`–`P2`/`P3` semantics, user overrides, review,
  verification, policy, permissions, ceilings, or redaction; no timeout raise
  as a fix; no historical evidence edits/reconstruction.

## Constraints

- Safety, correctness, mandatory review, and verification outrank cost/time;
  unknown is never zero and non-pass never proves safety.
- Repo checks stay offline with no credentials/network/live calls; preserve
  dirty tickets and untracked pilot evidence.
- Reuse existing owners (review ledger, quality-gate receipts, bench ledger/
  results, delegation/policy/gate enforcement, status/usage/redaction
  helpers); additive fields remain backwards compatible.
- Strict mode is reversible/opt-in; no silent config writes or authority
  widening for reviewers/workers.
- This wave is docs-only: no runtime/code changes; verification is link/
  whitespace/status checking. Waves 4–6 remain sibling/downstream contracts
  and are not adopted here.

## Rollback

This docs-only task has no runtime change. For a future implementation:
disable/unset the strict profile (returning to existing `warn` defaults/gates),
revert the implementation commits, and restore backed-up config through the
existing confirmed reversal path. Retained local evidence stays immutable for
audit and is not deleted on rollback. No default promotion is part of this
spec, so no default-rollback step is implied.

## Open decisions

1. **Strict selector/UX:** one-shot invocation, local profile, or both; naming
   and visibility without becoming a default or new preference store.
2. **Identity encoding/base:** canonicalization of modes, symlinks, binaries,
   deletions, nested repos, ignored files; base ref (`dev` vs recorded) and
   policy/verifier config inclusion.
3. **Artifact storage:** exact trusted location, permissions, ownership,
   retention, and quarantine policy (Git dir vs user-owned agent dir).
4. **Verifier commands/isolation:** where declared commands live and who
   approves them; process/user/container isolation guarantees; named-check
   request mechanism without reviewer shell.
5. **Closure scope:** revalidate all prior findings or only open/blocking ones;
   `P3` retention; whether a user may configure stricter escalation without
   changing default `P3` semantics.
6. **Progress/stall/spend:** required milestones, stall thresholds, and token/
   time/worker budgets; pause/resume/escalation UX without arbitrary deadlines.
7. **Report/schema:** report location/owner/failure text; `BENCH-03`
   aggregation across categories/samples while retaining unknown, mixed and
   failed cells; exact release/promotion separation wording.
8. **Regression ownership:** location/ownership of synthetic final-security-
   pilot fixtures while keeping historical wave21-08 files read-only.

## Practical handoff slices and dependencies

| Slice | Scope | Depends on | Serialize shared files |
|---|---|---|---|
| S1 — Candidate identity | Whole-candidate fingerprint incl untracked bytes/modes, base, policy | None | `review-findings.ts` identity area/tests |
| S2 — Finding closure | Exact-candidate revalidation, stale-fix invalidation, preserved `P3`/override | S1 | `review-findings.ts`, delegation settlement, review tests |
| S3 — Controlled verifier | Declared-command broker, clean env, attestations, reviewer ceiling unchanged | S1; freeze interface with S2 | `verify.ts`, policy/worker auth, delegation gates, controller |
| S4 — Evidence artifacts | Write-once local bundle, replay/quarantine, sanitized diagnostics | S1; freeze interface with S3 | quality-gate/review redaction helpers, artifact tool |
| S5 — Progress/spend + report | Milestones, budgets, no-arbitrary-timeout stop, veto report, `BENCH-03` | S2–S4 contracts; event prototype earlier | status/context-delta, usage/auth ledger, report renderer |
| S6 — Final security regression | Offline `SR-001`/`SR-002` earlier/final cases, corrupted redacted-diff regression, integrated proof | S2–S5 | supplemental tests/fixtures, integration docs |

Keep S1/S2 and S3 on frozen interfaces; serialize shared orchestrator, bench
runner/results, and test edits. Integrate serially on one recorded HEAD and run
focused offline suites plus one fresh uncached
`node tools/quality-gate.mjs --stage final_gate --no-cache` only for
implementation work. Never merge cache reuse or default promotion into this
wave; those require separate recorded decisions/authorization.
