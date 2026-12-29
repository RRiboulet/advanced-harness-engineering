# Assisted installation and `/onboarding`

**Status:** Design agreed; implementation and verification pending reconciliation. Branch `feature/onboarding`, base `origin/dev` at `aa7f60e`. This is a behavioral contract, not a completion report.

## Objective

Get a new user from a machine without Pi to a working, personally chosen model and delegation setup. Give existing users the same tools to inspect or change one setting without replaying installation, disturbing a working environment or adopting someone else's model choices.

## Current behavior and evidence

At the branch base, [local setup](../harness/pi-local-setup.md) describes manual setup. Check `git show aa7f60e:package.json` for the extension list. Pi must already be running to invoke a slash command. `readDelegationConfig` in `.pi/extensions/orchestrator/delegation.ts` reads defaults, global configuration, trusted project overrides and finally the environment mode. Session changes are not a substitute for persistent setup. [Role inheritance](2026-12-19-inherit-subagent-models.md) already supports all six roles using one parent model.

The paused worktree contains a draft `scripts/bootstrap.sh`, `.pi/extensions/onboarding/`, tests and documentation. Its entry point registers the command and `session_start`. Existing draft behavior is not automatically a requirement. Verify against this spec before retaining it. In particular, Pi's `ExtensionContext.hasUI` includes RPC; only `mode === 'tui'` identifies the terminal UI.

## Agreed interfaces and data ownership

- Bash bootstrap from a local checkout, followed by a Pi extension. Support Linux, macOS, WSL2 and devcontainers. Offer a fast path that keeps defaults and an advanced path, **not model presets**.
- `/onboarding` opens or resumes the dashboard. `/onboarding models`, `delegation`, `integrations` and `preferences` go directly to that section. `/onboarding status` summarizes health; `/onboarding doctor` explains problems and remedies.
- Global means Pi's active agent directory (`PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent`), not necessarily the user's home profile. Project changes require explicit selection and existing project trust. Use Pi's settings and existing extension readers, not a parallel runtime config.
- Global delegation lives in `orchestrator-delegation.json` unless `PI_ORCHESTRATOR_DELEGATION_CONFIG` selects another path. Project delegation lives under `delegation` in `.pi/orchestrator.json`; the top-level `block` belongs to the gate. Show effective overrides, including `PI_ORCHESTRATOR_DELEGATION`, rather than promising a masked change will take effect.
- `<agentDir>/onboarding.json` is private lifecycle metadata, not credentials or runtime policy. The bootstrap alone issues a fresh-install invitation. Initial representation:

```json
{"schemaVersion":1,"installedAt":"2026-12-27T12:00:00Z","status":"pending","lastCompletedStep":null}
```

The timestamp is illustrative. Record deferred eligibility, progress, dismissal and completion separately from harness version. Explicit manual use may create progress without claiming a fresh install. Never carry a project's draft into a different project. Invitations, saving progress and applying configuration are different actions.

## Numbered requirements and acceptance checks

Each check names its boundary and a reproducible command or manual observation. Use isolated temporary homes, agent directories and project fixtures; never install into a developer's real profile during automated tests.

### 1. Inspect before installation

Detect OS/architecture, container or WSL context, package manager, shell/PATH, Git, Node, npm, Pi, agent directory, harness registration, conflicts, provider readiness and optional tools including `gh`, Docker and tmux. Distinguish required failures, optional gaps and unknowns. Give actionable instructions when automation isn't supported.

**Check — host probes:** run `bash scripts/bootstrap.sh --check` with a minimal PATH, then a populated fixture. Compare filesystem and command logs: no writes, installs, prompts, secret values or live authentication attempts. An unsupported host gets guidance, not a guessed install command.

### 2. Install only with approval

Explain each proposed action and ask before executing it. Declining an optional tool does not block setup. Recheck postconditions, report failures and allow safe retries. Follow this repository's local-path `pi install` convention; detect conflicting registrations. Never silently escalate privileges, replace an installation or duplicate extensions. Explain how to start Pi and authenticate if necessary.

