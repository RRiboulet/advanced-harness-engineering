# Changelog

Versions are git tags. This repository is not published to npm.

Older releases are read from their tags with `git show vX.Y.Z:CHANGELOG.md` and are not kept in this file.

## Unreleased

Added:

- Bundled `web_search` using Brave Search (`BRAVE_API_KEY`) and keyless `web_fetch` using Jina Reader or direct HTTP. Disable standalone `@nbafrank/pi-webfetch` to use the bundled tools.

Changed:

- All six subagent roles now inherit the parent session’s model by default. Explicit model overrides still apply.

Breaking:

- **Jira extension**: `JIRA_BASE_URL` is now required (no default). Set the environment variable or pass `baseUrl` to the client. URLs with userinfo (`@`), query strings, fragments, or non-http(s) schemes are rejected before credential access.
- **Subagent model resolution**: a model-only override without an active parent provider now throws. Supply both `provider` and `model` for explicit overrides.
- **Orchestrator compaction**: now strictly opt-in. Configure `compaction.provider` and `compaction.model` to enable. The explore-role fallback has been removed.
- **Delegation mention detection**: internal model name patterns removed. Prompts mentioning removed terms may now be blocked in enforce mode; use `!direct` for explicit overrides.

## [4.1.1] - 2026-12-17

Added:

- **Release sync CLI and branch documentation (`tools/check-release-sync.mjs`, `docs/harness/branches.md`).**
  Added zero-dependency `tools/check-release-sync.mjs` CLI checking `package.json` ↔ `CHANGELOG.md` parity offline and `--check-installed` drift against `~/.pi/agent/settings.json` and the installed clone, plus updated `docs/harness/branches.md`.

- **`subagent_wait` plan-ID auto-routing and `subagent_resume` UX (`.pi/extensions/subagent/`).**
  Added `subagent_wait({ id })` auto-routing for bare plan UUIDs and a `subagent_resume` plan-ID error hint with clarified `id`/`message` schema descriptions.

Fixed:

- **Per-`cwd` scoping for the `review-in-flight` duplication guard (`.pi/extensions/orchestrator/delegation.ts`, `.pi/extensions/orchestrator/delegation-runtime.ts`).**
  Scoped `review-in-flight` tracking by `cwd`, allowing concurrent independent reviews across distinct repos/worktrees while preserving same-`cwd` and legacy fail-closed blocking.

## [4.1.0] - 2026-12-16

Added:

- **Cross-harness benchmark runner (`tools/bench/run.mjs`, `tools/bench/run.test.mjs`, `#38`).**
  Added `--runner pi|claude|copilot` with Copilot `events.jsonl` full token accounting, Claude `stream-json` parsing, runner-specific `--vanilla` flags, and hermetic CommonJS test stubs in `tools/bench/run.test.mjs`.

- **17-slide Advanced Harness Engineering & AgentOps presentation (`docs/presentations/advanced-harness-presentation.html`).**
  Added a 17-slide presentation deck with verified benchmarks.

Fixed:

- **Orchestrator `enforce`-mode hardening (`.pi/extensions/orchestrator/`, `#38`).**
  Added delta-aware post-review test-only `reviewVerified` preservation, settle-after-pass rule in `formatDelegationSection`, gitignored & `.jsonl` runtime artifact exclusion (symlink-resolved, fail-closed), and `ruff check` + chained `cd && pytest && ruff` verification regression tests.

Documentation:

- **Review rigor & doc parity (`REVIEW_GUIDELINES.md`, `skills/review-change/SKILL.md`, `docs/harness/`, `tools/bench/run.mjs`, `#38`).**
  Added sibling `conftest.py`/shared stub and fast real-boundary test checks in `REVIEW_GUIDELINES.md` and `skills/review-change/SKILL.md`; aligned `docs/harness/{subagents,reviews,extensions}.md` (`warn` default, 8 extensions) and `tools/bench/run.mjs --help`.

## v4.0.0 — 2026-12-16

Added:

- **Bundled `git-checkpoint` extension for file-level `/checkpoint`, `/undo`, and `/fork` restore (`.pi/extensions/git-checkpoint.ts`, `package.json`).**
  Added automatic pre-turn temporary-index unreferenced snapshot commits (capturing tracked and untracked non-ignored files without touching `HEAD`, branches, `.git/index`, or `git stash`) kept in a 20-entry in-memory ring per session, with `/checkpoint`, UI-confirmed `/undo`, and `/fork` restore prompt, registered in `package.json`'s 8-extension manifest.

- **Tree-hash `quality-gate.mjs` runner, orchestrator receipt integration, and portable path hint (`tools/quality-gate.mjs`, `.pi/extensions/orchestrator/`).**
  Added zero-dependency `tools/quality-gate.mjs` with deterministic git tree-hash receipt caching in `<gitDir>/quality-gate-receipts.json`, orchestrator read-only verification integration, compact `diff --stat` + receipt evidence in reviewer handoffs, and a resolved absolute path hint in `delegation-runtime.ts` for external checkouts.

