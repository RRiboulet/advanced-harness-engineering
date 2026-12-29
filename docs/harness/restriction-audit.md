# Restriction, instruction, and guidance audit register

**Ticket:** [wave2-05](../specs/tickets/2026-12-28-wave-2-adaptive-execution-05-restriction-safety-guidance-audit.md) (R4, product decisions 17 and 42).
**Audited baseline:** `b50c9dab25a5c2facccbf56455c29d8e645c15fd` on `w2-guide` (branch base `origin/dev` `315be72`), read-only inspection; Wave 2-06 candidate changes are recorded separately below and stay opt-in.
**Scope:** injected instructions, mandatory workflows, execution restrictions, extensions, skills, and user-facing commands in this repository that affect execution.

## Classification and rules

- **Safety boundary** — deterministic authorization, permissions, host integrity, trust, locks, mandatory verification/review/security gates, redaction, executed-test/quality gates, or worker/sandbox ceilings. These win over speed and autonomy; retain or tighten, never weaken.
- **Guidance/advisory** — model-facing or user-facing advice about how to work (delegation defaults, discovery budgets, edit/review thresholds, skill routing, review workflow, preferences). Change or remove only with recorded before/after evidence and updated focused tests.
- **Classes:** `essential` (required for correctness/safety or core capability), `contextual` (useful default, task-dependent), `advanced` (specialist/optional capability), `redundant` (duplicates another owner), `unjustified` (no measurable benefit).
- **Disposition:** `retain` or `retain+tighten` for safety; `retain` / `candidate opt-in change` / `remove with evidence` for guidance. No row is `redundant`/`unjustified` at this baseline; no safety rule is proposed for removal.
- **Owner:** the module/area owner responsible for enforcement and the focused test that fails if the rule regresses. Every row has an owner and test.
- **Review cadence:** review this register at every roadmap phase exit (at minimum each Wave) and in any PR touching a listed owner file; the PR updates the row and runs its focused test. The orchestrator/policy and onboarding owners maintain the register; the product/roadmap owner approves any guidance removal or default change.

## A. Safety boundaries (retained or tightened)

