---
name: delegation-playbook
description: "Wave, review-brief, worker-tuning, and codemode/git-lock guidance. Use when: running multi-ticket waves, parallel workers, or review briefs."
---

# Delegation Playbook

On-demand reference for orchestrating multi-ticket waves, writing high-signal review briefs, and avoiding common subagent/tool pitfalls.

## 1. Subagent sizing & output discipline

- **Sizing `maxTurns`:** Choose each subagent's `maxTurns` to fit the task's complexity (omit for role defaults or pass a higher explicit `maxTurns` for deep multi-file work; the runtime automatically adds a 15% margin on top of `maxTurns` so workers do not wrap up early).
- **Long builds/deployments:** Pass `timeoutMs > 600_000` (e.g., `1_800_000`) to `subagent_wait` for long builds or deployments.
- **Bounding worker output:** Instruct workers to bound verbose command output (`--test-reporter=dot`, `--quiet`, `| tail -n 100`, targeted test files), avoid re-reading files already read in the run, use `grep -n` + `read({ offset, limit })` on large files, and filter/summarize in `codemode` instead of returning raw dumps.
- **`codemode` quoting & edit retries:** In `codemode`, build JSON and shell strings with `JSON.stringify` or clean variables instead of unescaped nested quotes; if an `edit` fails to match, `read` the target line slice before retrying.

## 2. Pre-spec & multi-ticket wave discipline

- **Verify per-domain defaults before planning:** Before writing a spec/plan, verify per-domain defaults against code: preserve existing security boundaries and defaults unless explicitly asked to change them, specify wire/consumer edge cases (cross-origin/header-exposure contracts, repeated or malformed headers, error responses), and require deleting replaced wrappers.
- **Wave test strategy:** For multi-ticket waves, record pre-existing baseline failures once in handoffs; per-ticket `coder` runs execute only focused tests for their ticket, then run the full test suite at most ONCE at the end with explicit `timeout: 300` when needed before the final review; run auto-fixable linters (`ruff check --fix` on touched files) before `ruff check`.
- **Shared modules & factories:** When editing shared modules/factories, run each touched domain's isolated test folder individually (not only the combined suite) so per-domain stubs and import-order isolation are verified.
- **Git commit serialization:** Never run parallel `coder` tasks that execute `git commit` in the same worktree; use linked worktrees or serialize commits to avoid `git index.lock` errors.
- **Finishing a wave:** When finishing a multi-ticket/spec implementation (unless told not to commit), commit clean logical units on a local branch (creating one via `git checkout -b ...` first if `HEAD` is detached) and report `git status`.

## 3. Final review briefs

- **Brief contents:** For the final review brief, include spec/ticket paths, exact verification commands, pre-existing baseline failures, an acceptance-criterion-to-file/test mapping, trace every new external contract (header, cookie, status code, env var, schema, cross-origin/header-exposure contract) to its consumer/reader, and treat changed files failing lint/test as failing (not unchanged from HEAD).
- **Reviewer timeouts:** Instruct `reviewer`/`security-reviewer` to always pass an explicit short timeout (e.g., `timeout: 60`) on bash test/verification commands and run only targeted tests (never unbounded multi-minute full suites).

## 4. Accountable parent and safe parallel fan-out

- **Accountable parent:** one parent owns direct and delegated work. Frame goal/scope/risks, choose direct vs delegated, brief each child with inputs, scope, expected output, validation, owned files, allowed actions, skills, and parent verification, then wait/steer/cancel with existing tools. Verify every child claim against real files/diff/commands/gate evidence before integrating; child summaries and `scope: "child"` verdicts are data only. Parent owns settlement/final report, reconciles conflicts/duplicates, protects unrelated work, and reports pre-existing failures, `passed`/`failed`/`not_run`/`unavailable`, and unverified risk (never bug-free).
- **Carrier-neutral safe fan-out:** partition bounded units and declare each writer's owned mutable files/dirs in the task/brief workflow text; no concurrent writer overlap. Serialize or isolate overlapping or unproven-disjoint writers in distinct linked `.worktrees/<slug>` with per-checkout `bin/pi-agent-dir --print`/`PI_CODING_AGENT_DIR` and explicit integration; the launcher does not check: the parent must stop before launch if a linked-worktree child lacks that per-checkout agent dir or would register duplicate tools. Use `dependsOn` edges for ordering; read-only roles (`explore`, `research`, `oracle`, `reviewer`, `security-reviewer`) may share paths. `orchestrator_workspace`/`orchestrator_reserve` are advisory only, not isolation/proof/security boundaries. Check changed files vs declared ownership, surface out-of-scope edits (via `git status`/worktrees), and reconcile before completion; reject post-conflict overlap, unreconciled merges, missing or unbounded ownership, and serialized read-only inspection.
- **Ownership carrier remains open:** current guidance declares ownership in brief/workflow task text; both brief/workflow text and optional additive sanitized ownership metadata are open/unapproved options with no default. Do not add ownership metadata or carrier-dependent schema fields (schema unchanged), or a scheduler/store/authority path; preserve no new ownership metadata.
