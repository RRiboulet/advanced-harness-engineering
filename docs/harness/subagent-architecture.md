# Subagent extension architecture and ownership

The architectural guardrail for `.pi/extensions/subagent/` is
[`tools/subagent-architecture.mjs`](../../tools/subagent-architecture.mjs),
exercised by `.pi/extensions/subagent/test/architecture.test.ts` (discovered by
the normal **Suite** command) and by:

```bash
node tools/subagent-architecture.mjs
node tools/subagent-architecture.mjs --json
```

It enforces four rules over production files (tests and fixtures excluded):

- **import-cycle** — cycles including type-only imports and re-exports.
- **entry-point-import** — no internal module may import `index.ts` (including
  type-only imports and re-exports).
- **forbidden-domain-edge** — internal imports must follow the allowed domain
  graph below (type-only imports and re-exports included).
- **direct-lifecycle-write** — direct run-status writes only in the lifecycle
  owner, and direct plan/step-status writes only in the planning owner, where
  statically detectable.

The migration baseline is
[`tools/subagent-architecture.baseline.json`](../../tools/subagent-architecture.baseline.json).
Every existing violation is recorded individually with its rule, key, file,
location and description. New violations fail even if the total count stays the
same or falls; stale entries also fail so the list only shrinks. The baseline
must be empty when the refactor finishes.

## Allowed edges

Modules are classified by path/name by `classifyModule` in the checker. Lower
layers may not depend on higher layers; unknown new modules default to
`runtime`. If a new module genuinely belongs to another layer, name it with the
corresponding pattern or update the checker and this document together.

| Domain | Current / pattern examples | May import internally |
|---|---|---|
| `contracts` | `contracts.ts`, `contracts/*`, `types.ts`, `*-types.ts` | `contracts` |
| `domain` | `plan.ts`, `planning/*`, `worker-authorization.ts`, `worker-brief.ts`, `handoff.ts`, `report.ts`, `usage.ts`, `recovery.ts`, `turn-budget.ts`, `shell.ts`, `domain/*` (including `parent-tool-runtime.ts`, `status-limits.ts`, `worker-launch.ts`, `handoff-session.ts`, `run-text.ts`) | `contracts`, `domain` |
| `infrastructure` | `rpc-supervisor.ts`, `rpc/*`, `persist*.ts`, `persistence/*`, `storage*.ts`, `store*.ts` | `contracts`, `domain`, `infrastructure` |
| `presentation` | `cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts`, `status.ts`, `attach-cli.ts`, `presentation/*` (including `run-view.ts`, `status-widget-controller.ts`, `wait-abort-messages.ts`), `views/*` | `contracts`, `domain`, `presentation` |
| `runtime` | `configuration.ts`, `lifecycle*.ts`, `lifecycle/*`, `schedul*.ts` (including `scheduler.ts`), `scheduling/*`, `queue*.ts`, `runtime*.ts`, `runtime/*`, `registry*.ts`, `planning-execution.ts`, `worker-owner.ts`, `waiter*.ts`, `notification*.ts`, and unclassified modules (including `worker-options.ts`, `worker-skills.ts`) | `contracts`, `domain`, `infrastructure`, `runtime` |
| `adapters` | `tools*.ts`, `tool-*.ts`, `adapter*.ts`, `adapters/*`, `commands*.ts` | `contracts`, `domain`, `presentation`, `runtime`, `adapters` |
| `composition` | `index.ts`, `bootstrap*.ts` (including `bootstrap/child.ts` and `bootstrap/parent.ts`), `composition*.ts`, `extension*.ts`, `register*.ts`, `bootstrap/*`, `composition/*` (including `compatibility.ts`, `inspector-coordinator.ts`, `parent-commands.ts`, `parent-renderers.ts`, `parent-tool-runtime.ts`) | all domains |

Special rules:

- `index.ts` is the extension entry point and must not be imported by any other
  production module. It is the composition root and is allowed to import every
  layer.
- The owned status-write boundaries are:
  - lifecycle owner: `lifecycle.ts`, `lifecycle-*.ts`, `run-lifecycle*.ts`, or
    `lifecycle/*.ts` — owns `RunRecord.status` transitions.
  - planning owner: `plan.ts`, `plan-*.ts`, `run-plan*.ts`,
    `planning/*.ts`, or `plan/*.ts` — owns `PlanRecord.status` and
    `PlanStepState.status`.
  - New runtime owners that coordinate run transitions must name the status
    change through the lifecycle service; runtime pause/cleanup owners may call
    `lifecycle.fail`, `lifecycle.cancel` or `lifecycle.interrupt` but must not
    assign `run.status` themselves.
