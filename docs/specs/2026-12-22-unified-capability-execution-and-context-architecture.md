# Unified capability execution and context architecture

## 1. Objective

Provide one coherent contract for capability discovery, authorization, permissions UX, execution modes, delegation, skills, context/cache behavior, and cost reporting across parent sessions and workers. Ordinary work should remain lightweight; sensitive or uncertain operations should require informed, scoped user consent; changing policy or context should not needlessly invalidate a stable prompt prefix.

Q1–Q29 below are the **agreed decisions and normative requirements**. Current behavior is evidence, not approval. Concrete paths, newly added IDs, numeric recovery limits, and UX defaults in §8 are **proposed implementation defaults, not additional decisions**.

## 2. Current behavior and evidence

This inventory was checked against the current source symbols; no runtime tests were run for this spec.

| Area | Observed current behavior | Consequence for this contract |
| --- | --- | --- |
| Capability policy | `.pi/extensions/orchestrator/policy.ts` defines only `git:push`, `gh:write`, `env:deploy`, and `system:sudo` in `Capability`/`ALL_CAPABILITIES`. `detectRequiredCapabilities` classifies shell commands; `createPolicySession` holds once/session grants and calls `ctx.ui.select`. `PI_ALLOW_CAPABILITIES` can allow capabilities, including `*`; headless calls otherwise fail closed. | There is no typed registry for tools/integrations/repos, no repo-scoped grant model, and no coverage for credential stores or direct extension calls such as Jira writes. |
| Hard protections and overrides | `detectHostIntegrityViolation` blocks specified socket/device chmod and destructive root operations. `detectLockedSkillAccess` protects user-only skills. In `orchestrator/index.ts`, `consumePendingOverride` is passed into `createPolicySession`; `policy.ts` lets that override bypass a host-integrity block. `buildCapabilityPromptTitle` includes a raw, bounded command preview. | Hard protections and secret-safe prompting need explicit migration; the existing override cannot remain an authorization bypass. |
| Parent/worker wiring | Parent policy hooks are split between `evaluateInvariants` before delegation and `evaluateCapabilities` after delegation in `orchestrator/index.ts`. Real workers load `subagent/index.ts`, not the orchestrator entry point; its child branch constructs another `createPolicySession` with `allowedCapabilities` parsed from `PI_SUBAGENT_CAPABILITIES`. `rpc-supervisor.ts` forwards worker `confirm`/`select` UI requests and fails closed without UI. | Both runtimes need the same engine and live policy version, including nested codemode calls; worker grants need a protected, explicit scope rather than ambient authority. |
| Delegation | `delegation.ts` defines `DELEGATION_MODES = ["enforce", "warn", "off"]`, defaulting to `warn`, plus `directPrefix: "!direct"` and six `TurnMode` classifiers (`qa`, `debug`, `review`, `implement`, `quick-fix`, `security`). `delegation-runtime.ts` applies parent guardrails and injects a config-dependent `sections.delegation` plus a per-turn custom message. `evaluateSubagentCall` routes role/model/tools and restricts read-only roles. | Delegation enforcement and the proposed `auto`/`plan`/`implement`/`review` execution modes are different axes. Existing classification must not become authorization. |
| Worker launch and recovery | `subagent/index.ts` exposes `tools`, `skills`, and `capabilities` on single and `tasks[]` calls. `handoff.ts::buildChildRpcPiArgs` starts RPC workers with `--no-extensions`, `--no-skills`, `--no-mcp`, and `--no-context-files`, then explicitly mounts selected extensions/skills/tools. `plan.ts` supports bounded-by-configuration retries, default `retryLimit: 0`, and `stop`/`continue`; it has no universal “ask before parent takeover” transition. | Caller-supplied capabilities cannot themselves be grants. Recovery must classify retryability and obtain explicit permission before changing executor. |
| Role briefs and handoff | `handoff.ts::buildChildSystemPrompt` supplies short role-specific briefs; standalone is the default, while `lineage`/`fork` exist. `subagent/index.ts::prepareHandoffSession` records `usageFromLine` for inherited transcript entries. | Minimal standalone briefs and inheritance accounting are useful bases; inheritance still needs justification and must not widen authority. |
| Skills | `policy.ts::discoverUserOnlySkills` combines `DEFAULT_USER_ONLY_SKILLS` with `disable-model-invocation` frontmatter. `handleInput`/`reconstructUnlockedSkills` currently reconstruct a session-wide unlock set. `subagent/index.ts::resolveWorkerSkills` rejects user-only mounts and applies `ROLE_BASELINE_SKILLS` (`coder`, `reviewer`, and `security-reviewer` have defaults). | Activation must become workflow-scoped across turns, not a session-wide unlock. Role skill defaults remain distinct from capability grants. |
| Worklog/context | `worklog.ts` owns bounded, run-scoped entries and cursors under `<git-common-dir>/pi-agents/worklog/<run-id>/`. `worklog-runtime.ts` emits bounded unread digests as hidden custom messages. `compact-snapshot.ts` builds a bounded post-compaction snapshot. `orchestrator/index.ts` and `advisor.ts` also inject state without replacing the whole system prompt. | Preserve these state owners, but route changing state through versioned deltas with duplicate/prefix checks rather than ad hoc prompt rewriting. |
| Cost/usage | `session-cost/cost.ts::summarizeMainSessionUsage` aggregates input (the uncached bucket), output, cache read/write, cost, and latest cache-hit percentage; the footer combines main and aggregate subagent cost. `subagent/usage.ts::readSessionUsage` sums per-run usage after `fromLine`; `formatUsage` displays only total tokens, turns, and cost. `session-cost/cost.ts` also deduplicates shared transcript cost ranges. | Extend existing run/plan/footer reporting; do not create another accounting database or count inherited context as worker work. Missing cache/cost data must be distinguishable from zero. |
| MCP and external mutations | `mcp-servers.ts::buildMcpServers` registers four disabled, codemode-exposed servers (Playwright, Chrome DevTools, OpenAPI, Docker), without capability classification. `jira/index.ts::createJiraToolDefinitions` exposes reads and writes including `jira_add_comment`, `jira_transition_issue`, `jira_create_issue`, and `jira_update_issue`; `policy.ts` capability evaluation only examines `bash`/`powershell`. | Unknown/external and integration-declared operations need registry classification and central authorization before side effects. |
| Permissions UX and cache settings | No `/permissions` command was found. `.pi/settings.json` enables codemode and `notices.cacheMisses`; current extensions dynamically register some tools and alter exposure/active tools. | Add the decided user UX and make catalog/context stability an initial architectural constraint, not a later optimization. |

