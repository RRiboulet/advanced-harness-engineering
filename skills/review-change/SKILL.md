---
name: review-change
description: "Review a diff on Spec, Correctness, and Standards with proof. Use when: reviewing a branch, PR, diff, or after a non-trivial change."
---

# Review a change

Review a diff on three separate axes, so one kind of finding cannot mask another:

- **Spec**: does the change do what was asked, and only that?
- **Correctness**: does it break, regress, or miss an edge case?
- **Standards**: does it follow the repository's documented conventions?

Report findings; do not fix them unless the caller asked you to.

## Independence, continuity, and bounds

- This review is author-independent and read-only: do not edit files, do not treat `prove-it-works` as proof of review, do not spawn further reviewers, and never re-review an unchanged diff. `prove-it-works` is the author's own verification only.
- High-risk, security, complex, or requested changes must be proved independently through the read-only `reviewer`/`security-reviewer` role, `/review`, or `interrogate` (2-3 adversaries plus one deduplicating verifier). Sensitive diffs (auth, security, crypto, policy, credentials, migrations, `.github/workflows`) require `security-reviewer`. Cross-family models are optional via the existing role override config; there are no default model pins.
- Every finding needs concrete proof (failing test, repro, or command output), a stable `id`, `severity` (P0-P3), original `evidence` and `revision`, and a `disposition` (`open`, `fixed`, `disproved`, or `deferred`). Keep unverified leads separate from confirmed findings. Confirmed adversarial, security, or correctness findings block.
- Findings persist across reviews: a later report can never downgrade severity, omit, or erase an earlier finding. `fixed`/`disproved` needs `supportingEvidence` on the exact final candidate; open P0-P2 findings stay blocking until evidenced resolution or explicit user `/gate override --accept-findings <id> [<id> ...] -- <reason>`. Only the user can accept deferred risk; never self-accept.
- The parent remediates root cause with tests/evidence and revalidates the exact final candidate. Remediation is bounded by `attemptCap` 3, `loopAttemptCap` 3, `settleAttemptCap` 2, and plan `retries`. A cap, stall, flake, timeout, truncation, or unavailable review never clears a finding: stop, report remaining findings, attempts, and evidence, and escalate.
- W3 strict closure (`runStrictChange`) is opt-in and requires pinned independent exact-candidate closure, controlled bubblewrap verification, and write-once evidence/replay; stale/unbound/forged-deferred findings veto. Legacy default `reviewRevision` omits untracked bytes and is not whole-candidate proof. Self-review, `warn`/child reports, and W4 shadow/delta/cache proposals never replace strict proof; no default proof or strict downgrade.

## 1. Pin the diff

- Use the fixed point the user named (commit, branch, tag, `main`, `HEAD~3`). If none and the work is uncommitted, review the working tree against `HEAD`, including untracked files. Otherwise ask.
- Use `git diff <fixed-point>...HEAD` (three dots, against the merge base) plus `git diff HEAD` for uncommitted work, and note `git log <fixed-point>..HEAD --oneline`.
- Confirm the ref resolves and the diff is non-empty before going further.

## 2. Find the references

- **Spec**, in this order: a path or issue the user gave; issue references in commit messages; a spec, ticket, or playback in `docs/`, `specs/`, `.scratch/`, or the conversation. If there is none, the Spec axis reports "no spec available" and judges against the stated request only.
- **Standards**: every file that documents how code should be written, such as `CONTRIBUTING.md`, `CODING_STANDARDS.md`, agent instruction files, ADRs, and lint or format configs. Skip anything tooling already enforces.
- **Worklog context** (when an ephemeral swarm worklog run is active): before worklog teardown, call `orchestrator_worklog({ action: "read", format: "digest", peek: true })` and pass unsuperseded `dead_end`, `interface_change`, and `blocker` entries into the reviewer brief so resolved dead ends are not re-litigated and upstream interface shifts are checked.

## 3. Review each axis in isolation

If your environment can run isolated sub-agents with fresh context, you may run **one structured multi-axis fan-out** (one read-only sub-agent per axis in parallel, passing each the diff command, the commit list, any worklog digest, and the axis brief below) followed by **a single deduplicating verifier** that consolidates the three axes into one report. Never run redundant sequential re-reviews on an unchanged diff, and never let spawned axis reviewers recursively spawn further reviewers. Otherwise review one axis at a time, re-reading the diff for each and not carrying conclusions across.

**Spec brief.** Report (a) requirements missing or only partly done, (b) behavior nobody asked for (scope creep), and (c) requirements that look implemented but are implemented wrongly. Quote the spec line for each. When a PR body or proof report is provided for UI or workflow changes, check that human-reviewable verification artifacts are present (since artifacts live outside `git diff`); for multi-state flows (`>= 3` states or non-trivial transitions/error recovery), check that a Mermaid `stateDiagram-v2` statechart is present and matches the implemented transitions.

**Correctness brief.** Try to break the change: wrong results, unhandled edge cases (empty, null, boundary, duplicate, concurrent, retried), regressions in existing behavior, broken compatibility (public interfaces, persisted data, wire formats, config), error paths, and missing or weak tests. Check shared test fixtures and stub modules whenever imports or exported symbols change, and flag mock-only tests when a fast (`<2s`) real-boundary test (in-process client, ephemeral store, compiled query, or negative edge-case matrix) is feasible. Prove each finding with a run against the real code, such as a failing test, a repro script, or command output that shows the wrong behavior; always pass an explicit short timeout (e.g., `timeout: 60`) on bash test/verification commands and run only targeted tests (never unbounded multi-minute full suites). Never create temporary or scratch files inside the git repository; place any temporary probe scripts in `/tmp/` and leave the repo working tree untouched. When a run is impractical, give the concrete failing path step by step with `file:line`. Label anything weaker as "unverified" and keep it separate. Leave out pure style.

**Standards brief.** Report each place the diff breaks a documented standard, citing the file and rule. Then check the smell baseline in [references/smells.md](references/smells.md). Smells are always judgement calls, and a documented repo standard overrides them. Flag comments that rationalize avoidable workarounds or escape hatches in code this repo controls (timing, race, retry, or legacy excuses) as defects; allow legitimate external/upstream workarounds only when they cite an upstream reference and removal condition/expiry.

## 4. Report

Present the axes under separate headings. Do not merge or re-rank findings across axes.

```text
## Spec
- <finding> — quoted requirement — where in the diff

## Correctness
- <finding> — proof: <command and output, or failing path with file:line>
Unverified:
- <suspicion> — what would confirm it

## Standards
- <finding> — rule or smell — hunk

Summary: <count per axis>; worst per axis: <one line each, or "none">
```

"No findings" is a valid result for any axis.

For `subagent-report`, put confirmed findings in the structured `findings` array with the fields above and include `revision`. Keep the separate Unverified section out of confirmed findings.

## Blocking Verdict Rule

- Any confirmed **Spec**, **Correctness**, adversarial, or security finding (including contract/header regressions such as missing consumer-visible cross-origin or header-exposure contracts, security-surface widenings, dead wrappers left behind by a migration, malformed header/input bugs, or new lint/test regressions on changed files) MUST be treated as **blocking**: emit `subagent-report` with `status: "blocked"` and list every confirmed blocking finding in `unresolved`.
- Never defer confirmed Spec, Correctness, adversarial, or security findings as "non-blocking follow-ups." Only return `status: "ok"` with `unresolved: []` when there are zero confirmed blocking findings.
- Timeout, truncation, unavailability, flakiness, stalls, or attempt caps never clear a finding or count as a passing review; report the remaining findings, attempts, and evidence and escalate.
