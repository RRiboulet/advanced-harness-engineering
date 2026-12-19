# Subagent Tools and Worktree Isolation

## Role routing and `--tools` allowlists

`subagent` accepts optional `role` and `tools` parameters on both single-run calls and `tasks[]` plan steps:

- **`role`**: declarative role tag (preserved on the run record, plan retries, and `orchestrator:run-started` / `orchestrator:run-settled` payloads).
- **`tools`**: explicit allowlist of built-in or extension tools forwarded to the child CLI via `--tools <comma-joined>` (`buildChildRpcPiArgs` omits `--tools` when `tools` is absent or empty, and sanitizes whitespace/empty entries).

Built-in Pragmatic Orchestrator roles (defined in `.pi/extensions/orchestrator/delegation.ts`):

| Role | Default model | Thinking | Default `--tools` | Purpose |
|---|---|---|---|---|
| `explore` | `dbx/model_service.models.1adp-deepseek-4-1-flash` | `medium` | `read,grep,find,ls,bash` | Fast/cheap read-only codebase search and discovery |
| `research` | `dbx/model_service.models.1adp-deepseek-4-1-flash` | `low` | `read,grep,find,ls,bash` | Fast/cheap read-only docs and reference lookup |
| `oracle` | `dbx-claude/model_service.models.1adp-opus-5-5` | `high` | `read,grep,find,ls,bash` | Cross-family frontier second opinion for high-risk/complex planning, architecture tradeoffs, spec stress-testing, and post-stall diagnosis |
| `coder` | `dbx/model_service.models.1adp-gemini-4-hydrogen` | `high` | *(full default toolset)* | Mid-tier implementation, multi-file edits, and running tests/linters |
| `reviewer` | inherit parent model | `high` | `read,grep,find,ls,bash` | Frontier-model independent code review |
| `security-reviewer` | inherit parent model | `high` | `read,grep,find,ls,bash` | Frontier-model security and vulnerability audit |

How routing and auth checks interact:
- **Role baseline skills (`ROLE_BASELINE_SKILLS` in `.pi/extensions/subagent/index.ts`)**: `coder` mounts `["tdd", "commit", "prove-it-works"]`, `reviewer` mounts `["review-change"]`, `security-reviewer` mounts `["interrogate"]`, and `explore`, `research`, and `oracle` mount `[]` (only skills explicitly passed by the orchestrator).
- In parent sessions, passing `role` lets `.pi/extensions/orchestrator/` resolve `provider`/`model`, `thinking`, and `tools` in-place on `tool_call` (across all delegation modes, including `off`). In `enforce` mode, passing explicit `provider`/`model` alongside `role` is blocked unless the user prompt mentioned a model or started with `!direct`, and unknown roles are blocked.
- **Built-in default auth fallback**: if a built-in default role (`configuredByUser: false`) routes to a provider/model without configured credentials, the orchestrator emits a one-time warning and falls back to inheriting the parent's model (preserving `thinking` and `tools`).
- **Strict explicit overrides**: user-configured role overrides (`configuredByUser: true`) and explicit `provider`/`model` overrides (`subagent` params or `PI_SUBAGENT_PROVIDER`/`PI_SUBAGENT_MODEL`) still validate strictly via `validateModelSelection` and fail loudly if unknown or missing credentials. Note: setting explicit `provider`/`model` on `oracle` (as shown in `.pi/extensions/orchestrator/orchestrator.example.json`) sets `configuredByUser: true` and opts out of built-in auth fallback; omit `provider`/`model` (or omit the `oracle` block) to preserve built-in auth fallback.
- **`oracle` guardrails & scope**: `oracle` is invoked via `subagent({ role: "oracle", ... })` (there is no `/oracle` slash command) for high-risk/complex planning, architecture tradeoffs, spec stress-testing, and post-stall diagnosis. Like `explore`, `research`, `reviewer`, and `security-reviewer`, `oracle` defaults to `20` turns (`23` with the automatic 15% margin, `DEFAULT_MAX_TURNS_READONLY_OR_REVIEW` in `.pi/extensions/subagent/index.ts`; `coder` defaults to `30`, or `35` with the automatic 15% margin). Together with `explore` and `research`, it blocks `write`/`edit` in both parent tool validation and worker hooks while allowing unrestricted `bash` (subject to capability policy and git working-tree mutation snapshots), mounts no baseline skills (`ROLE_BASELINE_SKILLS.oracle = []`, only skills explicitly passed by the orchestrator), is separate from the automatic zero-tool `advisor`, and does **not** satisfy the `code-review` completion gate.
- **Per-role enable/disable toggles**: set `"enabled": false` (default `true`) on any role in global or project delegation config to disable it persistently, or run `/delegation disable <role>` / `/delegation enable <role>` to toggle any configured role for the current session only (`/delegation reset` clears only session role-enabled overrides back to disk-config defaults and leaves any session mode override `sessionModeOverride` unchanged). Disabled roles are omitted from active `Configured roles` in the injected prompt and blocked in `enforce` mode (including `subagent_resume`, unless `!direct` is active).

