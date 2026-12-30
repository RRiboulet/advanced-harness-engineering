# Onboarding, Bootstrap, and `/onboarding`

The onboarding extension (`.pi/extensions/onboarding/`) provides a guided way to configure a fresh `pi` installation without overwriting unrelated settings or silently weakening security. It has two entry points:

1. `scripts/bootstrap.sh` — an assisted, read-only-by-default host bootstrap (Linux, macOS, WSL2 and devcontainers; Bash and a local checkout required) that can install the harness from this local checkout after explicit confirmation and creates the fresh-install marker. There is no native Windows/PowerShell bootstrap and no remote installer pipeline.
2. `/onboarding` inside Pi — a themed keyboard custom TUI dashboard plus targeted native-prompt commands.

## Prerequisites: Bash and a local checkout

Supported hosts are Linux, macOS, WSL2 (use Bash inside the WSL2 distribution) and devcontainers (use the container shell). There is no native Windows/PowerShell bootstrap, and the bootstrap does not install or upgrade Bash itself; use Bash already supplied by the host.

Run the bootstrap from the root of a local checkout or extracted archive:

```bash
git clone https://github.com/RRiboulet/advanced-harness-engineering.git
cd advanced-harness-engineering
bash scripts/bootstrap.sh --check
```

`--check` is read-only and reports missing prerequisites with manual guidance. If you already have a checkout, only `bash scripts/bootstrap.sh --check` is needed.

## Bootstrap (`scripts/bootstrap.sh`)

```bash
bash scripts/bootstrap.sh --check            # inspect only; never writes or prompts
bash scripts/bootstrap.sh --check --json     # machine-readable report; no secrets
bash scripts/bootstrap.sh                    # interactive assisted setup
bash scripts/bootstrap.sh --help             # all options and supported actions
```

- `--agent-dir DIR` selects the active Pi agent directory; otherwise `PI_CODING_AGENT_DIR` is used when set, then `$HOME/.pi/agent`.
- `--check` performs local probes only: no writes, installs, prompts, secret values or live authentication attempts. Required failures, optional gaps, conflicts and unsupported hosts are reported separately with manual guidance.
- `--install ACTION` (repeatable or comma-separated) approves safe actions (`pi`, `harness`, `git`, `node`, `gh`, `tmux`); `--no-prompt` never asks interactively. Privileged actions are reported with manual guidance instead of running via `sudo`.
- Pi itself is installed only through an approved non-privileged method (currently `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` when Node >= 22.19 and a writable npm global prefix are present). Bootstrap never downloads or executes a remote shell installer; otherwise it prints manual guidance for the detected OS/package manager.
- The harness is installed only from this local checkout (`pi install <this-checkout>`), never `git:` or a remote copy for the same checkout, to avoid duplicate extension loading. Conflicting registrations, including linked-worktree duplicates, are reported with guidance instead of replaced.
- **Fresh-install marker:** only after a harness installation was actually performed and verified, and only when no harness installation existed before, bootstrap creates `<active-agent-dir>/onboarding.json` exclusively with mode `0600`:

```json
{"schemaVersion":1,"installedAt":"<ISO-8601 UTC>","status":"pending","lastCompletedStep":null}
```

- Existing installations without `onboarding.json` are existing users: no marker is synthesized, no onboarding prompt appears, and re-running bootstrap preserves an existing marker byte-for-byte. Bootstrap never runs `sudo` or a privileged command.

## Startup behavior

The `session_start` handler only prompts in Pi's interactive TUI (`ctx.mode === "tui"`) on the startup session reason. It is silent when:

- no `<active-agent-dir>/onboarding.json` exists (existing users),
- `CI` is truthy, `PI_ONBOARDING_DISABLED` is truthy, `PI_ONBOARDING` is `off`/`0`/`false`/`disabled`/`no`, or a subagent/worker environment marker is present (`PI_SUBAGENT_CHILD`, `PI_TMUX_SUBAGENT_CHILD`, `PI_ORCHESTRATOR_ROLE=worker`, `PI_SUBAGENT_ROLE`),
- the marker is invalid (reported by `/onboarding status`/`doctor`, never crashes startup),
- the state is `completed` or `dismissed`,
- the state is `pending` with no progress while user settings already contain a default provider/model (`configured users` are not interrupted),
- the last reminder is still inside the cooldown window (default 24 hours; `PI_ONBOARDING_REMIND_COOLDOWN_MS` overrides it for operations/tests).

