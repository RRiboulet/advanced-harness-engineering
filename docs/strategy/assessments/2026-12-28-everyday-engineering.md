# Everyday engineering assessment — 2026-12-28

**Status:** Historical snapshot and evidence update for
[`ROADMAP.md`](../../../ROADMAP.md). It builds on the
[`2026-12-27 harness assessment`](2026-12-27-harness-assessment.md) and applies
the [`vision`](../vision.md) and
[`51 product decisions`](../product-principles.md) under the adaptive,
effectiveness-first phases in the roadmap.

This task was docs-only: no code was changed. The measured baseline and audit
below were produced by separate read-only tasks against repository HEAD
`315be72df47e20c9c7ad589594ae4696b11d54c6` (`dev`).

## Measured paired offline first request

Versions: Pi `1.12.0` (`@earendil-works/pi-coding-agent` 1.12.0), Node
`v24.22.2`, repo HEAD `315be72`. Both arms used the same clean `git archive HEAD`
fixture, isolated disposable `--agent-dir`/`--session-dir`/`HOME`, no host
credentials or configuration, a literal dummy API key, `PI_OFFLINE=1`,
`--no-session --offline --approve --thinking off`, and a local `127.0.0.1`
OpenAI-completions stub provider (no live model or network). Prompt:
`Reply with only OK.`.

| Metric | Vanilla Pi | Harness | Delta |
|---|---:|---:|---:|
| Request body | 13,055 B | 28,645 B | +15,590 B (2.19x) |
| System prompt | 9,812 chars / 9,820 B | 15,876 chars / 15,884 B | +6,064 chars (+61.8%) |
| Tool definitions | 2,841 B, 4 tools | 9,199 B, 9 tools | +6,358 B (3.24x) |
| User/context text | 19 chars | 2,959 chars | +2,940 injected `<context-delta>` chars |
| Approx tokens (`chars/4` heuristic) | 3,169 | 7,009 | +3,840 (2.21x) |

Vanilla tools are `read`, `bash`, `edit`, `write`. The harness adds `codemode`
(1,549 B), `subagent` (2,107 B), `todo` (1,211 B), `web_search` (466 B) and
`web_fetch` (757 B); existing tool definitions also grow slightly. System-prompt
extras are skills listing +5,075 chars, codemode +415, rules +303, and
tools-list bullets +267. The 7,278 B `AGENTS.md` is present verbatim in both
arms. Two consecutive runs produced identical sizes and system-prompt hash.

### Measurement method (no temp-file dependency)

The exploratory recording stub was ephemeral and uncommitted, so this section
records the measurement method rather than a complete reproduction protocol:
the stub itself must be recreated to reproduce the recording. The inputs below
are the recorded method inputs, with no dependency on a preserved temporary
script or path:

1. Export a clean fixture from the pinned commit:
   `git archive 315be72df47e20c9c7ad589594ae4696b11d54c6 | tar -x -C "$FIXTURE"`
   (use a disposable directory; keep the same path length/string in both arms).
2. Create isolated disposable `HOME`, `--agent-dir` and `--session-dir` per arm
   so no host configuration, package, or credential is read.
3. Start a local `127.0.0.1` OpenAI-completions stub that records the first
   request body and returns a minimal `OK` assistant response. Point Pi at that
   base URL with a literal dummy key and `PI_OFFLINE=1`.
4. Run Pi with `--no-session --offline --approve --thinking off` and the prompt
   `Reply with only OK.`. The vanilla arm adds
   `--no-extensions --no-skills --no-mcp`; the harness arm loads the repo
   `.pi`, skills, extensions, and `AGENTS.md`.
5. Compare first-request body/system-prompt/tool bytes, tool count, injected
   user/context text, and the `chars/4` token estimate. Repeat once to confirm
   the sizes and prompt hash are stable.

### Limitations

- Token figures are `chars/4` estimates, not tokenizer counts or real model
  usage.