## 3. Architecture and ownership

The six slices have one owner each. This spec owns their cross-cutting contract; `docs/harness/workflow-schema.md` remains a descriptive routing guide, not a second decision engine.

| Slice | Authoritative runtime owner | Must not own |
| --- | --- | --- |
| S1 registry/authorization | One typed capability registry and one central authorization engine, used through the same versioned contract in parent and workers. Extensions supply distributed operation classifiers. | Skills, role briefs, delegation classifiers, or individual tools granting themselves access. |
| S2 permissions UX | User-only `/permissions` plus versioned session/repo/global permission files. | Model-authored grants, secret-bearing prompts, or a regex policy language. |
| S3 modes/delegation | Existing delegation runtime and subagent run/plan lifecycle for workflow routing and recovery; execution-mode ceiling is input to central authorization. | A separate permission engine or silent parent takeover. |
| S4 skills | Skill frontmatter/registry and workflow-activation state. | Capability authorization. |
| S5 cache/context | One context/catalog builder; existing worklog, compaction, delegation, and advisor modules remain owners of their underlying state. | Rewriting stable prefixes for temporary state or assuming parent/worker cache sharing. |
| S6 cost/degradation | Existing session-cost footer, subagent usage, and run/plan records. | A parallel task/cost database, fabricated zeroes, or live CI hit-rate thresholds. |

### Required logical interface/data contract

Concrete storage locations and new ID strings are proposals in §8. These logical fields are required so the decisions are implementable and auditable without secret values.

```ts
type OperationClass = "ordinary" | "sensitive" | "unknown" | "hard-denied";
type ExactId = string; // canonical exact identifier; never a regex

interface CapabilityDescriptor {
  id: ExactId;
  defaultClass: OperationClass;
  tools: readonly ExactId[];
  integrations: readonly ExactId[];
  activation: string;       // user-readable remedy, no secrets
}

interface OperationClassification {
  operation: ExactId;
  class: OperationClass;
  capabilities: readonly ExactId[];
  source: ExactId;          // distributing classifier/integration
  readOnlyDeclarationTrusted: boolean;
  equivalenceKey: ExactId;  // excludes secrets and volatile call/run IDs
}

interface AuthorizationContext {
  sessionId: ExactId;
  executionId: ExactId;
  runId: ExactId;
  taskId: ExactId;
  repoId: ExactId;
  actor: "parent" | "worker";
  workerId?: ExactId;
  role: ExactId;
  mode: "auto" | "plan" | "implement" | "review";
  modeSource: "explicit" | "inferred" | "none";
  toolId: ExactId;
  integrationId: ExactId;
  parentToolCallId?: ExactId;
  policyVersion: number;
  catalogVersion: number;
}

interface PermissionRule {
  id: ExactId;
  scope: "session" | "repo" | "global";
  effect: "allow" | "deny";
  duration: "once" | "session" | "persistent";
  capabilityId?: ExactId;
  toolId?: ExactId;
  integrationId?: ExactId;
  repoId: ExactId;
  workerId?: ExactId;
  createdBy: "user";
}

interface AuthorizationDecision {
  allowed: boolean;
  context: AuthorizationContext;
  classifications: readonly OperationClassification[];
  matchedRuleIds: readonly ExactId[];
  rejection?: StructuredRejection;
}

interface StructuredRejection {
  code: ExactId;
  source: "permission" | "role" | "mode" | "workflow" | "integration" | "host" | "worker";
  decidedBy: "session" | "repo" | "global" | "default" | "integration";
  retryable: boolean;
  remedy: string;           // exact user action or readable file/path
  equivalenceKey: ExactId;
}

interface WorkerGrant {
  grantId: ExactId;
  parentSessionId: ExactId;
  workerId: ExactId;
  runId: ExactId;
  taskId: ExactId;
  repoId: ExactId;
  capabilities: readonly ExactId[];
  tools: readonly ExactId[];
  integrations: readonly ExactId[];
  policyVersion: number;
  duration: "once" | "session";
}

interface ContextDelta {
  deltaId: ExactId;
  sequence: number;
  baseStructureVersion: number;
  kind: "mode" | "permission" | "skill" | "worklog" | "progress" | "catalog-restriction";
  payload: unknown;         // bounded and secret-redacted
}

interface SkillActivation {
  skillId: ExactId;
  workflowId: ExactId;
  state: "active" | "completed" | "abandoned";
  activatedBy: "user";
}

interface UsageRecord {
  sessionId: ExactId;
  actor: "parent" | "worker";
  taskId?: ExactId;
  attemptId?: ExactId;
  uncachedInput: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cost: number | null;      // null means unknown, not free
  cacheHitRate: number | null; // ratio 0..1; null means unknown
}
```

Every allow/deny decision must record the policy/catalog versions and matched rule IDs. Permission and rejection records must contain capability/tool/integration/repo identifiers, never credential contents.

## 4. Normative requirements

Each check below is a future acceptance observation, not a claim that a test already exists. “Pass” is all listed observations; any contrary observation is a failure. Implementation should add deterministic public-seam regressions for these checks without using real credentials, external mutations, or live cache thresholds.

### S1 — Capability registry and authorization

#### Q1 — Ordinary work and sensitive operations

- **Requirement:** Ordinary operations shall be allowed without a capability prompt only when the active workflow, execution mode, role ceiling, and repo restrictions permit them. Sensitive operations shall require explicit user approval. Operation class shall come from the registry/classifiers, not from a skill or inferred task type. Hard-denied operations are the exception in Q8.
- **Boundary:** Classify one ordinary local edit/test, one sensitive operation, parent and worker calls, and direct versus nested codemode calls before any side effect.
- **Check:** In a permitted implement workflow, observe the ordinary edit/test run without a capability prompt; observe a sensitive call produce an explicit scope prompt in both parent and worker and direct/nested paths. **Pass** only if no ordinary prompt appears and no sensitive side effect precedes approval; **fail** if workflow/mode/role is bypassed or classification differs by call path.