For a pending marker or interrupted `in_progress` guide, the native startup prompt offers **Start onboarding** / **Resume onboarding**, **Remind me later**, and **Skip onboarding**:

- **Remind me later** (or dismissing the prompt with Escape) records `lastPromptedAt`/`promptCount` and respects the cooldown.
- **Skip onboarding** persists `status: "dismissed"` and never prompts again.
- **Start/Resume** opens the dashboard at the saved step. Quitting/cancelling the dashboard persists `status: "in_progress"`, `lastCompletedStep`, and a whitelisted draft, clears `lastPromptedAt`, and the next startup immediately offers **Resume onboarding**.
- Completing review + apply persists `status: "completed"` with `completedAt`; completed and dismissed states never re-prompt. `/onboarding` can still be run explicitly to revisit setup.

Progress is stored only in `<active-agent-directory>/onboarding.json` using a safe whitelist: mode/scope, step id, provider/model IDs, thinking levels, role choices, allowed preference values, and generated integration status summaries. Raw environment values, tokens, API keys, and auth files are never read into or written to progress.

## Commands

```text
/onboarding                       # open the guided TUI dashboard (TUI only)
/onboarding status                # show state, progress, timestamps, commands
/onboarding doctor                # validate config, model registry, local integration readiness
/onboarding models                # native prompts: scope, provider-grouped available model, thinking level
/onboarding delegation            # native prompts: mode and per-role model/thinking/enabled/tools
/onboarding integrations          # guided local checks + consent-gated actions
/onboarding preferences           # edit supported Pi settings in the selected scope
/onboarding first-task            # guided session-only real first task (consent-bound; command outcome only)
```

`status` and `doctor` are read-only and work outside the TUI. Modification commands use native prompts and require an interactive UI; non-interactive `integrations` prints local check results only. An unknown subcommand prints usage.

### Guided first task (`/onboarding first-task`)

`first-task` is a session-only guided path for one small real change in the current repository; task text and results are never written to `onboarding.json` or any store, and no active route or default changes. It offers review/edit/editor handoff through existing Pi controls and asks before any action; handoff only places text in the editor and never sends it.

Running the project's configured verification command requires explicit consent that names the exact trusted working directory, exact command, and exact config (`timeoutMs`, `maxOutputBytes`, `successPattern`). The trust, working directory, command, and config are rechecked after the confirmation awaits; any change cancels execution. A command the confirmation would truncate, redact, normalize, or that contains control characters is declined without prompting or executing, and the user is routed to manual safe controls (for example inspect `.pi/orchestrator.json#verification`, `/gate`, or their own terminal; trust fails closed).

Reported results are configured command outcomes only (exit code, timeout/truncation, bounded redacted excerpt, and evidence `unknown (not provided)` when absent). Exit code 0 does not prove the command ran fresh, bypassed a cache, or completed the task. Stale outcomes are cleared on task edits and on new/cancelled/failed attempts. Strict readiness renders only when explicitly opted in and is separate from onboarding completion and command outcomes.

### Guided dashboard

The custom TUI component (`ctx.ui.custom`) uses the active Pi theme and keybindings:

- header with mode (`quick`/`advanced`), current step number, and progress bar;
- `↑/↓` (or `k`/`j`) move, `enter` select, `←/→` or `b`/`n` revisit adjacent steps, `s` skip the current skippable step, `esc`/`q` pause and save progress, `s` on welcome/review skips onboarding;
- **Quick defaults** covers scope, main model, thinking, delegation mode, and review;
- **Advanced setup** adds six role editors, integrations, preferences, and a feature-discovery/getting-started guide;
- review shows the exact preview of changed files/keys, disables Apply when existing config is invalid, then a native confirmation asks to apply; existing files are backed up first.

Native prompts (`ctx.ui.select` / `confirm` / `input`) are used for startup reminders, targeted commands, apply confirmation, and integration actions. No model IDs or presets are hardcoded: model choices come from `ctx.modelRegistry.getAvailable()`, grouped and sorted by provider.

