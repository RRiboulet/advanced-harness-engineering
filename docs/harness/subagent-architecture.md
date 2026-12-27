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
| `domain` | `plan.ts`, `planning/*`, `worker-authorization.ts`, `worker-brief.ts`, `handoff.ts`, `report.ts`, `usage.ts`, `recovery.ts`, `turn-budget.ts`, `shell.ts`, `domain/*` (including `domain/status-limits.ts`, `domain/worker-launch.ts`, `domain/handoff-session.ts`, `domain/run-text.ts`) | `contracts`, `domain` |
| `infrastructure` | `rpc-supervisor.ts`, `rpc/*`, `persist*.ts`, `persistence/*`, `storage*.ts`, `store*.ts` | `contracts`, `domain`, `infrastructure` |
| `presentation` | `cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts`, `status.ts`, `attach-cli.ts`, `presentation/*` (including `presentation/run-view.ts`), `views/*` | `contracts`, `domain`, `presentation` |
| `runtime` | `configuration.ts`, `lifecycle*.ts`, `lifecycle/*`, `schedul*.ts` (including `scheduler.ts`), `scheduling/*`, `queue*.ts`, `runtime*.ts` (including `runtime/helpers.ts`), `registry*.ts`, `planning-execution.ts`, `worker-owner.ts`, `waiter*.ts`, `notification*.ts`, and unclassified modules (including `worker-options.ts`, `worker-skills.ts`) | `contracts`, `domain`, `infrastructure`, `runtime` |
| `adapters` | `tools*.ts`, `tool-*.ts`, `adapter*.ts`, `adapters/*`, `commands*.ts` | `contracts`, `domain`, `presentation`, `runtime`, `adapters` |
| `composition` | `index.ts`, `bootstrap*.ts` (including `bootstrap/child.ts` and `bootstrap/parent.ts`), `composition*.ts`, `extension*.ts`, `register*.ts`, `bootstrap/*`, `composition/*` (including `composition/compatibility.ts`) | all domains |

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
- Imports of external packages and of the orchestrator's shared boundary
  (`../orchestrator/events.ts`, plus the existing pure
  `../orchestrator/skipped-tests.ts` helper) are not subagent-internal edges.

Current baseline exceptions: **zero after SUB-11** (held through SUB-14). SUB-09 moved every
run-status transition into the lifecycle owner (`lifecycle.ts`), and SUB-11
moved the last two direct plan-step-status writes out of `index.ts` into
`plan.ts` (`cancelPreparedPlanStep` and `abandonQueuedPlanStep`). SUB-13 moved
the tool, management-tool, command and shortcut handlers into `adapters/*`
behind narrow runtime-operation contracts; SUB-14 moved parent registration and
runtime into `bootstrap/parent.ts` and split the entry-point helpers into
`domain/worker-launch.ts`, `domain/handoff-session.ts`, `domain/run-text.ts`,
`worker-skills.ts`, `runtime/helpers.ts` and `composition/compatibility.ts`,
leaving `index.ts` as a sub-100-line composition entry point. The new edges stay
within the allowed graph (73 production files, 227 internal edges) and add no
violations. The baseline file is now empty; any new violation fails.

SUB-03 removed the earlier `cards.ts -> index.ts` type-only cycle/entry import
and the `attach-cli.ts`/`inspector.ts -> rpc-supervisor.ts` type-only
presentation→infrastructure edges by moving the shared types to their contract
owners below.

## Domain contracts and named owners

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
  - `rpc/usage-tracker.ts` — assistant/nested/aggregate usage and turn count.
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
  status, which remains owned by `lifecycle.ts` (via `bootstrap/parent.ts` callbacks).
- **Run identity/lifecycle/worker ownership** — `domain/run.ts` owns
  `RunRecord`, `RunStatus`, `DeliveryState`, `RunActivity`, `ChildResult` and
  the pure status predicates `isTerminal` (wait completion) and `holdsChild`
  (worker may still exist). `registry.ts` tracks run identity
  (`id -> RunRecord`) per parent instance. `lifecycle.ts` is the single
  validated transition service and the only owner of `RunRecord.status`
  mutation; it exposes wait-completion and settled-run answers separately.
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
  never mutate `RunRecord.status` or `PlanRecord.status`; `bootstrap/parent.ts`
  supplies persistence, widget refresh, event-host and formatting callbacks and performs
  the lifecycle transition before notifying them. Interrupt ordering remains:
  the RPC prompt result precedes status transition, announcement reset,
  persistence, snapshot and widget refresh; interrupt settlement precedes
  persistence, announcement, waiter resolution and widget refresh in that order.
- **Planning** — `plan.ts` owns `PlanRecord`, step/attempt and failure-policy
  contracts and every pure dependency/reconciliation/abandonment rule
  (`buildPlan`, readiness, settlement, failure policy, retries, cancellation,
  `reconcilePlan`, `cancelPreparedPlanStep`, `abandonQueuedPlanStep`).
  `planning-execution.ts` owns runtime plan execution coordination (starting
  ready steps, applying advances, settling runs into steps, abandoning queued
  attempts and one-shot reload reconciliation) behind injected run,
  notification, role-check and takeover ports; it never writes step status
  directly and does not import RPC/process transport.
