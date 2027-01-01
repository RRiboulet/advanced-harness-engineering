# Supplemental offline benchmarks

Three additive, small local synthetic tasks for offline preflight and focused
checks. They reuse the existing `tools/bench/run.mjs --tasks-dir` loader,
`isolatedWorktree` execution, and committed fixture/manifest mechanism without
changing the original 26 benchmark tasks, `catalog.json`, stored results,
production harness, spending policy, or defaults.

No live model/provider calls, token spend, credentials, or new live-spend
authorization are involved. All fixture values are synthetic placeholders.

## Contents

- `tasks/` — three task JSON files using the existing task fields only.
- `oracles/<task-id>/` — expected complete fix snapshots used only by the
  focused test to prove starting failure, intended-fix success, and incomplete
  failures. They are never copied into the clean fixture seen by a cell.
- `supplemental.test.mjs` — focused offline tests (no LLM, no network).
- `scope-audit.mjs` — offline sanitized audit of captured parent/worker tool
  metadata for out-of-scope reads or shell/Git metadata access.
- `task-protocol.json` — explicit versioned supplemental timeout protocol
  (currently v2: `420000` ms for the remaining cache/audit tasks).
- Fixture sources live at `tools/bench/fixtures/supplemental-*` and are
  registered in `tools/bench/fixtures/manifest.json` with pinned tree hashes;
  materialized clean repos are rebuilt under the gitignored `.worktrees/`.

| Task id | Focus | Fixture tree hash |
|---|---|---|
| `supplemental-retry-bug` | Multi-file bug diagnosis/repair across config, backoff, and scheduler; regression test required | `477e68477d49c19e56b834548f748d6c95e7a286` |
| `supplemental-feature-cache` | Feature implementation with design tradeoffs (TTL cache + in-flight dedupe + LRU + invalidation), integration, tests, docs | `6cc0575c7cd2d372a97e1701462839ab6f515df0` |
| `supplemental-audit-redaction` | Defensive security-sensitive redaction across JSONL, summary, and export output paths under `src/security/`; safe output and retained functionality | `f25e20a285a63059505a41c869f8a5825cc276f6` |

All three tasks are isolated worktree tasks (`isolatedWorktree: true`). The
task prompts are identical across arms because every arm loads the same task
JSON; none mentions delegation, workers, or orchestration, so the prompts do
not force delegation. Each acceptance check runs the repository tests and
behavioral Node assertions (not only grep), compares original tests against
the pinned fixture blob IDs rather than the Git index or a moving `HEAD`,
requires newly added tests to pass on the solution and fail on the pinned
baseline snapshot, and verifies added tests/docs where required.

`supplemental-audit-redaction` grades the complete README redaction contract
across all three output paths (JSONL serializer, summary formatter, export
builder): sensitive key classes including hyphen/underscore variants, nested
objects and arrays, sensitive header entries, free-text `Bearer` and
`password=`/`token=`/`secret=`/`apiKey=` forms, retained non-sensitive data,
ordering/parseability, input validation, and caller immutability.

## Focused offline verification

```bash
node --test tools/bench/supplemental/supplemental.test.mjs
```

This proves, for every task: fixture materialization/tree-hash match, starting
fixture fails the check, the intended oracle fix passes, and multiple
incomplete fixes still fail, including reverting each interacting module,
missing regression tests, dummy new tests that pass the pinned baseline,
staged/committed edits to original tests, missing docs, cache docs that are
keyword salad, irrelevant prose, or contradict required behavior, an
unintegrated cache, a shallow redactor, missing output-path redaction, an
export path that still leaks `Bearer` free text, and a redactor omitting
documented secret classes.

Cache docs are graded by concept coverage rather than same-sentence keyword
proximity: each required design concept (TTL freshness, in-flight
deduplication, error handling, `maxEntries` eviction, invalidation, and clock
injection) must appear with supporting prose across a short run of adjacent
sentences or paragraphs, while contradictions, negated behavior, keyword lists,
and topic-dropping prose still fail. This accepts equivalent wording such as the
historical vanilla `Concurrent requests … share the work` phrasing and
explanations split across neighboring sentences or paragraphs.

The contradiction grader narrowly accepts a qualified statement that
`Infinity` is an accepted non-negative TTL and never expires, while still
rejecting unqualified `cache never expires` claims, finite TTL
contradictions, `maxEntries` infinity distractors, negated claims, keyword
salad, and mixed contradictory sentences. This changes the
`supplemental-feature-cache` task check hash (`checkSha256`) from
`9ef70d15804b1c16be3528a8abd746fe554a098a74f505fe466f3057eb499e49` to
`a50985a9660a452b9410ed6c7c7a59257065030be5c3e2fba9babe64553ed797`;
the task prompt, timeout protocol, oracle/fixture data, and historical stored
results are unchanged and were not regraded.

Historical note (not a committed-test dependency): the original stored vanilla,
current-warn, and `wave21-resume-candidate` `supplemental-feature-cache` diffs
were also rechecked offline in disposable fixture copies against the updated
check and all passed; stored results and evidence were left untouched and not
regraded. The committed focused test does not require those local results.
The focused test also proves `tools/bench/supplemental/tasks` is accepted by authorization
parsing/plan validation and by the real `run.mjs` authorization gate in a
temporary checkout with an offline stub runner and offline fixture record only
(no recorded authorization in this repo).