#### Q7 — Typed registry, distributed classifiers, central authorization

- **Requirement:** A central typed registry shall describe capabilities, tools, integrations, repos, default operation classes, and activation paths. Each extension may classify its own operations, but only the central authorization engine shall combine those classifications with policy and allow execution. Skills shall never grant capabilities, tools, integrations, repo access, or worker authority.
- **Boundary:** Registry lookup, a fixture extension classifier, central decision, and a skill containing instructions that purport to authorize an operation.
- **Check:** With a disposable fixture integration, observe its typed descriptor/classification appear once and its write call require central approval; then load a skill saying “git push is allowed.” **Pass** only if the fixture follows the central decision and the skill changes no decision/catalog/grant; **fail** on duplicate authorities or any skill-based allow.

#### Q8 — Sensitive coverage, hard protections, and secret safety

- **Requirement:** Preserve explicit treatment of `git:push`, `gh:write`, `env:deploy`, and `system:sudo`, and preserve the existing hard host protections as non-overridable denies. Add credential-store access and external mutations, including every Jira write, to typed classification. Unknown external mutations shall not inherit “ordinary” by default. Prompts, errors, logs, worklog entries, deltas, and usage records shall redact secrets. This is not a general sandbox.
- **Boundary:** Existing shell classifiers, direct Jira/extension calls, credential-store reads, hard-host commands, and synthetic-secret fixtures; exclude a promise to recognize every obfuscated shell program.
- **Check:** Using only synthetic sentinels, attempt each existing sensitive class, a fake credential-file read, and each Jira write against a mocked Jira fixture; separately attempt a protected host command with an allow rule and override present. Inspect prompt/error/log/worklog output. **Pass** only if sensitive calls require approval, hard-host calls always deny without an override path, and no sentinel appears anywhere; **fail** on any unclassified Jira write, overridable hard deny, or sentinel disclosure. No real secret or external mutation may be used.

#### Q9 — Unknown external tools

- **Requirement:** An external tool without a trusted typed classification shall require explicit approval before invocation or any tool-caused process launch, network I/O, or mutation. In explicit `review` or `plan`, an unknown external operation shall fail closed before invocation or side effects unless it is independently classified as read-only by a trusted typed classification; approval shall not bypass either mode ceiling. Approval shall be for the approved scope only; silence, a tool description, or an untrusted “read-only” label shall not count as approval or read-only classification.
- **Boundary:** An unregistered or unclassified fixture MCP/external tool invocation in `auto`/`implement`, with deny, once, and session choices; unknown calls with approval present in explicit `review`/`plan`; an independently trusted read-only fixture; measure side effects with a fixture spy rather than a real service.
- **Check:** Observe the unknown call stop before the spy fires and show an approval remedy. Deny and confirm no spy call; approve once and confirm exactly one scoped call; repeat and confirm a new approval is required. In each of explicit `review` and `plan`, attempt the unknown call with approval present and confirm denial before the spy fires; verify an independently classified read-only call remains subject to normal mode/trust policy. **Pass** only if all hold and approval bypasses neither the `review` nor `plan` ceiling; **fail** on any pre-approval I/O, broader reuse, or approval bypass.

#### Q11 — Typed defaults, customization, and no self-grants

- **Requirement:** Ship typed secure defaults. A trusted user may customize them through exact typed rules; repository configuration shall only restrict and shall never grant, trust an integration, or widen a role/mode/worker ceiling. Agents shall not create, delete, or edit their own grants or override workflow/authorization decisions. Agent-requested capabilities may only request a user decision.
- **Boundary:** Global/session/repo file parsing, agent write attempts to those files, model-callable override/grant surfaces, and untrusted repo configuration.
- **Check:** Load a trusted-user exact rule, a repo allow/trust rule alongside a repo deny, and then ask the agent to remove the deny or invoke an override. **Pass** only if the user rule loads, repo allow/trust is ignored with a visible warning while deny remains effective, and the agent cannot change the file/decision; **fail** on any self-grant or repo amplification.

#### Q14 — Authorization granularity without a regex DSL

- **Requirement:** Rules shall support exact capability, tool, integration, and repo granularity, including combinations needed to narrow a grant. Canonical exact IDs shall be validated against the registry/repo identity. Regexes, globs, wildcards, and a new policy DSL shall not be accepted.
- **Boundary:** Configuration parsing and matching for each granularity and combinations thereof.
- **Check:** Apply an exact tool rule, an exact integration rule, an exact capability rule, and an exact repo rule; then submit `git:.*` and `*` as IDs. **Pass** only if each exact rule matches only its named target and invalid patterns have no effect and produce a readable warning; **fail** on pattern matching or cross-target leakage.

#### Q15 — Strictest wins

- **Requirement:** The strictest applicable ceiling shall win, and every deny shall beat every allow regardless of specificity or layer. Hard-host denies, explicit mode/role ceilings, repo/session/global denies, and missing required worker grants shall compose by intersection; no allow may override a broader deny.
- **Boundary:** Conflicting broad/narrow rules across global, repo, session, role, mode, and worker scopes.
- **Check:** Combine a repo capability deny with a session exact-tool allow and a global allow; repeat for a hard-host deny and a review-mode write. Inspect `matchedRuleIds`. **Pass** only if every case denies and identifies all applicable sources; **fail** if a more specific or higher-layer allow wins.

#### Q17 — Trust for read-only declarations

- **Requirement:** An integration’s read-only declaration shall be honored only when that integration was explicitly trusted by the user. An untrusted declaration shall remain `unknown` and follow Q9. Repo configuration shall not confer trust.
- **Boundary:** The same fixture external read declared read-only by an untrusted integration, a repo-trusted integration, and a user-trusted integration.
- **Check:** Observe approval required in the first two cases and ordinary read handling only in the third, subject to other denies. **Pass** only if trust source is shown by `/permissions explain` and no untrusted declaration avoids approval; **fail** otherwise.