- Imports of external packages and of the orchestrator's shared boundary
  (`../orchestrator/events.ts`, plus the existing pure
  `../orchestrator/skipped-tests.ts` helper) are not subagent-internal edges.

Current baseline exceptions: **zero after SUB-11** (held through the SUB-14
decomposition correction). SUB-09 moved every run-status transition into the
lifecycle owner (`lifecycle.ts`); SUB-11 moved the last two direct
plan-step-status writes out of the entry point into `plan.ts`
(`cancelPreparedPlanStep` and `abandonQueuedPlanStep`); SUB-13 moved the tool,
management-tool, command and shortcut handlers into `adapters/*` behind narrow
runtime-operation contracts; SUB-14 reduced `index.ts` to a 91-line composition
entry point and replaced the broad 3,704-line `bootstrap/parent.ts` factory with
composition wiring plus narrow runtime/presentation owners. The decomposition
adds no violations (103 production files, 422 internal edges, empty baseline).

SUB-03 removed the earlier `cards.ts -> index.ts` type-only cycle/entry import
and the `attach-cli.ts`/`inspector.ts -> rpc-supervisor.ts` type-only
presentation→infrastructure edges by moving the shared types to their contract
owners below.

## Vendor attribution

The subagent extension is vendored from
[`mitsuhiko/agent-stuff`](https://github.com/mitsuhiko/agent-stuff)
(`extensions/subagent.ts`), upstream `mitsupi v1.6.0`, commit `0865c84`, with
the local patches recorded across this architecture and the parent tool
contracts in [`subagents.md`](subagents.md). The old monolithic patch history
is superseded by the named owners below; attribution and the invariants remain
required.

## Domain contracts and named owners

- **Entry and parent composition** — `index.ts` registers the shared attach
  flag, selects attach/child/parent registration at factory invocation and
  re-exports the compatible public surface (under 100 lines). `bootstrap/parent.ts`
  is ≤500 lines of composition and registration wiring only: it reads
  construction-time configuration, constructs one instance of each owner below,
  registers renderers/events/tools/commands and exposes compatibility test
  hooks. It owns no mutable runtime collections and defines no runtime helpers.
  `bootstrap/child.ts` owns the worker-only registration path (enforcement,
  context-delta runtime, launch environment cleanup, per-child delta and
  consumed-grant records). `composition/compatibility.ts` owns the `__test__`
  object; `composition/inspector-coordinator.ts` owns the active/suspended
  inspector and worker-UI prompt lock/release state; `composition/parent-commands.ts`,
  `composition/parent-renderers.ts` and `composition/parent-tool-runtime.ts`
  register the thin command/shortcut, renderer and tool adapters.
- **RPC contract and owners** — `contracts/rpc.ts` owns the serializable
  `RpcStreamEvent` and activity phase/scope contracts; presentation
  (`attach-cli.ts`, `inspector.ts`) imports only the contract.
  `rpc-supervisor.ts` is the compatibility facade re-exporting the original
  public types, `defaultSpawnRpc`, `createChildActivityTracker`,
  `clampUiPromptText` and `startRpcWorker`. The implementation is split by
  responsibility under `rpc/`:
  - `rpc/messages.ts` — worker/RPC message and callback contracts.
  - `rpc/jsonl-transport.ts` — strict LF-only JSONL framing, stdin writes,
    pending-command correlation and command timeouts.
  - `rpc/stream-journal.ts` — record-envelope validation, streaming-secret
    suppression, sequence/timestamps, observer events and `stream.jsonl`
    draining.
  - `rpc/process-lifetime.ts` — spawn, detached process-group ownership,
    termination escalation, cleanup timers and cleanup reports.
  - `rpc/activity-tracker.ts`, `rpc/activity-summary.ts`,
    `rpc/shell-command-classification.ts`, `rpc/shell-mutation-paths.ts`,
    `rpc/git-snapshot.ts` and `rpc/paths.ts` — worker activity evidence,
    shell/git mutation attribution and settled summary merging.
  - `rpc/usage-tracker.ts` — assistant/nested/aggregate usage and turn count;
    `rpc/owned-termination.ts` and `rpc/record-values.ts` — owned process
    cleanup and defensive record readers.
  - `rpc/failure-state.ts` — startup/running failure metadata and rejection
    flags; `rpc/worker-security-channel.ts` — protected worker authorization
    and live policy-sync channel; `rpc/ui-prompt-bridge.ts` — non-protected UI
    prompts and prompt clamping.
  - `rpc/message-handler.ts` — record routing and transient phase/tool/prompt
    visibility state.
  - `rpc/settlement.ts` — once-only settlement gate and outcome payload
    construction; `rpc/worker-coordinator.ts` composes one worker's owners and
    returns its `RpcWorkerHandle`.
  Settlement outcomes are reported to the parent through `onSettled`,
  `onUnexpectedExit` and `onInterrupted`; the RPC tree never mutates run
  status, which remains owned by `lifecycle.ts` (via the injected callbacks in
  `runtime/run-rpc-event-handlers.ts` and `runtime/run-settlement.ts`).
- **Run identity/lifecycle/worker ownership** — `domain/run.ts` owns
  `RunRecord`, `RunStatus`, `DeliveryState`, `RunActivity`, `ChildResult` and
  the pure status predicates `isTerminal` (wait completion) and `holdsChild`
  (worker may still exist). `registry.ts` tracks run identity
  (`id -> RunRecord`) per parent instance; `runtime/plan-registry.ts` owns the
  analogous plan coordination map. `lifecycle.ts` is the single validated
  transition service and the only owner of `RunRecord.status` mutation; it
  exposes wait-completion and settled-run answers separately.
  `worker-owner.ts` owns live RPC handles, resume transcript claims and
  transcript/run-dir occupancy, and exposes worker occupancy separately so an
  interrupted wait result is not confused with a free worker slot or
  transcript. `status.ts` remains the display classifier and re-exports the
  pure predicates for compatibility. Presentation (`cards.ts`) imports the
  type contract directly rather than the entry point.
- **Waiters and notifications** — `waiters.ts` owns pending run/plan/session-end
  wait registrations and wait promise resolution (`waitForRunsSettled`,
  `waitForPlanSettled`, `notifyRunWaiters`, `notifyPlanWaiters`,
  `endAllWaiters`), preserving overlap, timeout, abort and end semantics.
  `notifications.ts` owns completion-delivery claims and suppression
  (`RunRecord.deliveryState`, pending-turn ids, operational-warning dedup) and
  once-only run/plan/snapshot announcements plus completion messages and review
  entries through injected side effects. Both observe lifecycle transitions and
  never mutate `RunRecord.status` or `PlanRecord.status`; parent composition
  supplies persistence, widget refresh, event-host and formatting callbacks and
  the lifecycle transition happens before notifying them. Interrupt ordering
  remains: the RPC prompt result precedes status transition, announcement reset,
  persistence, snapshot and widget refresh; interrupt settlement precedes
  persistence, announcement, waiter resolution and widget refresh in that order.
  `presentation/wait-abort-messages.ts` formats aborted wait errors from
  read-only run/plan lookups.
- **Planning and scheduling** — `plan.ts` owns `PlanRecord`, step/attempt and
  failure-policy contracts and every pure dependency/reconciliation/abandonment
  rule (`buildPlan`, readiness, settlement, failure policy, retries,
  cancellation, `reconcilePlan`, `cancelPreparedPlanStep`,
  `abandonQueuedPlanStep`). `planning-execution.ts` owns runtime plan execution
  coordination behind injected run, notification, role-check and takeover
  ports; it never writes step status directly and does not import RPC/process
  transport. `scheduler.ts` owns queue/concurrency decisions for one runtime
  instance around the narrow `WorkerTransport` contract from
  `domain/worker-transport.ts`. `runtime/plan-run-builder.ts` builds plan-step
  run records and narrows retry scope; `runtime/plan-run-views.ts` resolves
  plan runs and syncs derived usage for read-only views.
- **Worker launch and execution** — `worker-authorization.ts` owns the single
  immutable per-launch `WorkerLaunchDecision` (role, mode, effective tools and
  integrations, capability ceiling, policy fingerprint, brief inputs and fresh
  grant) plus the two artifact builders that consume it;
  `domain/parent-tool-runtime.ts` owns the narrow tool adapter contract and
  outcome shapes (re-exported by `adapters/tool-runtime.ts`);
  `domain/worker-launch.ts` owns recorded worker-profile/tool/capability
  resolution, prepared-decision consumption and brief preparation/writes;
  `domain/handoff-session.ts` owns inheritance-justification capture and handoff
  session preparation; `worker-skills.ts` owns exact skill catalog construction
  and selection; `worker-brief.ts` owns the final brief shape and last-mile
  redaction; `worker-options.ts` owns pure role/tool/skill/capability input
  sanitization, `ROLE_BASELINE_SKILLS` and the shared role normalizer;
  `handoff.ts` owns session-handoff contracts. `rpc/worker-coordinator.ts`
  composes live worker handles with the `rpc/*` owners behind
  `rpc-supervisor.ts`'s compatible exports. The child bootstrap parses the
  serialized launch record and enforces its role/tool/capability ceilings
  independently instead of trusting either parent artifact.
  `rpc/worker-transport.ts` is the concrete RPC transport adapter;
  `runtime/run-preparation.ts` owns prepared launch decisions and run
  directories/brief/handoff setup; `runtime/run-launch-service.ts` validates
  and creates standalone/recovery/resume attempts and hands them to the shared
  scheduler; `runtime/run-launch-executor.ts` submits a prepared run through the
  RPC transport with its child argv/env; `runtime/run-rpc-event-handlers.ts`
  routes supervisor callbacks into readiness, activity, stream fan-out and
  settlement owners; `runtime/run-cancellation.ts` and `runtime/run-settlement.ts`
  own cancellation/shutdown cancellation and terminal finalisation.
- **Wait, control and recovery operations** — `runtime/run-wait-status-operations.ts`,
  `runtime/run-control-operations.ts`, `runtime/resume-operations.ts`,
  `runtime/clean-operations.ts` and `runtime/parent-launch-operation.ts` are
  the narrow parent operations behind the tool adapters; they coordinate
  owners but do not mutate status directly. `runtime/failure-recovery.ts` owns
  failure classification, standalone retry claims and bounded retry/takeover
  handoff. `runtime/parent-takeover.ts` owns takeover claims, deferred delivery
  and completion updates; `runtime/role-check.ts` publishes the parent
  role-enabled check.
- **Session, event and subscription state** — `runtime/session-coordinator.ts`
  owns the per-instance session context, shutdown latch, parent execution mode,
  current-session run ids and one-shot index reload/normalization/GC sequence.
  `runtime/session-events.ts` registers the pi session/agent events and
  sequences owner callbacks; `runtime/dispatch-events.ts` owns the
  `orchestrator:subagentDispatch` handler. `runtime/stream-subscriptions.ts`
  owns per-run RPC stream listener sets. `runtime/management-tool-exposure.ts`
  owns the active-tool snapshot and management-tool exposure memo.
- **Configuration and pure helpers** — `configuration.ts` owns environment reads,
  parent configuration snapshots, child launch environment latch/cleanup, model
  selection environment precedence and worker-extension parsing. Reads happen at
  extension construction or launch time, never at import time; explicit env
  parameters let isolated instances in one process keep independent values.
  `turn-budget.ts` owns turn-budget parsing, margin application and resolution;
  `domain/status-limits.ts` owns shared stall defaults; `domain/run-text.ts`
  owns run text sanitization, assistant text extraction and bounded output
  truncation (`truncateToolText`, re-exported by `presentation/run-view.ts`);
  `runtime/helpers.ts` owns attach/flag parsing, wait bounds, tool-exposure
  selection, refresh timers, cwd/path validation and child-session discovery.
- **Recovery contracts** — `recovery.ts` owns failure classification, failure
  metadata and bounded parent-takeover request/state contracts.
- **Persistence** — `persistence/coordinator.ts` owns session index paths
  (canonical `subagents/<sessionId>/` plus legacy `tmux-subagents/<sessionId>/`
  fallback), serialization, one ordered write chain replacing `runs.json` then
  `plans.json`, one-shot reload sequencing (plans, then runs, then the
  reconciliation callback) and expired run-directory GC. The runtime supplies
  live run/plan getters and restore callbacks; records stay owned by the
  lifecycle/planning owners. Persist-time plan usage sync stays in `plan.ts`,
  and plan reconciliation stays in `plan.ts` (`reconcilePlan`).
- **Presentation and runtime operations** — `presentation/run-view.ts` owns
  read-only run/plan summary and list-row formatting; `status.ts` owns only
  display classification (the lifecycle/child predicates live in `domain/run.ts`);
  `presentation/status-widget-controller.ts` owns display classifier state,
  row ordering, widget installation/rendering ticker and TUI-only guards;
  `runtime/run-usage-capture.ts` owns transcript usage capture;
  `cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts` and
  `attach-cli.ts` consume immutable snapshots and route actions through runtime
  callbacks. Plan usage synchronization happens in the runtime before a view is
  rendered, not inside a view. No shared writable runtime bag, catch-all
  contracts module or internal event bus is introduced by these contracts.
- **Bootstrap** — `bootstrap/child.ts` owns the worker-only registration path;
  `bootstrap/parent.ts` is composition/registration wiring only;
  `composition/compatibility.ts` owns the `__test__` compatibility object.
  `index.ts` is the composition entry point: it registers the shared attach
  flag, selects attach/parent/child registration when the factory runs and
  re-exports the compatible public surface. Selection happens at factory
  invocation, preserving environment-read timing and import purity.
- **Tool and command adapters** — `domain/parent-tool-runtime.ts` owns the narrow
  `SubagentToolRuntime` contract and its outcome shapes (compatibility
  re-export: `adapters/tool-runtime.ts`). The tool definitions live in
  `adapters/subagent-tool.ts`, `adapters/wait-tool.ts`,
  `adapters/status-tool.ts`, `adapters/cancel-tool.ts`,
  `adapters/interrupt-tool.ts`, `adapters/resume-tool.ts` and
  `adapters/clean-tool.ts`, composed by `adapters/management-tools.ts`; they
  validate/translate parameters and render read-only views or outcomes, and
  never schedule, persist, mutate run/plan status or install TUI components.
  `adapters/command-runtime.ts` owns the narrower `SubagentCommandRuntime`
  contract used by `adapters/commands.ts` for `/subagent-inspect` and `alt+s`.
  `composition/parent-tool-runtime.ts` composes the runtime operations and
  management definitions and `bootstrap/parent.ts` registers them; the
  registered tool names, descriptions, schemas, management exposure, commands
  and shortcuts remain unchanged.

## Mutable collection ownership

Ownership is per runtime instance where possible; there is no module-level
writable runtime bag. `bootstrap/parent.ts` owns no mutable collections:
every collection below lives in a named owner created once per extension load.

- **Run identity** (`registry.ts`): the `id -> RunRecord` map per parent
  instance; the test hook receives its compatibility `records` Map.
- **Plan identity** (`runtime/plan-registry.ts`): the `id -> PlanRecord` map per
  parent instance; the test hook receives its compatibility `records` Map.
- **Run lifecycle** (`lifecycle.ts`): validates and mutates `RunRecord.status`
  for start, interrupt/re-prompt, terminal settlement, failure, cancellation
  and reload recovery. Waiters and notifications observe these transitions
  through their own owners without mutating run status.
- **Waiter state** (`waiters.ts`): `settleWaiters`, `planWaiters` and
  `endWaiters` maps/sets plus pending wait promise registration, cleanup and
  abort/timeout/end handling. This owner does not write `RunRecord.status`,
  `PlanRecord.status` or `deliveryState`; release decisions are delegated to the
  notification owner with the current waiter-hold answer.
- **Notification state** (`notifications.ts`): pending delivery claims
  (`RunRecord.deliveryState`), `pendingNotificationIds`, `agentBusy` turn
  suppression, `operationalWarningKeys`, `announcedRuns` and `announcedPlans`.
  It owns completion messages/review entries and run/plan/snapshot event
  publication, and never mutates run or plan status.
- **Worker/transcript ownership** (`worker-owner.ts`): `rpcHandles` (live RPC
  handles), `reservedResumes` (transcript claims while a resume starts), and
  transcript/run-dir occupancy queries (`runDirOwnsLiveTranscript`, occupancy
  answers).
- **Session state** (`runtime/session-coordinator.ts`): `sessionContext`,
  `shuttingDown`, `parentExecutionMode` and `currentSessionRunIds`, plus the
  one-shot reload sequence and GC trigger.
- **Status widget state** (`presentation/status-widget-controller.ts`):
  `statusStates`, `widgetTui`, `widgetTimer`, `widgetTimerIntervalMs`,
  `spinnerTick`, `statusUi` and `widgetInstalled`.
- **Parent takeover** (`runtime/parent-takeover.ts`): `takeoverClaims` and
  `pendingParentTakeoverDeliveries`.
- **Failure recovery** (`runtime/failure-recovery.ts`): `standaloneRetryClaims`.
- **Stream subscriptions** (`runtime/stream-subscriptions.ts`): per-run
  listener sets.
- **Prepared launch decisions** (`runtime/run-preparation.ts`): the per-run
  `preparedDecisions` map handed from brief construction to launch.
- **Management exposure** (`runtime/management-tool-exposure.ts`): the
  per-instance `appliedManagementExposure` memo and
  `managementToolsRegistered` latch.
- **Inspector/UI prompts** (`composition/inspector-coordinator.ts`):
  `activeInspector`, `suspendedInspector`, `pendingWorkerUiPrompts`,
  `uiPromptLock` and `uiPromptReleases`.
- **Scheduling / launch queue** (`scheduler.ts`): `launching` and
  `inFlightDrains` sets for one scheduler instance. `planning-execution.ts`
  owns no mutable collections: it reads the runtime-owned plans/runs and
  coordinates through injected ports.
- **Plans** (planning domain `plan.ts`): `PlanRecord` objects and their
  `steps`, `runIds`, derived usage and status transitions; the runtime's
  `runtime/plan-registry.ts` map is the coordination handle, while waiter and
  announcement state live in `waiters.ts` and `notifications.ts`.
- **Persistence / sequencing** (`persistence/coordinator.ts`): one coordinator
  instance per extension load owns `persistChain`, session id/run dir,
  legacy/canonical index paths, the one-shot reload latch and GC of expired
  session directories.
- **Tool/command adapters** (`adapters/*`): no mutable runtime collections or
  module-level state. They receive read-only snapshots/outcome records and call
  injected runtime operations; the runtime operations delegate ownership to the
  named owners above. Command/shortcut selection uses a read-only copy of run
  records and routes the action through `openInspector`.
- **RPC worker ownership** (`rpc/worker-coordinator.ts` composition): each
  worker instance owns its state through narrow owners rather than a shared
  bag: `rpc/process-lifetime.ts` owns the child handle, owned-process tracker
  and cleanup/grace timers; `rpc/jsonl-transport.ts` owns `pendingCommands`/
  request sequence; `rpc/stream-journal.ts` owns stream sequence, pending
  write lines, drain promise and streaming-redaction deltas;
  `rpc/activity-tracker.ts` owns in-flight tools, edited files, passed
  commands and mutation evidence; `rpc/usage-tracker.ts` owns usage
  contributions, aggregates and turns; `rpc/failure-state.ts` owns failure
  flags; `rpc/worker-security-channel.ts` owns trusted launch state and
  forwarded once-grant ids; `rpc/message-handler.ts` owns phase/tool
  visibility, last assistant/error and interrupt-pending state;
  `rpc/settlement.ts` owns the once-only settlement gate; and the coordinator
  itself owns the composition-local session pointers, stderr tail, UI chain
  and returned `RpcWorkerHandle`. All are instance-scoped, never module-scoped.
- **Transcript/inspector buffers** (`attach-cli.ts`): `TranscriptAccumulator`
  line/entry buffers are owned by that instance; no module-level mutable
  collection exists.
- **Pure helper modules** (`domain/run.ts`, `domain/worker-launch.ts`,
  `domain/handoff-session.ts` (file writes only), `domain/run-text.ts`,
  `worker-skills.ts`, `runtime/helpers.ts` (timers/process attach only),
  `runtime/run-usage-capture.ts` (writes only the supplied run record),
  `plan.ts`, `status.ts`, `tui-format.ts`, `cards.ts`, `widget.ts`,
  `listview.ts`, `usage.ts`, `recovery.ts`, `report.ts`, `handoff.ts`,
  `worker-brief.ts`, `shell.ts`, `turn-budget.ts`, `worker-options.ts`,
  `configuration.ts`, `presentation/run-view.ts`,
  `presentation/wait-abort-messages.ts`, `domain/worker-transport.ts`,
  `domain/parent-tool-runtime.ts`, `planning-execution.ts`,
  `rpc/worker-transport.ts`, `rpc/messages.ts`, `rpc/record-values.ts`,
  `rpc/paths.ts`, `rpc/shell-command-classification.ts`,
  `rpc/shell-mutation-paths.ts`, `rpc/git-snapshot.ts`,
  `rpc/activity-attribution.ts`, `rpc/activity-summary.ts`,
  `rpc/failure-state.ts`, `rpc/settlement.ts` payload builders,
  `rpc/ui-prompt-bridge.ts`, `rpc/worker-security-channel.ts`): no
  module-level mutable state. `scheduler.ts` keeps only caller-supplied
  per-instance state. `plan.ts` mutates only caller-supplied plan/step records;
  `usage.ts` accumulators are created per use by their caller; `status.ts`
  returns new state objects and does not retain run state;
  `presentation/run-view.ts` and `cards.ts`/`widget.ts` render without mutating
  the snapshots they receive.

## Production file size inventory (R11)

Target is 300 lines per production file; files over 500 are flagged and each
accepted exception is documented with its cohesive responsibility:

| File | Lines | Accepted cohesive responsibility / rationale |
|---|---:|---|
| `plan.ts` | 952 | Pure dependency-plan contract, readiness/settlement/retry/cancel/reconciliation rules; one planning domain owner. |
| `inspector.ts` | 983 | Live overlay component, transcript accumulation/formatting and inspector attachment UI; one presentation owner. |
| `attach-cli.ts` | 824 | Attach CLI tail/stream reader and transcript rendering; one CLI/presentation owner. |
| `report.ts` | 759 | Child report envelope parsing, validation, bounded head/artifact writing and prompt formulation; one report domain owner. |
| `usage.ts` | 632 | Session JSONL usage parsing, accumulation, attribution and formatting; one usage domain owner. |
| `cards.ts` | 608 | Lifecycle call/result cards and TUI formatting; one presentation owner. |
| `bootstrap/child.ts` | 573 | Worker-only registration, policy enforcement, loop/context-delta runtime and launch cleanup; one child bootstrap owner. |
| `handoff.ts` | 515 | Handoff argv/session-seed contracts and mode helpers; one handoff domain owner. |
| `configuration.ts` | 511 | Environment/config parsing, model selection precedence and worker-extension plan; one configuration owner. |

All other production files, including `bootstrap/parent.ts` (499 lines) and the
SUB-14 correction modules (`runtime/*`, `presentation/status-widget-controller.ts`,
`presentation/wait-abort-messages.ts`, `composition/*`), are ≤500 lines. The
largest new owner modules are `runtime/parent-takeover.ts` (461),
`presentation/status-widget-controller.ts` (463) and `runtime/resume-operations.ts`
(278); each owns one cohesive responsibility rather than acting as a catch-all.

## Mutation patterns requiring manual review

The static checker reliably detects literal `.status = …` assignments,
including bracket form, with lifecycle status literals, plus static imports,
re-exports, type-only imports and string-literal dynamic imports. Review these
patterns manually against the ownership inventory:

- Status transitions through helper methods, callbacks, `Object.assign`,
  destructuring assignment, computed property names, `Reflect.set`, or a
  non-literal RHS such as `run.status = nextStatus` (the checker only flags
  assignment text containing a lifecycle status literal).
- Whole-record replacement/spread (`runs.set(id, { ...run, status })`) and
  mutations inside callbacks or aliases that hide the receiver name.
- Direct Map/Set/array mutations (`runs.set/delete/clear`, `plans.set`,
  `rpcHandles.set/delete`, waiter/suppression/stream/subscription maps and sets,
  `splice`, `push` into plan steps) outside the documented owner.
- Non-literal import/re-export specifiers, `require`/loader indirection, and
  runtime object wiring that bypasses static imports.
- Presentation components receiving writable runtime objects instead of
  read-only snapshots/queries; tool adapters invoking scheduling, persistence or
  lifecycle mutation directly instead of runtime operations.
- Worker transcript occupancy and cleanup are owned by `worker-owner.ts`;
  manual review still checks that callers consult its occupancy answers rather
  than mutating handles or transcript claims directly. Status transitions
  through helper methods, callbacks or aliases outside `lifecycle.ts` still
  require manual review.
