# Local `pi` Setup: Codemode and Role Routing

Configure your local `~/.pi/agent/` directory (or `$PI_CODING_AGENT_DIR`) to enable `codemode` tool exposure and optionally customize subagent roles.

Keep machine-local provider config, personal routing overrides, and credentials in `~/.pi/agent/` rather than committing them to the repository. Sanitized templates live under [`docs/harness/examples/`](examples/settings.example.json).

---

## 0. Optional: guided onboarding (`/onboarding`)

On a fresh install, `bash scripts/bootstrap.sh` can create the pending onboarding marker and then the TUI `session_start` hook can start or resume `/onboarding`. The guided dashboard edits the same files described below (`settings.json`, `orchestrator-delegation.json`, or explicit trusted project overrides), previews changes, asks confirmation, backs up existing files, and explains `/reload`. Use `/onboarding status|doctor|models|delegation|integrations|preferences` for targeted checks or edits. Full contract: [`onboarding.md`](onboarding.md).

## 1. Configure `codemode`-first defaults (`~/.pi/agent/settings.json`)

Copy and adapt [`examples/settings.example.json`](examples/settings.example.json) while preserving any existing `packages`, `lastChangelogVersion`, and `extensionChangelogVersions` entries:

- `defaultProvider` / `defaultModel` / `defaultThinkingLevel`: set your frontier session model and default effort (`medium` is a good baseline).
- `defaultTools`: `["+codemode"]` enables scriptable tool batching alongside the standard native tools.
- `codemode`: `{ "mode": "on" }` exposes native tools for single calls while keeping `codemode` available for batching, filtering, and deferred discovery.

## 2. Optional: customize role routing (`~/.pi/agent/orchestrator-delegation.json`)

No delegation file is required. All six roles use the parent session’s model by default. To customize them, start with [`examples/orchestrator-delegation.example.json`](examples/orchestrator-delegation.example.json).

- `mode`: `"warn"` (default) advises on role routing, discovery budgets, and post-edit verification/review gates without blocking parent tools; `"enforce"` keeps discovery, small surgical edits (`<= 3` non-doc files / `<= 60` net changed lines per turn, with parent `write` allowed within cap and doc-only files exempt), and `bash` in the parent while enforcing role routing, disabled-role checks, discovery budgets, and post-edit verification/review gates (`>= 3` non-doc files / `>= 80` lines); `"off"` disables delegation (deprecated `"autonomous-frontier"` is coerced to `"enforce"` with a one-time warning) (see [extensions design](extensions.md) and [subagent routing](subagents.md)).
- To use a different model for one role, set `provider` and `model` on that role, for example `"coder": { "provider": "your-provider", "model": "your-model" }` under `roles`. Use IDs from `pi --list-models`.
- If you copied an older example, its explicit pins still apply. To return to the parent model, remove the role’s `provider` and `model` and unset any `PI_SUBAGENT_PROVIDER` and `PI_SUBAGENT_MODEL` overrides. To override a global pin in a trusted project, set `"inheritModel": true` on that role under `delegation.roles` in `.pi/orchestrator.json`.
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