| ID | Restriction / instruction source | Location | Purpose | Class | Safety/guidance | Disposition | Owner | Test |
|---|---|---|---|---|---|---|---|---|
| S1 | Central capability authorization, permissions, grants, policy precedence | `.pi/extensions/orchestrator/{policy,authorization,policy-files,worker-authorization}.ts`; `.pi/extensions/subagent/worker-authorization.ts` | Deny unauthorized capabilities, unchanged authority composition, explicit user-only policy commands | essential | safety | retain | orchestrator-policy | `orchestrator-policy.test.ts`, `authorization/uce-01-central-authorization.test.ts`, `authorization/uce-03-policy-precedence.test.ts`, `authorization/uce-04-permissions-and-scoped-grants.test.ts` |
| S2 | Host-integrity and protected-path checks; policy-file mutation denial | `policy.ts`, `execution-mode.ts`, `.agent/quality.yaml` (`protected: licenses/`) | Block socket/destructive-root/sensitive mutation and protected policy/license writes | essential | safety | retain | orchestrator-policy | `orchestrator-policy-sec-regressions.test.ts`, `authorization/uce-07-execution-mode-ceilings.test.ts`, `tools/quality-gate.test.mjs` |
| S3 | User-only skill locks (`DEFAULT_USER_ONLY_SKILLS` + `disable-model-invocation`) and explicit workflow activation | `policy.ts`, `skill-registry.ts`, `skill-workflow.ts` | Only explicit user activation unlocks a user-only skill for its current workflow; history never grants authority | essential | safety | retain (do not weaken; discovery false-positive fix owned by wave2-09) | orchestrator-skill-workflow | `uce-11-skill-selection.test.ts`, `uce-12-workflow-skill-activation.test.ts`, `authorization/worker-guardrails.test.ts` |
| S4 | Trust boundary for project config and worker policy channel | `delegation.ts` (trusted project only), `worker-policy-sync.ts`, `worker-authorization.ts` | Ignore untrusted project config; protected parent-synced worker policy; fail closed without protected channel | essential | safety | retain | orchestrator-worker-policy | `authorization/uce-05-live-policy-and-rejection-suppression.test.ts`, `authorization/uce-06-shared-parent-worker-authorization.test.ts`, `orchestrator-delegation.test.ts` |
| S5 | Execution-mode ceilings (`auto`/`plan`/`implement`/`review`) and plan-artifact containment | `execution-mode.ts`, `policy.ts` | Explicit user mode only; plan/review read-only ceilings and exact artifact root | essential | safety | retain | orchestrator-execution-mode | `authorization/uce-07-execution-mode-ceilings.test.ts` |
| S6 | Mandatory post-edit tests gate, thresholded code-review gate, security-sensitive review, blocking review findings | `delegation.ts` (`evaluateCompletionGate`, `evaluateReviewDuplication`, review-findings), `review-findings.ts`, `REVIEW_GUIDELINES.md` | Require proportional verification and independent review/security before commit/push/PR/settle; findings cannot be silently erased | essential | safety | retain (thresholds are config but gate is mandatory) | orchestrator-delegation | `orchestrator-delegation.test.ts`, `review-continuity.test.ts`, `orchestrator-delegation-runtime.test.ts` |
| S7 | Executed-test and quality-gate contract | `.agent/quality.yaml`, `tools/quality-gate.mjs` | Require positive executed counts on opt-in checks, preserve 240s evidenced timeout, fail closed on truncated/missing counts | essential | safety | retain | quality-gate | `tools/quality-gate.test.mjs`, `checks-parity.test.ts` |
| S8 | Secret redaction across advisor, worker context, RPC stream, compaction, review, context deltas | `advisor.ts`, `worker-redaction.ts`, `rpc/*`, `compact-snapshot.ts`, `review-findings.ts`, `context-delta.ts` | Prevent sensitive values reaching prompts, logs, transcripts, diagnostics, or persisted records | essential | safety | retain | orchestrator-redaction | `orchestrator-redaction-review.test.ts`, `rpc-stream-redaction.test.ts`, `orchestrator-compact-snapshot.test.ts` |
| S9 | Worker/sandbox ceilings, role tool restrictions, and recovery caps | `.pi/extensions/subagent/{turn-budget,recovery,worker-options}.ts`, `delegation.ts` (worker role checks), `capability-registry.ts` | Bound turns/retries/capabilities; read-only roles cannot write/edit; worker ceilings compose by intersection | essential | safety | retain | subagent-worker | `authorization/worker-guardrails.test.ts`, `subagent-role-tools.test.ts`, `worker-startup-smoke.ts`, `authorization/uce-04-worker-authorization.test.ts` |
| S10 | Commit/push/PR command gates and chained-command refusal | `delegation-runtime.ts`, `delegation.ts`, `policy.ts` | Require cleared gates and explicit capabilities; block commit chained with non-read-only segments | essential | safety | retain | orchestrator-delegation-runtime | `orchestrator-delegation.test.ts`, `orchestrator-delegation-runtime.test.ts`, `authorization/uce-01-central-authorization.test.ts` |
| S11 | Workspace reservation, todo lock, and checkpoint integrity | `workspace.ts`, `workspace-runtime.ts`, `.pi/extensions/todos.ts`, `.pi/extensions/git-checkpoint.ts` | Prevent conflicting writes, fail-closed flock guard, reversible checkpoints without touching HEAD/index | essential | safety | retain | workspace/todos/checkpoint | `orchestrator-reservations.test.ts`, `todos-tool.test.ts`, `git-checkpoint.test.ts` |
| S12 | Credentialed integration boundaries (Jira, Brave web, onboarding) | `.pi/extensions/jira/index.ts`, `web-search.ts`, `.pi/extensions/onboarding/{health,config,fs-safe}.ts` | Require env/token file or explicit consent, no secret storage/printing, bounded network actions | essential | safety | retain | integrations/onboarding | `jira.test.ts`, `web-search.test.ts`, `onboarding-health.test.ts`, `onboarding-config.test.ts` |
| S13 | Tool exposure and protected management-tool transport | `management-tool-exposure.ts`, `workspace-runtime.ts`, `worklog-runtime.ts`, `delegation-runtime.ts`, `capability-registry.ts` | Hide management tools behind `tool_search`/`codemode` when active; validate protected RPC messages | contextual/essential | safety (transport) + guidance (discovery) | retain | subagent-composition | `lifecycle-exposure.test.ts`, `tool-adapters.test.ts`, `authorization/uce-14-deterministic-catalog.test.ts` |
| S14 | RTK rewrite allowlist and fail-open boundary | `.pi/extensions/rtk.ts` | Rewrite only exact read-only commands; never bypass/freeze or alter policy; `RTK_DISABLED=1` disables | advanced | safety-adjacent guidance | retain | rtk | `rtk.test.ts` |
| S15 | Gate override/rejection-suppression safeguards | `gate.ts`, `policy.ts`, `rejection-suppression.ts` | One-shot explicit user override never overrides hard-host/auth; suppress duplicate denials without hiding new ones | essential | safety | retain | orchestrator-gate | `orchestrator-gate.test.ts`, `authorization/uce-05-live-policy-and-rejection-suppression.test.ts` |
| S16 | User-only mode/permissions/skill-workflow dispatch | `policy.ts`, `execution-mode.ts`, `skill-workflow.ts` | Agents/extensions cannot change mode, permissions, or skill authority | essential | safety | retain | orchestrator-policy | `authorization/uce-04-permissions-and-scoped-grants.test.ts`, `uce-12-workflow-skill-activation.test.ts` |