## Parent guardrails that route work to roles

Delegation defaults to `warn` mode; in `enforce` mode (opt-in; deprecated `autonomous-frontier` is coerced to `enforce` with a one-time warning), the parent's direct write/edit surface is capped, and the violations are what route work to the roles above. With `softFirstOffense: true` (default), the first violation of a given parent rule in a turn — `write` over cap, edit/write of an unread existing file, the edit cap, or the discovery budget — is allowed once with a steering warning naming the role; the second same-rule violation in the turn hard-denies with the same role-routing reason. The edit/write cap is `maxEditedFilesPerTurn: 3` non-doc files and a per-turn total of `maxEditLines: 60` net changed lines across those files (parent `write` is allowed within the cap with read-before-write on existing non-doc files; doc-only `.md`/`.txt`/`.rst`/`.adoc` files are exempt on both `edit` and `write`), so small surgical fixes stay in the parent while larger or multi-file work delegates to `coder`. The discovery budget (`qa: 12`, `debug: 8`, `review: 8`, `implement: 6`, `quick-fix: 6`, `security: 4`) refills once per turn on mid-turn task reclassification (`discoveryReclassifyRefill: true`), and settlement with live delegated runs parks by default (top-level `block.waitForSubagents: true` in `.pi/orchestrator.json`, owned by the gate config), waking the parent via `orchestrator-resume` when the last run settles. Details: [`extensions.md`](extensions.md).

Customize role presets globally in `~/.pi/agent/orchestrator-delegation.json` (or `$PI_CODING_AGENT_DIR/orchestrator-delegation.json`, or `PI_ORCHESTRATOR_DELEGATION_CONFIG`), or per-project under `"delegation"` in trusted `.pi/orchestrator.json` (ignored when the project is untrusted; see `orchestrator.example.json`). For a complete walkthrough and sanitized config templates (`settings.json`, `orchestrator-delegation.json`), see [`pi-local-setup.md`](pi-local-setup.md).

## Running a child inside a linked worktree

Linked git worktrees under `.worktrees/` are the canonical isolation mechanism for intra-session parallel workers; reserve `orchestrator_workspace` / `orchestrator_reserve` strictly for cross-session peers sharing one worktree.

`bin/pi-agent-dir` creates a package-free agent directory per checkout (`bin/pi-agent-dir --print` prints its path). A child rooted in `.worktrees/<slug>` that inherits the host's shared `PI_CODING_AGENT_DIR` loads both the installed package and the worktree's `.pi/extensions/`, causing pi to exit 1 on duplicate tool registration before any model call:

```
Tool "todo" conflicts with .../.worktrees/<slug>/.pi/extensions/todos.ts
```

Pass the per-checkout dir so only the worktree's code and skills load:

```bash
cd .worktrees/<slug> && PI_CODING_AGENT_DIR="$(bin/pi-agent-dir --print)" pi -p "<task>"
```

Launchers that bypass a login shell miss `~/.bashrc` hooks; invoke `bin/pi-wrapped` instead of `pi` there. It resolves the same dir as `bin/pi-agent-dir --print`, forwards all arguments verbatim, preserves an explicit `PI_CODING_AGENT_DIR`, and falls back to plain `pi` with a stderr note if outside a checkout or if `bin/pi-agent-dir` has not been run yet.

Because the `subagent` tool has no `env` parameter, use the explicit CLI command above (or `pi --attach-subagent`) when a child must execute the worktree branch's extensions or skills. Launching `subagent` with `cwd` = main checkout and `cd`-ing inside shell commands runs the main checkout's extensions instead.

## Two-step `tool_search` and codemode access

The six subagent management tools (`subagent_wait`, `subagent_status`, `subagent_cancel`, `subagent_interrupt`, `subagent_resume`, `subagent_clean`) are omitted from direct tool declarations when `tool_search` or `codemode` is enabled in `defaultTools` (saving ~890 tokens/request with `+tool_search`; `subagent` stays declared).

Reach them via:
- `tool_search` for the tool name, then invoke it (e.g., `subagent_status({ id })`); or
- `tools.subagent_status({ id })` inside a `codemode` script.

When writing `codemode` scripts, construct JSON payloads and shell arguments with `JSON.stringify` or clean variables rather than unescaped nested quotes. If an `edit` fails to match, `read` the target line slice before retrying.

## Wait, don't poll — and child questions

Start independent tasks (or a `tasks` fan-out), then call `subagent_wait({ id })`, `subagent_wait({ ids })`, or `subagent_wait({ plan })` once (pass `timeoutMs > 600_000`, e.g., `1_800_000`, for long builds or deployments). Reserve `subagent_status({ compact: true })` for live status inspection rather than polling for completion.

Interactive capability confirmations and UI prompts from an RPC worker (`extension_ui_request`) are forwarded to the parent session's `ctx.ui.confirm` (refusing safely when no UI is present). Progress and live transcript output are streamed directly over RPC and surfaced via `subagent_status` or the live inspector overlay.