- The localhost `openai-completions` request shape may differ from real
  providers; model/provider/cwd strings and fixture path length are baked into
  the prompt bytes.
- The harness arm used isolated default config: no global packages/settings, no
  orchestration config (so default `warn`), no Jira/MCP credentials or enabled
  MCP servers, and `rtk` disabled at startup (`rtk binary not found in PATH`).
- Only the initial request was measured — no tool-result turns, task
  acceptance, wall time, or cost per change.
- This is a baseline observation, not evidence that the harness is slower or
  less effective on real work; `BENCH-01` moves to `In progress`, not `Done`.

## Findings across the three pillars

| Pillar | Concise finding |
|---|---|
| **Effectiveness** | Verification and orchestration capability is a real strength, but `CONS-04` is unmet: the quality gate derives `ok` from command exit/timeout only and cannot fail empty/skipped suites when tests are required. `ONB-01` and `CONS-01` remain incomplete; combined checkpoint and shared HTTP deadline code exists (`CONS-02`/`CONS-03`) but lacks recorded exit evidence here, and focused regression tests were blocked by the audit's read-only role. |
| **Efficiency** | Fixed first-request overhead is 2.19x request bytes and 2.21x estimated tokens, driven by system prompt, tool definitions, and a 2,940-char injected `<context-delta>`. Default `warn` guidance conflicts with adaptive execution (below); remaining hot-path Git launches continue beyond the combined `rev-parse` probe (`PERF-04`). |
| **Experience** | Onboarding is still stranded off `dev` and the primary install path has no `/onboarding` route (below). Read-only worker ceilings also deny routine `node` inspection/verification commands (`worker:role-denied` for `node --test`, `skills-index --check`, `quality-gate --list`, `branch-base`), adding friction and reducing self-service diagnosis. |

### 1. Default `warn` guidance conflicts with adaptive execution

`.pi/extensions/orchestrator/delegation.ts` defaults to `mode: "warn"`,
`maxEditLines: 60`, `reviewThresholdFiles: 3`, and `reviewThresholdLines: 80`,
but `formatDelegationSection` still injects “**Delegate by default
(`subagent`)**: `explore`, `research`, `oracle`, `coder`…” and routes
edit/build through `subagent({ role: "coder" })`.
`delegation-runtime.ts` injects that section whenever `mode !== "off"`, so
ordinary `warn` sessions still push worker orchestration for small direct
tasks. This conflicts with product decisions 9–10, 14, 16–17, 45 and the
adaptive phases.

**Direction:** preserve delegation mechanisms and safety/review gates, but make
the injected guidance task- and risk-dependent rather than always-default.
Validate the change in the `PERF-01` experiment below; use the result for
`PERF-01`/`PERF-03`.

### 2. Onboarding is not integrated on the primary path

On `dev`, `feature/onboarding` (`d385ca9`) is unmerged, `.pi/extensions/` has no
`onboarding` entry, and `package.json` still lists 10 extensions. The
onboarding implementation remains in `.worktrees/feature/onboarding/`.
`README.md` still leads with raw `git:` global/project-local installation
commands plus the checkout path, with no `/onboarding` step. Thus `ONB-01`
remains `In progress` and `ONB-02` is not met.

**Direction:** integrate and verify the onboarding branch, make one canonical
install route lead directly to `/onboarding`, keep the checkout path as an
explicit contributor variant, and then complete the guided first task
(`ONB-03`) with fresh-environment validation (`ONB-05`).

### 3. Quality gate cannot require executed tests (`CONS-04`)

`tools/quality-gate.mjs` parses `tests/pass/fail/cancelled/skipped/todo` and
tracks completeness, but `ok` is set false only by required command
failure/timeout; counts never gate `ok`. There is no `min_tests` or
skip/executed-test contract. `.agent/quality.yaml` still uses
`timeout_seconds: 240` for `self-test` and `pi-subagent-tests`, while
`ROADMAP.md` describes the 240s→900s question and only historical 119–132s
timings exist in `docs/harness/testing.md`; no current reproducible runtime
measurement is recorded.

