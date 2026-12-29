# advanced-harness-engineering

Harness engineering setup for the **`pi` coding agent**, hosted at `https://github.com/RRiboulet/advanced-harness-engineering`.

This repository provides **31 canonical Agent Skills** ([`skills/`](skills/)), **11 `pi` extensions** (`.pi/extensions/`), and devcontainer/worktree isolation tooling (`bin/`, [`.devcontainer/`](.devcontainer/devcontainer.json)).

Strategic direction is tracked in [`ROADMAP.md`](ROADMAP.md), with product principles in [`docs/strategy/vision.md`](docs/strategy/vision.md) and the baseline investigation in [`docs/strategy/assessments/2026-12-27-harness-assessment.md`](docs/strategy/assessments/2026-12-27-harness-assessment.md).

---

## Quick Start

### Install the package in another repository

The package is git-installable; it is not published to npm. Install it globally for all repositories or project-locally for one trusted repository:

```bash
# Global install:
pi install git:github.com/RRiboulet/advanced-harness-engineering

# OR project-local install (inside one target repository only):
pi install -l git:github.com/RRiboulet/advanced-harness-engineering
```

Do not mix user-level and project-local installs of this package: `pi` can load both copies and report duplicate tool registration.

### Run directly from a checkout

```bash
git clone https://github.com/RRiboulet/advanced-harness-engineering.git
cd advanced-harness-engineering
pi install "$PWD"
pi
```

Pi discovers project extensions from `.pi/extensions/` and skills from `.pi/skills/` or `.agents/skills/`; it does **not** normally discover a top-level `skills/` directory. This checkout's `.pi/settings.json` explicitly configures `"skills": ["../skills"]`, and the local-path install required by `AGENTS.md` also loads the top-level skills declared in `package.json`. Use that local-path install rather than a `git:` package when working from this checkout. The optional shared routing snippet can be installed from the checkout without duplicating skills:

```bash
bash scripts/install.sh --instructions-only ~/.pi/agent/AGENTS.md
```

### Assisted bootstrap and `/onboarding`

For a fresh host, `scripts/bootstrap.sh` runs from a local checkout on Linux, macOS, WSL2 or devcontainers (there is no native Windows/PowerShell bootstrap and no remote installer pipeline). It inspects readiness without writing (`--check`, or `--json`), offers safe approved install actions with explicit confirmation, never downloads or executes a remote shell installer, and creates `<active-agent-dir>/onboarding.json` (mode `0600`, `status: "pending"`) only after a verified fresh harness install from this checkout. Missing prerequisite tools get manual guidance; linked-worktree or duplicate registrations are reported as conflicts rather than replaced. Existing installations without that file stay silent and are never backfilled. Inside Pi's TUI, `/onboarding [status|doctor|models|delegation|integrations|preferences]` opens the guided dashboard or targeted setup prompts; see [`docs/harness/onboarding.md`](docs/harness/onboarding.md) for scope/override rules, backups, integration consent, and startup behavior.

```bash
bash scripts/bootstrap.sh --check
bash scripts/bootstrap.sh
```

