# Review Policy and Frontier Review Pipeline

## Single unified frontier review pipeline

Both user-requested and delegation-gated reviews inherit the parent session’s model by default. The `reviewer` role uses `high` thinking and `security-reviewer` uses `medium`. Both use the read-only tool list `["read", "grep", "find", "ls", "bash"]`. For a cross-family review, configure a model override as described below.

- **Ad-hoc user-requested reviews** follow the one-review-on-request policy below (`/review` or one requested `subagent({ role: "reviewer" })` / `security-reviewer` on `pi`; `code-review` / `security-review` on Copilot CLI). `prove-it-works` is author verification (proving the change and reporting the test that fails on revert); it is not a review and never triggers one.
- **`/review` isolated dispatch (`pi`)**: `/review` (and `/review pr|branch|commit|uncommitted|folder`) preserves target-selection picking, `REVIEW_GUIDELINES.md` lookup, and rubric assembly, then dispatches an isolated `subagent` with `role: "reviewer"` and read-only tools via `orchestrator:subagent-dispatch` without injecting prompts into the parent session or running an inline code-fixing loop. Completion settles via `orchestrator:run-settled`, automatically marking `reviewVerified`.
- **Automatic `reviewer` gate in Pragmatic Orchestrator mode**: the default `warn` mode tracks edits but does not add `code-review` to the completion gate or prompt for review on commit or settlement. Only opt-in `enforce` mode requires review before `git commit`, `git push`, `gh pr create`, `gh pr merge`, or settlement (see `docs/harness/extensions.md`). By default, the gate triggers at 3 review-relevant files (`reviewThresholdFiles`) or 80 changed lines (`reviewThresholdLines`). Security-sensitive edits can trigger it below either threshold. Clear it either:
  - by inspecting the post-edit diff/files (`git diff`/`git show`/`git status`/`git log`/`gh pr diff` or `read`) and calling `orchestrator_record_review` with verdict `"pass"` or `"accepted_with_notes"` — **only** when the diff was not parent-edited once the review gate triggers while `reviewer` is enabled, dirty files `<= selfReviewMaxFiles` (`3`), changed lines `<= selfReviewMaxLines` (`150`), no dirty file matches `selfReviewBlockedPatterns` (`**/auth/**`, `**/auth`, `**/auth.*`, `**/auth-*`, `**/auth-*/**`, `**/auth_*`, `**/auth_*/**`, `**/*-auth*`, `**/*-auth*/**`, `**/*_auth*`, `**/*_auth*/**`, `**/oauth*`, `**/oauth*/**`, `**/*security*`, `**/*security*/**`, `**/*crypto*`, `**/*crypto*/**`, `**/*policy*`, `**/*policy*/**`, `**/*credentials*`, `**/*credentials*/**`, `**/migrations/**`, `**/.github/workflows/**`), and the turn mode is not `'security'`; or
  - by dispatching an isolated `subagent({ role: "reviewer", ... })`, `security-reviewer`, or `/review`. An isolated review is required for parent-edited diffs once the review gate triggers while `reviewer` is enabled, or whenever any self-review threshold check trips, unless bypassed by explicit user `/gate override <reason>`. Security-sensitive diffs specifically require `security-reviewer`.
  Any subsequent review-eligible edit after `reviewVerified` was set resets `reviewVerified` unconditionally, even if the follow-up edit is below the initial file/line threshold.

## Review finding continuity and explicit acceptance

Open review findings are carried across later reviews for the same change. A later review report cannot erase a finding, lower an earlier finding's severity (even with changed evidence or supporting text), or self-accept deferred risk; only an evidenced `fixed`/`disproved` disposition or explicit user acceptance removes a blocking finding. For the user to accept specific open findings as deferred risk, the explicit syntax is:

```
/gate override --accept-findings <id> [<id> ...] -- <reason>
```

- `--accept-findings` must be the first token after `override`, followed by one or more whitespace-delimited finding ids, a standalone `--`, and a non-empty reason.
- Ids are matched exactly and case-sensitively as whole tokens (never scanned from prose before or after the directive, and never interpreted as regex/glob patterns).
- Only the listed ids are deferred; an ordinary `/gate override <reason>` remains a one-shot soft-workflow bypass and does not permanently accept findings. Findings whose ids contain whitespace or are exactly `--` cannot be named by this syntax and must be fixed or disproved instead.

## Author-independent proofs and bounded remediation