## Configuration scope and overrides

Onboarding defaults to the **active global Pi agent directory** (`getAgentDir()`, honoring `PI_CODING_AGENT_DIR` and `--agent-dir`):

| File | Purpose |
|---|---|
| `<agentDir>/settings.json` | main model/thinking and supported preferences (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `codemode.mode`, notices, display/UX preferences) |
| `<agentDir>/orchestrator-delegation.json` | delegation mode (`warn`/`enforce`/`off`) and role specs |
| `<agentDir>/onboarding.json` | onboarding state/progress only |

An explicit **project override** scope is offered only when `ctx.isProjectTrusted()` is true:

| File | Purpose |
|---|---|
| `<cwd>/.pi/settings.json` | project-level settings overrides |
| `<cwd>/.pi/orchestrator.json` under `"delegation"` | project delegation overrides while preserving gate keys (`block`, `workspace`, etc.) |

Project overrides take precedence over global config only in trusted projects; untrusted projects ignore project files. An explicit global delegation path (`PI_ORCHESTRATOR_DELEGATION_CONFIG`) is refused if it resolves inside the project tree, to a reserved profile file or backup directory in the agent dir, or into a project `.pi` configuration directory; symlinked ancestors are resolved and checked too. Onboarding never changes `defaultProjectTrust`, permission/policy files, `auth.json`, MCP credentials, or other security-sensitive settings.

### Roles

All six roles (`explore`, `research`, `oracle`, `coder`, `reviewer`, `security-reviewer`) can inherit the parent model or choose an available provider/model, set thinking, enable/disable, and edit supported tools. The real reader (`.pi/extensions/orchestrator/delegation.ts`) consumes the written config; read-only roles only accept the read-only tool allowlist (`read`, `grep`, `find`, `ls`, `bash`). An explicitly empty tools list is refused in preview/apply because the delegation reader treats empty or omitted tools as restoring defaults; omit the field to keep default behavior or provide at least one tool. Role baseline skills (`tdd`, `commit`, `prove-it-works` for `coder`; `review-change` for `reviewer`; `interrogate` for `security-reviewer`; none for the other three) are displayed for discovery; the delegation config schema has no `skills` key, so onboarding does not invent one.

### Preferences

Only real keys from Pi's settings schema are offered, each mapped to its documented path: `codemode.mode`, `notices.cacheMisses`, `notices.compactionCosts`, `hideThinkingBlock`, `quietStartup`, `tuiMode`, `enableSkillCommands`, `outputPad`, `markdown.showLinkUrls`, and (global scope only) `cacheWarming`. Unrelated keys are preserved.

## Safe writes and preview

Every mutation goes through one plan/apply path:

- Reads/validates the target file first; invalid JSON, non-object values, invalid known field types, and malformed delegation role specs are refused without writing. Diagnostics use fixed categories rather than raw JSON parser excerpts that could echo secret-bearing input.
- Refuses symbolic-link target files and symlinked directory components under the selected root (for example `.pi`), and refuses explicit global delegation destinations that resolve into a project tree or reserved profile path.
- Preview shows only changed keys and file paths; it never includes secret values.
- On apply, the exact previous bytes **and file mode** are re-read before writing; any content or permission change since preview aborts the write as **stale**. A concurrent permission tightening (for example `0644 -> 0600`) is therefore not reverted.
- Existing files are backed up to `<agentDir>/onboarding-backups/<timestamp>-<random>/<index>-<basename>` with mode `0600` before replacement; backup directory ancestors are validated with containment checks and created with mode `0700`.
- Writes use a same-directory exclusive temporary file, `fsync`, and atomic `rename`; permissions are set on the temporary descriptor before rename, and a symlink or stale check runs again immediately before rename. New files are `0600`, existing modes are preserved.
- Written JSON is read back and validated; partial failures report which writes completed, backups created and rollback outcome/retry guidance, and never mark setup complete.
- `apply` prints the override rules and tells the user to run `/reload` for the current session; new sessions pick up changes automatically.

## Guided integrations (skippable, consent-gated)

Local checks inspect environment-variable presence, file existence, and config shape only. They never make network calls, spawn servers, or print values.

