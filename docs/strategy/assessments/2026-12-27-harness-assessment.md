# Harness investigation — 2026-12-27

**Status:** Historical snapshot. The assessment was performed against working
tree `e847416` and the registered linked worktrees at the time. Local repository
paths below are shown as code paths because some refer to uncommitted work and
may not exist on every commit. The strategic follow-up lives in
[`ROADMAP.md`](../../../ROADMAP.md) and
[`docs/strategy/vision.md`](../vision.md).

---

# Harness investigation — are we going in the right direction?

**Yes, architecturally. Not entirely from a product and developer-experience perspective.**

Your harness is becoming a sophisticated engineering environment for reliable, autonomous software development. Its strongest capabilities are verification, delegation, reproducibility, and operational safety.

However, if the objective is **very efficient coding with easy onboarding**, I would change the priorities of the next development cycle.

The biggest risk is that we are making the harness increasingly capable without making everyday coding proportionally easier or faster.

I investigated the current repository, its uncommitted changes, the separate onboarding worktree, and six competing coding harnesses.

---

# 1. Executive assessment

These are qualitative engineering assessments, not results from a controlled competitive benchmark.

| Dimension | Current harness | Including pending work | Target |
|---|---:|---:|---:|
| Installation simplicity | 5/10 | 7/10 | 9 |
| First-time onboarding | 4/10 | 7.5/10 | 9 |
| Everyday coding efficiency | 6.5/10 | 7/10 | 9 |
| Complex task execution | 9/10 | 9/10 | 9 |
| Context management | 8/10 | 8/10 | 9 |
| Multi-agent orchestration | 9/10 | 9/10 | 9 |
| Verification and reliability | 8.5/10 | 9/10 | 9 |
| Customization | 9/10 | 9/10 | 9 |
| Performance measurement | 6/10 | 7.5/10 | 9 |
| Maintainability | 6.5/10 | 7/10 | 8.5 |

**The main imbalance:** we have invested heavily in making complicated engineering tasks work reliably, but comparatively less in making simple engineering tasks effortless.

That is where I would concentrate next.

---

# 2. Competitive landscape

I selected three open-source harnesses and three prominent proprietary products. The proprietary selection is based on relevance and adoption, not a verified market-share ranking.

## Open-source harnesses