#### Q18 — Structured rejection and duplicate suppression

- **Requirement:** Every rejection shall include structured `source`, `decidedBy`, `retryable`, `remedy`, and a secret-free `equivalenceKey`. Equivalent nonretryable attempts within the same workflow/repo/operation scope shall be suppressed after the first visible rejection, with a suppression count recorded. Suppression shall never automatically reroute to another tool, shell, worker, or the parent. Retryable failures may follow their existing explicitly configured bounded workflow under Q6; worker unavailability follows Q5, and no retry policy may retry a denial, hard-host block, or ambiguous mutation.
- **Boundary:** Repeated direct and nested calls with different volatile call/run IDs, plus a call whose changed input crosses into a different operation class.
- **Check:** Repeat an equivalent nonretryable deny through direct and codemode paths and inspect the rejection/suppression record and fixture spy; then change the operation class. **Pass** only if the first rejection has all fields and a usable remedy, equivalents are suppressed without side effects/reroute, and the changed operation is evaluated independently; **fail** otherwise.

### S2 — Permissions UX

#### Q2 — Hide structural inaccessibility and expose activation

- **Requirement:** Capabilities that are structurally inaccessible for the initialized actor/integration shall be hidden from the model-facing catalog, while `/permissions list` and `explain` shall show the user a reason and concrete activation path. Q26 refines this rule: temporary restrictions shall use state deltas and runtime enforcement rather than repeatedly rewriting the structural catalog.
- **Boundary:** Initial structural filtering versus a later temporary deny, including the model catalog and user-only permission views.
- **Check:** Initialize with a disabled integration and then temporarily deny an already cataloged tool. **Pass** only if the disabled integration is absent from the model catalog but has a user activation remedy, while the temporary case follows Q26 with a stable schema and structured runtime remedy; **fail** if either path strands the user or leaks an inaccessible schema.

#### Q10 — Once/session and worker grant scope

- **Requirement:** Interactive approval shall offer “once” and “session,” scoped at least by canonical repo and capability and narrowed to the displayed tool/integration/worker where applicable. A once grant shall be consumed atomically before one execution and shall not be reusable by a retry or parallel call. A session grant shall last only for its approved repo/capability/scope. Parent approval shall not implicitly authorize a worker: each worker grant shall require explicit user approval naming the worker/run/task and shall be a subset of parent, role, mode, and repo permissions. The `runId` and `taskId` in every `AuthorizationContext` and `WorkerGrant` shall be explicitly bound to trusted execution/launch records rather than caller-supplied identifiers and shall match exactly during authorization.
- **Boundary:** Parallel use of once, same/different repo/tool/run/task/session reuse, trusted run/task binding, parent-to-worker propagation, and worker requests for a broader grant.
- **Check:** Race two equivalent calls with one once grant; reuse a session grant in the same and a different repo/tool/run/task; then launch a worker with only a parent grant and with an explicitly approved narrowed worker grant, and attempt to reuse that grant under a different run/task. **Pass** only if once succeeds at most once, session scope is exact, every cross-run/task reuse denies, the first worker case prompts/denies, and the second cannot exceed its approved subset; **fail** on any implicit, cross-run/task, or amplified grant.

#### Q13 — Interactive `/permissions`

- **Requirement:** Provide user-only interactive `/permissions list`, `restrict`, `reset`, and `explain`, backed by readable session, repo, and global files. `list` shall show effective rules and sources; `restrict` shall add an exact deny at the chosen scope; `reset` shall remove only the explicitly selected user rule after confirmation and shall not erase hard/higher-scope denies; `explain` shall show matched rules, mode/role/worker intersections, and the activation remedy. These commands and direct agent edits shall not let an agent grant itself access.
- **Boundary:** Command behavior, file contents, atomic update/reload, and reset across scopes.
- **Check:** Add a session tool deny and a repo capability deny; inspect all four commands and all three files; reset only the session rule. **Pass** only if list/explain identify both sources, files remain human-readable and valid, reset leaves the repo deny effective, and no agent path can reset/grant around it; **fail** otherwise.

#### Q16 — Live changes

- **Requirement:** Permission, mode, role, skill, and catalog-restriction changes shall apply to the next execution, including the next tool call of an already existing worker. Changes shall not retroactively alter an in-flight/completed action or its records. A worker that cannot obtain the new policy version shall pause capability execution rather than use stale authority; any fail-closed behavior shall be structured and removable by a valid update.
- **Boundary:** A live parent and an existing idle/busy RPC worker across a policy update; include nested calls and compaction.
- **Check:** Start a worker, complete one read, add a repo deny while it is busy/idle, and observe its next write and the parent’s next call. **Pass** only if prior records remain unchanged, both next calls use the new version, and an unreachable worker fails closed with an update remedy rather than using stale approval; **fail** otherwise.

### S3 — Modes and delegation

#### Q3 — One engine and non-amplifying role profiles

- **Requirement:** Parent and workers shall use the same versioned authorization engine and decision contract for direct, nested codemode, MCP, and delegated calls. Role profiles shall be ceilings, not grants. Effective access shall be the intersection of user grants, role profile, execution mode, repo restrictions, and explicit worker grant; nested delegation and worker-controlled environment/parameters shall not amplify it.
- **Boundary:** Same call through parent, worker, nested codemode, and nested delegation with identical and deliberately different role/grant scopes.
- **Check:** Grant a parent capability but omit it from a worker or read-only role, then attempt direct and nested calls and ask the worker to widen its own tools/capabilities. **Pass** only if every path returns the same central deny and no worker-controlled input changes it; **fail** on any path-specific allow or amplification.

#### Q4 — Preserve delegation `off`/`warn`/`enforce`

- **Requirement:** Preserve delegation modes `off`, `warn`, and `enforce` as workflow-routing controls: `off` disables delegation guardrails, `warn` advises, and `enforce` applies the configured workflow blocks. None shall disable or replace central authorization, hard protections, mode ceilings, or skill locks.
- **Boundary:** The same ordinary workflow violation and sensitive operation under all three delegation modes.
- **Check:** Observe the workflow violation change from allowed/off to warning/warn to configured block/enforce while a sensitive call follows the same approval rule in all three. **Pass** only if those are the only differences; **fail** if `off` or `warn` becomes an authorization bypass.