| Integration | Local check | Optional action (requires explicit confirmation) |
|---|---|---|
| GitHub (`gh`) | `GH_TOKEN` presence or `~/.config/gh/hosts.yml` | `gh auth status` (may contact GitHub) |
| Jira | `JIRA_BASE_URL` is an `https://` URL without credentials, query or fragment, plus non-empty `JIRA_TOKEN_FILE` / `/run/secrets/jira_token` (contents never read/printed locally); plaintext `http://` is refused without reading the token | Consent-gated authenticated GET to `<sanitized-origin>/rest/api/3/myself` using the token file; the confirmation names the sanitized origin, only HTTP status is reported, and the token is never printed or stored |
| Brave | `BRAVE_API_KEY` presence/whitespace check | One Brave Search request; only HTTP status is reported |
| MCP | Counts enabled servers in user/project `mcp.json` (trusted project only) and reports config errors | `pi mcp list --json` (connects servers / may use network) |
| Docker | `DOCKER_HOST` or `/var/run/docker.sock` presence | `docker --version` locally |
| Devcontainers | `.devcontainer/devcontainer.json` or `.devcontainer.json` presence | `devcontainer --version` locally |

Optional actions run only after explicit confirmation; declining makes **no network request/process call** and records that integration as `skipped`. Setup guidance points to existing supported mechanisms (`gh auth login`, HTTPS Jira env vars, `BRAVE_API_KEY`, `/mcp` and `pi mcp add`, `bin/devc`, the devcontainer skill).

## Feature discovery and getting started

The advanced guide names bundled features (models/thinking, delegation modes and roles, todos, review, checkpoints, MCP, web search/fetch, Jira, RTK, session cost), lists currently discovered tools, explains user-invoked `/skill:<name>` versus model-invoked skills, and suggests a first-run sequence ending with `/reload` and `/onboarding` revisit commands.

## Verification

```bash
bash .pi/extensions/subagent/test/setup-deps.sh
node --test .pi/extensions/subagent/test/onboarding-*.test.ts
node tools/quality-gate.mjs --stage final_gate
node tools/branch-base.mjs
```

Tests cover happy paths, refusal/failure cases (invalid JSON/types, symlinks, stale content or mode, untrusted project, unavailable models, read-only and empty tools), dashboard/native cancellation, resume and cooldown/skip/completion startup states, role configuration consumed by the real `readDelegationConfig` reader, global vs project scope, fixed secret-safe diagnostics, Jira HTTPS-only verification with sanitized origin, and network consent gating without real network calls. Native isolated PTY smoke evidence and the per-platform matrix are recorded in [`docs/specs/tickets/onb-15-journeys.md`](../specs/tickets/onb-15-journeys.md).

## Actual limitations

- The guided flow is interactive TUI only; non-TUI modes report `status`/`doctor` and local integration summaries but cannot open the dashboard or apply prompts.
- Onboarding does not store or collect API keys/auth tokens; provider login remains `/login` or environment variables, and integrations that need secrets show guidance instead of writing secrets.
- The Jira connection check is a single consent-gated GET to `rest/api/3/myself` and requires an `https://` `JIRA_BASE_URL` plus an existing token file; it reports only HTTP status/redacted guidance, never prints or stores the token, and is never run automatically. This environment did not exercise a live Jira service.
- Role baseline skills are informational only because the existing delegation reader has no `skills` field; only supported role fields are written.
- Modified JSON files are rewritten with two-space formatting, so whitespace/key ordering may normalize while unrelated keys and values are preserved.
- An invalid `onboarding.json` suppresses startup reminders silently; `/onboarding status` or `doctor` reports the error until it is repaired.
- `/reload` is not invoked automatically after apply because applying can change extensions/settings; the flow explains when to run it.
- Live network/provider checks in tests use injected stubs; tests never contact external services. Native PTY smoke ran on Linux; macOS, WSL2 and devcontainer runs and provider-backed model selection were not available here and remain recorded as unverified in onb-15.
- Bootstrap from a linked git worktree refuses harness installation as a duplicate-registration conflict and gives guidance; use the main checkout or `bin/pi-agent-dir` for a package-free agent dir.