| Harness | What it does particularly well | What we should learn |
|---|---|---|
| [OpenCode](https://opencode.ai/docs/) | Multi-provider support, approachable configuration, distinct planning and execution experiences | Expose fewer concepts initially |
| [Aider](https://aider.chat/docs/) | Extremely direct edit/test loop, repository mapping, Git integration | Minimize the cost of making a small change |
| [Codex CLI](https://developers.openai.com/codex/cli/) | Autonomous execution, sandboxing, approvals, automation, review | Make autonomy boundaries understandable and predictable |

## Proprietary harnesses

| Harness | What it does particularly well | What we should learn |
|---|---|---|
| [Claude Code](https://code.claude.com/docs/en/quickstart) | Conversational coding, progressive discovery, project memory, subagents | Hide orchestration complexity behind natural-language interaction |
| [Cursor](https://cursor.com/docs/agent/plan-mode) | Interactive planning, codebase context, immediate developer feedback | Make the transition between simple edits and complex work seamless |
| [GitHub Copilot](https://docs.github.com/en/copilot/get-started/quickstart) | Familiar environment, repository integration, guided first tasks | Teach users by accomplishing useful work |

## Where our harness sits

| Capability | Competitive pattern | Our harness |
|---|---|---|
| Simple installation | Minimal setup | Multiple installation paths |
| First successful task | Guided real example | Configuration and workflow documentation |
| Small changes | Direct execution | Potential orchestration overhead |
| Large changes | Planning and agent delegation | Very strong spec/ticket/DAG architecture |
| Context management | Selective retrieval and scoped rules | Strong context controls and compaction |
| Independent verification | Available in varying degrees | Particularly comprehensive architecture |
| Team-specific engineering rules | Instructions, hooks, configuration | Strong enforceable engineering contracts |
| Multi-model specialization | Product-dependent | Excellent role-based flexibility |
| Performance transparency | Increasingly common | Good foundations, insufficient comparative measurements |

The distinction is important: **our harness is an engineering layer on top of Pi**, while several competitors include the entire agent runtime, installation experience, authentication, and interface.

We should exploit Pi's existing capabilities instead of rebuilding everything around them.

---

# 3. What we are doing exceptionally well

## 3.1. Engineering workflows

The current architecture supports a complete development lifecycle:

```text
Intent
  ↓
Clarification
  ↓
Specification
  ↓
Tickets
  ↓
Parallel implementation
  ↓
Independent review
  ↓
Verification
  ↓
Commit and integration
```

The combination of:

- `to-spec`
- `to-tickets`
- `implement`
- `implement-spec`
- `arena`
- `prove-it-works`
- `prevent-recurrence`
- `interrogate`

is a real differentiator.

Many coding harnesses can produce code. Yours explicitly addresses whether that code satisfies the original engineering requirements, how to verify it, and how to prevent recurring failures.

**Keep this architecture.** It is particularly valuable for professional and team-based software development.

The improvement should be making this lifecycle available without requiring it for every task.

## 3.2. Multi-agent orchestration

The role separation is well conceived:

| Role | Responsibility |
|---|---|
| `explore` | Repository discovery |
| `research` | External research |
| `oracle` | Difficult reasoning and architectural decisions |
| `coder` | Implementation and testing |
| `reviewer` | Independent verification |
| `security-reviewer` | High-risk changes |

This provides an opportunity for excellent cost efficiency: inexpensive models perform routine work while more capable models handle judgment-intensive tasks.

The dependency-aware execution, worktree isolation, worker supervision, interruption handling, and review gates are substantial engineering assets.

However, delegation must save more time or money than it consumes. That is not demonstrated yet for small tasks.

## 3.3. Context engineering

I found several genuinely good design decisions:

| Mechanism | Implementation |
|---|---|
| Append-only context updates | `.pi/extensions/orchestrator/context-delta.ts` |
| Bounded compaction snapshots | `compact-snapshot.ts` |
| Bounded worker briefs | `worker-brief.ts` |
| Session usage accounting | `.pi/extensions/session-cost/cost.ts` |
| Command output reduction | `.pi/extensions/rtk` |
| Verification receipt caching | `tools/quality-gate.mjs` |

Avoiding unnecessary transcript propagation, preserving stable prompt prefixes, and bounding context updates are exactly the right directions.

This is especially valuable for long-running autonomous tasks.

## 3.4. Reliability and reproducibility

The harness contains engineering protections many individual coding setups neglect:

- Git checkpoints.
- Isolated worktrees.
- Worker lifecycle management.
- Explicit verification contracts.
- Regression tests for harness behavior.
- CI and local-check parity.
- Protected branch workflows.
- Security-specific review.
- Quality-gate receipts.

These are valuable and should not be sacrificed in pursuit of simplicity.

The opportunity is to make them operate mostly invisibly.

---

# 4. Where we are going in the wrong direction

## 4.1. Too much visible complexity

The current `README.md` begins by introducing:

- 31 skills.
- 10 extensions.
- Multiple installation methods.
- Duplicate-registration hazards.
- Local-path installations.
- Linked-worktree isolation.
- Agent directories.
- An optional instruction installer.
- An engineering lifecycle.

All of these concepts have legitimate purposes.

But a newcomer is initially trying to answer just three questions:

1. How do I install this?
2. How do I connect my model?
3. How do I make my first change?

The current documentation primarily explains how the harness works rather than how to get immediate value from it.

Compare that with Claude Code's quickstart, which explicitly moves from installation and authentication to exploring a codebase and making a first change.

**Recommendation:** design the first experience around completing a task, not understanding the harness.

---

## 4.2. The harness risks over-orchestrating simple work

The current orchestration defaults include:

- Delegation mode `warn`.
- A direct discovery budget of six operations.
- Parent editing boundaries.
- Specialized worker routing.
- Review thresholds.
- Post-edit verification requirements.

See:

- `.pi/extensions/orchestrator/delegation.ts`
- `.pi/extensions/orchestrator/config.ts`

The important nuance is that `warn` is not identical to mandatory enforcement. Nevertheless, the injected instructions still encourage the model to coordinate workers for relatively ordinary work.

Consider this request:

> Fix the incorrect validation message and add a regression test.

The ideal workflow is:

```text
Read → Edit → Test → Report
```

The potential heavyweight workflow is:

```text
Classify
  → Delegate discovery
  → Wait
  → Interpret report
  → Delegate implementation
  → Wait
  → Interpret report
  → Verify
  → Review
  → Report
```

For complicated work, the second workflow can be excellent.

For a two-line change, it may be dramatically less efficient.

### My recommendation: adaptive execution

| Task category | Default execution |
|---|---|
| Question about code | Direct read-only investigation |
| Typo or documentation | Direct edit |
| Small isolated bug | Direct edit and focused test |
| Medium feature | Optional specialist delegation |
| Cross-module change | Planned implementation and review |
| Authentication, migrations, permissions | Mandatory specialist review |
| Large independent feature set | Parallel worktree execution |

Risk-based requirements must remain enforceable, regardless of task size.

The system should decide how much process is necessary, rather than expecting the user to select the correct workflow.

---

## 4.3. We are measuring infrastructure more than user productivity

The repository has good performance foundations:

- `tools/bench/`
- `tools/profile-git-turn-overhead.mjs`
- Session cost reporting.
- Quality-gate caching.
- Test-concurrency measurements.

However, the benchmark results directory does not currently contain a committed comparative performance baseline beyond its README.

We cannot yet confidently answer:

- Is our harness faster than vanilla Pi?
- Does delegation reduce total model cost?
- Does independent review prevent enough defects to justify its overhead?
- How much context does the harness consume before the user asks anything?
- How long does a new user take to complete their first verified change?
- How often do workers repeat discovery already performed by the parent?

These are much more important product metrics than the number of available extensions.

---

## 4.4. The harness itself has become a significant engineering project

The latest commits include:

```text
e847416  test(subagent): move tests to domain boundaries
ac508b6  refactor(subagent): decompose parent runtime into narrow owners
c17c959  refactor(subagent): compose entry point and split parent runtime
```

The decomposition is a good move.

But it also illustrates a strategic risk: maintaining the infrastructure for writing software can consume a disproportionate amount of the time available for actually writing software.

I would introduce a product principle:

> Every new harness abstraction must demonstrate a measurable improvement in developer productivity, reliability, safety, or onboarding.

Otherwise, we risk accumulating mechanisms that individually make sense but collectively slow the development experience.

---

# 5. Investigation of uncommitted work

I inspected the active checkout and the registered linked worktrees.

There are **13 registered worktrees**, four of which contain uncommitted changes, including the active checkout.

## 5.1. Current working tree

Branch: `fix/pi-reliability-refactor-current` · HEAD: `e847416`

The current checkout contains six modified tracked files and six untracked files.

Tracked diff:

```text
1,426 insertions
   38 deletions
```

Most added tracked lines are tests.

| Change | Assessment |
|---|---|
| Git checkpoint optimization | Good |
| Shared HTTP fetch deadline | Very good |
| Git profiling tool | Very good |
| Expanded regression coverage | Good |
| Fetch documentation | Good |
| Quality-gate timeout increase | Needs justification |

### A. Git checkpoint optimization

File: `.pi/extensions/git-checkpoint.ts`

The previous implementation performed separate Git operations to resolve HEAD and its tree.

The uncommitted implementation combines them:

```text
git rev-parse --revs-only HEAD HEAD^{tree}
```

It also validates the returned object identifiers and maintains handling for unresolved revisions.

The recorded paired benchmark in the implementation ticket `docs/specs/tickets/2026-12-27-git-turn-overhead-and-fetch-deadlines-02-reduce-git-launches.md` reports:

| Scenario | Before | After |
|---|---:|---:|
| Clean turn Git launches | 22 | 21 |
| Duplicate turn Git launches | 21 | 20 |
| 10,000-file clean turn, median | 801 ms | 726 ms |

The recorded benchmark contains 240 samples with zero failures. Five of six scenarios had improved paired median turn latency, although the host was noisy and several tail-latency deltas were positive.

**Verdict: good, but only the beginning.**

The more interesting finding is the remaining work.

A representative clean-turn profile reports:

| Owner | Git processes |
|---|---:|
| Checkpoint | 6 |
| Review | 6 |
| Before Bash execution | 4 |
| After Bash execution | 5 |
| **Total** | **21** |

The checkpoint optimization removes one process, but the other hooks still account for 15 launches in this fixture.

I would prioritize investigating redundant repository identity and state observations across those hooks.

Do not introduce a persistent Git-state cache that could hide mutations. Instead, share observations when they are demonstrably valid within the same operation.

Also investigate whether checkpoints should capture every ordinary read-only interaction, while preserving all necessary restore guarantees.

---

### B. Web-fetch deadlines

File: `.pi/extensions/web-search.ts`

This is one of the best pending changes.

Previously, a failed provider followed by a fallback could effectively obtain separate timeout allowances.

The new design changes this to:

```text
One 30-second budget
 ├── DNS
 ├── Connection
 ├── Redirects
 ├── Response headers
 ├── Body
 └── Optional fallback
```

It also addresses cancellation, stalled lookups, cleanup, and late responses.

This directly improves agent efficiency because an apparently small operation cannot silently consume multiple complete timeout intervals.

**Verdict: retain and prioritize this change.**

One documentation refinement: distinguish stopping the caller's wait for DNS from physically terminating an underlying non-abortable OS lookup.

---

### C. Quality-gate timeout increase

File: `.agent/quality.yaml`

```diff
- timeout_seconds: 240
+ timeout_seconds: 900
```

This raises the timeout from four minutes to fifteen minutes.

The existing `docs/harness/testing.md` records approximately 119–132 seconds in its documented two-core benchmark.

Those historical timings do not establish today's runtime, but they make the increase worth investigating.

A longer timeout does not slow successful executions. It does, however, make a hung execution potentially much more expensive.

I would require evidence explaining:

- Which tests now exceed four minutes?
- Are they slower under normal or highly loaded conditions?
- Are workers leaking resources?
- Are independent tests unnecessarily serialized?
- Can the expensive groups be separated?

**Do not treat increasing the timeout as a performance fix.**

---

## 5.2. Verification I performed

The focused tests were executed against the current uncommitted implementation.

```bash
node --test \
  .pi/extensions/subagent/test/git-checkpoint.test.ts \
  .pi/extensions/subagent/test/web-search.test.ts
```

| Result | Count |
|---|---:|
| Passed | 281 |
| Failed | 0 |

I also ran a reduced independent profiling exercise through the delegated coding worker:

```bash
node tools/profile-git-turn-overhead.mjs \
  --samples 3 \
  --warmup 1 \
  --out /tmp/git-profile.json
```

Results:

- 18 samples.
- Zero failures.
- Temporary fixtures cleaned up.
- Working-tree state unchanged.

The independent run was candidate-only, under high host load. It confirms the profiler operates successfully, but is not an independent reproduction of the recorded paired speedup.

---

# 6. The most important uncommitted work: onboarding

I found substantial development in:

`.worktrees/feature/onboarding/`

This is particularly relevant to your question.

The branch's committed tip is already an ancestor of the active checkout, **but the actual onboarding implementation remains uncommitted in that worktree**.

It contains 39 Git status entries, including:

- A new onboarding extension.
- A bootstrap script.
- Eight onboarding test files.
- Documentation.
- Package registration changes.
- A specification and 17 implementation tickets.

This means the existing main checkout does not yet provide this onboarding experience.

## What is being built

### Bootstrap

`.worktrees/feature/onboarding/scripts/bootstrap.sh`

```bash
bash scripts/bootstrap.sh --check
bash scripts/bootstrap.sh
```

The pending design includes:

- Read-only readiness inspection.
- Machine-readable JSON output.
- Explicit installation confirmation.
- Duplicate-installation detection.
- Prerequisite guidance.
- Fresh-installation state tracking.
- Existing-installation protection.
- No remote shell installer execution.

### Interactive onboarding

`.worktrees/feature/onboarding/.pi/extensions/onboarding/`

The proposed commands include:

```text
/onboarding
/onboarding status
/onboarding doctor
/onboarding models
/onboarding delegation
/onboarding integrations
/onboarding preferences
```

The implementation also deals with:

- Resumable progress.
- Skipping onboarding.
- Model discovery.
- Configuration drafts.
- Health checks.
- User consent.
- Integration configuration.
- Noninteractive execution.
- Avoiding duplicate startup invitations.

## My assessment

**This is absolutely the correct direction.**

The design is careful about existing installations, configuration safety, consent, and automation compatibility.

Those are excellent engineering decisions.

However, I see three important product issues.

### Issue 1: the primary installation route bypasses automatic onboarding

The onboarding worktree README still starts with:

```bash
pi install git:github.com/RRiboulet/advanced-harness-engineering
```

But the automatic onboarding invitation depends on a pending-state file created by the separate checkout bootstrap.

Existing installations without that marker remain silent.

Consequently, a user following the primary package-install instructions may never encounter the automatic guide.

They can invoke `/onboarding` manually, but they need to know it exists.

**Recommendation:** make the canonical installation route lead explicitly to onboarding.

For example, the intended user-facing documentation could become:

```bash
pi install git:github.com/RRiboulet/advanced-harness-engineering
pi
```

Then:

```text
/onboarding
```

Offer an automatic invitation where installation provenance can be established safely, without unexpectedly prompting existing users.

### Issue 2: configuration is not the same as onboarding

The pending onboarding flow primarily helps configure the harness.

A newcomer does not necessarily want to understand:

- Delegation modes.
- Role-to-model assignments.
- Integrations.
- Configuration inheritance.
- Project versus global preferences.

They want to accomplish something.

Add a final guided first task:

```text
You're ready to code.

What would you like to do?

  1. Understand this repository
  2. Fix a small issue
  3. Add a test
  4. Plan a feature
  5. Start coding normally
```

Then actually run the chosen workflow, with appropriate consent.

This establishes that the harness works, rather than simply asserting that its configuration is complete.

### Issue 3: onboarding itself is becoming complex

The extension already has separate modules for:

```text
config.ts
constants.ts
draft.ts
flow.ts
fs-safe.ts
health.ts
index.ts
integrations.ts
models.ts
state.ts
ui.ts
```

That separation is reasonable, but `flow.ts` already extends beyond 1,400 lines.

The engineering investment is substantial.

I would resist adding further onboarding features before testing the experience with real newcomers.

The key acceptance criterion should be:

> Can someone unfamiliar with this repository install the harness and complete a verified code change without assistance?

Not simply whether every onboarding configuration path is implemented.

I inspected the pending implementation, but did not execute its installation or onboarding test suite.

---

# 7. Other uncommitted worktrees

| Worktree | Pending changes | Assessment |
|---|---|---|
| `integration-perf-verify` | Lifecycle widget tests, todo tests, quality-gate tests, installer optimizations | Useful performance and reliability work |
| `fix/security-review-hardening` | Additional synchronization before asserting interrupted-worker settlement | Sensible race-condition test stabilization |
| `feature/onboarding` | Entire onboarding implementation | Highest product impact |
| Active checkout | Checkpoint, HTTP deadlines, profiler, tests | Useful runtime improvements |

The integration performance work also removes repeated `basename` subprocess launches from `scripts/install.sh`, replacing them with Bash parameter expansion. This is sensible, low-level efficiency work.

I also found seven directories under `.worktrees/` that are not registered in the current Git worktree inventory and reference another workspace location. Their change status could not be established.

Do not automatically delete them without checking for recoverable work.

---

# 8. What I would borrow from competitors

## From Aider: repository intelligence

[Aider's repository map](https://aider.chat/docs/repomap.html) is an especially relevant reference.

It maintains a compact representation of relevant repository symbols and relationships, with a configurable token budget.

Your harness has strong mechanisms for controlling the amount of context being transferred. The next opportunity is increasing the **usefulness of each token**.

I would investigate:

- Incremental symbol indexing.
- Relevant file ranking.
- Import relationships.
- Test-to-implementation relationships.
- Recently modified symbols.
- Existing architectural boundaries.

This could significantly reduce repeated exploration by parent and worker agents.

Before building a new indexer, compare existing Pi tools and available language-server integrations against this need.

## From Claude Code: progressive discovery

Claude Code's [quickstart](https://code.claude.com/docs/en/quickstart) and [memory model](https://code.claude.com/docs/en/memory) demonstrate an important product principle:

Users can start with ordinary conversation and discover advanced functionality later.

Our harness should allow:

> Add pagination to this endpoint.

without requiring the user to know whether that corresponds to `/implement`, `to-spec`, a delegation mode, or a particular worker role.

Keep the skills available for explicit control. Avoid making knowledge of the skill catalog a prerequisite for effective use.

## From Cursor: lightweight planning

Cursor's [Plan Mode](https://cursor.com/docs/agent/plan-mode) separates planning from implementation through an understandable user interaction.

Your harness has more elaborate capabilities, but the user-facing interface could be significantly simpler.

```text
Ask    → Understand something
Build  → Make the change
Plan   → Think before changing
Review → Check existing work
```

The underlying implementation can still use specifications, tickets, specialized reviewers, and isolated worktrees when justified.

## From OpenCode: approachable configuration

[OpenCode's documentation](https://opencode.ai/docs/) provides an example of making a flexible, multi-provider coding platform approachable.

Users should be able to choose a model, begin coding, and customize specialist behavior later.

Role mapping should initially be automatic or provided through presets.

## From Codex CLI: explicit autonomy boundaries

[Codex's approval and sandbox documentation](https://developers.openai.com/codex/agent-approvals-security) illustrates the value of making execution boundaries understandable.

Your orchestrator is already capable of much more nuanced policy decisions than most users need to configure manually.

Expose understandable choices instead of implementation details:

```text
Conservative — Ask before consequential changes.
Balanced     — Work autonomously within the repository.
Advanced     — Use parallel agents and additional verification.
```

Keep security permissions independent from performance preferences. Selecting a faster execution mode should never silently weaken security protections.

## From GitHub Copilot: teach through real work

GitHub's [quickstart](https://docs.github.com/en/copilot/get-started/quickstart) includes actual repository-related tasks.

This is a valuable pattern for the onboarding worktree.

The first experience should demonstrate something useful about the user's own repository, not merely configure the agent.

---

# 9. Proposed future architecture

I would preserve the existing capabilities but reorganize their exposure into three layers.

```text
┌─────────────────────────────────────────────┐
│          SIMPLE USER EXPERIENCE             │
│                                             │
│       Ask · Build · Plan · Review           │
│       Onboarding · Doctor · Usage           │
├─────────────────────────────────────────────┤
│          ADAPTIVE EXECUTION                 │
│                                             │
│   Task complexity · Risk · Model routing    │
│   Context selection · Execution budget      │
│   Direct work or delegated work             │
├─────────────────────────────────────────────┤
│          ENGINEERING INFRASTRUCTURE         │
│                                             │
│   Skills · Workers · Worktrees · Gates      │
│   Checkpoints · Reviews · Verification      │
│   Security policies · Observability         │
└─────────────────────────────────────────────┘
```

Most users should interact primarily with the first layer.

Advanced users should retain full access to the other two.

## Suggested execution profiles

These are proposed profiles, not existing configuration.

| | Fast | Balanced | Thorough |
|---|---|---|---|
| Intended use | Small changes | Everyday engineering | Complex or important changes |
| Direct execution | Preferred | Adaptive | Limited |
| Delegation | When clearly useful | Complexity-dependent | Extensive |
| Testing | Focused | Relevant coverage | Comprehensive |
| Independent review | Risk-triggered | Risk and scope-triggered | Broad |
| Parallel workers | Rare | When beneficial | When beneficial |
| Specifications | Optional | When justified | Recommended |
| Safety policies | Always | Always | Always |

**Balanced should be the default.**

This would be preferable to exposing newcomers directly to orchestration implementation modes such as `warn`, `enforce`, and `off`.

Those modes could remain available as advanced policy configuration.

---

# 10. The benchmark program we need

Before making further architectural investments, establish a reproducible benchmark comparing:

1. Vanilla Pi.
2. Pi with the current harness.
3. Pi with the pending improvements.
4. Pi with adaptive execution.
5. Selected competing harnesses where equivalent execution is possible.

Use the same model, repository snapshot, task description, acceptance tests, and permissions wherever possible. Separate product comparisons from harness-only comparisons when models cannot be matched.

## Representative tasks

| Task | What it measures |
|---|---|
| Explain a function | Context retrieval overhead |
| Correct a typo | Minimum execution overhead |
| Fix a single-file bug | Direct coding efficiency |
| Add a regression test | Testing efficiency |
| Modify an API across three files | Cross-file reasoning |
| Refactor a shared module | Architectural understanding |
| Investigate an intermittent failure | Diagnostic quality |
| Implement a multi-ticket feature | Parallel orchestration |
| Review a permission change | Specialist review |
| Resume an interrupted task | State recovery |
| Install into a clean repository | Onboarding |
| Work in a 10,000-file repository | Scalability |

## Proposed performance targets

These are goals to validate experimentally, not current measured results.

| Metric | Proposed target |
|---|---:|
| First useful task after Pi is authenticated | Under 5 minutes |
| Onboarding requiring manual JSON editing | 0% |
| Small-task latency overhead versus vanilla Pi | Under 10% |
| Small-task total token overhead | Under 15% |
| Routine small changes requiring a worker | Under 10% |
| Repeated identical verification | Cached when safely valid |
| Complex-task wall-clock improvement | At least 20% |
| Accepted changes passing independent tests | No regression versus baseline |
| Unnecessary user interventions | Decreasing over time |

Track at least:

- Median and p95 wall-clock time.
- Fresh input tokens.
- Cached input tokens.
- Output tokens.
- Total monetary cost.
- Worker startup time.
- Worker count.
- Tool-call count.
- Git subprocess count.
- Acceptance-test success.
- Rework after review.
- Human intervention count.

The most meaningful overall metric is:

**Cost and elapsed time per accepted, verified change.**

Not cost per model request, not agent count, and not raw token throughput.

---

# 11. Recommended roadmap

## P0 — Finish and consolidate existing work

Before adding more capabilities:

- [ ] Integrate the onboarding worktree after verification.
- [ ] Resolve the package-install versus bootstrap onboarding gap.
- [ ] Finish the Git checkpoint and HTTP deadline improvements.
- [ ] Investigate the 900-second quality-gate timeout.
- [ ] Consolidate pending performance and reliability work.
- [ ] Reconcile the linked worktrees without losing uncommitted changes.
- [ ] Run the integrated quality gate.

## P1 — Make the first experience excellent

- [ ] Rewrite the README around the first five minutes.
- [ ] Separate consumer installation from harness contributor setup.
- [ ] Provide one recommended installation path.
- [ ] Offer sensible model and delegation defaults.
- [ ] Add a guided first repository task.
- [ ] Make `/onboarding doctor` the primary diagnostic entry point.
- [ ] Test installation on genuinely fresh environments.

## P2 — Make everyday coding fast

- [ ] Establish a vanilla Pi performance baseline.
- [ ] Measure fixed prompt and instruction overhead.
- [ ] Introduce adaptive task execution.
- [ ] Avoid unnecessary worker creation.
- [ ] Reduce repeated discovery between parent and workers.
- [ ] Optimize remaining Git hook overhead.
- [ ] Measure quality-gate cache effectiveness.
- [ ] Provide focused verification paths.

## P3 — Improve repository intelligence

- [ ] Evaluate repository mapping and symbol retrieval.
- [ ] Detect project test and build commands.
- [ ] Improve relevant-file selection.
- [ ] Share bounded discovery results between workers.
- [ ] Optimize model selection based on demonstrated cost and quality.

## P4 — Continue advanced capabilities

Only after measuring the previous improvements:

- Additional specialist agents.
- More workflow automation.
- Additional integrations.
- More advanced parallel execution.
- New skills that address a demonstrated recurring need.

I would temporarily deprioritize increasing the number of skills and extensions.

---

# 12. What the README should eventually look like

Something much closer to this:

````markdown
# Advanced Harness Engineering

A coding environment for Pi that helps you implement, test,
review, and ship software with less manual coordination.

## Get started

With Pi installed and authenticated:

```bash
pi install git:github.com/RRiboulet/advanced-harness-engineering
pi
```

Run:

```text
/onboarding
```

Choose the recommended defaults.

## Try it

Ask:

> Explain how this repository works and how to run its tests.

Then:

> Fix this bug and add a regression test.

The harness selects an appropriate workflow, runs relevant
checks, and reports what changed.

## Go further

- Plan a feature
- Execute independent tasks in parallel
- Review a change
- Configure specialist models
- Customize verification policies
- Troubleshoot installation
- Contribute to the harness
````

The detailed installation variants, worktree isolation, skill reference, and contributor configuration would remain available in dedicated documentation.

---

# 13. Final verdict

Your harness has the potential to become an excellent professional engineering environment, particularly for people who want:

- Multiple model providers.
- Autonomous implementation.
- Reproducible verification.
- Independent review.
- Complex parallel development.
- Explicit engineering standards.
- Control over their own infrastructure.

Those are meaningful differentiators.

But the competitive advantage should not be **having more mechanisms than Claude Code, Cursor, OpenCode, or Codex**.

It should be delivering more reliable software with less developer effort.

The uncommitted onboarding, profiling, checkpoint, and fetch-deadline work all indicate that development is moving toward that objective.

My recommendation for the next development cycle would be:

| Investment | Allocation |
|---|---:|
| Everyday execution efficiency | 35% |
| Onboarding and developer experience | 30% |
| Reliability and consolidation | 20% |
| Benchmarking and measurement | 15% |
| Additional features | 0% temporarily |

**Keep the sophisticated engineering infrastructure. Make it almost invisible during ordinary coding.**

That is the direction I believe will make this harness genuinely competitive.

---

*Investigation scope: repository source, current uncommitted diff, registered linked worktrees, pending onboarding implementation, focused local tests, a reduced Git profiling run, and official competitor documentation. This was not a controlled head-to-head execution benchmark or a full security audit. I did not modify the repository or commit any changes.*