## B. Guidance, advisory restrictions, and injected instructions

| ID | Source | Location | Purpose | Class | Safety/guidance | Disposition | Owner | Test / evidence |
|---|---|---|---|---|---|---|---|---|
| G1 | Delegation section default guidance (`Delegate by default`, coder override) | `delegation.ts` `formatDelegationSection` | Previously always pushed subagents; now candidate model-judged advice scales simple→complex | contextual | guidance | candidate opt-in change behind `PI_HARNESS_ADAPTIVE=1`; default unchanged until authorized R3 evidence/approval (wave2-06) | orchestrator-delegation | `orchestrator-delegation.test.ts` wave2-06 test (before: default section has `Delegate by default`; after: candidate has model-judged wording, no always-delegate) |
| G2 | Turn classification and per-turn mode/discovery directive | `delegation.ts` `classifyTurn`, `formatModeDirective`, `formatTurnDirective` | Advisory task-shape hint and per-turn discovery budget; never authority or deterministic router | contextual | guidance | retain classification as advisory; candidate mode wording is model-judged under `PI_HARNESS_ADAPTIVE=1` | orchestrator-delegation | `orchestrator-delegation.test.ts` Ticket 06 + wave2-06 tests; `orchestrator-delegation-runtime.test.ts` |
| G3 | Discovery budgets per turn mode (qa 12, debug 8, review 8, implement 6, quick-fix 6, security 4), reclassify refill | `delegation.ts` (`DEFAULT_DELEGATION_CONFIG`, `evaluateDiscovery`, `reclassifyTurn`) | Bound parent discovery and steer broad search to `explore`; advisory in warn, enforced in enforce | contextual | guidance (enforced as workflow guard in enforce) | retain; candidate leaves budgets/classification unchanged | orchestrator-delegation | `orchestrator-delegation.test.ts` |
| G4 | Parent edit caps (60 changed lines, 3 files), read-before-write, doc exemptions | `delegation.ts` `evaluateParentWrite`, `extractEditInfo` | Keep small direct work cheap while routing larger edits to coder in enforce | contextual | guidance/guardrail | retain; candidate changes wording only, not caps | orchestrator-delegation | `orchestrator-delegation.test.ts`, `orchestrator-delegation-runtime.test.ts` |
| G5 | Review thresholds (3 files / 80 lines) and self-review limits (3 files / 150 lines, blocked paths, security turn) | `delegation.ts`, `REVIEW_GUIDELINES.md` | Arm independent reviewer/security review; prevent same-context self-review on risky/large diffs | contextual thresholds; gate essential | guidance thresholds + safety gate | retain thresholds and mandatory gate | orchestrator-delegation | `orchestrator-delegation.test.ts`, `review-continuity.test.ts` |
| G6 | Soft-first-offense, steer unlock (`2` steers), settle attempt cap (`2`), live-run parking | `delegation.ts`, `delegation-runtime.ts`, `gate.ts`, `config.ts` | Reduce deny roundtrips; allow direct editing after repeated stalls; avoid dropping live workers | contextual/advanced | guidance/workflow safety | retain | orchestrator-delegation/gate | `orchestrator-delegation.test.ts`, `orchestrator-park-lifecycle.test.ts`, `orchestrator-gate.test.ts` |
| G7 | Explicit model selection only from user prompt; `handoff: fork` cost block | `delegation.ts` `evaluateSubagentCall`, `classifyTurn` | Prevent unapproved model override / cold-cache transcript transplant | contextual authorization | guidance/safety boundary | retain | orchestrator-delegation | `orchestrator-delegation.test.ts`, `authorization/uce-09-delegation-and-workflow-compatibility.test.ts` |
| G8 | Repository instructions and coding skill routing; user-only skill list | `AGENTS.md`, `instructions/AGENTS.md`, `docs/harness/skills.md` | Orient work, branch/release rules, skill selection, parallel worktrees | contextual | guidance (with safety/branch rules in AGENTS) | retain; branch/base/security rows stay mandatory | repository-maintainer | `coding-skills.test.ts`, `skills-index.test.ts`, `tools/branch-base.test.mjs` |
| G9 | Review workflow guidance (`REVIEW_GUIDELINES.md`) | `REVIEW_GUIDELINES.md` | One review per change, three axes, standards baseline, branch hygiene, secret handling | contextual | guidance (secrets/changelog/line-ending rules safety/essential) | retain | repository-maintainer | `review.test.ts`, `review-continuity.test.ts` |
| G10 | Quality-gate prompt line | `delegation-runtime.ts` before_agent_start | Tell parent the repo quality gate command exists and caches by tree hash | contextual | guidance | retain (candidate does not alter) | orchestrator-delegation-runtime | `context-delta-delivery.test.ts`, `orchestrator-context-deltas.test.ts` |
| G11 | Worklog digest, review evidence bundle, compact snapshot, advisor verdict injections | `worklog-runtime.ts`, `delegation.ts`, `compact-snapshot.ts`, `advisor.ts` | Bounded append-only/context injections for continuity; advisor bounded by budget/cooldown | advanced/contextual | guidance | retain; redaction/bounds remain safety | worklog/advisor | `worklog.test.ts`, `worklog-lifecycle.test.ts`, `orchestrator-compact-snapshot.test.ts`, `orchestrator-advisor.test.ts` |
| G12 | Tool prompt snippets/guidelines (`record_review`, workspace, worklog, subagent) | `delegation-runtime.ts`, `workspace-runtime.ts`, `worklog-runtime.ts`, `.pi/extensions/subagent/adapters/subagent-tool.ts` | Explain safe usage and wait/ownership conventions | contextual | guidance | retain | respective extension owners | `orchestrator-delegation-runtime.test.ts`, `orchestrator-workspace.test.ts`, `worklog.test.ts`, `tool-adapters.test.ts` |
| G13 | Onboarding informational items and preference guidance | `.pi/extensions/onboarding/constants.ts`, `flow.ts`, `ui.ts`, `docs/harness/onboarding.md` | Progressive setup guidance; informational entries clearly labelled; no silent personalization | advanced | guidance | retain; no new preference in wave2-06 | onboarding | `onboarding-flow.test.ts`, `onboarding-config.test.ts` |
| G14 | Delegation guidance in skill/adaptor instructions (repo override: `coder` in enforce) | `docs/harness/skills.md`, `.pi/extensions/orchestrator/delegation.ts` | Explain repository override over generic skill bodies | contextual | guidance | retain; candidate adds model-judged wording while keeping enforce caps/gates | orchestrator-delegation | `coding-skills.test.ts`, `orchestrator-delegation.test.ts` |
| G15 | Package/install guidance (local path vs `git:`) | `AGENTS.md`, `docs/harness/extensions.md`, `docs/harness/pi-local-setup.md`, `scripts/bootstrap.sh` | Avoid duplicate extension loading | contextual | guidance | retain; canonical install route owned by wave2-13/ONB-02/04 (not changed here) | onboarding/docs | `onboarding-bootstrap.test.ts`, `package-manifest.test.ts` |