- Independent review is author-independent and read-only: use the read-only `reviewer` or `security-reviewer` role, `/review`, or `interrogate` (2-3 adversarial angles plus one deduplicating verifier). `prove-it-works` is author-only evidence and never counts as a review.
- High-risk, security, complex, or explicitly requested changes require an independent proof. Sensitive diffs (the `selfReviewBlockedPatterns` paths plus auth, security, crypto, policy, credentials, migrations, and workflows) require `security-reviewer`. Cross-family reviewers remain optional through the role model override above; no default model pins are added.
- Never run redundant sequential re-reviews for an unchanged diff, never launch a gratuitous second reviewer, and never allow recursive reviewer spawning. One structured fan-out with a single deduplicating verifier is the maximum.
- Findings preserve concrete proof (failing test/repro/output), stable `id`, `severity` (P0-P3), original `evidence` and `revision`, and `disposition`. Keep unverified leads separate from confirmed findings. Confirmed adversarial, security, or correctness findings block. A later review cannot downgrade, omit, or erase an earlier finding; `fixed`/`disproved` requires `supportingEvidence` on the exact final candidate, and open P0-P2 findings remain blocking until evidenced resolution or the exact `/gate override --accept-findings <id> [<id> ...] -- <reason>` user deferral.
- The parent remediates root cause with tests and evidence, then revalidates the exact final candidate. Remediation is bounded by `attemptCap` 3, `loopAttemptCap` 3, `settleAttemptCap` 2, and plan `retries`. A cap, stall, flake, timeout, truncation, or unavailable review stops the loop and escalates with remaining findings, attempts, and evidence; fail-open statuses never clear a finding or count as passing proof.
- Role and ledger ownership stay single: no new reviewer role, finding ledger, or review pipeline.

## Opt-in strict closure versus legacy review revision

- W3 strict readiness is opt-in (`runStrictChange`, see [strict-readiness.md](strict-readiness.md)): vetoes are absolute and require a pinned independent exact-candidate closure, controlled bubblewrap verification, write-once evidence with clean-checkout replay, and reject stale/unbound/forged-deferred findings, candidate drift (including untracked bytes/modes/symlinks), missing/refused isolation, and corrupted/incomplete evidence. P3 stays visible and non-blocking; explicit trusted user acceptance remains visible.
- Legacy default `reviewRevision` hashes HEAD plus porcelain status plus tracked `git diff HEAD`, so it omits untracked bytes and is not whole-candidate proof. Self-review, `warn` mode, child reports, and W4 shadow/delta/cache proposals are never strict closure proof. Defaults stay `mode: "warn"` and `adaptiveGuidance: false`; no default strict/proof promotion or downgrade occurs.

## One ad-hoc review, only on request

Never start an ad-hoc `/review` automatically because a change seems non-trivial. When the user requests a review, run one isolated review:
1. **`/review`** on `pi` for interactive or targeted reviews (PR, branch, commit, folder, uncommitted); appends `REVIEW_GUIDELINES.md` and dispatches `subagent({ role: "reviewer", ... })`.
2. **A single `reviewer` / `security-reviewer` subagent** on `pi` (or `code-review` / `security-review` on Copilot CLI) when invoked directly by task.

Never run redundant sequential re-reviews for an unchanged diff, never launch a second reviewer because the first found little, and never allow unbounded recursive reviewer spawning. Inside `review-change` (Spec / Correctness / Standards axes) or `interrogate` (adversarial failure angles), **one structured parallel multi-axis or adversarial fan-out paired with a single deduplicating verifier** is permitted so long as it produces one consolidated review and spawned reviewers do not spawn further reviewers. If a `show-me-your-work` trail exists, pass it alongside the diff to that single reviewer.

## Cross-family reviewer model override

To avoid same-family judging bias, configure an explicit `model` (and optional `provider`) on `reviewer` or `security-reviewer` in global `~/.pi/agent/orchestrator-delegation.json` or trusted project `.pi/orchestrator.json`. When `model` (or `provider`) is explicitly set on a role without `inheritModel: true`, `RoleSpec` normalization automatically defaults `inheritModel` to `false` so the configured cross-family model is used instead of silently falling back to the parent model.

Global `~/.pi/agent/orchestrator-delegation.json`:

```json
{
  "roles": {
    "reviewer": {
      "provider": "example-anthropic",
      "model": "frontier-model",
      "thinking": "high",
      "tools": ["read", "grep", "find", "ls", "bash"]
    },
    "security-reviewer": {
      "provider": "example-anthropic",
      "model": "frontier-model",
      "thinking": "high",
      "tools": ["read", "grep", "find", "ls", "bash"]
    }
  }
}
```

Project `.pi/orchestrator.json` (nested under `"delegation"`):

```json
{
  "version": 1,
  "delegation": {
    "selfReviewMaxFiles": 3,
    "selfReviewMaxLines": 150,
    "roles": {
      "reviewer": {
        "provider": "example-anthropic",
        "model": "frontier-model",
        "thinking": "high",
        "tools": ["read", "grep", "find", "ls", "bash"]
      }
    }
  }
}
```

## Worklog-to-reviewer handoff (`pi`)

When an ephemeral swarm worklog run is active (multi-worker / `.worktrees/` execution), read the high-signal digest **before** worklog teardown and pass it into the `reviewer` / `security-reviewer` brief alongside the diff:

```ts
orchestrator_worklog({ action: "read", format: "digest", peek: true })
```

Passing `format: "digest"` and `peek: true` extracts unsuperseded `dead_end`, `interface_change`, and `blocker` entries without advancing the parent's cursor, so the isolated reviewer does not re-litigate resolved dead ends or miss upstream interface shifts.
