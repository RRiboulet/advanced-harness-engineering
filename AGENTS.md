# Agent Notes

## Branches and releases

Two long-lived branches: `dev` (integration — every feature branch starts and merges here) and `main` (releases only — tags cut here; never branch work off `main`). Verify before committing:

```bash
node tools/branch-base.mjs
```

Feature/release workflows, `GH_TOKEN` auth (`docs/harness/github-auth.md`), and manual base checks: `docs/harness/branches.md`.

## Product direction

This harness optimizes for efficient, reliable software development and effortless onboarding. Before proposing substantial features or architectural changes, consult [`ROADMAP.md`](ROADMAP.md) and [`docs/strategy/vision.md`](docs/strategy/vision.md).

Design principles:

- Make simple tasks simple and complex tasks possible.
- Prefer adaptive execution over mandatory orchestration.
- Minimize unnecessary context, tool calls and worker launches.
- Preserve security, correctness and verification guarantees.
- Prefer measurable improvements over additional abstractions.
- Expose advanced capabilities progressively.
- Measure success by cost and time per accepted, verified change.

Link relevant specifications to their roadmap initiative. Update roadmap status when completing an initiative.

## Layout, extensions, and settings

- `skills/` — **31 canonical Agent Skills** (15 user-invoked, 16 model-invoked), listed in `package.json`'s `pi.skills` (routing snippet in `instructions/AGENTS.md`).
- `.pi/extensions/` — **11 `pi` extensions** (`git-checkpoint`, `jira`, `mcp-servers`, `onboarding`, `orchestrator`, `rtk`, `review`, `session-cost`, `todos`, `subagent`, `web-search`), listed in `package.json`'s `pi.extensions` (`package-manifest.test.ts`). Cross-extension imports use `.pi/extensions/orchestrator/events.ts`.

`.pi/settings.json` sets `defaultTools: ["+codemode"]` and `codemode.mode: "on"`; prefer `codemode` for parallel/filtered calls and direct tools (`read`, `edit`, `write`, `bash`) for single-step work. On a host running `pi` from this checkout, install by local path (`pi install /path/to/advanced-harness-engineering`), never `git:` (`README.md`). Linked worktrees live under `.worktrees/` (`worktree`). Consult pi's API docs at `/usr/lib/node_modules/@earendil-works/pi-coding-agent/docs/`; do not modify pi itself. Orchestrator settlement gate, locks, event bus, and delegation (`warn` by default): `docs/harness/extensions.md`.

## Coding skills

Skill routing lives in `instructions/AGENTS.md` (provenance and mechanics: `docs/harness/skills.md`). Only the user starts the 15 `disable-model-invocation: true` skills (`/skill:<name>`).

Evidence-first: `diagnosing-bugs` owns pre-edit observation, deterministic red repro, minimization, falsifiable hypotheses, root-cause fix or stop/report, and a real-seam regression; `tdd` owns red for the asserted reason → minimal green → widen, with impractical-seam exceptions only when unavoidable; `prove-it-works` records revision, command/observation, failing-before, passing-after (redact secrets), rejects fail-open/already-passing/unrelated/weak/zero-test/truncated/timeout/unavailable proof as green, reports pre-existing failures honestly, and uses revert-fails where practical else `not_run` with reason. Trivial non-behavioral edits get proportional checks with no design or red-test ceremony.

Design: ambiguous/multi-file/cross-boundary work records `in-your-own-words` playback (goal/scope/done-when/assumptions), `blast-radius` (changed contracts, safe-because fact + evidence-ladder level, search stops, `file:line` risks, cleared checks, likely files, validation commands), and `architect` before a boundary (two distinct shapes, one owner per mutable state, chosen shape + rejected-alt reason); contract/schema/persistence/wire/config/concurrency/migration changes need consumer/compat proof, not callers alone; escalate ambiguous/irreversible tradeoffs; record in existing conversation/spec/ticket/workflow records only.

Recurrence: on a repeated mistake class (twice) or recurring review/retro finding, prefer the highest durable check first (architecture, type, lint, test, prose last) with fail-then-pass class-seam proof; suggest `/skill:prevent-recurrence` only and never read/auto-invoke/unlock it; if enforced, update the `AGENTS.md` rule row and run the configured checker, stopping with no extra review/commit.

Repo overrides over adapted skill bodies: commits follow `commit`; worktrees use `.worktrees/` (`worktree`); reviews follow `## Reviews` below (`/skill:implement` and `prove-it-works` end at proof, never start a review); delegation in `enforce` mode overrides inline edit/test steps via `coder` delegation (`docs/harness/skills.md`).

## Subagent tools

