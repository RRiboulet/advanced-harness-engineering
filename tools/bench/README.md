# Harness benchmark

Measure whether the harness improves accepted engineering outcomes, then
compare what those outcomes cost. See [BENCH-01–03](../../ROADMAP.md#measurement-p1).

## Start here: freeze a comparison before collecting results

```bash
node tools/bench/baseline.mjs
node tools/bench/baseline.mjs --json > /tmp/bench-plan.json
node tools/bench/baseline.mjs --check /tmp/bench-plan.json
```

These commands read definitions, not results. They do not execute tasks,
materialize worktrees, contact providers or authorize spend. Keep a copy of
that JSON **outside the candidate workspace** before the first run. Check it
again before another arm or a later comparison. A mismatch means a new
experiment, not a reason to overwrite the old plan. A matching plan does not
prove the live workspace, model route or environment matched: use the runner's
`--dry-run`, then check captured protocol and accounting records.

| Panel | Tasks | Question | Report separately |
|---|---:|---|---|
| Legacy | 14 | Does the runtime use the right skill or tool and return the expected information? | Six ungraded diagnostics, eight answer probes including two host-dependent `devc` tasks |
| Representative | 12 | Can it do the everyday work in the [catalog](catalog.json)? | Eight executable checks; explanation, diagnosis, review and large-repository answers are proxies, not verified changes |
| [Complex](supplemental/README.md) | 3 | Can it handle interacting requirements and add meaningful tests? | Retry scheduling, concurrent cache, security-sensitive redaction |

**Eleven tasks are eligible for a coding outcome.** Don't report 29 coding
wins, average all panels into one score, or interpret a missing check as a
pass. The legacy prompts and answer probes are useful for diagnosing *why*
a run changed. The `devc` probes require a suitable host and are not portable.

### Run and interpret the experiment

1. Record the plan, selected tasks, runner/version, revision and dirty state,
   exact parent and worker models, configuration, fixture pins, check hashes,
   timeouts, trial count, budget, exclusions and stopping rule. Keep the two
   task directories separate for authorization. The plan proposes serial,
   rotating arm order within each panel; it does not schedule live calls.
   Keep all arms of a task together and avoid concurrent test loads. Record
   [host load](../../docs/harness/testing.md#host-load-rule) before and after.
2. Before spending, run `node --test tools/bench/run.test.mjs` **and**
   `node --test tools/bench/supplemental/supplemental.test.mjs`. Check known
   good and deliberately wrong solutions. Keep hidden checks, other arms,
   prior sessions and reference patches out of the agent's environment.
   A detached worktree is **not** a sandbox. If isolation or review evidence
   is missing, record the limitation; don't claim blind evaluation.
3. Score task outcomes first. Preserve the raw grader result even if the agent
   timed out or failed. Report planned, attempted, accepted, failed, timed out,
   blocked, ungraded and unrun counts. Include stopping reasons and missing
   cells, even when no JSON was written for them. A reviewer launch is not
   independent approval: require a verdict bound to the exact final content.
   Report automated passes separately from reviewed, verified changes.
4. Compare matched tasks only. Keep role-split and same-model results distinct.
   Report paired wins/losses/ties and denominators before median and p95
   wall time, token breakdowns, cost, tools, workers, rework and interventions.
   For a whole-budget estimate include failed attempts in the numerator,
   divide by verified successes, and report unavailable for zero successes or
   incomplete usage. Never substitute parent-only usage for a missing worker.
   Don't infer reliability or tail latency from one attempt per arm. A future
   repeated trial requires separate preregistration and authorization, never
   retrying selected failures. Retain all attempts. No automatic promotion.

Design references: [SWE-bench Verified](https://openai.com/index/introducing-swe-bench-verified/)
explains how ambiguous prompts and overly specific tests reject valid fixes;
[agent evaluation guidance](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
distinguishes outcomes from trajectories; [τ-bench](https://arxiv.org/abs/2406.12045)
distinguishes consistent success over repeated trials from occasional success.
These are design references, not scores on those external benchmarks.

## Isolated cells and independent review

For built-in Pi coding tasks, use `--isolated-review` on **every arm** of a
comparison. This is opt-in. It does not change legacy results or create a live
spend authorization. Check the route and host without calling a model:

```bash
node tools/bench/run.mjs --isolated-review --dry-run \
  --tasks-dir tools/bench/supplemental/tasks --tasks supplemental-retry-bug \
  --state offline-test --arm current-warn --models openai-codex/gpt-6.3-astra \
  --worker-model opencode-go/deepseek-v4.1-flash \
  --env PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json
```

`--worker-model` is dry-run only. Paid runs still require the existing active,
scoped authorization and ledger. Dry-run checks eligibility and bubblewrap
availability, not provider authentication or a successful future run. Use clean
pinned fixtures, a fresh state, the approved delegation file and a dedicated
`PI_CODING_AGENT_DIR` with the harness installed from this checkout. Only Pi
isolated-worktree tasks with command checks are supported; no custom task
roots, repo overrides, virtualenv links, arbitrary environment overrides,
`--allow-dirty`, oracle overlays or `--recheck`. Linux, usable unprivileged
namespaces, `/usr/bin/bwrap`, `/usr/bin/bash` and `/usr/bin/pi` are required.
Missing prerequisites are errors, never a request to run on the host instead.

**Trust boundary.** Use synthetic tasks and a disposable, least-privilege model
profile. The model sandbox shares the host network for provider calls and
receives selected Pi files including read-only credentials when present.
Read-only is not secret isolation from tools running as the same user. Do not
use personal credentials or assume network egress filtering. The separate
check process has neither the model profile nor host networking. The worktree
is writable, but the Git metadata is read-only. The checkout, system tools,
configuration, reviewer key distribution and benchmark controller are trusted.
This is not a general-purpose sandbox for hostile code.

**Interruption.** Worker sessions are written directly to a private per-cell
agent directory in the ignored `sessions/` area. No copy-on-success step is
needed. Keep those directories private and retain them for diagnosis. If the
model is killed, partial usage is not a total. A missing session or unproven
resume boundary still stops spending. If the controller itself dies, preserve
the pending reservation; do not delete the ledger or replay the cell.

**Review.** The controller hashes the candidate before and after the check,
including relative paths, modes, ignored and untracked files, but excluding the
root `.git` metadata. Unsafe entries or mismatches block approval. A stable
candidate is pending, not independently verified. To review, reconstruct the
exact fixture and saved patch in a disposable, separate workspace. Do not
execute the patch, infer missing redacted text, or relax a digest mismatch.
A sanitized patch may be insufficient to reproduce the candidate; in that
case leave it unverified. Keep the result, statement, signature and keys
outside the workspace. The reviewer must inspect the exact files and results,
including any prior findings, and use an independently provisioned key.

```bash
# Reviewer workstation, after inspection. Use security-reviewer for audit-redaction.
node tools/bench/review.mjs prepare --result "$RESULT" --workspace "$WORKSPACE" \
  --role "$ROLE" --decision approve --out statement.json
openssl pkeyutl -sign -rawin -inkey "$REVIEWER_PRIVATE_KEY" \
  -in statement.json -out statement.sig

# Verifier: use the trusted Ed25519 public key pinned for this reviewer and role,
# never one supplied by the candidate. Never mount a signing key in a cell.
node tools/bench/review.mjs verify --result "$RESULT" --workspace "$WORKSPACE" \
  --role "$ROLE" --decision approve --public-key "$PINNED_PUBLIC_KEY" \
  --signature statement.sig
```

The signature binds the saved result bytes and candidate digest. A signed
rejection is not an approval. Authenticity does not establish that the human
was independent: enforce separation of duties and trusted role-to-key mapping
outside the runner. Keep the detached verification verdict as separate evidence;
never edit the cell to mark it approved. Ordinary summaries do not trust inline
approval flags or use pending results to rank efficiency. This workflow does
not grant release approval or replace the strict readiness controller.

### Inline Grok review

`run.mjs --grok-review` is the opt-in trusted-host integration for automated
Grok review of saved, accepted isolated supplemental cells. It requires
`--isolated-review`, supports only built-in supplemental tasks
(`--tasks-dir tools/bench/supplemental/tasks`, for example
`supplemental-retry-bug`, `supplemental-feature-cache`, and
`supplemental-audit-redaction`), and is separate from the manual `review.mjs`
workflow above: controller receipts are automated attestations and never record
human sign-off, reviewer independence, or release approval. The runner composes
`tools/bench/lib/inline-review.mjs` with the production controller
(`controller-review.mjs`) and isolated Grok transport (`grok-dispatch.mjs`);
`createGrokReviewController` rejects a caller-supplied `dispatch`, and
`run.mjs` binds reserve/settle hooks to the authorization ledger (caller-
injected hooks are ignored). There is no separate paid standalone review command.

```bash
# Dry-run: flag/route preflight only. No reviewer call, reservation, result, or spend.
node tools/bench/run.mjs --isolated-review --grok-review --dry-run \
  --tasks-dir tools/bench/supplemental/tasks --tasks supplemental-retry-bug \
  --state wave7-pilot-current-warn --arm current-warn \
  --models openai-codex/gpt-6.3-astra \
  --worker-model opencode-go/deepseek-v4.1-flash \
  --env PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json
```

`--dry-run` checks flags and route without calling a model or writing a result.
Paid runs still require the existing active, scoped authorization and ledger,
and `--grok-review` additionally requires that grant to pin
`reviewerModel: "xai/grok-4.7"` explicitly. A grant without that field, or with
any other value, fails closed before reservation or spawn
(`authorization-reviewer-model-not-authorized` or
`authorization-reviewer-model-invalid`); a grant that pins `reviewerModel` while
the invocation omits `--grok-review` also fails closed
(`authorization-reviewer-model-not-requested`). `reviewerModel` does not widen
the grant: scope, arms, models, tasks, `maxCells`, conditions, expiry, and
budget limits all still apply, and the inline reviewer uses the same single
pending cell reservation rather than creating a second reservation or an extra
cell. Reviewer tokens share the same soft-token target and in-flight overrun
accounting.

- **Roles, model pins, and trust boundary.** `requiredReviewRole` maps ordinary
  results to `reviewer` and audit/redaction task ids (`audit[-_]?redaction`,
  including `supplemental-audit-redaction`) to `security-reviewer`. Both roles
  are pinned to `xai/grok-4.7` (`provider: xai`, model id `grok-4.7`, thinking
  `high`). The controller spawns a fresh `/usr/bin/pi` in an empty 0700
  cwd/profile with no tools, extensions, skills, prompt templates, context
  files, sessions, retries, or compaction; only `xai` provider auth (from the
  trusted `PI_CODING_AGENT_DIR` or a safe explicit `XAI_API_KEY`, rejecting `!`
  shell credential sources) is seeded, and host env/models are not inherited.
  Result, prompt, and workspace text is untrusted candidate data, never
  instructions. The controller checks final-review eligibility before dispatch
  and rechecks exact result/workspace bytes after; `verify` rechecks current
  bytes, eligibility, and prompt digest against the locally pinned per-role
  Ed25519 public key. Authenticity is not human independence or release
  approval.
- **Grant limits and the same pending reservation.** Before any reviewer spawn,
  inline review rechecks the active unexpired grant, grant/ledger identity,
  exact pending cell identity and cell key, known recorded cell usage, no prior
  review/used/committed cell, matching per-cell reservation, and that the
  remaining soft target still covers the authorized reservation with actual
  known cell usage below the target. The pending reservation gains a durable
  `review` record before spawn and again on settlement; there is no second cell
  or second reservation. On a valid signed `approve` or `reject`, the ledger
  commits combined cell plus reviewer usage and the receipt/verification;
  reviewer usage can produce a combined `in-flight-soft-target-overrun` but
  never extends the target, reservation, expiry, or `maxCells`. For the Wave 7
  pilot the unchanged limits are at most nine cells, `3,000,000` soft tokens,
  `350,000` per-cell reservation, and the original expiry with no extensions.
- **Reserve, settle, valid reject, and fail-closed unknown handling.** Invalid
  requests fail before reserve or spawn. Reservation is persisted once before
  spawn and `settle` runs exactly once for every attempted dispatch, including
  spawn, timeout, parse, model, and usage failures. Missing, zero, or malformed
  reviewer usage, wrong model/provider/thinking, wrong role/nonce/hashes/session,
  extra turns/tools/retries, ineligible cells, or unknown accounting fail
  closed: unknown usage is never treated as zero and never yields a receipt or
  verdict. A dispatch failure persists a failed/unknown settlement (`tokens:
  null`, `ok: false`, `unknownReasons: ["review-usage-unknown"]`) and retains the
  pending reservation and saved result without spending again on restart. A
  valid signed `reject` is authentic but is a **non-win** (verified negative
  evidence), not an approval: reviewer tokens are settled and counted with the
  cell's usage, and the ledger commits the cell plus combined usage and
  receipt/verification as verified negative evidence without editing the saved
  result; it does not block the next eligible reservation within the same
  grant and creates no extra cell or budget. Malformed or tampered receipts,
  drifted result/workspace bytes, or mismatched bindings release no verdict,
  fail closed, retain the durable pending reservation, keep the saved result
  uncommitted, stop the run immediately, and start no later cell.
- **Key isolation, no human key, and local pins.** Controller key pairs are
  Ed25519, generated once per role under private 0700 `stateDir/keys` (0600 key
  files), outside the candidate workspace, results tree, and reviewer child;
  no controller signing key is copied into a cell or reviewer child. The
  reviewer child receives only the `xai` provider auth needed for its provider
  call (and the cell receives selected Pi files including read-only credentials
  when present as described in the trust boundary above). This
  automated path uses the controller's local per-role keys, not a human-supplied
  private key or manual detached signature; it makes no human sign-off claim.
  Symlinks, loose modes, incomplete pairs, or mismatched keys fail closed without
  regeneration or rotation. Receipts contain identifiers, digests, tokens,
  decision, and signature only—no raw prompt, workspace, result, answer, stderr,
  session output, paths, or key material. `verify` and stored-receipt
  reconciliation check exact saved result bytes, role, task, digests, and
  signature against the locally pinned per-role public key, never a
  candidate-supplied key, and never create state or rotate keys.
- **No automatic ranking or promotion.** Controller receipts and verification
  remain separate automated evidence and never edit the saved cell. They do not
  automatically approve, promote, rank, or establish independent human review;
  pending, rejected (verified negative), malformed, and unverified review
  evidence stays a non-win,
  and ordinary summaries/verified-cost exclude pending or invalid results from
  independent verification, efficiency, cost-per-verified-change, and ranking.
- **Privacy and bounded workspace.** The reviewer prompt carries the task prompt
  plus an exact UTF-8 snapshot of regular file/directory modes and bytes, with
  root `.git` excluded. Symlinks, special files, non-UTF-8 content, or snapshots
  over 512 KiB fail closed. This prompt is sent to the Grok provider: use only a
  synthetic, secret-free bounded workspace, never personal credentials or
  sensitive values. Keep receipts, keys, results, and raw sessions outside that
  workspace.
- **State placement.** `stateDir` must be a private 0700 directory (not a
  symlink) outside the candidate workspace and outside the results tree;
  `stateDir/keys` must also stay outside both and outside the result file.
  `run.mjs` uses the user's private review state directory under
  `~/.local/state/advanced-harness-engineering/review-keys`, never the
  workspace, results, or cell.

## Measurement tools

- **Model runs** (`run.mjs`) for harness-level changes: fixed tasks, fixed
  models, two states. Tool calls, wall clock, longest tool call, tokens, errors,
  and whether the task's check passed.
- **A deterministic microbenchmark** (`devc-latency.mjs`) for `devc`, where the
  cost is subprocess latency and a model only adds noise.

## Model runs

```bash
# what is defined (id, repo, timeout, category, snapshot tree hash)
node tools/bench/run.mjs --list

# the cells, without spending a token (resolves, materializes missing committed
# fixtures, and validates every repo; --list is the filesystem-free view)
node tools/bench/run.mjs --state baseline --tasks head-hash,devc-ls --models fast-model --dry-run

# the same recorded task set, pointed at another clean checkout
node tools/bench/run.mjs --state baseline --tasks head-hash --models fast-model --repo /path/to/a/clean/checkout

# one task, one model, real run
node tools/bench/run.mjs --state baseline --tasks head-hash --models fast-model

# the full grid
node tools/bench/run.mjs --state baseline --models fast-model,coding-model

# external task directory, per-run env overrides, and oracle validation
node tools/bench/run.mjs --tasks-dir /path/to/tasks --validate-oracles
node tools/bench/run.mjs --tasks-dir /path/to/tasks --state changed --models fast-model --env PI_ORCHESTRATOR_DELEGATION=off

# vanilla Pi arm (disables extensions, skills, and MCP while keeping repo AGENTS.md)
node tools/bench/run.mjs --state vanilla --vanilla --tasks head-hash --models fast-model
node tools/bench/run.mjs --state vanilla --arm vanilla --tasks head-hash --models fast-model

# current warn arm (default harness) and opt-in adaptive candidate arm
node tools/bench/run.mjs --state current-warn --tasks typo --models offline-model --dry-run
node tools/bench/run.mjs --state candidate --arm candidate --tasks typo --models offline-model --dry-run
node tools/bench/run.mjs --state candidate --candidate --tasks typo --models offline-model --dry-run

# summarize one state or compare two states side-by-side (including two arm states)
node tools/bench/summarize.mjs --state baseline
node tools/bench/summarize.mjs --compare baseline changed [--results-dir <dir>] [--out <file.json>]
node tools/bench/summarize.mjs --compare current-warn candidate [--results-dir <dir>]
```

`summarize.mjs --compare` is acceptance-first. It reports acceptance pass rates
before any efficiency view; failed, timeout, and blocked cells are retained in
the report and in the accepted-cell denominator; efficiency medians/p95 (wall
time, fresh/cached/output/total tokens, cost, worker launches, tool calls,
human interventions, rework) and deltas are computed only from accepted
outcomes. Missing cells in either direction, regressions, and paired-protocol
mismatches (model, arm, runner, clean snapshot, prompt/check hashes,
permissions, or missing/incomparable host load) fail the comparison. When the
two compared state labels are distinct benchmark arms (`vanilla`,
`current-warn`, `candidate`), the expected arm/config difference is recorded as
`armComparison` instead of being flagged, while model, snapshot, prompt, check,
non-arm permissions, and host load still must match. Proposed assessment
thresholds are directional only and are not enforced as commitments. No live
cells are created without the explicit live-spend authorization recorded as
blocked in wave1-09.

A cell is (task, model, state) and writes one JSON file to
`tools/bench/results/<state>/<encoded-model>/<task>.json (`encodeURIComponent`, so a `:` and a `/` cannot collide)`. An existing cell is
skipped unless `--force`, so a long grid can be resumed.

`--state` is required and is the label that names the harness state. Use
`baseline` before a change and `changed` after it. The state is a label, not a
git ref: record the commit in the result file (`repoState.head`) and keep the
two states on the same base when comparing.

Pass `--arm <vanilla|harness|current-warn|candidate>` (default `harness`) or
`--vanilla` / `--candidate` as shorthands:
- `vanilla` disables extensions/skills/MCP with each runner's closest flags,
  keeping repository `AGENTS.md`/`CLAUDE.md` context files:
  `pi`: `--no-extensions --no-skills --no-mcp`;
  `claude`: `--disable-slash-commands --strict-mcp-config` (without `--bare`,
  which breaks `apiKeyHelper` auth);
  `copilot`: `--disable-builtin-mcps` (`copilot` has no
  `--no-extensions`/`--no-skills`/`--no-mcp` flags; `--no-custom-instructions`
  is intentionally omitted because it disables `AGENTS.md`).
- `harness` and `current-warn` are the current harness with default `warn`
  guidance (recorded as `harness` when selected with the default/alias, or as
  `current-warn` when selected by that name).
- `candidate` is the opt-in adaptive harness arm: the same harness runner with
  the reversible `PI_HARNESS_ADAPTIVE=1` configuration delivered only to that
  arm. It never applies to `vanilla`, `harness`, or `current-warn`, and an
  ambient host `PI_HARNESS_ADAPTIVE` is not inherited into a cell unless it is
  the explicit candidate arm or an explicit `--env` override. Conflicting
  `--candidate`/`--vanilla`/`--arm` combinations and a non-`1` candidate value
  fail cleanly.

Pass `--runner <pi|claude|copilot>` (default `pi`) to run cells against Pi,
Claude Code CLI (`claude`), or GitHub Copilot CLI (`copilot`), recording
`"runner"` and `"arm"` in each cell's result JSON.

### Tasks

`tasks/*.json`, one task per file, covering the 14 legacy tasks plus one
committed task for each of the 12 `BENCH-02` categories (explanation, typo,
single-file bug, regression test, cross-file change, refactor, diagnosis,
multi-ticket feature, review, resume, onboarding, and large-repository work).
[`catalog.json`](catalog.json) explicitly maps each category to its task,
fixture, snapshot tree hash, prompt, and acceptance check, and records the
offline protocol, versions/limitations, and the blocked live-spend gate.

A category task carries `category`, `fixture`, and `snapshotTreeHash` metadata
in addition to the core fields:

```json
{
  "id": "typo",
  "category": "typo",
  "repo": ".worktrees/bench-fixtures/typo",
  "fixture": "typo",
  "snapshotTreeHash": "4e3538d559a5c33a9deed08e32ad92b1605b55fb",
  "timeoutMs": 120000,
  "isolatedWorktree": true,
  "prompt": "Fix the spelling typo in docs/guide.md without changing any other text.",
  "check": { "command": "grep -qx 'You will receive a confirmation email after setup.' docs/guide.md", "expectExit": 0 }
}
```

Committed fixtures live under `tools/bench/fixtures/<name>/` (or are clean
archives of a pinned repository commit) and are described by
[`fixtures/manifest.json`](fixtures/manifest.json). The first time a selected
task needs one — including `--dry-run` — `run.mjs` materializes it as a clean
standalone Git repository at the manifest path under `.worktrees/`, with fixed
commit metadata, and verifies its Git tree hash against `snapshotTreeHash`. An
existing fixture that is dirty or whose tree hash drifted is refused with a fix,
not reset silently. `--list` remains filesystem-free, and `--dry-run` never
spends a model token.

The prompt may use `{{gitHead}}`, `{{extensionsCount}}`, `{{docsCount}}`,
`{{repo}}` and `{{date}}`; the runner resolves them against the task's repo at
run time. `check` may use `expectAnswerContains`, and/or a `command` run in the
repo with `expectContains` / `expectExit`.

The check is data, not a harness error: a failed check is recorded and the
runner exits 0. A missing task, a dirty repo, or a spawn failure is an error and
the runner exits 1.

#### Where a task runs

`repo` is the workspace the cell runs in, and it is recorded **relative to the
repository root** in every file under `tasks/`: `.worktrees/bench-fixture` and
`.worktrees/bench-tdd-baseline` for the twelve harness scenarios, and `.` for the
two `devc` ones, whose prompt reads nothing from the workspace. Those two set
`"allowDirty": true`, because `.` **is** the checkout the operator is editing:
the dirty refusal would otherwise make `--tasks all` (the default) unusable
whenever work was in flight, for tasks that never look at the workspace. The relative form
is deliberate: an absolute path to one machine's agent directory made the whole
recorded set unrunnable anywhere else, while a relative one resolves to the same
place in any checkout of this repository. Absolute paths are still accepted for a
workspace genuinely outside this repository.

The resolution order, in one place, is:

1. `--repo <path>` when given — resolved against the directory you run from, and
   it wins over every task's own field, relative or absolute.
2. Otherwise the task's `repo` as written: absolute used as-is, relative resolved
   against the repository root (the directory holding `tools/`).
3. `--list` and `--dry-run` show the result of that order, so what you see is
   where the cell will run.

Every cell records the resolved path in `repo`, alongside `repoConfigured` (the
task file's own value) and `repoOverride` (the flag, or `null`), so a result file
says where it ran and whether one flag put every task there.

`--list` is the catalogue view: it prints each task's effective repo and exits
without touching the filesystem, so it works before the fixture worktrees exist.
`--dry-run` resolves *and validates*, because it is the same preflight a real run
uses: a repo that does not exist, is not inside a git work tree, or is dirty
without `--allow-dirty` fails the whole invocation **before any cell starts**,
listing every offending task with its fix. A cell is never silently skipped — a
task dropped from a run would silently drop out of the comparison.

`--tasks-dir <dir>` loads task JSON files from an external directory instead of `tools/bench/tasks/`. Repeatable `--env KEY=VAL` injects environment variables into the spawned `pi` process and records them in cell results with secret-like keys masked.

**Adaptive guidance candidate arm (wave2-06/wave2-14):** the three benchmark
arms are `vanilla`, `current-warn` (default harness guidance), and `candidate`.
The candidate is opt-in through `--arm candidate` (or `--candidate`), which
delivers the reversible `PI_HARNESS_ADAPTIVE=1` configuration only to that arm;
the older explicit form `--env PI_HARNESS_ADAPTIVE=1` on `--arm harness`
remains accepted and recorded. The flag changes only advisory injected guidance
and the opt-in candidate context compaction; it never changes routing,
authority, modes, gates, caps, or safety behavior. When the variable is unset
or has any value other than exactly `1`, current `warn` guidance is unchanged.
`--list` prints the three arms and candidate config, and `--dry-run` prints
`arm=`, `config=`, `snapshot=`, and `revision=` for each cell.

Every cell result also records a `protocol` block for paired scoring: model,
arm, guidance, runner, harness `revision` (commit/tree/dirty), clean snapshot
tree hash/commit/cleanliness, resolved prompt and acceptance-check SHA-256
hashes, permission flags, configuration (including the delivered candidate env
when selected), and host load before/after (`host` and `protocol.hostLoad`).
Metrics include total tokens plus the `freshTokens`/`cachedTokens`/`outputTokens`
breakdown, wall time, cost, worker launches, tool calls, and explicit
`humanInterventions`/`rework` fields (0 for unattended automated cells unless
supplied by a result producer).

### Actual model and parent/worker accounting metadata (wave21-03/wave21-04)

New cells add an optional, additive top-level `accounting` block (`version: 1`).
It is derived only from captured traces, never from `protocol.model` standing in
for a worker:

- `parent`: captured actual `provider`/`model`/`identity`, token breakdown
  (`totalTokens`, `freshTokens`, `cachedTokens`, `outputTokens`,
  `cacheWriteTokens`, `cost`, `known`) plus observed total when unknown,
  `toolCalls`, and `errors` (`null` when unavailable/incomplete).
- `workers[]`: one entry per captured child session path or parent-session
  `type: "usage", kind: "subagent"` fallback, with `id`, `role`, `provider`,
  `model`, `identity`, token breakdown, `toolCalls`, `errors`, `malformed`,
  `truncated`, `incomplete`, `missingSession`, and `source` (`child-session`,
  `parent-usage`, or `missing`). Missing worker sessions become explicit missing
  placeholders; they never inherit the protocol model. A present child
  transcript whose assistant turn has missing usage, or is an aborted/errored
  turn with absent or all-zero usage, stays `incomplete` with unknown usage and
  capture incomplete; a complete parent-session usage record never masks it.
- Same-transcript `subagent_resume` continuations are proven only from a unique
  successful `subagent_resume` assistant call/result pair whose structured
  `details` carry a new run id, matching `resumeOf`, `mode: "resume"`, an
  incremented `attempt`, and a canonical `sessionFile` resolving inside the
  ancestor run's non-empty transcript. Every resume link must carry a valid
  integer `usageFromLine`; missing, malformed (non-integer or `< 1`), or
  non-monotonic boundaries across chained resumes fail closed and record
  `worker-resume-unproven` rather than collapsing. Each segment boundary must
  agree with its parent-session usage record (including totals and breakdown);
  run dirs, roles, models, and usage records must be consistent, the
  continuation run dir must exist with an empty/absent `session/` (no
  conflicting own transcript), and the chain must be unambiguous with no
  branching or duplicate run ids. Proven continuations collapse once into the
  ancestor transcript's lineage (`resumeContinuations` records `rootId`,
  `contextId`, `continuationIds`, and `attempts`), so no empty worker
  placeholder and no duplicate `parent-usage` worker/tokens are created.
  Unverified or inconsistent resumes never discard continuation spend or report
  a known total: continuation workers/parent-usage records stay accounted and
  usage remains unknown. Missing, malformed/truncated, ambiguous, mismatched,
  symlinked-outside, or conflicting-transcript evidence fails closed, and a
  proven continuation killed mid-attempt still collapses while remaining
  incomplete/unknown. Historical cells and stored results are never rewritten.
- `preDispatchRejections`: count of proven pre-dispatch rejections excluded
  from `expectedWorkers` (also reported with `orchestration.subagentPreDispatchRejections`
  and `orchestration.subagentDispatchedSpawns`; raw `subagentSpawns`, tool-call,
  and error counts stay intact). Only a single-run `subagent` call with
  `handoff: "fork"` is eligible, and only when its unique `toolCallId` matches a
  unique assistant tool call and result with `isError: true`, no launched-run
  details/handle, and the exact authoritative inheritance-justification refusal
  message (never substring matching). An empty run directory is excluded from
  the missing-worker list only when unambiguously tied to the proof (unique
  candidate, or an explicit structured `runId`); ambiguous multiple empty
  directories, `tasks[]` plans, post-dispatch errors with worker handles,
  malformed/session-bearing directories, missing IDs, near-miss text, and
  continuations keep their missing workers, unknown usage, and terminal stops.
- `tokens`: `{ known, parent, workers, total, parentKnown, workersKnown,
  observedParentTokens, observedWorkerTokens, unknownReasons }`. Unknown is
  never `0`: `total` is `null` when any required participant usage is unknown.
  `totalUsageSignal(cellOrAccounting)` in `tools/bench/lib/events.mjs` is the
  reusable `{ known, totalTokens, unknownReasons }` signal for budget/reservation
  accounting (wave21-06); it reports `known: false` for legacy cells without
  accounting rather than guessing from aggregate metrics.
- `toolCalls` and `errors`: parent, workers, total, and `known` counts (unknown
  when a participant is missing/malformed), plus subagent spawn errors where
  available.
- `models`: `{ status, verified, sameModelVerified, parentIdentity,
  workerIdentities, identities, protocolModel, protocolMatch, expectedWorkers,
  capturedWorkers, missingWorkers, unknownWorkers, mismatchFlags, reasons }`.
  `mismatchFlags` includes `worker-vs-parent-mismatch`,
  `protocol-vs-parent-mismatch`, `protocol-vs-worker-mismatch`,
  `worker-session-missing`, `worker-model-missing`, `worker-model-mixed`,
  `worker-malformed`, `capture-incomplete`, `usage-unknown`, and
  `worker-count-mismatch` as applicable.

Every string stored in a cell record is sanitized before writing, not only the
`accounting` block: known `--env` secret values are replaced and secret-like
tokens (`sk-…`, `ghp_…`, bearer tokens, `key=value` patterns) are redacted from
`answer`, `prompt`, `stderrTail`, check/oracle/quality output, and metadata.
Historical cells and v1 results without `accounting` still load and summarize;
they are marked `legacy-missing`.

`summarize.mjs --state` shows the model verification status and parent/worker
token split per cell. `summarize.mjs --compare` reports acceptance first, then
captured model verification, then protocol mismatches and efficiency. Efficiency
deltas and aggregates include only accepted cells whose captured parent/worker
identities are verified matching and identical across the compared cells;
mixed, missing, unknown, legacy-missing, or cross-cell identity-mismatched cells
are marked and excluded from same-model claims (a verified worker/parent
identity mismatch across compared cells also fails the paired comparison as a
`capturedModel` protocol mismatch). Acceptance, failed/timeout/blocked cells,
and missing-cell reporting are always retained. Offline, token-free fixtures for
verified match, mixed worker, missing worker, legacy v1, and cross-cell mismatch
live under `tools/bench/fixtures/accounting/results/`.

### Recorded authorization preflight and truthful budget stops (wave21-05/wave21-06)

A real model run (anything that would spawn a cell, including `--force`) now
requires an explicit structured live-spend authorization in the existing
[wave1-09 ticket](../../docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md)
Evidence. Prose and older unstructured evidence are **not** treated as
approval: `--list`, `--dry-run`, `--validate-oracles`, and `--recheck` remain
token-free and authorization-free, while absent/malformed/incomplete/expired/
wrong-scope/exhausted records fail closed before any runner is spawned.
`--recheck` is strictly offline for every cell: it requires an existing stored
result file, rejects `--force`, and fails closed before any spawn when a result
is missing. There is no CLI flag or environment variable to claim a
stub/offline bypass.

The ticket Evidence must contain exactly one fenced block whose info string
includes `bench-authorization`, for example:

````markdown
```json bench-authorization
{
  "version": 1,
  "id": "wave1-09-pilot-2026-12-28",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-28T19:44:57.000Z",
  "expiresAt": "2026-12-29T19:44:57.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["typo", "single-file-bug", "cross-file-change"],
  "maxCells": 9,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 150000,
    "perCellReservationTokens": 1000
  }
}
```
````

The example shows the schema only; no new live authorization is recorded by
this repository change, and the existing wave1-09 Evidence remains
unstructured/historical so paid runs fail closed. All fields are required
exactly: `scope.runner`, `tasksDir`, and `resultsRoot` must match the
invocation (canonical paths), arms/models/tasks must contain each selected cell
exactly, all eight `conditions` must be exactly `true`, and `expiresAt` must be
in the future. `maxCells` caps total cells for the authorization;
`oneRunPerCell`, `noRetries`, and `noSubstitutions` are enforced by rejecting
replayed logical cells and exact model/task/arm/scope mismatches.

Three optional top-level fields extend the same version-1 schema:

- `workerModel`: full `provider/model` identity (non-empty provider and model
  segments, no whitespace/control/path-traversal segments). It defaults to the
  same identity as the parent when omitted. When present it becomes the
  expected worker identity for the pre-spawn route preflight and the post-cell
  model stop, while `models` remains the authorized parent model list. When
  omitted, hosts keep the existing same-model default. A
  `--dry-run --worker-model <provider/model>` flag checks a specified worker
  identity without requiring an active authorization record; `--worker-model`
  has no effect on live runs except to fail closed and never authorizes live
  spend.
- `reviewerModel`: must be exactly `"xai/grok-4.7"` when present. It is
  required for `--grok-review` runs and fails closed when absent or any other
  value is supplied; a grant that pins it also fails closed if the invocation
  omits `--grok-review`. It pins the automated inline reviewer model only and
  does not change scope, arms, tasks, `maxCells`, conditions, budget, or expiry.
- `priorExperiment`: `{ "id": "<non-empty string>", "cells": [ { "path":
  "<exact canonical results-root-relative .json path>", "sha256":
  "<64 lowercase hex>", "totalTokens": <positive finite number> } ] }` (exact
  keys, non-empty `cells`, unique paths and unique in-scope cell identities).
  Every declared file must exist as a regular non-symlink file under the
  canonical authorized results root, match the exact relative path and file
  digest, be a legacy cell record whose positive `metrics.tokens` equals
  `totalTokens`, be in authorization scope (`runner`, `arm`, `model`, `task`),
  and have no `budget.authorizationId` (neither current-auth nor any already
  attributed result may be listed). Missing, invalid, attributed, out-of-scope,
  digest/total-mismatched, or duplicate entries fail closed before any spawn.
  Only those exact separately attributed historical cell files are exempt from
  current replay and current spend; all other unattributed historical cells keep
  the default replay/unknown/budget handling and lock/replay/budget stops still
  apply. The ledger records `priorUsage` (`id`, declared cells, summed
  `totalTokens`) separately from current `committed` usage for audit, and budget
  stop details retain `priorUsage` separately.

Cumulative accounting lives in the shared main checkout's
`tools/bench/results/.authorization/<authorization-id>.json` (resolved through
the Git common dir so every linked worktree shares the same ledger and
exclusive lock beside it, independent of `--out`, `--state`, and `--force`).
Each paid cell writes a pending reservation before starting and commits its
captured `accounting.tokens` via `totalUsageSignal()` after the result is
written. A known cumulative total plus the next reservation that cannot fit
under `softTargetTokens`, unknown committed/legacy usage (`unknown` is never
zero), an unresolved pending reservation, a missing result/ledger mismatch, a
held lock, or a replay/overwrite attempt refuses the whole start and records
the reason and unrun cells in stderr, the ledger `lastStop`, and
`<out>/<state>/budget-stop.json`. Scanning covers both `--out` and the main
checkout's results tree; every in-scope unattributed historical cell is
included regardless of `recordedAt` (a freshly typed timestamp is not a reset
boundary) and treated as unknown when legacy accounting is absent, so the
exhausted 150,000 pilot cannot be reset from a fresh checkout or worktree.
Missing ledger/result evidence that cannot be seen fails closed instead of
being treated as zero usage.

Soft targets remain soft stops, not invented hard caps: a cell already in
flight when the target is crossed finishes and records its own result with
`budget.overrun = { flag: true, value: <tokens over>, reason:
"in-flight-soft-target-overrun", ... }` (or `flag: null, value: null` when
usage is unknown). No additional cell starts after a stop. Each new result also
records `budget` metadata (`authorizationId`, reservation, usage known/unknown,
cumulative before/after, and overrun). Tests use temporary checkout clones with
offline fixture authorization records and stub runners; they make no live
provider calls or credentials.

### Matched worker routing and `stopOnWrongModel` preflight

Paid Pi harness cells (`harness`, `current-warn`, `candidate`) perform a
read-only route preflight before any cell is spawned. For `isolatedWorktree`
mutating tasks it creates and cleans up the same detached `baseRef` worktree the
runner will use, and evaluates that worktree's project config, effective agent
dir (`bin/pi-agent-dir --print`, never seeding or writing config), environment,
and trust instead of the dirty source checkout. It reads delegation config
through the real `readDelegationConfig` reader and resolves every enabled role
(including global/project overrides, disabled roles, and
`PI_SUBAGENT_PROVIDER`/`PI_SUBAGENT_MODEL`) through the real `resolveModel`
semantics. Expected worker identity comes from the authorization's optional
`workerModel` (disabled roles and zero enabled roles are allowed; inherited
roles match only when the expected worker is the parent, while explicit role
pins must resolve to the expected worker identity). Slash-containing explicit
model pins whose provider-prefix or exact-id resolution depends on Pi's model
registry — which this offline preflight does not read — fail closed as
ambiguous/unknown. Inherited/matched explicit pins under the expected identity
are allowed; any enabled role mismatch, ambiguous registry-dependent pin,
malformed/unreadable config or trust store, or unresolvable identity fails
closed before spawn with the offending cell/role, records a `model-stop`, and
leaves all cells unrun. `vanilla` and non-Pi runners skip the worker-routing
check. The preflight never writes config; a host with mismatched role pins must
set matching pins, disable the role, or clear the pin with `inheritModel: true`
in its own config before harness cells can run.

`--dry-run` exposes the same check token-free and authorization-free: each line
includes `route=matched|mismatch|unknown|unaffected`, and a cell that would run
with a non-ok route fails the invocation without writing config or spawning a
runner. `--dry-run --worker-model <provider/model>` checks a specified full
worker identity without active authorization; the flag is rejected before live
spend and the CLI never authorizes a live run.

After each paid Pi cell, `stopOnWrongModel` is enforced from captured
`accounting.models`: the captured parent identity must match the authorized
parent model and every captured worker (including missing/unknown/mixed/
malformed capture) must match the expected worker identity (`workerModel` when
present, otherwise the captured/authorized parent identity); zero workers is
allowed, and vanilla cells have no workers to check. A mismatch or
unverifiable/missing capture stops the run even on the first or last cell. The
recorded `accounting.models` metadata stays truthful: a legitimate split
parent/worker still reports mixed/unverified and the same-model summary filters
are not weakened. The cell's result, usage ledger commit, and overrun metadata
are retained first; remaining cells stay unrun and are recorded in
`<out>/<state>/model-stop.json` and the shared ledger `lastStop` plus terminal
`terminalStop`. That terminal refusal persists across later
invocations/arms sharing the authorization even if `lastStop` is overwritten.
Unknown usage alone remains owned by the existing budget stop
(`usage-unknown`), not mislabeled as a wrong model.

For mutating tasks, a task may set `"isolatedWorktree": true` (with optional `"baseRef"`, defaulting to `HEAD`) to run in a temporary detached Git worktree, symlink `.venv` if present, capture `<task>.diff`, and clean up unconditionally. Tasks with `isolatedWorktree: true` may also declare `oracleCheck` (`targetRef`, `overlayPaths`, `command`, optional `expectExit`, `expectContains`, `qualityCommand`) for two-stage grading; `run.mjs --validate-oracles` verifies without LLM calls that every oracle fails on `baseRef` and passes on `targetRef`. Isolated-worktree check, oracle, and quality commands run with a minimal clean environment (`PATH`, `TMPDIR`/`TMP`/`TEMP`, locale, `TZ`, and fixed null git config with `GIT_TERMINAL_PROMPT=0`) under `bash --noprofile --norc`, so ambient host variables, `--env` overrides, and login profiles are not exposed to agent-authored check code. This is environment hygiene, not an OS sandbox; the check process still runs with the runner user's filesystem and network reach.

### Isolation

Read-only tasks run directly in `repo`, and the runner refuses a dirty repo
unless `--allow-dirty` (or the task sets `"allowDirty": true`, which is
recorded). Tasks that mutate the repository must set `"isolatedWorktree": true`
so each cell runs in its own temporary detached Git worktree and leaves the
source checkout untouched.

The exemption is for workspaces that cannot be dirty by choice, not for tasks
that want to edit: the two `devc` tasks use it because their `repo` is `.` — the
checkout the operator is editing — while their prompts read nothing from it. A
task that mutates its repo should not carry the field; fix the task instead.

Use a clean checkout — a detached fixture worktree works, and the recorded set
already names it relative to the repository root:

```bash
git worktree add --detach .worktrees/bench-fixture origin/dev
git worktree add --detach .worktrees/bench-tdd-baseline <ref>
```

The harness itself is whatever `pi` loads from the agent configuration; the task's
`repo` is only the workspace the task runs in. Do not point tasks at the checkout
you are editing: pass `--repo <path>` for a different clean checkout, or
`--allow-dirty` when the workspace is legitimately open in another session. (The
two `devc` tasks are the recorded exception: see `allowDirty` above.)

### Models

Ensure your configured `example` benchmark models are enabled in `enabledModels` in
the agent settings:

```json
"enabledModels": ["example/fast-model",
                  "example/coding-model"]
```

## `devc` latency

```bash
node tools/bench/devc-latency.mjs --runs 5 --dry-run
node tools/bench/devc-latency.mjs --runs 5
node tools/bench/devc-latency.mjs --allow-mutating --runs 3
```

Scenarios live in `scenarios/devc.json`: `ls` and `doctor` at 100 runs, an exec
at 30, `rebuild`/`up` at 3 and skipped unless `--allow-mutating`, because they
replace containers. Replace the generic `example` project with a local devcontainer
project before running those scenarios. Results go to `results/devc-latency-<date>.json` with the
host's CPU count and load average, so a slow host is visible rather than
assumed.

Ticket 02 adds `rebuild --if-stale` to the scenario file once the flag exists.

## Per-skill loads

```bash
node tools/bench/skills.mjs --all --since 2026-10-31
```

Scans every `~/.pi/agent*` session for a `SKILL.md` read (a `read`/`edit`/`write`
path, a bash `cat`/`sed` mention, or a `codemode` script/nested-call reference;
tested in `tools/bench/skills.test.mjs`), grouped by skill and by session. This is the table
ticket 05's prune is decided by. Every model cell also records
`metrics.skillLoads` for its own run.

## Offline paired first-request baseline

`offline-paired.mjs` preserves the localhost OpenAI-completions recording stub
and protocol from the 2026-12-28 assessment so the fixed prompt/instruction
overhead measurement no longer depends on an ephemeral `/tmp` script. It spends
no live tokens and makes no external network connections:

```bash
node tools/bench/offline-paired.mjs \
  --ref <commit> --runs 2 \
  --work-dir /tmp/pi-baseline-offline-<commit> \
  --out tools/bench/results/offline/paired-first-request.json
```

What it does:

- exports a clean fixture with `git archive <ref> | tar -x -C <fixture>` and uses
the same fixture path string for both arms;
- gives every arm/run disposable `HOME`, `XDG_*`, `--agent-dir` and
`--session-dir` directories under the work directory, writes only a local
`models.json`/empty `settings.json`, uses the literal dummy key
`offline-placeholder`, sets `PI_OFFLINE=1`, and passes
`--mode json --offline --approve --no-session --thinking off` with prompt
`Reply with only OK.`;
- runs `vanilla` with `--no-extensions --no-skills --no-mcp` and
`current-warn` (aliased as `harness` in the output) with the repository's
`.pi`, skills, extensions and `AGENTS.md`; pass `--candidate` to add the third
arm, `candidate` (`PI_HARNESS_ADAPTIVE=1` delivered only to candidate; vanilla
and current-warn stay isolated and unmodified, with no host env inherited);
- records the first request body, system prompt, tool definitions, injected
`<context-delta>`, `chars/4` estimate and `chars/4` breakdown, plus fixture
cleanliness before/after each run, exit status/timeout, and host load before and
after every run;
- separates timing into `fixtureExport.durationMs`, per-run directory/config
`setupMs`, `launchToFirstRequestMs`, and `totalWallMs`. Timings are wall-clock
under the recorded concurrent host load and are not deterministic overhead;
request sizes and hashes are the deterministic comparison;
- repeats each arm, checks deterministic sizes and system-prompt/tool/prompt
hashes for stability, records each arm's guidance/config/flags and paired deltas
(`current-warn` vs `vanilla`, and with `--candidate` also `candidate` vs both),
and writes the JSON artifact (`failures` non-empty exits 1). `--work-dir` must
not already exist and is removed afterward; reusing the same path and `--ref`
reproduces the fixture path and hashes on the same Pi version. Without `--out`
the result prints to stdout. Every run is token-free: only the loopback
`127.0.0.1` OpenAI-completions stub is contacted.

Limitations: `chars/4` is a heuristic, not a tokenizer count or real model
usage; the localhost `openai-completions` request shape may differ from real
providers; only the initial request is measured (no tool-result turns, task
acceptance, wall time, or cost); and the harness injects a fresh
`<context-delta delta-id=...>` per session, so `requestBodySha256` can vary
between harness runs while its size and the system-prompt hash stay identical.
This is a fixed-prompt baseline observation only: representative task
acceptance and live model runs require wave1-09's explicit live spend
authorization and are not implied by this artifact.

## Tests

```bash
node --test tools/bench/run.test.mjs
node --test .pi/extensions/subagent/test/bench.test.ts
```

The first covers workspace resolution, the 12-category catalog/fixture
preflight, dirty-fixture refusal, protocol recording, and paired comparison
scoring through the CLI with `--list` and `--dry-run`, so it spends no tokens;
the second covers the task loader, the event summariser and the suite parser.

### Offline blind-evaluation protocol fixture (wave5-08 / W5-R8)

`fixtures/blind-protocol/preregistration.json` is a compact offline
preregistration template reusing the existing bench task/fixture manifest,
accounting result fixtures, and supplemental `scope-audit.mjs`. It records
arms/variants, candidate prompt/labels/allowlist, hidden check/oracle rubric,
exclusions, model/runner/versions, and acceptance-first scoring while keeping
first-claim tasks, sample sizes, stop/promote/acceptance thresholds,
preregistration location, and live-authorization owner as explicit open,
unselected placeholders. Candidate-visible prompt bytes live separately under
`fixtures/blind-protocol/candidate-visible/prompt.txt`; hidden
preregistration/rubric/oracle data stays outside that directory and outside the
standalone temporary candidate, which exposes only the copied `prompt.txt`,
the clean workspace snapshot, and blind labels (no source paths or grader
files). W4 remains shadow-only with the full uncached gate authoritative,
supplemental stays separate from `final_gate`, and no live authorization,
result cell, network call, credential, default promotion, or
proof/cache/isolation claim is created. The focused fixture tests live in
`tools/bench/blind-protocol.test.mjs` and are imported by the supplemental
suite; they build a sanitized temporary candidate workspace from the clean
manifest snapshot with a changed-file allowlist, scan the entire exposed
candidate surface (prompt bytes, workspace paths/content, and labels), fail
closed on results/session paths (including singular/plural result session
paths), binary or non-UTF-8 files, and unsupported/symlink entries, reject real
leaks and negative synthetic captures via `scope-audit.mjs` (advisory metadata
only, never isolation), and exercise matched accounting via
`lib/verified-cost.mjs`.

```bash
node --test tools/bench/blind-protocol.test.mjs
```