- **Scheduling** — `scheduler.ts` owns queue/concurrency decisions for one
  runtime instance: the launching window, in-flight drains, capacity-based
  admission and shutdown cancellation around an injected `WorkerTransport`
  contract from `domain/worker-transport.ts`. It does not import plan dependency
  rules or RPC/process code. `bootstrap/parent.ts` supplies the lifecycle
  admission, persistence and concrete transport callbacks.
- **Worker launch/ownership** — `worker-authorization.ts` owns the single
  immutable per-launch `WorkerLaunchDecision` (role, mode, effective tools and
  integrations, capability ceiling, policy fingerprint, brief inputs and fresh
  grant) plus the two artifact builders that consume it; `domain/worker-launch.ts`
  owns recorded worker-profile/tool/capability resolution, prepared-decision
  consumption and brief preparation/writes; `domain/handoff-session.ts` owns
  inheritance-justification capture and handoff session preparation;
  `worker-skills.ts` owns exact skill catalog construction and selection;
  `worker-brief.ts` owns the final brief shape and last-mile redaction;
  `worker-options.ts` owns pure role/tool/skill/capability input sanitization,
  `ROLE_BASELINE_SKILLS` and the shared role normalizer; `handoff.ts` owns
  session-handoff contracts;
  `rpc/worker-coordinator.ts` composes live worker handles with the `rpc/*`
  owners behind `rpc-supervisor.ts`'s compatible exports. The child bootstrap
  parses the serialized launch record and enforces its role/tool/capability
  ceilings independently instead of trusting either parent artifact. `rpc/worker-transport.ts` is the concrete RPC
  transport adapter (`createRpcWorkerTransport`) for per-run launch inputs and
  handlers, composed by `bootstrap/parent.ts` behind the narrow `WorkerTransport`
  domain contract; scheduling and plan execution depend only on that contract.
- **Configuration and pure helpers** — `configuration.ts` owns environment reads,
  parent configuration snapshots, child launch environment latch/cleanup, model
  selection environment precedence and worker-extension parsing. Reads happen at
  extension construction or launch time, never at import time; explicit env
  parameters let isolated instances in one process keep independent values.
  `turn-budget.ts` owns turn-budget parsing, margin application and resolution;
  `domain/status-limits.ts` owns shared stall defaults; `domain/run-text.ts`
  owns run text sanitization and assistant text extraction; `runtime/helpers.ts`
  owns attach/flag parsing, wait bounds, tool-exposure selection, refresh timers,
  cwd/path validation and child-session discovery.
- **Recovery** — `recovery.ts` owns failure classification, failure metadata and
  bounded parent-takeover request/state contracts.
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
  display classification (the lifecycle/child predicates live in
  `domain/run.ts`); `cards.ts`,
  `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts` and
  `attach-cli.ts` consume immutable snapshots and route actions through runtime
  callbacks. Plan usage synchronization happens in the runtime before a view is
  rendered, not inside a view. No shared writable runtime bag, catch-all
  contracts module or internal event bus is introduced by these contracts.
- **Bootstrap** — `bootstrap/child.ts` owns the worker-only registration path
  (enforcement, context-delta runtime, launch environment cleanup, per-child
  delta and consumed-grant records); `bootstrap/parent.ts` owns parent
  registration, runtime operations and the parent-instance closure state;
  `composition/compatibility.ts` owns the `__test__` compatibility object.
  `index.ts` is the composition entry point: it registers the shared attach
  flag, selects attach/parent/child registration when the factory runs and
  re-exports the compatible public surface. Selection happens at factory
  invocation, preserving environment-read timing and import purity.
- **Tool and command adapters** — `adapters/tool-runtime.ts` owns the narrow
  `SubagentToolRuntime` contract and its outcome shapes. The tool definitions
  live in `adapters/subagent-tool.ts`, `adapters/wait-tool.ts`,
  `adapters/status-tool.ts`, `adapters/cancel-tool.ts`,
  `adapters/interrupt-tool.ts`, `adapters/resume-tool.ts` and
  `adapters/clean-tool.ts`, composed by `adapters/management-tools.ts`; they
  validate/translate parameters and render read-only views or outcomes, and
  never schedule, persist, mutate run/plan status or install TUI components.
  `adapters/command-runtime.ts` owns the narrower `SubagentCommandRuntime`
  contract used by `adapters/commands.ts` for `/subagent-inspect` and `alt+s`.
  `bootstrap/parent.ts` implements both runtime objects over the existing owners
  and registers the resulting definitions; the registered tool names, descriptions,
  schemas, management exposure, commands and shortcuts remain unchanged.

## Mutable collection ownership

Ownership is per runtime instance where possible; there is no module-level
writable runtime bag. The parent runtime closure in `bootstrap/parent.ts`
remains owner of the collections not yet handed to a named owner below:

- **Run identity** (`registry.ts`): `runs` (`id -> RunRecord`) per parent
  instance; the test hook receives its compatibility `records` Map.