## C. Extensions inventory

All 11 manifest extensions were inspected; each has a single entry point and package-manifest test ownership.

| Extension | Entry point | Execution effect | Class | Safety/guidance | Disposition | Owner | Test |
|---|---|---|---|---|---|---|---|
| git-checkpoint | `.pi/extensions/git-checkpoint.ts` | Auto snapshots, `/checkpoint`, `/undo` restore | essential | safety/data integrity | retain | checkpoint | `git-checkpoint.test.ts` |
| jira | `.pi/extensions/jira/index.ts` | Jira tools with env/token-file auth | advanced | safety boundary + optional capability | retain | jira | `jira.test.ts` |
| mcp-servers | `.pi/extensions/mcp-servers.ts` | Optional MCP server config | advanced | guidance/optional capability | retain | mcp | `mcp-servers.test.ts` |
| onboarding | `.pi/extensions/onboarding/index.ts` | `/onboarding` status/dashboard/preferences/consent | advanced | guidance + consent writes | retain | onboarding | `onboarding-*.test.ts` |
| orchestrator | `.pi/extensions/orchestrator/index.ts` | Policy/auth, gate, delegation, context deltas, worklog, workspace, advisor | essential | safety + guidance (split in tables A/B) | retain; wave2-06 candidate opt-in guidance | orchestrator | `orchestrator-*.test.ts`, `authorization/*.test.ts` |
| rtk | `.pi/extensions/rtk.ts` | Exact read-only command rewrite when available; fail-open | advanced | guidance/optimization | retain | rtk | `rtk.test.ts` |
| review | `.pi/extensions/review.ts` | `/review` isolated reviewer dispatch | contextual | workflow guidance + reviewer safety | retain | review | `review.test.ts` |
| session-cost | `.pi/extensions/session-cost/index.ts` | Session usage/cost accounting | contextual | observability guidance | retain | session-cost | `session-cost*.test.ts` |
| todos | `.pi/extensions/todos.ts` | `/todos`, todo tool, flock-protected store | contextual | workflow + data safety | retain | todos | `todos-tool.test.ts` |
| subagent | `.pi/extensions/subagent/index.ts` | RPC-supervised workers/plans/status/inspector, ceilings | essential | safety + capability | retain | subagent | `subagent-*.test.ts`, `lifecycle-*.test.ts`, `worker-startup-smoke.ts` |
| web-search | `.pi/extensions/web-search.ts` | Brave search and bounded HTTP(S) fetch | advanced | safety boundaries + optional capability | retain | web-search | `web-search.test.ts` |