#### Bounded first implementation spec (opt-in executed-test contract)

No code changes are made by this docs task. Keep the first slice narrow:

- Add an optional per-command flag, `require_executed_tests: true`, to the
  quality config/runner. Commands without it keep current behavior, including
  non-test commands that emit no test counts.
- When enabled, a command passes only if it exits 0 **and** the parsed summary
  is `complete`, `tests > 0`, `fail == 0` and `cancelled == 0`, and executed
  tests are non-zero (`executed = tests - skipped - todo - cancelled > 0`, with
  `pass > 0`). Positive `fail` or `cancelled` counts fail the command even when
  the exit status is zero. Fail closed on unknown or partial counts; report the
  check name, counts/status and failed condition in diagnostics.
- Enforce the same contract for cached receipt hits. A cached/legacy receipt
  without complete counts must not bypass the contract; treat it as a miss and
  re-run (or fail closed if the rerun still lacks complete counts).
  `--no-cache` must re-run and enforce the contract.
- **Test cases:** (1) no count — exit 0 with unknown/partial summary fails;
  (2) all skipped — complete summary with `tests > 0` and `skipped == tests`
  fails; (3) mixed — at least one executed/passing test alongside skipped/todo
  passes, while a failing test still fails via exit code and positive
  `fail`/`cancelled` counts fail even with exit 0; (4) caching — cached
  compliant result still passes, cached incomplete/legacy receipt cannot
  bypass, and `--no-cache` re-enforces; (5) preserve other commands — commands
  without the opt-in flag, and count-less lint/shell commands, behave exactly
  as before.
- **Out of scope for the first slice:** changing timeouts, making the contract
  global/default, or redesigning receipts. Verify evidence first: record
  current suite counts and runtime under recorded host load and compare with
  the existing 240s timeout and historical 119–132s timings before deciding the
  timeout. Do not treat a larger timeout as a performance fix.

### 4. Remaining reality and consolidation gaps

- `CONS-01`: `git worktree list` has 16 registered entries, with examples
  including `feature/onboarding`, `fix/*`, `perf/*`, `docs/*`,
  `public-cleanup`, `sanitize-dev`, and detached
  `integration-perf-verify`. `.worktrees/` also has unregistered directories
  (`handoffs`, `retro-installer-base`). Classify before pruning; never delete
  recoverable work blindly.
- `CONS-02`/`CONS-03`: combined
  `rev-parse --revs-only HEAD HEAD^{tree}` and one monotonic fetch deadline are
  present, but status remains `In progress` pending recorded exit evidence.
  Additional Git spawns remain in `review-findings.ts`, `delegation-runtime.ts`,
  `policy-files.ts`, and `workspace.ts` for later `PERF-04` consolidation.

## Next paired acceptance-first experiment (`PERF-01` follow-up)

Run one small real task — for example, a single-file bug fix with a regression
test — on a clean repository snapshot with the same model, prompt, permissions,
acceptance command, and recorded host load across three paired arms:

1. vanilla Pi (`--no-extensions --no-skills --no-mcp`);
2. current harness with default `warn` guidance;
3. a task/risk-adaptive guidance variant (direct work for small tasks, workers
   when complexity/risk justifies them).

Use isolated disposable agent/session directories (and a local or recorded
provider setup with no credential leakage). **Acceptance first:** record
whether the task acceptance check passes before comparing efficiency, and
compare time/cost only among accepted outcomes. Record acceptance pass rate,
wall time, fresh/cached/output tokens, monetary cost, worker launches, tool
calls, human interventions, rework, and host load; repeat enough samples to
avoid a single-run verdict. If the default guidance spends workers or
time/tokens without improving acceptance, use that evidence to drive `PERF-01`
and `PERF-03`; also record whether a direct small-task path meets the
"within 10% overhead" goal from the baseline assessment.

