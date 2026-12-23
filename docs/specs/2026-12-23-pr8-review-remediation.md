# Remediate PR #8 review blockers

Scope: [PR #8](https://github.com/RRiboulet/advanced-harness-engineering/pull/8), reviewed at SHA [`2fa9b9c`](https://github.com/RRiboulet/advanced-harness-engineering/commit/2fa9b9c14bc7e99cdef3bc1fc417d8789e5e574d) against `dev` (`c3fdd28`). This spec is subordinate to the [Unified capability execution and context architecture](2026-12-22-unified-capability-execution-and-context-architecture.md); it closes regressions against that spec’s Q requirements without adding a second policy, registry, workflow, or accounting owner.

## Objective

Close the confirmed PR #8 review findings and restore a green, fully executed CI run before merge. Each fix must preserve the UCE contracts for exact scoped authorization, bounded recovery, user-only workflow activation, deterministic catalogs/context deltas, structured rejection, unknown-safe usage accounting, and migration reporting.

## Current behavior

The reviewed SHA moves parent and worker authorization into one central engine and adds typed policy, workflow, catalog, usage, and migration paths, but focused production-seam probes reproduced these gaps:

**Re-run confirmation (2026-12-23):** denied contested probes reproduced R1–R5, R13, and R16 against `2fa9b9c`; R17 was confirmed from the production registration path. The earlier fallback security pass did not reproduce R1–R5 because it did not exercise these probes.

- **Authorization:** worker session-file rules can allow a call without a parent worker grant; revoking a worker grant does not invalidate a staged compound approval; the read-only role classifier admits write-capable Git options such as `git diff --output=...`; ordinary custom roles are not constrained centrally from receiving sensitive grants; and reconstructing a same-session policy loader resets the policy version, leaving existing workers stuck on a newer revision.
- **Recovery and provenance:** approved parent takeover sends a follow-up message but does not bind downstream calls to the original operation scope; a declined transcript inheritance is wrapped as a launch failure and retried; separate plans with matching step IDs and failure classifications share a takeover idempotency key; transformed input can be recorded as explicit user workflow activation; extension-generated prompts can consume `/delegation direct`; and interrupt settlement sets run state after asynchronous usage capture while an un-awaited supervisor callback handles the interrupt.
- **Catalog, context, and skills:** the structural catalog is not applied to the model-facing tool list, and the parent inventory snapshot runs before later `session_start` registration such as bundled web tools; non-compaction context rebuilds discard pending updates; reusing a permission rule ID after reset suppresses the new restriction delta; locked-skill denials bypass structured rejection and suppression; and production worker skill descriptors carry empty triggers/eligibility metadata, making typed selection fixture-only.
- **Usage and migration:** reconciling dominating usage snapshots can discard transcript ranges and allow duplicate charges; an invalid prompt bucket can still yield a numeric cache-hit rate; and the migration report ignores an injected legacy configuration accessor honored by warnings and conversion.
- **CI:** the PR head is red in `Subagent and tool tests` at `.pi/extensions/subagent/test/lifecycle-interrupt.test.ts:188`; downstream checks, including `Branch base`, were skipped. The failing test can pass locally, so a timing race must not be hidden by widening timeouts alone.

## Required behavior

The following requirements are normative. Each acceptance criterion must be proved with a deterministic offline regression; a passing existing test does not cover behavior it never exercised.

Delivery is staged on the same `feat/uce` branch before PR #8 merges. **Phase 1** closes the P1/CI blockers (R1–R4, R6–R7, R9, R11–R13, R16) and restores the interrupt/CI path; **Phase 2** closes the P2 correctness/migration set (R5, R8, R10, R14–R15, R17–R20), followed by the combined-head R21 gate. Phase 2 is a required follow-up, not an optional deferral.

### Authorization and policy version

**R1 — Worker authority comes only from exact, currently valid parent approval.**
- Session/global/repo file allow rules may restrict or allow parent work, but must never authorize a remote worker call. A remote worker allow requires a protected worker grant naming parent session, worker, run, task, repo, tool/integration, capability, and operation, and must remain a subset of current parent/role/mode/repo ceilings. Missing or mismatched identity denies before side effects and never prompts implicitly on the worker's behalf.
- **Boundary / acceptance:** Using the production child hook and parent authorizer, a session-scoped `git:push` file allow denies both a control call and a call from a different worker/run/task/session, with zero parent grant requests. A correctly bound explicit worker grant remains the only path that can allow the call.
- **Verify:** extend `uce-04-production-worker-authorization.test.ts` and `uce-06-shared-parent-worker-authorization.test.ts`.

**R2 — Compound approvals revalidate every staged worker grant immediately before execution.**
- A compound shell invocation must recheck all staged grants against current parent authority before consuming any once grant or running the command. If any grant was revoked, reset, expired, or narrowed while another capability was pending, reject the whole invocation and emit no side effect.
- **Boundary / acceptance:** Approve capability A for a session, reset/revoke it while capability B is pending, then approve B once. The compound invocation denies, zero commands execute, and a later standalone invocation remains denied.
- **Verify:** extend `uce-04-production-worker-authorization.test.ts` and `uce-06-shared-parent-worker-authorization.test.ts`.

**R3 — Read-only role ceilings reject write-capable arguments, not only write subcommands.**
- The read-only shell classifier must only allow command forms whose complete argument surface cannot mutate files, permissions, configuration, or external state. Git and other allowlisted commands must reject output destinations, executable hooks/programs, and mutating option forms even when the subcommand name is nominally read-only.
- **Boundary / acceptance:** Under explicit implement mode, a read-only reviewer role still denies `touch`; `git diff --stat` is allowed; `git diff --output=<fixture>` and equivalent output-writing forms deny at the role ceiling before file creation.
- **Verify:** extend `uce-07-execution-mode-ceilings.test.ts` and `uce-security-review-pending-live-roles.test.ts`.

**R4 — Every role ceiling is enforced by central authorization and grant issuance.**
- The same role-to-ceiling mapping used by worker briefs must constrain central authorization and parent worker-grant issuance. `read-only` roles admit only read-only operations; `ordinary` custom roles must not receive or exercise `sensitive` capabilities such as `git:push`, `gh:write`, `env:deploy`, or `system:sudo`, even if requested and approved; only a profile explicitly classified as sensitive may carry those capabilities, still subject to every other ceiling.
- **Boundary / acceptance:** A production parent/worker probe with an ordinary role (`tester`) requests and receives approval for sensitive `git:push`/`gh:write`; both grant issuance and execution deny with a structured role-ceiling remedy. The same scope under a sensitive-permitting role follows normal approval.
- **Verify:** extend `uce-06-shared-parent-worker-authorization.test.ts` and `uce-07-execution-mode-ceilings.test.ts`.

**R5 — Policy revisions remain monotonic and stale workers recover through a valid update.**
- Same-session reconstruction or reload must not move a worker-observed policy version backward. Existing workers must remain on an increasing revision, or receive an explicit trusted synchronization epoch with reconnect semantics; a worker behind the current policy continues failing closed with `worker-policy-stale`, and the next valid policy update or reconnect unblocks it without unrelated state changes.
- **Boundary / acceptance:** Advance policy from version 1 to 2 with a repo deny, reconstruct the parent session, and synchronize an existing worker. The parent remains at a greater revision than 2, the worker accepts the next valid update, and no stale authority is used during the transition.
- **Verify:** extend `uce-05-live-policy-and-rejection-suppression.test.ts` and `worker-context-bootstrap.test.ts`.

### Recovery, takeover, and input provenance

**R6 — Approved parent takeover executes only the original operation scope.**
- Parent takeover approval must authorize a bounded execution carrying the original operation ID, repo, role, mode, tools, capabilities, and idempotency key. Delivering a prompt to an unrestricted parent turn is not sufficient. Success is recorded only after the scoped execution actually completes; a denied approval causes zero parent execution; retries/replays of the same approved request remain idempotent.
- **Boundary / acceptance:** A failed read-only worker operation is approved for takeover. The parent executor cannot perform operations outside the worker’s original tools/capabilities/repo. Denying takeover leaves execution count zero; approving once executes at most once and marks success only after completion.
- **Settled direction:** Use an operation-bound parent turn: the approved custom message carries the takeover request identity; `before_agent_start` binds that exact request to the run, and central authorization intersects every parent operation with the original scope until the takeover turn ends. Do not add a new executor/tool surface unless this direction cannot satisfy the acceptance criterion.
- **Verify:** extend `uce-08-bounded-worker-recovery.test.ts` and `lifecycle-plan.test.ts`; include a production executor path rather than only an injected replacement.

**R7 — Denials, cancellations, and nonretryable outcomes never retry as launch failures.**
- Classify worker outcomes with typed terminal denial/cancellation/nonretryable evidence. A declined transcript-inheritance prompt, explicit deny, user cancellation, hard-host block, ambiguous external mutation, and ordinary settled failure must not match launch-unavailable recovery or trigger another inheritance request/reroute. Wrapping text such as `Failed to launch step` must never override the typed outcome.
- **Boundary / acceptance:** With retries configured, declining transcript inheritance produces one prompt, zero retries, and zero parent reroutes; the same holds for cancellation and ambiguous mutation. Only a trusted pre-side-effect launch failure remains eligible for bounded retry.
- **Verify:** extend `uce-08-bounded-worker-recovery.test.ts` with classifier and production plan-step regressions.

**R8 — Takeover idempotency is unique per plan operation and stable across retries.**
- The operation identity used in a takeover idempotency key must include the durable plan identity when the operation is a plan step, plus the step's stable identity and failure equivalence class. Two plans using the same local step ID and same failure class must not share a key; retrying the same plan step/restarting the same operation must preserve the key.
- **Boundary / acceptance:** Two independent plans each with `step-1` and the same failure classification produce different takeover keys. Two retries of one plan step produce the same key and one execution.
- **Verify:** extend `uce-08-bounded-worker-recovery.test.ts` and `lifecycle-plan-reload.test.ts`.

**R9 — User-only workflow activation requires verified explicit user invocation.**
- Workflow activation must derive from the original untransformed user command or an explicit trusted user confirmation. An earlier input handler transforming ordinary text into `/skill:<user-only>` must not create an active workflow with `activatedBy: "user"`. Apply the same provenance rule to every user-only command/override predicate, not only skills.
- **Boundary / acceptance:** Through the real runner/input event path, a transform changes `ordinary question` into a user-only skill invocation; without an accepted confirmation the workflow remains locked. An accepted explicit user confirmation for the named skill activates only that named workflow; declining or lacking UI leaves it locked. An actual untransformed invocation follows the same explicit confirmation rule and never activates a different skill.
- **Settled direction:** Pi 1.10.0 does not expose untransformed text to later handlers. Require explicit user confirmation via `ctx.ui.confirm` for user-only workflow activation, and fail closed in headless/no-UI contexts with an instruction to invoke the workflow explicitly. Do not rely on extension or handler load order.
- **Verify:** extend `uce-12-workflow-skill-activation.test.ts` and `uce-09-delegation-and-workflow-compatibility.test.ts`.

**R10 — `/delegation direct` is consumed only by the next verified user turn.**
- The one-turn direct bypass must bind to a verified user input identity and be consumed only by that prompt. Extension-generated follow-ups, tool-result continuations, automatic continuations, and other synthetic prompts must not consume or inherit it; an intervening synthetic prompt leaves the pending bypass semantics explicit and deterministic.
- **Boundary / acceptance:** After `/delegation direct`, an installed-SDK `sendUserMessage` prompt with `source: "extension"` reports no direct bypass and leaves the user bypass unconsumed. The next verified user prompt consumes it exactly once.
- **Verify:** extend `orchestrator-delegation-runtime.test.ts`.

**R11 — Interrupt settlement is deterministic under asynchronous persistence and load.**
- On interrupt confirmation, the run must enter `interrupted` synchronously before any asynchronous usage capture or persistence. The supervisor must await and handle the interrupt callback rather than launch an un-awaited promise; usage-capture failure must not leave a run permanently `running` or produce an unhandled rejection. Settlement events must be published in a deterministic order relative to persisted status.
- **Boundary / acceptance:** Delay/reject usage capture during an interrupt and run the lifecycle interrupt test concurrently under load. The run reports `interrupted` within the confirmation contract, subsequent completion publishes exactly one `completed` settlement, and no unhandled rejection occurs.
- **Verify:** `node --test --test-concurrency=8 .pi/extensions/subagent/test/lifecycle-interrupt.test.ts`; repeat under stress and include a fault-injected usage-capture failure.

### Catalog, context, and skills

**R12 — Startup structural inventory includes tools registered by every loaded extension.**
- The parent structural inventory must be finalized only after manifest-loaded extensions finish their `session_start` registration, or be refreshed when tools register afterward. Bundled `web_search` and `web_fetch` must be structurally available in normal manifest order; an actually disabled/unregistered integration remains structurally unavailable.
- **Boundary / acceptance:** Load the real orchestrator and web-search extensions in manifest order, emit `session_start`, and verify both web tools are present and dispatchable rather than `parent:integration-unavailable`. A disabled-integration fixture remains absent with a user activation remedy.
- **Verify:** extend `web-search.test.ts` and `uce-14-deterministic-catalog.test.ts`.

**R13 — Structurally inaccessible capabilities are hidden from the model-facing catalog.**
- Structural filtering must apply to the tool schemas exposed to the model, not only to runtime policy ceilings and `/permissions` text. Temporarily denied/granted but structurally eligible entries keep stable schema bytes/order and change only through runtime policy/deltas; a grant never reveals a structurally filtered entry. `/permissions list`/`explain` must still show the user the reason and activation path.
- **Boundary / acceptance:** With a registered tool whose integration is structurally disabled, the actual host model tool catalog and codemode/tool-search surfaces omit it while `/permissions explain` shows the activation remedy. A later temporary deny preserves schema bytes/order and denies at runtime. The catalog structure version increments only on a genuine availability change.
- **Settled direction:** Withhold structurally unavailable tools in their owning extensions (covering direct, `codemode`, and `deferred` exposure) and filter direct/model-only declarations through `before_agent_start.systemPromptOptions.selectedTools`. Do not re-register foreign tools as `hidden` and do not rely on `setActiveTools` alone for codemode/deferred tools.
- **Verify:** extend `uce-14-deterministic-catalog.test.ts`, `codemode-catalog.test.ts`, and `orchestrator-policy.test.ts`; assert against the real host tool list, not only a module-local serialized string.

**R14 — Catalog rebuilds preserve pending context updates.**
- A non-compaction structural rebuild must not silently drop undelivered mode/permission/skill/worklog/progress updates. Rebase pending updates onto the new structure version or republish authoritative producer snapshots; changed state must still produce exactly one deliverable delta and unchanged state none.
- **Boundary / acceptance:** Publish an active skill delta, rebuild for a catalog structure-version change before delivery, and flush. Either the pending delta is delivered against the new structure version or an authoritative replacement is delivered; the resulting state matches the producer and no silent loss occurs.
- **Verify:** extend `context-delta-delivery.test.ts` and `orchestrator-context-deltas.test.ts`.

**R15 — Each permission transition has a distinct delta identity.**
- Delta identity must include the policy revision or unique transition identity, not only the rule ID/state. Restrict → reset → restrict for the same rule must emit a new delta for the final restriction so model-visible state cannot remain stale. Duplicate delivery of the same transition must still be suppressed.
- **Boundary / acceptance:** Restrict rule X, reset X, restrict X again. Delivery counts are one delta per changed state (`1, 1, 1`), the last delta describes the restriction, and replaying the same transition ID is suppressed.
- **Verify:** extend `context-delta-delivery.test.ts` and `orchestrator-context-deltas.test.ts`.

**R16 — Locked user-only skill denials use the structured rejection contract.**
- A locked-skill denial must return structured `source: "workflow"` (or the correct decision source), `decidedBy`, `retryable: false`, `remedy`, and a stable secret-free `equivalenceKey`; it must be recorded in the rejection log and pass through duplicate suppression. Equivalent repeated attempts in the same scope produce one visible rejection plus a recorded suppression count, with no reroute.
- **Boundary / acceptance:** Two equivalent attempts to read/invoke a locked skill through direct and codemode paths produce one structured visible rejection and one suppression count; changing workflow/skill/scope is evaluated independently.
- **Verify:** extend `uce-05-live-policy-and-rejection-suppression.test.ts` and `uce-12-workflow-skill-activation.test.ts`.

**R17 — Production skill selection uses real typed triggers and eligibility.**
- The production worker skill registry must populate typed triggers and eligibility metadata from trusted skill descriptors, and selection/loading must enforce execution mode, role, repo, and user-only restrictions without an injected test registry. Agent load-by-reference and role-default mounting must continue to work only for eligible skills and never change an authorization decision.
- **Boundary / acceptance:** Through the production registry, an eligible implementation trigger selects an agent-loadable skill; an ineligible mode/role/repo rejects or excludes it; a matching user-only skill remains locked; explicit loading still denies ineligible targets. No skill load changes authorization.
- **Settled direction:** Populate production descriptors from a reviewed static mapping keyed by exact canonical skill ID for the in-repo skills. Do not add a new user/repo metadata DSL; unmapped skills remain explicit or role-default only and are never automatically selected.
- **Verify:** extend `uce-11-skill-selection.test.ts` and `uce-11-skill-mounting.test.ts` with real production descriptors, not only injected registries.

### Usage and migration

**R18 — Usage reconciliation preserves ranges across dominance branches.**
- Reconciling a complete RPC usage snapshot with a transcript observation of the same attempt must retain the authoritative transcript `fromLine`/`toLine` even when one side dominates numerically. Reconciliation followed by attribution must charge a shared range once.
- **Boundary / acceptance:** Reconcile a complete snapshot that dominates a cost-less transcript, then attribute a second observation of the same file/range. Total cost and turns equal one attempt, not two; resumed/inherited ranges remain deduplicated.
- **Verify:** extend `usage.test.ts` and `runtime-usage-accounting.test.ts`.

**R19 — Invalid prompt buckets cannot produce numeric derived prompt metrics.**
- Preserve known baselines separately from metric completeness. If any contributing input/cache-read/cache-write bucket is invalid, derived `promptTokens` and `cacheHitRate` are `unknown` (`null`) rather than a number computed from a mix of valid and invalid buckets; known independent output/cost values remain visible.
- **Boundary / acceptance:** An accumulator with a valid first turn and a second turn reporting invalid `cacheRead` returns `promptTokens: null` and `cacheHitRate: null`, retains known independent metrics, and emits an incomplete-accounting warning. Fully valid buckets still compute the ratio; missing fields never become zero.
- **Verify:** extend `usage.test.ts`, `runtime-usage-reporting.test.ts`, and `session-cost-usage.test.ts`.

**R20 — Migration warning, report, and conversion use one effective legacy configuration.**
- The migration report must resolve legacy parent configuration through the same accessor used by warnings and conversion, including injected configuration used by host tests. Report entries, warnings, and converted rules must agree on which `PI_ALLOW_CAPABILITIES` values are present and inert.
- **Boundary / acceptance:** With an injected accessor returning `git:push`, the public policy session warns about `git:push` and the migration report lists `git:push` as present rather than `PI_ALLOW_CAPABILITIES: absent`. Wildcard `*` is reported but never auto-converted.
- **Verify:** extend `uce-17-migrate-ambient-authority.test.ts` and `uce-18-pre-cleanup-integrated-validation.test.ts`.

**R21 — The combined remediation head passes the full gate with every check executed.**
- The pushed head must pass every required repository check, including the full quality gate, branch-base verification, and the subagent suite under CI concurrency. No check may be skipped because an earlier step failed; the interrupt regression must pass without relying on widened timeout windows.
- **Boundary / acceptance:** CI on the exact head SHA reports all checks green and executed; `node tools/quality-gate.mjs --stage final_gate --keep-going --no-cache` and `node tools/branch-base.mjs` exit 0 locally; `git diff --check` is clean.
- **Verify:** manual observation of the PR checks on the exact head SHA plus the commands in **Verification** below.

## Non-goals

- No UCE-19 legacy-path deletion or UCE-20 post-cleanup acceptance run.
- No new capability IDs, policy DSL, permission file format, workflow store, accounting store, or second authorization owner.
- No general sandbox guarantee, real credentials, real Jira/external mutations, live provider cache thresholds, or assumptions about parent/worker cache sharing.
- No unrelated cleanup or feature work; do not weaken any UCE Q requirement to make a test pass.
- No production release/tag cut in this remediation. Completing the dev→main migration release, adding the breaking-change `CHANGELOG.md` entry, and recording an independent GitHub review are release/process follow-ups after these fixes are green (the changelog entry may land here if the release owner prefers).

## Constraints

- Work on `feat/uce`; never on `main` or another unmerged feature branch. Verify with `node tools/branch-base.mjs`.
- Preserve existing user workflows and public shapes, strict ESM loading, zero import-time side effects, cross-extension imports through `orchestrator/events.ts`, and current todo/ticket/run/plan/worklog record ownership.
- All regressions must be deterministic and offline, with synthetic secrets, fixture workers/clients, fixed clocks/seeds, and mocked side effects. Record unrun manual/live checks as `not_run`.
- Add regressions first and confirm they fail for the reviewed reasons at `2fa9b9c` before fixing. Do not replace a real-boundary regression with a mock-only test or merely widen timing windows.
- Keep fixes at the existing owners: central authorization/policy files for R1–R5/R15/R16/R20, subagent recovery/settlement/plan state for R6–R8/R11/R18–R19, input/workflow/delegation runtime for R9–R10, catalog/context runtime and web-search registration for R12–R15, and worker skill registry for R17.

## Settled decisions and assumptions

- **Agreed:** These findings are regressions against the existing UCE Q1–Q29 contracts, not new architecture. The existing central authorization engine remains the sole decision owner; worker briefs, skill metadata, prompts, and transformed input may restrict or request, never grant.
- **Agreed:** Structural availability and temporary restrictions stay separate: structural filtering controls the catalog, while temporary restrictions use runtime deltas without rewriting schemas.
- **Settled — takeover (R6):** Use an operation-bound parent turn bound by `before_agent_start` and enforced by the central policy intersection. No new executor tool unless this direction fails its acceptance criterion.
- **Settled — provenance (R9):** Require explicit user confirmation for user-only workflow activation and fail closed without UI; do not rely on handler order or introduce an upstream Pi dependency for this remediation.
- **Settled — model-facing catalog (R13):** Structurally unavailable tools are withheld by their owning extensions, with `before_agent_start.selectedTools` filtering direct/model-only declarations. Do not re-register foreign tools as `hidden` or add a central registration wrapper.
- **Settled — production skills (R17):** Use a reviewed static mapping keyed by exact canonical in-repo skill ID for triggers/eligibility; no new metadata DSL.
- **Settled — delivery:** Phase 1 (R1–R4, R6–R7, R9, R11–R13, R16) restores the P1/CI blockers; Phase 2 (R5, R8, R10, R14–R15, R17–R20) follows on the same `feat/uce` branch before merge, then R21 verifies the combined head. Do not split the P2 set into a deferred follow-up spec.
- **Assumption / hard boundary:** Pi remains at the installed supported API surface (`1.10.0`); do not modify Pi itself or expand into central wrappers/new executors/upstream changes. If a settled direction cannot meet its acceptance criterion within that boundary, stop and report the specific blocker rather than silently widening the implementation.
- **Release follow-up:** The migration release has not been cut, `CHANGELOG.md` has no UCE entry at `2fa9b9c`, the PR has no recorded GitHub review, and UCE-19 remains blocked. These do not change the technical requirements here, but they remain required before the release/UCE-19 sequence; the release owner and changelog placement remain operational choices.

## Acceptance criteria summary

- [ ] R1–R4: worker file rules, compound revocations, read-only argument checks, and all role ceilings deny or allow through one central decision with no parent/worker bypass.
- [ ] R5–R8: policy revisions are monotonic; takeover is scoped and idempotent; denied/nonretryable outcomes never retry; independent plans do not collide.
- [ ] R9–R11: user-only activation and `/delegation direct` require verified user provenance; interrupt settlement is ordered, fault-safe, and deterministic under concurrency.
- [ ] R12–R15: startup catalog includes late-built-in tools, hides structurally inaccessible schemas, preserves pending deltas across rebuilds, and emits one delta per permission transition.
- [ ] R16–R17: locked-skill denials are structured and suppressed; production skill selection enforces real typed eligibility.
- [ ] R18–R20: usage ranges remain deduplicated, invalid prompt buckets stay unknown, and migration report/warnings/conversion agree.
- [ ] **Phase 1:** R1–R4, R6–R7, R9, R11–R13, R16 are fixed and their focused regressions pass.
- [ ] **Phase 2:** R5, R8, R10, R14–R15, R17–R20 are fixed on the same branch and their regressions pass.
- [ ] R21: on the exact combined remediation head, every PR check runs and passes, including the full quality gate and `Branch base`; no downstream step is skipped.

## Verification

Run focused suites from the repository root after adding the regressions. The exact list may include new focused test files, but must include the existing owners:

```sh
git rev-parse HEAD
node tools/branch-base.mjs

node --test \
  .pi/extensions/subagent/test/uce-04-production-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-05-live-policy-and-rejection-suppression.test.ts \
  .pi/extensions/subagent/test/uce-06-shared-parent-worker-authorization.test.ts \
  .pi/extensions/subagent/test/uce-07-execution-mode-ceilings.test.ts \
  .pi/extensions/subagent/test/uce-08-bounded-worker-recovery.test.ts \
  .pi/extensions/subagent/test/uce-09-delegation-and-workflow-compatibility.test.ts \
  .pi/extensions/subagent/test/uce-11-skill-selection.test.ts \
  .pi/extensions/subagent/test/uce-11-skill-mounting.test.ts \
  .pi/extensions/subagent/test/uce-12-workflow-skill-activation.test.ts \
  .pi/extensions/subagent/test/uce-14-deterministic-catalog.test.ts \
  .pi/extensions/subagent/test/uce-17-migrate-ambient-authority.test.ts \
  .pi/extensions/subagent/test/uce-18-pre-cleanup-integrated-validation.test.ts

node --test \
  .pi/extensions/subagent/test/context-delta-delivery.test.ts \
  .pi/extensions/subagent/test/orchestrator-context-deltas.test.ts \
  .pi/extensions/subagent/test/orchestrator-delegation-runtime.test.ts \
  .pi/extensions/subagent/test/orchestrator-policy.test.ts \
  .pi/extensions/subagent/test/lifecycle-plan.test.ts \
  .pi/extensions/subagent/test/lifecycle-plan-reload.test.ts \
  .pi/extensions/subagent/test/usage.test.ts \
  .pi/extensions/subagent/test/runtime-usage-accounting.test.ts \
  .pi/extensions/subagent/test/runtime-usage-reporting.test.ts \
  .pi/extensions/subagent/test/session-cost-usage.test.ts \
  .pi/extensions/subagent/test/web-search.test.ts

node --test --test-concurrency=8 \
  .pi/extensions/subagent/test/lifecycle-interrupt.test.ts

node tools/quality-gate.mjs --stage final_gate --keep-going --no-cache
git diff --check
git status --short
```

Manual confirmation after the final run:

1. Open the PR checks on the exact pushed head SHA and confirm `checks` is green with zero skipped steps and `Branch base` executed.
2. Confirm the final diff contains no edits to `docs/specs/2026-12-22-unified-capability-execution-and-context-architecture.md` that change Q requirements, no secrets, and no out-of-scope UCE-19 cleanup.
3. Record the independent review identity/result on the PR and note any live/remote checks as `not_run`.

For this spec-only change, verification is limited to coverage/contradiction review, `git diff --check`, and `git status --short`; no code, tests, tickets, commits, or production changes are made here.