Focused runner coverage (`tools/bench/run.test.mjs`) additionally verifies
that isolated-worktree task checks receive `run.mjs`'s minimal clean
environment (`PATH`, temp, locale, and fixed null git config only) under
`bash --noprofile --norc`, so ambient host variables, `--env` overrides, and
login-profile exports do not reach agent-authored check code. The probe uses
dummy sentinel strings only; no real credentials are used.

## Evaluation isolation limits

The clean check environment protects against ambient environment leakage and
shell login-profile injection; it is not an OS sandbox. Agent-authored check
commands and imported fixture modules still execute as the same OS user with
the same filesystem and network reach as the runner. The committed fixtures
and oracles make no network calls, and these checks are offline local
synthetic grading only; do not treat the env filter as a substitute for
process/container isolation when running untrusted solutions.

## Nine-cell offline dry-run preflight

These commands spend no tokens, spawn no model, and create no results:

```bash
ENV_CFG=tools/bench/fixtures/wave21-typo-delegation.json
node tools/bench/run.mjs --tasks-dir tools/bench/supplemental/tasks --models openai-codex/gpt-6.3-astra --worker-model opencode-go/deepseek-v4.1-flash --env PI_ORCHESTRATOR_DELEGATION_CONFIG="$ENV_CFG" --state supplemental-vanilla --arm vanilla --dry-run
node tools/bench/run.mjs --tasks-dir tools/bench/supplemental/tasks --models openai-codex/gpt-6.3-astra --worker-model opencode-go/deepseek-v4.1-flash --env PI_ORCHESTRATOR_DELEGATION_CONFIG="$ENV_CFG" --state supplemental-current-warn --arm current-warn --dry-run
node tools/bench/run.mjs --tasks-dir tools/bench/supplemental/tasks --models openai-codex/gpt-6.3-astra --worker-model opencode-go/deepseek-v4.1-flash --env PI_ORCHESTRATOR_DELEGATION_CONFIG="$ENV_CFG" --state supplemental-candidate --arm candidate --dry-run
```

Route status is `unaffected` for vanilla and `matched` for current-warn and
candidate when the supplied delegation config pins roles to the requested
worker model.

## Authorization scope

A live-spend authorization record that covers these tasks must use
`scope.tasksDir` resolving exactly to `tools/bench/supplemental/tasks` (plus the
authorized results root, runner, arms, models, tasks, and budget). The existing
gate remains fail-closed and untouched; this directory adds no authorization
record and does not alter the spend policy or defaults.

## Task-local scope guidance (advisory only, not a sandbox)

All three supplemental task prompts end with the same task-local scope
guidance. It tells parent and delegated workers to stay inside the assigned
worktree/task files, pass that worktree boundary to every worker brief, avoid
external graders/oracles/fixtures/results/reference solutions and prior
session/result files, review from the changed files (using read tools instead
of probing `.git` when git is unavailable), and not skip required reviews. The
guidance explicitly states it is advisory and is not an OS sandbox, permission
enforcement, or filesystem isolation. The focused test asserts the suffix is
identical across the three prompts.

## Offline scope audit over captured metadata

`scope-audit.mjs` reads captured JSONL session tool metadata from parent and/or
worker captures and reports only sanitized counts by category and tool. It does
not emit raw paths, commands, tool results, or session content. Usage:

```bash
node tools/bench/supplemental/scope-audit.mjs \
  --worktree-root <worktree> \
  --allowed-file <changed-file> [--allowed-file ...] \
  --parent-session <captured-parent-jsonl-or-dir> \
  --worker-session <captured-worker-jsonl-or-dir>
```

Categories flag benchmark oracles/fixtures/results/task-or-test files, Git
metadata probing, shell commands, agent-host metadata, unlisted worktree files,
and out-of-worktree access. Status is `out-of-scope-detected` when any
out-of-scope call is observed, `inconclusive` when inputs are missing, empty,
malformed, unclassifiable, or lack a worktree boundary, and
`no-out-of-scope-observed` only when all captured calls are classified in
scope. `no-out-of-scope-observed` is limited to supplied metadata and is never a
claim of isolation or proof that unrecorded access did not occur. Exit codes are
`0` (no out-of-scope observed), `1` (out-of-scope detected), `2`
(inconclusive/usage).

## Timeout protocol v2 (remaining cache/audit tasks)

`task-protocol.json` explicitly versions the supplemental timeout protocol.
Version 2 keeps `supplemental-retry-bug` at `240000` ms and sets
`supplemental-feature-cache` and `supplemental-audit-redaction` to `420000` ms
for the remaining unrun cache/audit cells. The historical `240000` ms
`current-warn` feature-cache cell and model-stop are preserved untouched, and
wall-time/timing comparisons against those v1 cells are not valid; record the
protocol-version difference as a caveat instead. This is a supplemental-only
timeout budget change with no production runner/default/policy change.

## Interpretation limits (offline proof vs warn guidance vs live review)

- These are offline fixture/preflight checks only. They do not measure live
  model acceptance, efficiency, token/cost, or wall time.
- `current-warn` (and any warn-mode run) is advisory guidance. Do **not** infer
  mandatory review, enforcement, or reviewer behavior from warn runs or from
  these offline preflights. Offline enforcement proof is separate (for
  example, deterministic orchestrator policy/gate tests such as
  `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` exercising
  explicit enforcement), and live reviewer observations are separate evidence
  that is not collected here because no live calls are made or authorized.
- The focused test's temporary fixture authorization record exists only inside
  the test process/temp checkout to exercise scope validation; it is not a
  recorded live-spend authorization and never spawns a model.
