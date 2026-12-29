# Incremental verification and review

**Status:** research and design note, **not adopted**. This is scoped to a
user-selected strict native readiness profile. It proposes no default change,
no external plugin, no new configuration surface, no roadmap edit, and no
shipping authorization. Efficiency work remains subordinate to the vision's
effectiveness, safety and mandatory-verification guarantees
([vision](vision.md), [roadmap](../../ROADMAP.md), including PERF-05,
PERF-01, PERF-03 and BENCH-03).

## What the local harness does today

- **Attribution.** The repository already adapts Lauren Tan's `pstack` skills,
  but [NOTICE](../../NOTICE.md) pins that source material to
  [`cursor/plugins` at `6b03002`](https://github.com/cursor/plugins/tree/6b0300214a09fd6029cfb7077043125758cd1fd2/pstack).
  The research below inspected a different upstream snapshot at
  [`aa9d1df`](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/docs/guide/06-verify-and-ship.md).
  That is research evidence, not an attribution update or an adopted skill
  change.
- **Receipts and invalidation.** [quality-gate.mjs](../../tools/quality-gate.mjs)
  stores passing receipts per worktree under the Git directory. Its tree hash
  covers `HEAD`, staged and unstaged changes, and untracked files, so an edit
  anywhere invalidates every cached check. That is a safe global-invalidation
  fallback, not a per-group reuse key. A check key includes the command,
  timeout, working directory, declared environment and an HMAC digest of the
  effective environment; the key lives in the Git directory and secret values
  are not written into receipts. The environment digest distinguishes what
  reached the process without storing secrets, but hashing does not make
  inherited variables safe: execution still needs a clean, controlled
  environment, and the effective environment must be hashed rather than
  ignored. Current keys do not include runtime, tool or dependency versions,
  which per-group reuse keys need. Receipts are written only after a passing
  check and, when hashing succeeds, only if the post-run tree still matches.
- **Grouping.** [run-subagent-tests.mjs](../../tools/run-subagent-tests.mjs)
  executes eight explicit compatibility groups as generated temporary entries
  that statically import canonical wrappers into one process; unlisted,
  stateful or integration files stay isolated. Coverage is fail-closed: every
  input must run exactly once. This is deterministic execution grouping, not a
  per-group cache.
- **The gate is not total coverage.** [.agent/quality.yaml](../../.agent/quality.yaml)
  names full-test steps, including an explicit `tools-tests` list. The focused
  [supplemental.test.mjs](../../tools/bench/supplemental/supplemental.test.mjs)
  file exists and is documented, but it is not in that list or `final_gate`; a
  green gate alone therefore does not prove supplemental coverage.
- **Review and settlement.** [review-findings.ts](../../.pi/extensions/orchestrator/review-findings.ts)
  keeps a ledger keyed by worktree plus branch, with revision strings and
  stable finding IDs. Original evidence and revision survive updates; a later
  report cannot silently clear a finding. Open P0-P2 findings block unless
  fixed, disproved with support, or explicitly accepted by the user; P3
  findings are non-blocking by policy, but an earlier finding cannot be
  downgraded or relabeled P3 to escape blocking. Its `reviewRevision` includes
  `HEAD`, porcelain status and tracked diff, but not untracked file content:
  porcelain status lists untracked paths and status only, so edits inside an
  existing untracked file do not change the digest, and a new untracked file
  contributes only a status entry. Final signoff therefore must cover actual
  untracked content as well as the base and policy.
  [verify.ts](../../.pi/extensions/orchestrator/verify.ts) runs a configured
  project command and qualifies weak commands, zero-test
  output and fail-open conditions such as timeout, truncation or unavailability.
  [gate.ts](../../.pi/extensions/orchestrator/gate.ts) applies bounded attempt
  caps and reports or blocks settlement. [REVIEW_GUIDELINES.md](../../REVIEW_GUIDELINES.md)
  defines thresholds; in current delegation code the default mode is `warn`
  (advisory), while `enforce` is required for many hard gates. Warn guidance is
  not enforcement evidence, as the
  [supplemental README](../../tools/bench/supplemental/README.md) also warns.

## Research evidence and its limits

`pstack`'s guide, `interrogate` skill and shipping/eval/bug-fix playbooks
emphasize evidence first, reproducing findings, an independent verifier
comparing a candidate patch with base and head/current state, and blind
controls
([guide](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/docs/guide/06-verify-and-ship.md),
[interrogate](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/interrogate/SKILL.md),
[shipping](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/poteto-mode/playbooks/shipping.md),
[eval](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/poteto-mode/playbooks/eval.md),
[bug-fix](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/skills/poteto-mode/playbooks/bug-fix.md)).
The `eval` playbook preregisters variants, tasks, grading checks, exclusion
rules and promote thresholds before running against blinded control arms, and
sanitizes candidate-visible names, prompts and judging labels. It thereby
prevents oracle leakage (expected outputs, hidden checks, rubrics or sibling
candidates reaching the candidate) and post-hoc scoring; that is an
evidence-design constraint, not a claim that this harness implements it.

Test selection has real but conditional evidence. Regression-test-selection
safety depends on assumptions about code and build behavior, not arbitrary
repositories
([safe RTS](https://doi.org/10.1145/248233.248262)). Ekstazi reports 615
revisions across 32 Java projects, averaging a 32% end-to-end reduction and 54%
on longer suites
([Ekstazi](https://doi.org/10.1145/2771783.2771784)). BabelRTS covers 142
projects and cross-language dependencies; it is not a Node measurement
([BabelRTS](https://doi.org/10.1109/tse.2025.3554403)). Reflection, generated
access and test-order state can invalidate dependency assumptions
([test-order risks](https://doi.org/10.1145/3360613)). Azure's test-impact
analysis documents prior failures, new tests and fallbacks
([Microsoft TIA](https://learn.microsoft.com/en-us/azure/devops/pipelines/test/test-impact-analysis?view=azure-devops)).
Meta reports >99.9% problematic-change coverage for predictive selection, not
a promise that every failing test is selected
([Meta](https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/)).
Build-cache traces show `stat`, `chdir`, environment and open calls matter, and
mtime shortcuts have known pitfalls
([build cache](https://500.keboola.com/in-depth-of-go-build-cache/),
[mtime](https://apenwarr.ca/log/20181113)); hermetic test definitions and
computed-import limits further bound graph inference
([Bazel](https://bazel.build/reference/test-encyclopedia),
[Vitest](https://vitest.dev/guide/cli)). Harness accounts also describe
looping until reviewers are satisfied and separating evaluators and grader
types from the work itself
([OpenAI](https://openai.com/index/harness-engineering/),
[Anthropic evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents),
[Anthropic harness](https://www.anthropic.com/engineering/harness-design-long-running-apps)).

## Design proposal: three separate mechanisms

1. **Impact selection** chooses a subset from changed files and dependency
   evidence. It is heuristic. Take the batch-level closure over both the old
   and new dependency graph, include negative file/glob dependencies (for
   example, a glob or path that currently matches nothing must invalidate when
   a new matching file appears), and conservatively include dynamic child
   processes, config files and fixtures. Unknown or incomplete graphs fall back
   to the full suite. Selection is not caching.
2. **Deterministic per-group caching** reuses proof only when the exact group
   input closure fingerprint matches and execution is reproducible. That
   fingerprint is a closure over the group's actual inputs across the old and
   new graph: group files and shared module graph, configs, fixtures and
   negative dependencies (including a new file matching a previously empty
   path or glob), command, timeout, working directory, declared and effective
   environment, runtime, tool and dependency versions, sanitizer/policy
   version, and isolation/statefulness plan. It is deliberately not a
   whole-tree hash, so an unrelated documentation or unrelated module edit need
   not invalidate a group whose closure is provably unchanged. Closure must be
   proven; if it cannot be proven (dynamic imports, generated or unmodeled
   inputs, incomplete graph, unknown external state), keep global invalidation
   and do not reuse. Hash matching is not enough: execute in a clean,
   controlled environment (controlled temp/home/ports and fixtures) and hash
   the effective environment rather than ignoring variables; an environment
   digest identifies the environment but does not make ambient variables safe
   to inherit. Never let untrusted writers populate a cache. Per-group keys
   must reflect shared module graphs and stateful isolation so grouped tests
   cannot hide cross-file effects.
   Final patch signoff is a separate fingerprint: it binds the verdict to the
   whole candidate, including the base revision, tracked staged and unstaged
   changes, actual content of every untracked file, and policy. A valid group
   closure hit can support that signoff, but it cannot replace it.
3. **Ranking** orders candidate checks by risk, failure history and relevance.
   It may choose what to run first, but never declares a check unnecessary;
   that requires selection or cache proof.

At the integration boundary, existing named checks can stay the unit of proof,
with per-group identities derived from the launcher's deterministic plan rather
than from a new user-facing setting. A group closure hit is evidence for a
named check, never final patch signoff by itself. Shadow comparison needs no
new default configuration: an explicitly invoked local experiment can run both
paths and retain the current gate as the verdict. Warn, opt-in telemetry and
shadow results must not be presented as enforced proof.

## Shadow-first adoption, no skipping initially

Initially run the proposed incremental path in shadow alongside the existing
uncached full gate; the full gate alone decides the verdict, and the shadow
planner only proposes. The shadow planner may be developed in parallel with
security closure, but it must not populate a reusable cache until security
closure is established. Compare both paths, requiring explanations for every
skipped group/test (changed files, edges, negative dependencies or exact
receipt). Exercise selection with mutant/seeded changes, reverted lines,
modified configs/fixtures, negative lookups (a new file matching a previously
empty glob) and child processes. Record wall time, fresh versus cached test
counts separately (never count cached tests as fresh), hits, misses,
invalidation caused by unrelated edits, explanation coverage, missed failures
and cost per verified change (BENCH-03). Stop or roll back on any missed
failure, unexplained skip, corrupted receipt, environment mismatch or
unverifiable result. Safe fallback is always the full uncached gate.

Reuse a result only when proof is valid; rerun new, previously failing, failed,
flaky or missing-proof checks rather than trusting old receipts. Outputs and
proofs must be redacted, and cache writes limited to trusted local storage with
no credentials stored. Concrete local traps include the whole-tree hash turning
an unrelated documentation edit into a full invalidation, compatibility groups
sharing one module graph, stateful suites that must stay isolated, supplemental
tests outside the gate, configured environment secrets changing receipt
identity without being stored, tests that mutate the working tree mid-run,
untracked content invisible to a status-only revision digest, and new files
appearing on previously empty negative paths or globs.

## Readiness priorities for the strict native profile

1. **Security closure before reuse, in parallel with the shadow planner.**
   Establish trusted local storage that untrusted writers cannot populate,
   clean-environment execution with effective-environment hashing rather than
   ignored variables, group keys that include runtime/tool/dependency and
   policy versions, redaction and no credential storage, a restricted verifier
   path, and whole-candidate final signoff before enabling any reuse. Security
   closure comes first; shadow planner instrumentation can proceed in parallel
   because it only proposes while the uncached full gate decides, and no shadow
   result authorizes reuse or cache writes.
2. **Mandatory blocking-finding revalidation on the exact final patch by an
   independent reviewer.** A finding resolved on an earlier revision is not
   resolved on the submitted patch. Revalidate every blocking finding against
   the final whole-candidate revision, including untracked content, base and
   policy; self-review and warn mode do not suffice. Tested-negative flow: with
   SR-001 blocked on revision A and fixes applied in revision B, run the
   reproduction through a restricted independent verifier (not the reviewer's
   shell privilege), require it to fail on A and pass on B, and require actual
   final signoff on the final patch. A timeout, truncation, unavailable run or
   attempt cap never clears SR-001; only an evidenced fixed/disproved
   disposition or explicit user acceptance does.
3. **Progress versus arbitrary deadline, with bounded spend and stalls.**
   Measure milestones and useful work; enforce explicit token, time, worker
   and stall budgets with cancellation and escalation instead of an arbitrary
   wall-clock cutoff.
4. **Reproducible, sanitized evidence versus a corrupted patch.** Bind proof to
   the exact final tree and runtime, preserve original evidence, redact
   secrets, and reject stale or corrupted artifacts. Retain the exact synthetic
   patch in trusted storage for safe replay and reproduction, separate from a
   redacted diagnostic artifact for sharing; neither may store credentials.
   Never let a verifier silently rewrite the patch it is judging.
5. **Release scorecard: safety vetoes before costs.** Correctness, safety,
   mandatory review and verification are absolute gates. Efficiency metrics
   are reported only after those pass, and a speed gain never offsets a missed
   regression.

## Scenario and sequencing

Consider a bug fix in a feature module with one new regression test, alongside
an unrelated README edit. Today the whole-tree receipt misses everything
because of the README edit; command grouping batches compatibility wrappers,
while supplemental tests outside the gate remain unverified by a green gate.
In shadow mode, impact selection proposes the affected test file(s) and
group(s), and a per-group closure fingerprint proposes reuse across the
unrelated edit, while the full uncached gate still runs and decides. A seeded
revert of the fix, a mutated config/fixture, and a newly created file matching
a previously empty negative glob probe whether the selected set and closure
prove the regression caught; any miss stops the trial.

Sequence: (1) establish security closure before any reuse, in parallel with
the shadow planner and instrumented full-gate comparison; (2) inventory the
exact full gate, including supplemental coverage, and record sanitized shadow
runs with separate fresh/cached counts; (3) exercise mutants, dynamic inputs,
negative lookups and fallbacks; (4) validate the five readiness priorities in a
user-selected strict profile; (5) present evidence and stop there unless the
user authorizes anything further. This note does not change current defaults.
Until that strict profile is explicitly authorized and proven, full uncached
verification and independent blocking-finding revalidation remain requirements
of the proposed profile, not asserted current default behavior; current
delegation behavior (including `warn` where configured) is unchanged.