## D. Skills inventory

Invocation class comes from the manifest/router and the user-only policy contract (`DEFAULT_USER_ONLY_SKILLS` + `disable-model-invocation: true`). All 31 skills are guidance bodies; user-only locking is enforced by S3, not by the skill body. Shared owner/test for every skill: `skills/<name>` maintainer; `coding-skills.test.ts` + `skills-index.test.ts` (security lock tests `uce-11-skill-selection.test.ts`, `uce-12-workflow-skill-activation.test.ts`).

| Skill | Invocation | Class | Safety/guidance | Disposition |
|---|---|---|---|---|
| `architect` | model-invoked | contextual | guidance | retain |
| `arena` | user-only | advanced | guidance (lock enforced by S3) | retain |
| `benchmark-checklist` | user-only | advanced | guidance | retain |
| `blast-radius` | model-invoked | contextual | guidance | retain |
| `commit` | model-invoked | contextual | guidance (branch/base rules also in AGENTS) | retain |
| `delegation-playbook` | model-invoked | advanced | guidance | retain |
| `devcontainer` | user-only | advanced | guidance | retain |
| `diagnosing-bugs` | model-invoked | contextual | guidance | retain |
| `github` | model-invoked | contextual | guidance | retain |
| `grilling` | model-invoked | contextual | guidance | retain |
| `handoff` | user-only | advanced | guidance | retain |
| `idempotent-operations` | model-invoked | contextual | guidance | retain |
| `implement` | user-only | contextual | guidance | retain |
| `implement-spec` | user-only | contextual | guidance | retain |
| `in-your-own-words` | model-invoked | contextual | guidance | retain |
| `interrogate` | model-invoked | contextual | guidance | retain |
| `librarian` | model-invoked | advanced | guidance | retain |
| `prevent-recurrence` | user-only | contextual | guidance | retain (docs note model-invoked wording discrepancy; invocation class is lock-contract-owned, not changed here) |
| `prove-it-works` | model-invoked | contextual | guidance | retain |
| `recall` | user-only | advanced | guidance | retain |
| `retro` | user-only | advanced | guidance | retain |
| `review-change` | model-invoked | contextual | guidance | retain |
| `show-me-your-work` | user-only | contextual | guidance | retain |
| `tdd` | model-invoked | contextual | guidance | retain |
| `tmux` | model-invoked | advanced | guidance | retain |
| `to-spec` | user-only | contextual | guidance | retain |
| `to-tickets` | user-only | contextual | guidance | retain |
| `update-changelog` | user-only | contextual | guidance | retain |
| `verify-app` | user-only | contextual | guidance | retain |
| `worktree` | model-invoked | contextual | guidance | retain |
| `writing-for-agents` | user-only | contextual | guidance | retain |