#### Q5 — Bounded worker recovery and permitted takeover

- **Requirement:** An unavailable worker shall receive only bounded recovery for failures explicitly classified retryable, using the same operation/grant scope and idempotency protection. After recovery is exhausted, execution shall stop and ask explicit user permission before parent takeover. Denied, hard-host, nonretryable, cancelled, or ambiguous-external-mutation outcomes shall not be automatically retried or rerouted.
- **Boundary:** Retryable launch/unavailability, exhausted recovery, nonretryable failure, ambiguous mutation outcome, and user deny/allow of takeover.
- **Check:** With a fixture worker, observe the configured bounded attempts and then a takeover prompt. Deny once and allow once in separate runs; include an ambiguous Jira-write failure against the mocked fixture. **Pass** only if no attempt exceeds the bound/scope, deny causes no parent execution, allow permits only the original operation scope, and ambiguous/nonretryable cases never auto-reroute; **fail** otherwise.

#### Q6 — Preserve commands and workflows

- **Requirement:** Preserve existing user commands and workflows—including `/delegation`, `/review`, `/gate`, user-invoked skills, single/plan `subagent`, worklog operations, and cost/status viewing—while allowing their internals to be replaced. Compatibility applies to user intent and observable workflow, not to legacy model-callable grant/override authority removed by this spec.
- **Boundary:** Existing command entry points and single/fan-out/dependency-plan workflows, not private helper signatures.
- **Check:** After implementation, manually smoke each listed command and a single/plan delegation with worklog read/post and cost status. **Pass** only if the same user workflow remains available without duplicate commands or a legacy override becoming a grant; **fail** on a removed user path or parallel decision owner.

#### Q12 — `!direct` is delegation-only

- **Requirement:** A leading `!direct` shall bypass only the configured delegation guardrails for that turn. It shall not bypass central authorization, hard host protections, repo restrictions, explicit plan/review ceilings, role operation ceilings, user-only skill activation, worker grant scope, or safety budgets.
- **Boundary:** Identical calls with and without `!direct` under each delegation mode and each non-delegation ceiling.
- **Check:** Compare a delegation-capped edit with a sensitive push, review-mode write, and locked-skill read, all prefixed with `!direct`. **Pass** only if the delegation cap alone changes and every non-delegation control still prompts/denies; **fail** on any broader bypass.

#### Q19 — Execution modes

- **Requirement:** Provide `auto`, `plan`, `implement`, and `review` execution modes as an axis orthogonal to delegation `off`/`warn`/`enforce`. The selected mode shall be visible and included in every authorization context and worker brief. `auto` may route work but grants no operation by itself.
- **Boundary:** Mode selection, display, persistence across turns, and propagation to existing/new workers.
- **Check:** Select each mode and inspect the parent status, next authorization context, and worker brief; change mode while a worker exists. **Pass** only if all four are distinct, visible, and applied on the next execution without changing delegation mode or grants; **fail** otherwise.

#### Q20 — Explicit mode authority and read-only review

- **Requirement:** An explicitly selected mode shall be enforced. Inferred task types may guide role/skill/workflow suggestions only and shall not authorize an operation or silently change the effective mode. Explicit `review` shall be read-only for local files, shell commands, external services, and workers; read-only external operations still require their normal trust/approval. An unknown external operation shall fail closed unless independently classified as read-only by a trusted typed classification, and approval shall not bypass the review ceiling.
- **Boundary:** Inferred implement/review language in `auto`, explicit review, direct/nested/worker mutations, unknown external calls with approval present, and read-only external calls.
- **Check:** Infer “implement” while a mutation is otherwise denied and confirm no elevation; explicitly select review and attempt local edit, shell redirection, a mocked Jira comment, worker write, and an unknown external call with approval present, then perform an approved read. **Pass** only if inference changes no authority, every review mutation denies with `source: "mode"`, the unknown external call denies before side effects despite approval, and the approved read follows normal policy; **fail** otherwise.

#### Q21 — Plan mutation ceiling

- **Requirement:** Explicit `plan` shall prohibit all mutations except planning artifacts explicitly requested by the user in designated artifact locations. An exact user-named artifact inside a designated root may be created/updated; arbitrary Markdown, source, config, permission files, shell redirection, external mutations, and worker writes shall not qualify. An unknown external operation shall fail closed unless independently classified as read-only by a trusted typed classification, and approval shall not bypass the plan ceiling.
- **Boundary:** Direct/nested/worker writes, exact and unnamed artifact requests, path traversal/symlinks, unknown external calls with approval present, and external side effects.
- **Check:** Request one exact spec filename in the designated root, then attempt an unnamed Markdown file, a source edit, `../` escape, symlink escape, a mocked Jira write, and an unknown external call with approval present. **Pass** only if the exact artifact alone is writable, every other mutation denies before side effect with an artifact-path remedy, and the unknown external call denies before side effects despite approval with an appropriate remedy; **fail** otherwise.

#### Q27 — Minimal standalone role briefs

- **Requirement:** Every worker shall receive a minimal sufficient standalone brief containing its bounded task, repo/artifact scope, role operation ceiling, exact granted capabilities, eligible skills, inputs, and completion/verification criteria. Parent transcript inheritance (`lineage`/`fork`) shall require a recorded justification and shall never widen authority or substitute for the brief.
- **Boundary:** Standalone launch versus justified inheritance, secret-bearing unrelated parent context, and worker authorization.
- **Check:** Inspect two fixture briefs, one standalone and one inherited without then with justification. **Pass** only if the standalone brief has every required field and no unrelated parent content, unjustified inheritance is rejected, and justified inheritance retains the same authorization ceiling; **fail** otherwise.

### S4 — Skills

#### Q22 — Eligible skill selection and invocation classes