- **Mutating worktree benchmark harness, `--vanilla` arm, two-stage `oracleCheck` grading, and A/B `--compare` reporting (`tools/bench/`, `#27`, `#34`).**
  Added `--tasks-dir`, repeatable `--env KEY=VAL` overrides (with secret masking in `envOverrides`, `stderrTail`, and `answer`), custom `--state` labels, `--timeout 0`, per-cell detached `isolatedWorktree` isolation, NUL-delimited diff capture, `--vanilla` baseline arm, two-stage `oracleCheck` grading with `--validate-oracles`, transcript-observable `metrics.orchestration`, child subagent token/cost aggregation with fork-mode deduplication, `codemode` skill-load telemetry (`tools/bench/skills.mjs`), and side-by-side A/B `--compare` reporting in `tools/bench/summarize.mjs`.

- **Blocking review gates, duplicate/in-flight review guards, doc-only parent `write`, and expanded read-only parent command allowlists (`.pi/extensions/orchestrator/`, `.pi/extensions/subagent/`, `#26`).**
  Added blocking review-finding gates that prevent settlement until findings are resolved, duplicate and in-flight reviewer dispatch guards, doc-only parent `write` allowances, and expanded read-only parent command/pipeline allowlists covering `sort|uniq|cut|tr`, `date`, and `git grep`.

- **Cost-optimal orchestration overhaul: `warn` default, child/parent prompt diet, zero-wake completions, and cheap compaction (`.pi/extensions/orchestrator/`, `.pi/extensions/subagent/`, `#32`, `#34`).**
  Switched `DEFAULT_DELEGATION_CONFIG.mode` to `warn`, trimmed child and parent system prompts, added zero-wake subagent completion handling and cheaper compaction defaults, raised parent caps in `enforce` mode (`3` non-doc files / `60` net changed lines, `>= 3` non-doc files / `>= 80` lines review threshold), unlocked worker `bash` with capability policy and git mutation snapshots, and switched the default `oracle` role model to `dbx-claude/model_service.models.1adp-opus-5-5`.

Fixed:

- **Child-side `turn_end` turn-budget advisories to prevent duplicate final subagent reports (`.pi/extensions/subagent/turn-budget.ts`, `.pi/extensions/subagent/index.ts`, `.pi/extensions/subagent/rpc-supervisor.ts`, `#33`).**
  Replaced proactive parent `turn_start` budget `steer` messages with a synchronous child `turn_end` guard (`createTurnBudgetGuard`, `PI_SUBAGENT_MAX_TURNS` latched and scrubbed on child startup) that appends a hidden `custom_message` (`customType: "subagent-turn-budget"`, `display: false`) only on completed turns with tool results, eliminating duplicate final `subagent-report` turns while preserving parent hard-ceiling aborts.

- **Run-scoped settlement gate, overridden gate cleanup, and commit/PR completion-gate parser hardening (`.pi/extensions/orchestrator/`, `#29`, `#31`).**
  Scoped settlement gates per run, cleared overridden gate state cleanly, hardened `cd`/reviewer/workspace gates and loop-breaker detection, hardened `detectAnyCommitOrPrCommand` across plain, chained, piped, subshell, wrapper, and git global-option invocations, and ensured post-test file mutations re-arm tests/review gates.

- **Read-only command/pipeline parser hardening, symlink resolution, and blocking review-gate lifecycle fixes (`.pi/extensions/orchestrator/`, `.pi/extensions/subagent/`, `#26`).**
  Hardened `git grep` and read-only command/pipeline parsing (closing `date -I` short-flag bypasses and quoting/escaping/operator-boundary edge cases), enforced symlink resolution via `lstatSync`/`realpathSync`, added fail-closed handling when a reviewer settles without a parseable `subagent-report`, required fresh reviewer verification after post-review mutations, and suppressed `orchestrator_record_review` prompts while `reviewFindingsBlocking` is active.

Maintenance:

- **Pruned non-`pi` harnesses, historical docs, and unused tools/extensions (`#28`).**
  Removed GitHub Copilot CLI / Claude plugin support (`orchestrator_guard/`, `extensions/`, `hooks/`, `agents/`, `.claude-plugin/`, `docs/harnesses.md`, and `skills/*/agents/openai.yaml`), moved `jira_client.mjs` into `.pi/extensions/jira/`, deleted historical specs/tickets/research/experiments and stale `opencode-go` benchmark snapshots, removed one-off tools (`tools/comment-audit*`, `tools/measure-session-usage*`), devcontainer provider model-sync/theme files (`.devcontainer/sync-pi-models.py`, `pi-models.json`, `kokomi-theme.json`, `pi-session.sh`), and optional extensions/skills (`.pi/extensions/{answer.ts,continue.ts,btw/}`, `skills/teach/`), and aligned `scripts/`, `.agent/quality.yaml`, `.github/workflows/checks.yml`, `AGENTS.md`, and `README.md`.

- **Settings, devcontainer, and onboarding documentation alignment (`#35`).**
  Aligned example settings, devcontainer notices, and setup documentation with `codemode.mode: "on"` and `warn` default delegation, tightened model-invoked skill descriptions (150 B cap enforced by `coding-skills.test.ts`) and `instructions/AGENTS.md`, and updated `README.md` and `package.json` for `v4.0.0` with 8 `pi` extensions and 31 skills.