For a `pi` child rooted in `.worktrees/<slug>`, inherit the per-checkout agent dir or pi fails on duplicate tools (`bin/pi-wrapped` handles non-login launchers):

```bash
cd .worktrees/<slug> && PI_CODING_AGENT_DIR="$(bin/pi-agent-dir --print)" pi -p "<task>"
```

Management tools (`subagent_wait`, `subagent_status`, `subagent_cancel`, `subagent_interrupt`, `subagent_resume`, `subagent_clean`) are accessed via `tools.subagent_*` in `codemode`. Pass `role` (`explore`, `research`, `oracle`, `coder`, `reviewer`, `security-reviewer`) and optional `tools` on `subagent`; use `/delegation [enforce|warn|off|direct|enable <role>|disable <role>|reset|--json]` to inspect or toggle mode/roles; in Pi interactive use `/delegation direct` for a one-turn direct bypass instead of leading `!direct` (Pi runs leading `!` as bash first) (`docs/harness/subagents.md`).

## Reviews

Ad-hoc reviews run only when requested (`/review` dispatches `subagent({ role: "reviewer" })`). In Pragmatic Orchestrator mode, multi-file/large edits (`>= 3` non-doc files or `>= 80` lines in `enforce`) arm an automatic `reviewer` gate (`docs/harness/reviews.md`).

## Rules and enforcement

| Rule | Level | Enforced by | Proof |
|---|---|---|---|
| A branch descends from origin/dev and carries only its own commits | test | `node tools/branch-base.mjs` | `tools/branch-base.test.mjs` |
| CI checks match AGENTS.md Tests in order | test | `node --test .pi/extensions/subagent/test/checks-parity.test.ts` | `.pi/extensions/subagent/test/checks-parity.test.ts` |
| Release merge never passes --delete-branch | test | `node --test .pi/extensions/subagent/test/github-skill.test.ts` | `.pi/extensions/subagent/test/github-skill.test.ts` |
| Every extension in .pi/extensions and skill in skills/ is listed in package.json manifest | test | `node --test .pi/extensions/subagent/test/package-manifest.test.ts` | `.pi/extensions/subagent/test/package-manifest.test.ts` |
| Every extension loads under strict ESM without side effects | test | `node --test .pi/extensions/subagent/test/extension-load.test.ts` | `.pi/extensions/subagent/test/extension-load.test.ts` |
| Per-container agent dir is declared in devcontainer.json only | test | `node --test .pi/extensions/subagent/test/devcontainer-agent-dir.test.ts` | `.pi/extensions/subagent/test/devcontainer-agent-dir.test.ts` |
| CHANGELOG.md keeps ## Unreleased at H2 above descending versions | test | `node --test .pi/extensions/subagent/test/changelog-structure.test.ts` | `.pi/extensions/subagent/test/changelog-structure.test.ts` |
| CHANGELOG.md holds ## Unreleased plus the newest major's releases only, older ones via git show | test | `node --test .pi/extensions/subagent/test/changelog-structure.test.ts` | `.pi/extensions/subagent/test/changelog-structure.test.ts` |
| CHANGELOG.md merges with the union driver so concurrent Unreleased appends merge | test | `node --test .pi/extensions/subagent/test/changelog-union-attribute.test.ts` | `.pi/extensions/subagent/test/changelog-union-attribute.test.ts` |
| Skills and guidance follow naming, invocation, evidence and design contracts, byte-cap, and reference-link contracts | test | `node --test .pi/extensions/subagent/test/coding-skills.test.ts` | `.pi/extensions/subagent/test/coding-skills.test.ts` |
| README skill index matches skills/ frontmatter | test | `node tools/skills-index.mjs --check` | `.pi/extensions/subagent/test/skills-index.test.ts` |
| Pragmatic Orchestrator delegation enforces role routing, parent budgets/edit caps, and post-edit test/reviewer gates | test | `node --test .pi/extensions/subagent/test/orchestrator-delegation.test.ts` | `.pi/extensions/subagent/test/orchestrator-delegation.test.ts` |

Table format and checker contract: `skills/prevent-recurrence/references/rule-table.md`.

## Tests

Full check list, `--test-concurrency=8` benchmark, host-load rule, and `tools/quality-gate.mjs`: `docs/harness/testing.md`. Run `node tools/quality-gate.mjs --stage final_gate` (plus `node tools/branch-base.mjs`).

## Line endings

`.gitattributes` sets `* text=auto eol=lf`, which can hide pre-existing CRLF files in the working tree from `git status`. Keep shell scripts LF; if one fails inexplicably (`$'\r'`), check `grep -qU $'\r' <file>` and repair the tree with:

```bash
git add --renormalize .
git ls-files -z | xargs -0 rm -f && git checkout-index -a -f
```