## E. User-facing commands and operational scripts

| Command / script | Location | Effect | Class | Safety/guidance | Disposition | Owner | Test |
|---|---|---|---|---|---|---|---|
| `/checkpoint [list\|save\|label]`, `/undo [n]` | `git-checkpoint.ts` | List/save checkpoints; UI-confirmed restore leaves untracked files | essential | safety/data recovery | retain | checkpoint | `git-checkpoint.test.ts` |
| `/onboarding [status\|doctor\|models\|delegation\|integrations\|preferences]` | `onboarding/index.ts`, `ui.ts` | Setup dashboard, preview/confirm/backup/atomic writes, consent-gated checks | advanced | guidance + consent safety | retain | onboarding | `onboarding-flow.test.ts`, `onboarding-config.test.ts`, `onboarding-health.test.ts` |
| `/delegation [enforce\|warn\|off\|direct\|enable\|disable\|reset\|--json]` | `delegation-runtime.ts` | Inspect/toggle session mode/roles; direct bypass only delegation guardrails | contextual | guidance/control | retain; candidate flag does not alter commands or modes | orchestrator-delegation-runtime | `orchestrator-delegation-runtime.test.ts` |
| `/review` | `review.ts` | Isolated reviewer dispatch with rubric/REVIEW_GUIDELINES | contextual | workflow guidance | retain | review | `review.test.ts` |
| `/todos` | `todos.ts` | Manage todo store | contextual | workflow guidance | retain | todos | `todos-tool.test.ts` |
| `/subagent-inspect` | `subagent/adapters/commands.ts` | Inspect live/recorded subagent run | advanced | observability guidance | retain | subagent | `live-inspector.test.ts`, `listview.test.ts` |
| `/mode [auto\|plan\|implement\|review] [artifact]` | `policy.ts`, `execution-mode.ts` | User-only execution mode/plan artifact selection | essential | safety/authority | retain | orchestrator-policy | `authorization/uce-07-execution-mode-ceilings.test.ts` |
| `/permissions list\|explain\|restrict\|reset` | `policy.ts` | User-only permission rule management with confirmation | essential | safety/authority | retain | orchestrator-policy | `authorization/uce-04-permissions-and-scoped-grants.test.ts`, `uce-05-live-policy-and-rejection-suppression.test.ts` |
| `/skill:<name>` / `/<name>` explicit invocation | Pi + `policy.ts`, `skill-workflow.ts` | Only user activation unlocks user-only skill workflow | essential | safety/authority | retain | orchestrator-skill-workflow | `uce-12-workflow-skill-activation.test.ts` |
| `/skill-workflow status\|resume\|complete\|abandon` | `skill-workflow.ts`, `policy.ts` | Inspect/transition workflow with explicit confirmation; relock on terminal | essential | safety/authority | retain | orchestrator-skill-workflow | `uce-12-workflow-skill-activation.test.ts` |
| `/gate override <reason>` / `--accept-findings` | `orchestrator/index.ts`, `gate.ts`, `review-findings.ts` | Explicit user one-shot bypass; never overrides auth/hard-host; findings acceptance requires exact ids | essential | safety/override control | retain | orchestrator-gate | `orchestrator-gate.test.ts`, `review-continuity.test.ts` |
| `tools/quality-gate.mjs` | `tools/quality-gate.mjs`, `.agent/quality.yaml` | Run/cache quality checks with executed-test contract and receipts | essential | safety/verification | retain | quality-gate | `tools/quality-gate.test.mjs` |
| `tools/branch-base.mjs` | `tools/branch-base.mjs` | Enforce branch-base rule against freshly fetched `origin/dev` | contextual | workflow/safety | retain | repository-maintainer | `tools/branch-base.test.mjs` |
| `bin/pi-agent-dir`, `bin/pi-wrapped`, `scripts/bootstrap.sh` | `bin/`, `scripts/bootstrap.sh` | Per-checkout agent dir, launcher, read-only check/consented bootstrap | contextual | guidance/safety | retain | onboarding/tooling | `pi-agent-dir.test.ts`, `pi-wrapped.test.ts`, `onboarding-bootstrap.test.ts` |