- **Run lifecycle** (`lifecycle.ts`): validates and mutates `RunRecord.status`
  for start, interrupt/re-prompt, terminal settlement, failure, cancellation
  and reload recovery. Waiters and notifications observe these transitions
  through their own owners without mutating run status.
- **Waiter state** (`waiters.ts`): `settleWaiters`, `planWaiters` and
  `endWaiters` maps/sets plus the pending wait promise registration, cleanup and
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
  transcript/run-dir occupancy queries (`runDirOwnsLiveTranscript`,
  occupancy answers). Remaining runtime collections still live in the
  `bootstrap/parent.ts` closure until later extractions: `currentSessionRunIds`,
  `statusStates`, `takeoverClaims`, `standaloneRetryClaims`,
  `pendingParentTakeoverDeliveries`, `streamSubscribers`, `uiPromptReleases`,
  and `preparedWorkerLaunchDecisions`.
- **Scheduling / launch queue** (`scheduler.ts`): `launching` and
  `inFlightDrains` sets for one scheduler instance. The factory closure still
  owns `shuttingDown` plus `activeInspector`, `suspendedInspector`,
  `pendingWorkerUiPrompts`, `uiPromptLock`, widget timer/state variables
  (`widgetTui`, `widgetTimer`, `widgetTimerIntervalMs`, `spinnerTick`,
  `statusUi`, `widgetInstalled`), and management-exposure memo variables
  (`appliedManagementExposure`, `managementToolsRegistered`). Plan execution
  (`planning-execution.ts`) owns no mutable collections: it reads the
  runtime-owned plans/runs and coordinates through injected ports. The parent
  closure also retains the inspector/UI prompt locks (`activeInspector`,
  `suspendedInspector`, `pendingWorkerUiPrompts`, `uiPromptLock`) and
  management-exposure/parent-takeover session state described above.
- **Plans** (planning domain `plan.ts`): `PlanRecord` objects and their
  `steps`, `runIds`, derived usage and status transitions; the runtime's
  `plans` map is the coordination handle in `bootstrap/parent.ts`, while waiter and
  announcement state live in `waiters.ts` and `notifications.ts`.
- **Persistence / recovery sequencing** (`persistence/coordinator.ts`): one
  coordinator instance per extension load owns `persistChain`, session id/run
  dir, legacy/canonical index paths, the one-shot reload latch and GC of
  expired session directories. Transcript occupancy and resume claims are
  owned by `worker-owner.ts`.
- **Tool/command adapters** (`adapters/*`): no mutable runtime collections or
  module-level state. They receive read-only snapshots/outcome records and call
  injected runtime operations; runtime objects implemented in `bootstrap/parent.ts` keep
  the existing ownership of `runs`, `plans`, persistence, scheduling, waiters,
  notifications, worker handles and widget/inspector state. Command/shortcut
  selection uses a read-only copy of run records and routes the action through
  `openInspector`.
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
  `plan.ts`, `status.ts`,
  `tui-format.ts`, `cards.ts`, `widget.ts`, `listview.ts`, `usage.ts`,
  `recovery.ts`, `report.ts`, `handoff.ts`, `worker-brief.ts`, `shell.ts`,
  `turn-budget.ts`, `worker-options.ts`, `configuration.ts`,
  `presentation/run-view.ts`, `domain/worker-transport.ts`,
  `planning-execution.ts`, `rpc/worker-transport.ts`, `rpc/messages.ts`,
  `rpc/record-values.ts`, `rpc/paths.ts`, `rpc/shell-command-classification.ts`,
  `rpc/shell-mutation-paths.ts`, `rpc/git-snapshot.ts`,
  `rpc/activity-attribution.ts`, `rpc/activity-summary.ts`,
  `rpc/failure-state.ts`, `rpc/settlement.ts` payload builders,
  `rpc/ui-prompt-bridge.ts`, `rpc/worker-security-channel.ts`): no
  module-level mutable state. `scheduler.ts` keeps only caller-supplied
  per-instance state. `plan.ts` mutates
  only caller-supplied plan/step records; `usage.ts` accumulators are created
  per use by their caller; `status.ts` returns new state objects and does not
  retain run state; `presentation/run-view.ts` and `cards.ts`/`widget.ts`
  render without mutating the snapshots they receive.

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
  `rpcHandles.set/delete`, waiter/suppression maps and sets in `waiters.ts` and
  `notifications.ts`, `splice`, `push` into plan steps) outside the documented
  owner.
- Non-literal import/re-export specifiers, `require`/loader indirection, and
  runtime object wiring that bypasses static imports.
- Presentation components receiving writable runtime objects instead of
  read-only snapshots/queries; tool adapters invoking scheduling, persistence or
  lifecycle mutation directly instead of runtime operations.
- Worker transcript occupancy and cleanup are now owned by `worker-owner.ts`;
  manual review still checks that callers consult its occupancy answers rather
  than mutating handles or transcript claims directly. Status transitions
  through helper methods, callbacks or aliases outside `lifecycle.ts` still
  require manual review.
