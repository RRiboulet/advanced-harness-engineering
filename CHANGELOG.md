## Unreleased

Added:

- `/onboarding` extension: themed keyboard TUI dashboard and targeted native-prompt commands (`status`, `doctor`, `models`, `delegation`, `integrations`, `preferences`), dynamic registry model grouping, delegation role editing for all six roles, supported preference editing, guided integration checks with explicit consent before network actions, and safe preview/confirm/backup/atomic writes. Startup reminders are TUI-only, respect cooldown/skip/resume/dismissal, and read the fresh-install `onboarding.json` marker created by `scripts/bootstrap.sh`.

## v5.0.0 — 2026-12-23

Added:

- Bundled `web_search` using Brave Search (`BRAVE_API_KEY`) and keyless `web_fetch` using Jina Reader or direct HTTP. Disable standalone `@nbafrank/pi-webfetch` to use the bundled tools.

Changed:

- All six subagent roles now inherit the parent session’s model by default. Explicit model overrides still apply.

Fixed:

- **Authorization and lifecycle hardening**: closed remaining read-only role shell/`gh` mutation bypasses, preserved live workspace lock owners under load, and made interrupt settlement/completion waits deterministic under concurrent tests.

Breaking:

- **Jira extension**: `JIRA_BASE_URL` is now required (no default). Set the environment variable or pass `baseUrl` to the client. URLs with userinfo (`@`), query strings, fragments, or non-http(s) schemes are rejected before credential access.
- **Subagent model resolution**: a model-only override without an active parent provider now throws. Supply both `provider` and `model` for explicit overrides.
- **Orchestrator compaction**: now strictly opt-in. Configure `compaction.provider` and `compaction.model` to enable. The explore-role fallback has been removed.
- **Delegation mention detection**: internal model name patterns removed. Prompts mentioning removed terms may now be blocked in enforce mode; use `!direct` for explicit overrides.
- **Unified authorization and migration (`/permissions`, `/mode`, `WorkerGrant`)**: ambient legacy authority from `PI_ALLOW_CAPABILITIES`, `PI_SUBAGENT_CAPABILITIES`, `allowedCapabilities`, model-callable `orchestrator_override`, and historical skill-unlock entries is now ignored and emits migration warnings. Run `/permissions migration` to review exact entries, convert exact parent entries with `/permissions convert parent-env <capability> <rule:ID>`, approve explicit `WorkerGrant` requests, and reactivate user-only skills with `/skill:<name>` or `/skill-workflow resume`; wildcard `*` is never auto-converted. Legacy compatibility paths remain only for this migration release and are scheduled for removal in the following cleanup release.