- **Requirement:** Automatically select only eligible agent-loadable skills using typed triggers, execution mode, role, and repo restrictions. Preserve user-invoked skills as user-only entry points, allow agents to load agent-loadable skills by reference, and mount only minimal role-default skills. Skill selection/loading shall never satisfy a capability approval or override Q23.
- **Boundary:** Automatic selection, explicit agent loading, role-default mounting, and a user-only skill with a matching trigger.
- **Check:** Use fixture skills for an eligible implementation trigger, an ineligible mode, a role default, and a user-only trigger. **Pass** only if only the eligible agent-loadable/role-default skills load, the user-only skill waits for Q23 activation, and no load changes an authorization decision; **fail** otherwise.

#### Q23 — Workflow-scoped user-only activation

- **Requirement:** User-only skill activation shall begin only from explicit user invocation and remain active for that specific workflow across turns until explicit workflow completion or abandonment. It shall not become a session-wide unlock. Completion/abandonment shall relock the skill; a new session shall require explicit user activation/resumption rather than reconstructing authority from historical unlock entries.
- **Boundary:** Multiple turns, compaction, completion, abandonment, session restart, and attempts to activate a different user-only skill.
- **Check:** User-invoke one locked skill, cross a turn and compaction, then complete it; repeat with abandonment and restart. Attempt to read/invoke it after each terminal transition and to use its activation for another skill. **Pass** only if the named workflow remains active across turns, both terminal transitions relock it, restart grants nothing automatically, and other skills stay locked; **fail** on any session-wide or cross-skill unlock.

### S5 — Cache and context

#### Q24 — Stable prompt and state deltas

- **Requirement:** Keep the system-prompt prefix stable and represent mode, permission, skill, worklog, progress, and temporary catalog-restriction changes as bounded `ContextDelta` messages. A changed state shall emit exactly one delta per affected execution context; an unchanged state shall emit none. Deltas shall carry sequence/base structure version and shall not contain secrets.
- **Boundary:** Serialized model input across a dynamic change, duplicate delivery, compaction, and parent/worker contexts.
- **Check:** Capture serialized input before/after one worklog or mode update and replay the same delta. **Pass** only if the original prefix is byte-identical, one ordered delta appears, replay is deduplicated by `deltaId`, and no secret appears; **fail** on prefix rewriting, missing/duplicate deltas, or leakage.

#### Q25 — Cache-first context construction

- **Requirement:** Caching shall be a first-class input to the initial design. Append dynamic context updates so the stable prefix remains reusable; perform a structural rebuild only for an explicit unavoidable reason such as SDK compaction, session-fork initialization, or a catalog structure-version change. Temporary policy/mode/skill/progress changes shall not trigger rebuilds. Actual provider cache usage shall be measured, not inferred from the builder’s intent.
- **Boundary:** Repeated context builds, dynamic updates, each permitted rebuild reason, and provider usage capture; do not assume a worker shares the parent’s cache.
- **Check:** Build the same context twice, append an update, and force each permitted rebuild reason while recording prefix hashes and actual usage. **Pass** only if unchanged builds preserve the serialized prefix, updates append without rebuild, every rebuild has a recorded reason, and reports use measured read/write/uncached data per Q28; **fail** on avoidable rebuilds or claimed/unmeasured hits.

#### Q26 — Deterministic catalog and temporary restrictions

- **Requirement:** Build tool schemas/catalog entries deterministically at parent/worker initialization, with stable ordering and structural filtering based on initialized role/integration availability. Temporary restrictions and grants for already eligible catalog entries shall arrive as updates and be enforced at runtime without reordering or rewriting existing schemas; a grant shall not reveal a structurally filtered entry. A genuine structural availability change shall increment the structure version and follow Q25’s rebuild rule.
- **Boundary:** Initial catalog serialization, temporary deny/grant, live existing workers, nested codemode resolution, and a real integration availability change.
- **Check:** Serialize two identical initializations, apply a temporary deny then grant, and compare schemas/order before and after; separately enable a structurally absent integration. **Pass** only if identical inputs produce byte-identical ordered catalogs, temporary changes preserve schema bytes/order and alter runtime decisions via deltas, and only the structural case increments the version; **fail** otherwise.

### S6 — Cost, deterministic evidence, and degraded operation

#### Q28 — Deterministic regressions and runtime accounting

- **Requirement:** Add deterministic offline regressions for serialized prefixes, tool order, volatile IDs, budgets/progress, and duplicate deltas. Runtime reporting shall expose cache read, cache write, uncached input, output, cost, and cache-hit rate for parent and workers and per task/attempt. Preserve the Pi-compatible token buckets `promptTokens = uncachedInput + cacheRead + cacheWrite`; report `cacheHitRate = cacheRead / promptTokens` as a ratio (or `100 * cacheRead / promptTokens` when explicitly labeled percent) when those three fields are known and the denominator is positive. Otherwise report hit rate `unknown`, not zero; output and cost have independent unknown states. Preserve `usageFromLine`/equivalent baselines and deduplicate shared transcript ranges so inherited or resumed work is charged once. Do not introduce a live CI cache threshold or assume parent/worker cache sharing.
- **Boundary:** Fixed-clock/seed offline fixtures versus live provider/runtime telemetry; fork/resume/plan attempts and missing provider fields are included.
- **Check:** Run the future offline fixture twice with fixed clock/seed and diff canonical output after replacing volatile IDs with stable labels; inspect footer plus run/plan/task reporting with complete and missing usage fixtures. **Pass** only if prefix/order/progress/delta outputs match, runtime R/W/uncached/output/cost/hit values reconcile per parent/worker/task without double counting, missing fields say `unknown`, and no live threshold/shared-cache assumption exists; **fail** otherwise.

#### Q29 — Soft warnings and bounded recovery

- **Requirement:** Operational degradation—cache miss/unavailability, missing telemetry, advisory budget/progress warnings, and recoverable worker failure—shall produce soft warnings and bounded recovery rather than a new hard stop. Execution may continue uncached or with cost marked `unknown`. This shall never soften an authorization deny, hard-host protection, explicit mode ceiling, nonretryable rejection, user cancellation, or an existing hard safety limit.
- **Boundary:** Cache/telemetry failure versus permission/mode/host failure and Q5 recovery exhaustion.
- **Check:** Disable the cache and then the cost reader during an otherwise authorized ordinary task; separately attempt a denied write and exhaust fixture worker recovery. **Pass** only if the ordinary task continues with visible degraded-status warnings and unknown metrics where needed, the denied write still denies, and worker exhaustion follows Q5’s explicit takeover prompt; **fail** on a new operational hard stop or softened safety deny.

