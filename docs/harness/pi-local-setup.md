# Local `pi` Setup: Codemode and Role Routing

Configure your local `~/.pi/agent/` directory (or `$PI_CODING_AGENT_DIR`) to enable `codemode` tool exposure and route Pragmatic Orchestrator subagent roles across model tiers.

Keep machine-local provider config, personal routing overrides, and credentials in `~/.pi/agent/` rather than committing them to the repository. Sanitized templates live under [`docs/harness/examples/`](examples/settings.example.json).

---

## 1. Configure `codemode`-first defaults (`~/.pi/agent/settings.json`)

Copy and adapt [`examples/settings.example.json`](examples/settings.example.json) while preserving any existing `packages`, `lastChangelogVersion`, and `extensionChangelogVersions` entries:

- `defaultProvider` / `defaultModel` / `defaultThinkingLevel`: set your frontier session model and default effort (`medium` is a good baseline).
- `defaultTools`: `["+codemode"]` enables scriptable tool batching alongside the standard native tools.
- `codemode`: `{ "mode": "on" }` exposes native tools for single calls while keeping `codemode` available for batching, filtering, and deferred discovery.

## 2. Configure tiered role routing (`~/.pi/agent/orchestrator-delegation.json`)

Copy and adapt [`examples/orchestrator-delegation.example.json`](examples/orchestrator-delegation.example.json) to match your registered providers and models:

- `mode`: `"warn"` (default) advises on role routing, discovery budgets, and post-edit verification/review gates without blocking parent tools; `"enforce"` keeps discovery, small surgical edits (`<= 3` non-doc files / `<= 60` net changed lines per turn, with parent `write` allowed within cap and doc-only files exempt), and `bash` in the parent while enforcing role routing, disabled-role checks, discovery budgets, and post-edit verification/review gates (`>= 3` non-doc files / `>= 80` lines); `"off"` disables delegation (deprecated `"autonomous-frontier"` is coerced to `"enforce"` with a one-time warning) (see [extensions design](extensions.md) and [subagent routing](subagents.md)).
- `explore` / `research`: route to a fast, low-cost model with read-only tools (`["read", "grep", "find", "ls", "bash"]`).
- `oracle`: route to a cross-family frontier model (for example `gateway-anthropic/claude-frontier-model` in the sanitized template, or `dbx-claude/model_service.models.1adp-opus-5-5` by built-in default) with `high` thinking and read-only tools (`["read", "grep", "find", "ls", "bash"]`) for complex planning, architecture tradeoffs, spec stress-testing, and post-stall diagnosis.
- `coder`: route to a capable mid-tier model with `high` thinking and the full default toolset.
- `reviewer` / `security-reviewer`: set `"inheritModel": true` with `high` thinking and `["read", "grep", "find", "ls", "bash"]` so reviews run in a fresh context on the session's frontier model.
- `enabled` (`RoleSpec.enabled`, optional boolean, default `true`): set `"enabled": false` on any role (such as `oracle`) to disable it persistently in config, or use `/delegation enable <role>`, `/delegation disable <role>`, and `/delegation reset` for session-only overrides.

## 3. Install global instructions (`~/.pi/agent/AGENTS.md`)

Install the shared skill routing snippet without duplicating `skills/` into `~/.agents/skills/` (which would collide with `pi install`):

```bash
bash scripts/install.sh --instructions-only ~/.pi/agent/AGENTS.md
```

## 4. Verification

Run `pi --list-models` in your shell, then start `pi` and run `/delegation --json` inside `pi`:

```bash
pi --list-models
```

```text
/delegation --json
```

Confirm `pi --list-models` lists all configured models cleanly and `/delegation --json` reports `warnings: []` with `mode: "warn"` (or your chosen mode) and your expected `roles` map.