**Check — shell with fake executables:** `node --test .pi/extensions/subagent/test/onboarding-bootstrap.test.ts`. Exercise refusal, missing prerequisites, successful local install, nonzero exit, success without registration, existing install and rerun. Only approved commands run; unverified installs never issue invitations.

### 3. Identify fresh installs positively

Require evidence that the harness was absent before bootstrap, installed by this run and verified afterward in the selected profile. Create the pending marker exclusively. Never infer freshness from missing state, default preferences, timestamps or a version change. On ambiguity, a crash between install and marker creation, malformed state or a marker write failure, preserve existing data and advertise manual `/onboarding` instead of guessing.

**Check — bootstrap/extension boundary:** start with empty, existing unmarked, conflicting and already marked profiles. Only the verified fresh case produces a new pending marker. Repeat bootstrap and simulate an update; compare existing marker bytes. Feed the actual generated marker to the startup handler.

### 4. Invite without interrupting work

Offer Start, Remind me later and Skip on eligible interactive startup only. Suppress invitations in CI, workers, RPC, print/JSON, headless runs, reloads and already configured or unmarked profiles. Remind defers across restarts; Skip and completion suppress future invitations. Interrupted onboarding offers Resume, not a forced restart. Manual access remains available regardless of dismissal.

**Check — session events and controlled clock:** `node --test .pi/extensions/subagent/test/onboarding-startup.test.ts`. Replay each mode, including RPC with `hasUI: true`, and repeat events. Observe no duplicate prompts, no early reminder, one eligible reminder after cooldown and no automatic reopening after Skip or completion.

### 5. Navigate and resume

Use a themed, keyboard-operated Pi TUI with visible progress, current step, help, back, skip, revisit and quit. Preserve completed steps across interruptions. Distinguish skipping a section from resetting it. Explain what is saved on exit. Quick setup leaves untouched settings alone. Unknown subcommands show valid usage without mutation.

**Check — interactive Pi:** open `/onboarding`, change theme, navigate back, skip integrations, quit halfway, restart and resume. Verify the step and scope, no unintended configuration writes, readable controls on a narrow terminal and direct access to every listed section. Return to a different project and verify isolation.

### 6. Choose providers and models manually

Guide authentication through Pi's supported mechanisms and refresh available models from its registry. Support main provider/model and supported thinking level. For `explore`, `research`, `oracle`, `coder`, `reviewer` and `security-reviewer`, explain the role and offer explicit provider/model or parent inheritance, thinking and enablement. Keep existing choices on skip. No model tiers, rankings, hardcoded recommendations, hidden substitutions or forced second provider.

**Check — registry and runtime reader:** in `/onboarding models` use zero, one and two authenticated providers, including duplicate model IDs across providers. Authenticate and refresh, pin one role, return another to inheritance and change only thinking on a third. Reload and verify exact selections, including persistence of the main model. A disappeared selection must be flagged before apply, not silently replaced.

### 7. Configure delegation and advanced role settings

Explain `off`, `warn` and `enforce` before selection. Keep the current mode unless explicitly changed. Put supported advanced options such as tools and skills behind a separate choice. Explain unsupported or policy-owned settings without inventing fields or granting new authority.

**Check — delegation consumer:** use `/onboarding delegation`, reload and inspect `/delegation --json` and `readDelegationConfig` for each mode, enabled/disabled roles, inherited project overrides and an environment-pinned mode. Verify runtime constraints still apply and unrelated role fields survive.

### 8. Respect configuration scope and trust

Default to global. Offer project overrides only where the actual consumer supports them. Show exact target paths and effective precedence. Refuse untrusted project writes without silently switching scope. Keep personal progress and secrets out of repositories. Never alter trust, authorization or verification requirements implicitly.

**Check — filesystem and real readers:** `node --test .pi/extensions/subagent/test/onboarding-config.test.ts`. Compare global, trusted, untrusted, alternate agent directory and explicit config path fixtures. Verify project inheritance can clear a global model pin without editing the global file. Revoke trust before saving and verify no project write.