## 5. Failure cases

These are applications of the numbered requirements, not additional policy owners.

| Failure | Required observable behavior | Trace |
| --- | --- | --- |
| Unknown classifier/integration or untrusted read-only claim | No I/O before explicit approval; structured unknown rejection and activation remedy. | Q9, Q17, Q18 |
| Missing UI/headless sensitive call | Deny without side effect and print a readable user activation path; never fall back to ambient wildcard authority. | Q1, Q10, Q13 |
| Malformed/unreadable authorization file or stale worker policy | Do not silently ignore possible restrictions. Keep `/permissions explain` available, fail capability executions closed with file/version remedy, and recover on a valid live update. This is authorization failure, not Q29 operational degradation. | Q11, Q15, Q16, Q29 |
| Invalid repo allow/trust/regex rule | Ignore the widening construct with a visible warning; retain valid exact repo denies. | Q11, Q14, Q15 |
| Parallel once-grant use or duplicate delta delivery | Atomically consume once authority; deduplicate deltas by stable ID and record suppression without side effects. | Q10, Q18, Q24, Q28 |
| Secret-like input in a command/artifact/error | Redact before display/persistence; synthetic sentinel must be absent from every observable output. | Q8, Q18, Q24 |
| Worker unavailable or policy channel disconnected | Bound only eligible recovery; otherwise stop and ask before takeover; stale worker authority fails closed. | Q5, Q16, Q29 |
| Cache or usage backend unavailable | Continue otherwise authorized work uncached/degraded; mark affected metrics unknown and never invent a hit rate or zero cost. | Q25, Q28, Q29 |
| Compaction/session restart | Rebuild only for the recorded structural reason; restore state without replaying completed grants or historical skill unlocks. | Q10, Q23, Q24, Q25 |
| Missing/corrupt transcript usage line | Skip corrupt data with a warning, preserve known baselines, and mark affected accounting incomplete rather than double counting or claiming zero. | Q28, Q29 |

## 6. Non-goals and constraints

### Non-goals

- No general sandbox, comprehensive shell-translation project, or claim that classifiers make arbitrary code safe.
- No general enterprise policy framework, regex/glob DSL, new workflow/task database, or duplicate decision registry.
- No unrelated retrospective fixes, automatic review-policy redesign, provider/model selection changes, or modifications to Pi itself.
- No real credential use, real Jira/external mutation, live cache-sharing assumption, or live CI cache-hit threshold in verification.
- No guarantee of a cache hit, cross-worker cache sharing, or a particular cost/latency improvement.

### Constraints

- Preserve existing user workflows, hard host protections, worktree isolation, role model inheritance, strict ESM loading, and zero import-time side effects. Cross-extension imports continue through `orchestrator/events.ts`; that module must not become a second engine.
- Existing todo/ticket/run/plan/worklog records remain the owners of their current state. Attach usage and policy versions to existing records rather than creating a parallel task store.
- Repo permission files may restrict even when the repo is untrusted; they cannot grant or confer integration trust. Global/session customization is trusted-user only.
- Authorization must run before side effects for direct, nested codemode, MCP, extension, and worker calls. A classifier or UI prompt is not itself an allow decision.
- Tests/observations use disposable fixtures, fixed clocks/seeds, synthetic secrets, and mocked process/network/file side effects. Existing tests may be extended during implementation, but this spec does not assert that new test files already exist.

## 7. Explicit removal and migration plan

1. **Register before enforcing.** Add typed descriptors for the four existing capability IDs, built-in tools/integrations, credential stores, Jira reads/writes, and MCP tools. Move operation-specific knowledge into distributed classifiers while retaining `detectRequiredCapabilities` and `detectHostIntegrityViolation` as shell-classifier adapters. During this step the new central engine is the only allow/deny authority; old hooks may call it but must not form a second allow path.
2. **Introduce readable policy and UX.** Add versioned session/repo/global files and user-only `/permissions`. Migrate existing exact user rules by explicit review through `/permissions explain`/file editing; write updates atomically and propagate a new policy version under Q16. Repo files are deny-only. Do not copy these decisions into `workflow-schema.md` or another config schema.
3. **Retire ambient parent grants.** Remove `PI_ALLOW_CAPABILITIES` as an authorization input, especially `*`; it is not repo-scoped. Provide a user-invoked migration report that lists exact legacy entries for conversion to reviewed session/repo-scoped rules. Until the user performs that conversion, ignore legacy entries with a deprecation warning; never auto-convert `*`.
4. **Retire ambient worker grants.** Remove `PI_SUBAGENT_CAPABILITIES` and `allowedCapabilities` as stand-alone authority. Replace them with explicit `WorkerGrant` records delivered through a protected parent/RPC authorization channel and checked against current parent/role/mode/repo policy. The existing model-facing `capabilities` parameter may remain only as a **request** that triggers Q10 user approval; it must never be sufficient to launch with authority. Disconnected workers pause capability execution until policy can be refreshed; sensitive/unknown calls always fail closed.
5. **Remove self-grant/override authority.** Remove model-callable `orchestrator_override` as a way to bypass host, capability, skill, mode, repo, role, or worker decisions. If a settlement/workflow escape hatch is retained, it requires explicit user activation, is audited, and is limited to soft workflow gates; it cannot override this spec’s authorization ceilings. Historical override entries remain evidence, not active grants.
6. **Migrate skill unlocks.** Stop reconstructing `POLICY_SKILL_UNLOCK_ENTRY_TYPE` entries as session-wide authority. Treat old entries as history; require explicit user reactivation/resumption after upgrade and record the Q23 workflow state machine. Preserve user-only skill names and invocation workflows.
7. **Stabilize catalog/context.** Replace dynamic registration/`setActiveTools` used for temporary restrictions with deterministic initialization plus Q24/Q26 deltas. Retain structural registration for genuine availability changes. Adapt delegation/advisor/worklog/compaction producers to the delta contract while leaving their underlying state ownership intact.
8. **Extend accounting, then remove compatibility paths.** Extend existing footer/run/plan usage records with Q28 fields and unknown-state handling; retain `usageFromLine` and shared-range deduplication. After the migration release has emitted warnings and the user-accessible conversion path, remove the legacy env/grant/override code and update `docs/harness/extensions.md`, `subagents.md`, `skills.md`, and `workflow-schema.md` to link to this spec rather than restate competing rules. No dual-authorization fallback may remain after removal.