- [`package.json`](package.json) declares all 11 entry points in `.pi/extensions/` and all 31 skills in `skills/`.
- Use `--instructions-only` (rather than `--instructions`) so `scripts/install.sh` does not also link skills into `~/.agents/skills/`, which would collide with `pi install`.
- **Isolated checkouts and linked worktrees:** Never combine a `git:` install with a working checkout of this repo—`pi` treats duplicate tool registration as a hard load error. See [One copy of the extensions, never two](#one-copy-of-the-extensions-never-two) below.

### One copy of the extensions, never two

`pi` discovers extensions from a trusted project's `.pi/extensions/` and from installed packages. Loading this repository both ways can register the same tools twice and prevent startup.

- **Single checkout:** use the local-path install above, never a `git:` package alongside project discovery. Pi deduplicates the same local files, while a separate git clone can register duplicate tools.
- **Linked worktrees (`.worktrees/<slug>`):** a worktree and a package pointing at the main checkout resolve to different files. [`bin/pi-agent-dir`](bin/pi-agent-dir) creates a dedicated package-free `PI_CODING_AGENT_DIR`, seeded from base settings without `.packages` and trusting the main checkout. Use `bin/pi-agent-dir --shell` for interactive shells and [`bin/pi-wrapped`](bin/pi-wrapped) for non-login launchers.
- **This repository's devcontainer:** [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) sets a dedicated `PI_CODING_AGENT_DIR` on a private volume, and [`.devcontainer/postCreate.sh`](.devcontainer/postCreate.sh) initializes it from [`.devcontainer/pi/settings.json`](.devcontainer/pi/settings.json) with no `.packages` and adds `/workspace` to `trust.json`.

---

## Engineering Workflow

The skill stack organizes a small, composable lifecycle from intent to verified change:

```text
in-your-own-words ──► grilling (if coupled decisions remain)
        │
        ▼
    /to-spec ──► /to-tickets
                      │
                      ▼
       /implement  │  /implement-spec
                      │
                      ▼
        review-change / interrogate (when requested or gated)
                      │
                      ▼
               prove-it-works
```

1. **Frame & design:** `in-your-own-words` plays back goal, scope, and assumptions; `grilling` interviews through coupled design trees; `architect`, `blast-radius`, and `idempotent-operations` check boundaries and convergence.
2. **Spec & ticketize:** `/to-spec` captures test seams and acceptance criteria; `/to-tickets` breaks work into vertical-slice tickets with `blocked-by` YAML frontmatter shared by `/implement` and `/implement-spec`.
3. **Execute:** `/implement` (single ticket or bounded task), `/implement-spec` (parallel worktree DAG runner), and `/arena` (competing parallel implementations in isolated worktrees) build one verified vertical slice at a time with `tdd` or `diagnosing-bugs` (with Pragmatic Orchestrator delegation routing edits/tests to `coder` subagents when in `enforce` mode).
4. **Review & prove:** `review-change` and `interrogate` provide adversarial/spec review; `prove-it-works` exercises the real artifact, runs the quality gate, and verifies a revert turns the covering test red.
5. **Maintain & continue:** `prevent-recurrence` turns repeated mistakes into enforced checks (`AGENTS.md` rule table); `retro` improves harness layers; `/handoff` and `/recall` bridge sessions; `/verify-app` maintains E2E app verification skills.

> **User-invoked vs. model-invoked:** Only you start the 15 user-invoked skills (such as `/skill:arena`, `/skill:handoff`, `/skill:implement`, `/skill:implement-spec`, `/skill:recall`, `/skill:to-spec`, `/skill:to-tickets`, `/skill:verify-app` — see the full list below). The other 16 model-invoked skills are available for the agent to load when their descriptions match (and can also be invoked manually).

---

## Architecture & Contents

| Path | What it is |
|---|---|
| `docs/harness/` | `pi` deep dives: [`branches.md`](docs/harness/branches.md), [`extensions.md`](docs/harness/extensions.md), [`github-auth.md`](docs/harness/github-auth.md), [`onboarding.md`](docs/harness/onboarding.md), [`pi-local-setup.md`](docs/harness/pi-local-setup.md), [`reviews.md`](docs/harness/reviews.md), [`skills.md`](docs/harness/skills.md), [`subagents.md`](docs/harness/subagents.md), [`testing.md`](docs/harness/testing.md), [`workflow-schema.md`](docs/harness/workflow-schema.md) |
| [`skills/`](skills/) | 31 canonical Agent Skills (15 user-invoked, 16 model-invoked) |
| `.pi/extensions/` | 11 `pi` extensions: `web-search`, `subagent`, `orchestrator`, `onboarding` (`/onboarding` guided setup), `rtk`, `review`, `todos`, `jira`, `session-cost`, `mcp-servers`, `git-checkpoint` (file-level `/checkpoint`, `/undo`, and `/fork` restore) |
| [`.pi/settings.json`](.pi/settings.json) | Default `pi` tool config (`+codemode`, `codemode.mode: "on"`) |
| [`instructions/AGENTS.md`](instructions/AGENTS.md) | Shared global instruction snippet injected by `scripts/install.sh --instructions-only` |
| `bin/` | Host & container wrappers: [`devc`](bin/devc), [`pi-agent-dir`](bin/pi-agent-dir), [`pi-wrapped`](bin/pi-wrapped) |
| [`scripts/`](scripts/install.sh) | [`install.sh`](scripts/install.sh), skill/manifest [`validate.py`](scripts/validate.py), and [`test.sh`](scripts/test.sh) |
| `tools/` | Node stdlib repo checkers and tooling (`skills-index.mjs`, `branch-base.mjs`, `quality-gate.mjs`, `bench/`) |
| [`AGENTS.md`](AGENTS.md) & [`REVIEW_GUIDELINES.md`](REVIEW_GUIDELINES.md) | Repository workflow invariants, rule-enforcement table, and review rubric |
| [`NOTICE.md`](NOTICE.md) & [`licenses/`](licenses/NOTICE.md) | Upstream attributions and license texts |

### RTK command rewriting

[`.pi/extensions/rtk.ts`](.pi/extensions/rtk.ts) rewrites bash commands to use `rtk` for token savings when `rtk >= 0.25.0` is in `PATH`. It only sends an exact literal allowlist of read-only commands (`git status`, `git status -sb`, `git status --short`, `git diff`, `git diff --stat`, `git diff --cached`, `git log`, `git log --oneline`, `ls`, `ls -la` — no arbitrary arguments or variants) to `rtk rewrite`, accepts exit codes `0` and `3` only for the exact wrapper `rtk <original>` (never arbitrary stdout), and skips commands already starting with `rtk `, frozen bash inputs, and commands outside the allowlist. It passes commands through unchanged when `rtk` is missing, too old, or fails. In the `pi.extensions` manifest it loads before `orchestrator` so read-only commands can be rewritten before the orchestrator freezes bash input; the orchestrator still authorizes the final `rtk ...` command, and restricted commands are never sent to `rtk`. Set `RTK_DISABLED=1` in the environment that launches Pi to disable rewriting; unavailable status is reported via the `rtk` footer status rather than blocking execution. Warnings contain no command contents or subprocess diagnostics.

**Migrating from a standalone RTK extension?** Remove the duplicate standalone file (for example `~/.pi/agent/extensions/rtk.ts`, or the file path configured in that profile) and delete its entry from the `extensions` array in your agent `settings.json` (for example `~/.pi/agent/settings.json` or `$PI_CODING_AGENT_DIR/settings.json`), then reload Pi. Loading both copies applies the rewrite hook twice.

### Brave web search and page fetch

[Web search](.pi/extensions/web-search.ts) is bundled. Set `BRAVE_API_KEY` in the environment that launches Pi, then restart Pi. Don't put the key in repository settings.

- `web_search({ query, max? })` sends the query only to Brave Search. It returns up to 5 results by default (1–20). Missing credentials and Brave errors don't trigger a search with another provider.
- `web_fetch({ url, provider? })` works without a key. Set `FETCH_PROVIDER=direct` to always skip Jina Reader, even when the caller requests `provider: "jina"`. Otherwise, an explicit `provider` (`"direct"` or `"jina"`) selects only that provider.

Without a `provider` argument, `FETCH_PROVIDER=jina` uses Jina only. `FETCH_PROVIDER=auto` (also unset or blank) sends the URL to Jina first, then tries the original URL directly once on failure, never after cancellation. The setting ignores case and surrounding whitespace. Invalid settings fail before any request, even with an explicit `provider`.

`WEB_FETCH_TIMEOUT_MS` (or `FETCH_TIMEOUT_MS`; positive integer, default 30,000 ms) is one shared budget for the whole `web_fetch` call: destination DNS lookups, redirects, connection, headers, body reads and any automatic fallback all draw from it. Expiry stops waiting and surfaces a timeout rather than a provider error; a stalled first attempt consumes the remaining budget and does not retry. Caller cancellation stops lookups, transport and body reads once and prevents further attempts.

Each fetched response previews the first 256 KiB after decompression. Previews are limited to 12,000 body characters (set `WEB_FETCH_MAX_CHARS` to lower this), 256 title characters and 20 links. Resolved URLs longer than 2,048 characters are omitted. `…[truncated]` marks a cut preview, not a failed request.

**Migrating from `@nbafrank/pi-webfetch`?** Existing tools take precedence. To use the bundled version, disable the standalone extension in `pi config` or run `pi remove npm:@nbafrank/pi-webfetch` in that profile, then reload Pi.

### Bundled MCP Servers (`mcp-servers.ts`)

`.pi/extensions/mcp-servers.ts` registers 4 MCP servers with `exposure: "codemode"` via `pi.registerMcpServer`:

- `playwright` (`@playwright/mcp@0.0.86 --headless --browser chromium`) — disabled by default (`enabled: false`; toggle with `/mcp` or override in `mcp.json`)
- `chrome-devtools` (`chrome-devtools-mcp@1.15.0 --headless`) — disabled by default (`enabled: false`; toggle with `/mcp` or override in `mcp.json`)
- `openapi` (`swagger-mcp@2.0.0`) — disabled by default (`enabled: false`; toggle with `/mcp` or override in `mcp.json`)
- `docker` (`@hypnosis/docker-mcp-server@2.0.1`) — disabled by default (`enabled: false`; toggle with `/mcp` or override in `mcp.json`)

Use `/mcp` inside a session for quick per-session enable/disable toggling. For persistent overrides in `~/.pi/agent/mcp.json` (user-level) or `.pi/mcp.json` (trusted project), define a **full server entry** (including `command` or `url`) with the same server name.

---

## Jira setup

The Jira extension loads without configuration, but its tools require an explicit Jira base URL and a Personal Access Token (PAT). Set both in the environment that launches `pi`, then restart it:

```bash
export JIRA_BASE_URL="https://jira.example.com"
export JIRA_TOKEN_FILE="$HOME/.config/jira/token"
chmod 600 "$JIRA_TOKEN_FILE" # after saving the single-line PAT in that file
```

`JIRA_TOKEN_FILE` defaults to `/run/secrets/jira_token` when unset. There is no default Jira host: if `JIRA_BASE_URL` is absent or blank, a tool returns a configuration error before reading the token or making a request. Other extensions continue to load normally.

`/onboarding integrations` requires an `https://` `JIRA_BASE_URL` (plaintext `http://` is refused without reading the token or making a request) and shows the sanitized destination origin before its consent-gated authenticated GET to `rest/api/3/myself`. Only the HTTP status is reported; the token is never printed or stored. The check is optional and never runs automatically.

## Verification & Tests

Link the locally installed `pi` packages once, then run the repository's complete local quality gate and, when `origin/dev` is available, the branch-base check:

```bash
bash .pi/extensions/subagent/test/setup-deps.sh
node tools/quality-gate.mjs --stage final_gate --no-cache
node tools/branch-base.mjs
```

The `final_gate` stage runs the syntax, skill/manifest, installer, extension, rule-table, benchmark, and tool checks declared in [`.agent/quality.yaml`](.agent/quality.yaml). See [`docs/harness/testing.md`](docs/harness/testing.md) for the individual commands and host-load guidance.

GitHub Actions uses Node 24, installs `pi`, and runs the same working-tree gates. On pull requests and pushes involving `dev`, it also fetches `origin/dev` and runs `node tools/branch-base.mjs`; that ancestry check is intentionally outside the working-tree quality-gate stage. CI does not exercise live Jira, MCP, or other external services.

---

## Skills and how they are invoked

<!-- skills-index:begin — generated by tools/skills-index.mjs --write; do not edit by hand -->

### User-invoked — 15: only you can start these, by typing `/skill:<name>`

| Skill | What it does, and when to reach for it |
|---|---|
| [`/arena`](skills/arena/SKILL.md) | User-invoked /arena (pi: /skill:arena): run competing parallel implementations in isolated worktrees and synthesize or race to a verified winner. |
| [`/benchmark-checklist`](skills/benchmark-checklist/SKILL.md) | Vet performance numbers for limiters, repeatability, and real work. |
| [`/devcontainer`](skills/devcontainer/SKILL.md) | Build, run, and debug devcontainers. |
| [`/handoff`](skills/handoff/SKILL.md) | User-invoked /handoff (pi: /skill:handoff): compact the session into a handoff document for a fresh agent. |
| [`/implement`](skills/implement/SKILL.md) | User-invoked /implement (pi: /skill:implement): build a spec, ticket, ticket set, or plan end to end in small verified units. |
| [`/implement-spec`](skills/implement-spec/SKILL.md) | User-invoked /implement-spec (pi: /skill:implement-spec): execute a multi-ticket spec in parallel worktrees by ready frontier. |
| [`/prevent-recurrence`](skills/prevent-recurrence/SKILL.md) | Turn a repeated mistake into an enforced check. |
| [`/recall`](skills/recall/SKILL.md) | User-invoked /recall (pi: /skill:recall): rebuild working context from recent sessions, git, and PRs into a brief. |
| [`/retro`](skills/retro/SKILL.md) | Improve harness checks and agent docs after repeated friction. |
| [`/show-me-your-work`](skills/show-me-your-work/SKILL.md) | Keep an append-only TSV decision trail, audit it, surface flags. |
| [`/to-spec`](skills/to-spec/SKILL.md) | User-invoked /to-spec (pi: /skill:to-spec): turn the conversation into a written spec with test seams and acceptance criteria. |
| [`/to-tickets`](skills/to-tickets/SKILL.md) | User-invoked /to-tickets (pi: /skill:to-tickets): break a spec or plan into vertical-slice tickets with blocked-by edges. |
| [`/update-changelog`](skills/update-changelog/SKILL.md) | Update CHANGELOG.md or CHANGELOG to match repo conventions. |
| [`/verify-app`](skills/verify-app/SKILL.md) | User-invoked /verify-app (pi: /skill:verify-app): create or audit a project-local E2E verification skill that drives the real app. |
| [`/writing-for-agents`](skills/writing-for-agents/SKILL.md) | Author agent-consumed docs: skills, AGENTS.md, and pointer docs. |

### Model-invoked — 16: you can type `/skill:<name>`, and the agent loads one itself when its description matches

| Skill | What it does, and when to reach for it |
|---|---|
| [`architect`](skills/architect/SKILL.md) | Sketch interfaces, cut pass-throughs, keep one state owner. Use when: designing a module, reshaping boundaries, or picking abstractions. |
| [`blast-radius`](skills/blast-radius/SKILL.md) | Prove what breaks beyond a diff. Use when: touching public APIs, schemas, wire formats, persistence, config, concurrency, or many files. |
| [`commit`](skills/commit/SKILL.md) | Make a git commit following Conventional Commits format. Use when: committing current changes. |
| [`delegation-playbook`](skills/delegation-playbook/SKILL.md) | Wave, review-brief, worker-tuning, and codemode/git-lock guidance. Use when: running multi-ticket waves, parallel workers, or review briefs. |
| [`diagnosing-bugs`](skills/diagnosing-bugs/SKILL.md) | Find root cause of failures, flakes, or slowness. Use when: debugging, or something fails, flakes, is slow, or regresses. |
| [`github`](skills/github/SKILL.md) | Work with GitHub via gh CLI. Use when: handling issues, pull requests, CI runs, releases, or any gh command in this repo. |
| [`grilling`](skills/grilling/SKILL.md) | Stress-test a plan with numbered questions and recommended answers. Use when: asked to grill a plan or decisions interlock. |
| [`idempotent-operations`](skills/idempotent-operations/SKILL.md) | Converge state across retries/crashes. Use when: retries, queues, webhooks, jobs, cron, backfills, migrations, setup scripts, or CLI commands. |
| [`in-your-own-words`](skills/in-your-own-words/SKILL.md) | Play back goal, scope, and assumptions. Use when: a request is ambiguous, spans files, or touches state transitions, retries, migrations. |
| [`interrogate`](skills/interrogate/SKILL.md) | Adversarial audit proving failures with code. Use when: stress-testing or before merging high-risk auth, security, concurrency, or migrations. |
| [`librarian`](skills/librarian/SKILL.md) | Cache and refresh remote git repos under the pi agent dir. Use when: pointed to or encountering a remote git repo as reference. |
| [`prove-it-works`](skills/prove-it-works/SKILL.md) | Verify the real artifact, run the quality gate, inspect the diff. Use when: finishing coding work, before committing/PR, or asked to verify. |
| [`review-change`](skills/review-change/SKILL.md) | Review a diff on Spec, Correctness, and Standards with proof. Use when: reviewing a branch, PR, diff, or after a non-trivial change. |
| [`tdd`](skills/tdd/SKILL.md) | Test-first: failing test at a public seam, then minimal code. Use when: changing behavior, adding a public API, writing a regression test, or TDD. |
| [`tmux`](skills/tmux/SKILL.md) | Drive interactive CLIs over a private tmux socket. Use when: a persistent TTY is needed for interactive tools (python, gdb, psql). |
| [`worktree`](skills/worktree/SKILL.md) | Create, list, review, and remove git worktrees. Use when: a task needs an isolated branch/checkout or parallel trees. |

<!-- skills-index:end -->