### 9. Guide optional integrations independently

Provide a skippable checklist for GitHub CLI, Jira, Brave Search, MCP servers, Docker and devcontainers. Distinguish installed, configured, authenticated, verified, unverified and unavailable where applicable. Explain prerequisites, guide existing setup/auth flows and offer appropriate verification with consent. Do not equate an environment variable or executable with connectivity. No wizard credential collection.

**Check — integration adapters:** open `/onboarding integrations` with fake commands and stub services. Exercise missing credentials, refused verification, successful response, timeout and authentication failure. Only approved probes run; failures provide next steps without blocking other sections. Check UI, logs and state for seeded secret values.

### 10. Explain preferences and safety boundaries

Cover quality gates/reviews, subagent limits, checkpoints and recovery, costs, context/compaction, codemode, RTK, tool integrations, skills, security and updates. Explain trade-offs and current values. Allow editing supported preferences only; mark informational items clearly and link to their native controls. Preserve defaults on skip.

**Check — settings consumers:** visit `/onboarding preferences`, skip all and compare files. Change a supported preference and verify its owner reads the value after reload. Confirm no implicit policy, trust or permission change and no ineffective keys.

### 11. Preview, apply and recover

Before saving configuration, preview redacted changes by destination, distinguish additions from replacements and require explicit confirmation. Preserve unrelated keys. Refuse malformed, unsafe or concurrently changed targets. Back up existing files privately before modification; replace each file atomically. No rewrite or new backup for a no-op. On partial failure identify what changed and how to restore or retry; do not mark setup complete. Distinguish already approved external actions from unapplied edits.

**Check — fault-injected storage:** cancel preview, repeat an identical apply, simulate a symlink, concurrent edit, backup failure and failure on the second file. Compare bytes, permissions and backups. Verify originals remain recoverable, retries converge and no credentials appear in previews, progress or diagnostics.

### 12. Diagnose and finish

Status and doctor are read-only by default. Show actionable fixes, skipped items, validation results, masked settings and reload requirements. Re-read saved settings through their owners. Finish with useful commands, an example workflow and guidance on revisiting sections. Optional failures do not block completion; unresolved required failures must not be reported as success.

**Check — installed user journey:** run `/onboarding status` and `/onboarding doctor` on healthy and broken profiles. Complete with one working model, all roles inheriting and no optional services. Restart, confirm no invitation and inspect `/delegation --json`. Reopen a single section without repeating installation.

### 13. Ship and verify both entry points

Register the extension once in the package. Document installation from scratch, manual entry for existing users, scope, prerequisites, supported platforms, recovery and diagnostics. Keep manifest, tests and documentation consistent.

**Check — packaging and release:** run `node tools/branch-base.mjs` and `node tools/quality-gate.mjs --stage final_gate` in the feature checkout. Record fresh and existing profile smoke results separately for Linux, macOS, WSL2 and devcontainers, distinguishing simulated probes from native runs. Include a real TUI smoke test and a security review of installation, redaction, trust and recovery boundaries.

## Non-goals and constraints

No native Windows/PowerShell bootstrap, remote installer pipeline, automatic MCP discovery, new credential store, automatic update policy, model presets, mandatory integrations or automatic migration of existing profiles. Do not modify Pi itself. Do not present an optional future `whats-new` command as part of this release.

## Assumptions and open risks

- **Proposed defaults, not user decisions:** use a 24-hour reminder cooldown; persist safe step progress, not raw input. Disclose whether unsaved choices need re-entry. Closing an invitation must not count as permanent dismissal.
- **Installation boundary:** assume Bash and a local checkout or extracted archive are available. Document obtaining them before the bootstrap; package-manager support and permissions vary by host.
- **Ambiguous profiles:** prefer silence and manual entry over false invitations. Verify how Pi exposes conflicting package registrations, existing configuration and worker identity across supported versions.
- **Recovery:** atomic replacement is per file, not a multi-file transaction. Prove a safe recovery path and restrict backups as carefully as originals. Validate native host behavior and live service paths separately from mocks.