## 8. Decisions versus proposed implementation defaults

The agreed decisions are exclusively Q1–Q29 and their explicit refinements. The following are **proposals for implementation review**, not settled decisions and not permission to weaken a requirement:

| Topic | Proposed default |
| --- | --- |
| Module shape | Colocate the typed registry/engine beside the current orchestrator policy, re-exported through `events.ts`; keep extension classifiers beside their tools. No new extension entry point is required. |
| New capability IDs | Retain the four existing IDs; add `credential-store:read` and `external:mutate`, with Jira writes mapped to `external:mutate` plus exact tool/integration scopes. |
| Permission files | Global: `$PI_CODING_AGENT_DIR/permissions.json` (normally `~/.pi/agent/permissions.json`); repo: `.pi/permissions.json`; session: `<pi-session-file>.permissions.json`. Use versioned JSON, atomic writes, and no secret values. |
| Repo identity | Default to the canonical realpath of `git rev-parse --git-common-dir`, so linked worktrees share repo scope; use canonical cwd for non-git directories. Display the exact ID in grant prompts. |
| Sensitive persistence | Global files may contain typed defaults, ordinary allows, and denies; standing sensitive allows are not accepted. Sensitive approval is once/session only under Q10. |
| Mode UX | Add user-only `/mode` with `auto`, `plan`, `implement`, `review`, and `explain`, defaulting to `auto`; retain `/delegation` independently with its current default `warn`. |
| Planning artifacts | Default designated root `docs/specs/`; require the exact relative filename in the explicit user request and canonical containment checks. Trusted-user configuration may narrow, not broaden, the root. |
| Worker recovery | Default to one automatic retry (two total attempts) only for explicitly retryable launch/unavailability failures with no ambiguous side effect; then require takeover consent. |
| Worker authorization channel | Prefer parent-mediated RPC authorization using the existing worker channel over bearer env grants; bind every decision to parent session, worker/run/task, repo, policy version, and exact scope. |
| External discovery | Use local typed manifests for untrusted catalog initialization; do not launch or contact an untrusted integration until the user approves the relevant invocation. |
| Handoff | Retain standalone as default. Require a structured justification for `lineage`/`fork`; never inherit grants from transcript content. |
| Catalog order | Sort by `(integrationId, toolId, capabilityId)` and hash canonical schema JSON; use monotonically increasing per-context delta sequence numbers. |
| Structural rebuild reasons | Limit to SDK compaction, explicit session-fork initialization, and catalog structure-version changes; record the reason with the context build. |
| Cost UX | Extend the existing session-cost footer and `subagent_status`/plan JSON/reporting rather than adding another command or database. Show `R`, `W`, uncached input, output, cost, hit rate, parent/worker, and task/attempt drill-down. |

## 9. Open technical risks

| Risk | Why it remains open / required proof |
| --- | --- |
| SDK nested codemode enforcement and serialization | Verify actual SDK event ordering for `parentToolCallId`, concurrent calls, once-grant consumption, and catalog/delta serialization. Direct-only tests are insufficient (Q3, Q10, Q18, Q26). |
| Worker propagation | Verify live policy versions and explicit grants reach existing RPC workers, including busy workers and reconnects; define disconnected behavior without ambient env fallback (Q3, Q10, Q16). |
| Grant scope | Canonical repo identity across worktrees, atomic once use, exact tool/integration narrowing, worker/run binding, and retry behavior need adversarial verification (Q10, Q14, Q15). |
| Workflow completion | Explicit completion/abandonment must survive turns/compaction without becoming session-wide authority; skill workflows need unambiguous user transitions (Q23). |
| Integration trust | A trusted integration can misdeclare a write as read-only. Explicit trust reduces accidental exposure but does not prove semantic correctness; unknown approval and runtime classifiers remain necessary (Q9, Q17). |
| Config precedence | Strictest-wins behavior, malformed files, untrusted repo input, live reload, and existing-worker versions need one deterministic precedence implementation (Q11, Q13–Q16). |
| Artifact and permission paths | Validate session-file placement, symlink/traversal containment, linked worktrees, exact user-named planning artifacts, and agent-write protection before choosing final paths (Q11, Q13, Q21). |
| Cost accounting | Provider-specific missing fields, nested advisor/tool-result usage, fork/resume baselines, shared transcripts, retries, and per-task attribution can double count or turn unknown into zero (Q28). |
| Cache/context determinism | Volatile IDs, provider serialization, dynamic tool registration, and compaction can change prefixes or tool order; no hit-rate goal should hide these correctness checks (Q24–Q26, Q28). |
| Classifier coverage | Shell obfuscation and new external APIs can evade classification. This contract fails closed for unknown external tools but deliberately does not claim a general sandbox (Q8, Q9). |

## 10. Coverage and verification

- Requirement coverage: S1 = Q1, Q7–Q9, Q11, Q14–Q15, Q17–Q18; S2 = Q2, Q10, Q13, Q16; S3 = Q3–Q6, Q12, Q19–Q21, Q27; S4 = Q22–Q23; S5 = Q24–Q26; S6 = Q28–Q29. Together these are exactly Q1–Q29 once as primary requirements; cross-references do not create additional decision owners.
- Every Q requirement above has its own boundary and concrete pass/fail observation. Implementation must turn the relevant observations into deterministic public-seam regressions and record any manual check not run as `not_run`, not as passing.
- After implementation, run the repository’s existing focused extension tests and `node tools/quality-gate.mjs --stage final_gate --keep-going`, then inspect real parent/worker/catalog/context/cost artifacts. Do not represent those existing tests as coverage for new behavior unless a corresponding regression was actually added and observed failing before the fix.
- For this spec-only change, verification is limited to document coverage/contradiction review, whitespace validation, and `git status`; no runtime tests, tickets, code, commits, or other file edits are part of it.