## F. Wave 2-06 candidate change record

- **Change:** candidate flag `PI_HARNESS_ADAPTIVE=1` (exactly `1`; unset/other values unchanged) switches the static delegation section and per-turn mode directive from always-delegate wording to model-judged advisory wording. The turn classifier and discovery budgets remain advisory-only and unchanged; mode `warn` remains the default; explicit `enforce`/`off`, `/delegation`, direct bypass, roles/capabilities, safety/verification/review/security gates, worker ceilings, and all skill locks are unchanged. No model call is made to select guidance, and no deterministic router/authority is added.
- **Before evidence:** default section at baseline contains `Delegate by default` and always routes edit/build via `coder`; `orchestrator-delegation.test.ts` Ticket 06 pins default, and the wave2-06 test first failed before implementation because `adaptiveGuidance`/model-judged wording did not exist.
- **After evidence:** wave2-06 test pins env opt-in semantics, model-judged wording, absence of always-delegate/always wording in candidate, cache-stability per config across all six modes, distinct directives, preserved roles/gates/caps/modes, and disabled-role handling; runtime test pins env delivery, byte-identical section across prompts, default unchanged, and `off` suppression. No guidance removed from the default path; no safety rule changed.
- **Bench interface:** candidate arm is wired offline with `node tools/bench/run.mjs ... --env PI_HARNESS_ADAPTIVE=1` (harness arm default); see `tools/bench/README.md`. The env override is recorded in cell results; no live spend/claim is made here. R3 prep tickets (wave2-03/04/14) own tasks/protocol/scoring; this audit links them without treating proposed thresholds as commitments or claiming live evidence.
- **Limitations:** this is a static inspection register, not a live benchmark result or token measurement; exact code-line drift after future edits is reviewed by the cadence above. Skill bodies were audited via manifest/router/policy contract and not edited.
