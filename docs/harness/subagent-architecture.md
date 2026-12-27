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
| `domain` | `plan.ts`, `planning/*`, `worker-authorization.ts`, `worker-brief.ts`, `handoff.ts`, `report.ts`, `usage.ts`, `recovery.ts`, `turn-budget.ts`, `shell.ts`, `domain/*` (including `domain/status-limits.ts`) | `contracts`, `domain` |
| `infrastructure` | `rpc-supervisor.ts`, `rpc/*`, `persist*.ts`, `persistence/*`, `storage*.ts`, `store*.ts` | `contracts`, `domain`, `infrastructure` |
| `presentation` | `cards.ts`, `inspector.ts`, `widget.ts`, `listview.ts`, `tui-format.ts`, `status.ts`, `attach-cli.ts`, `presentation/*` (including `presentation/run-view.ts`), `views/*` | `contracts`, `domain`, `presentation` |
| `runtime` | `configuration.ts`, `lifecycle*.ts`, `lifecycle/*`, `schedul*.ts`, `scheduling/*`, `queue*.ts`, `runtime*.ts`, `registry*.ts`, `worker-owner.ts`, `waiter*.ts`, `notification*.ts`, and unclassified modules (including `worker-options.ts`) | `contracts`, `domain`, `infrastructure`, `runtime` |
| `adapters` | `tools*.ts`, `tool-*.ts`, `adapter*.ts`, `adapters/*`, `commands*.ts` | `contracts`, `domain`, `presentation`, `runtime`, `adapters` |
| `composition` | `index.ts`, `bootstrap*.ts` (including `bootstrap/child.ts`), `composition*.ts`, `extension*.ts`, `register*.ts`, `bootstrap/*`, `composition/*` | all domains |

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

Current baseline exceptions (2 entries after SUB-09, expected to shrink to
zero):

- 2 direct plan-step-status writes in `index.ts` outside the planning owner.
  SUB-09 moved every run-status transition into the lifecycle owner
  (`lifecycle.ts`), so all 14 lifecycle baseline entries are removed. The
  remaining planning writes are outside SUB-09 scope and stay recorded until
  the scheduling/plan-execution extraction.

SUB-03 removed the earlier `cards.ts -> index.ts` type-only cycle/entry import
and the `attach-cli.ts`/`inspector.ts -> rpc-supervisor.ts` type-only
presentation→infrastructure edges by moving the shared types to their contract
owners below.

## Domain contracts and named owners

- **RPC contract** — `contracts/rpc.ts` owns the serializable `RpcStreamEvent`
  and activity phase/scope contracts. `rpc-supervisor.ts` owns transport,
  process lifetime and settlement and re-exports the contract types for
  compatibility; presentation (`attach-cli.ts`, `inspector.ts`) imports only the
  contract.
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
- **Planning** — `plan.ts` owns `PlanRecord`, step/attempt and failure-policy
  contracts and pure dependency/reconciliation rules.
- **Worker launch/ownership** — `worker-authorization.ts` owns the single
  immutable per-launch `WorkerLaunchDecision` (role, mode, effective tools and
  integrations, capability ceiling, policy fingerprint, brief inputs and fresh
  grant) plus the two artifact builders that consume it; `worker-brief.ts` owns
  the final brief shape and last-mile redaction; `worker-options.ts` owns pure
  role/tool/skill/capability input sanitization and re-exports the shared role
  normalizer; `handoff.ts` owns session-handoff contracts; `rpc-supervisor.ts`
  owns live worker handles. The child bootstrap parses the serialized launch
  record and enforces its role/tool/capability ceilings independently instead of
  trusting either parent artifact.
- **Configuration and pure helpers** — `configuration.ts` owns environment reads,
  parent configuration snapshots, child launch environment latch/cleanup, model
  selection environment precedence and worker-extension parsing. Reads happen at
  extension construction or launch time, never at import time; explicit env
  parameters let isolated instances in one process keep independent values.
  `turn-budget.ts` owns turn-budget parsing, margin application and resolution;
  `domain/status-limits.ts` owns shared stall defaults.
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
  (enforcement, context-delta runtime, launch environment cleanup); `index.ts`
  owns parent registration and the shared attach-flag/selection entry. Child
  selection happens when the factory runs, preserving environment-read timing.

## Mutable collection ownership

Ownership is per runtime instance where possible; there is no module-level
writable runtime bag. The current factory closure in `index.ts` is the
pre-refactor owner of the following and must hand each collection to its new
owner during migration:

- **Run identity** (`registry.ts`): `runs` (`id -> RunRecord`) per parent
  instance; the test hook receives its compatibility `records` Map.
- **Run lifecycle** (`lifecycle.ts`): validates and mutates `RunRecord.status`
  for start, interrupt/re-prompt, terminal settlement, failure, cancellation
  and reload recovery. `announcedRuns`, waiters/notifications
  (`settleWaiters`, `endWaiters`, `pendingNotificationIds`) remain runtime
  observation state in `index.ts` until SUB-10 and do not mutate run status.
- **Worker/transcript ownership** (`worker-owner.ts`): `rpcHandles` (live RPC
  handles), `reservedResumes` (transcript claims while a resume starts), and
  transcript/run-dir occupancy queries (`runDirOwnsLiveTranscript`,
  occupancy answers). Remaining runtime collections still live in the
  `index.ts` factory until later extractions: `announcedRuns`,
  `operationalWarningKeys`, `currentSessionRunIds`, `statusStates`,
  `consumedWorkerGrantIds`, `takeoverClaims`, `standaloneRetryClaims`,
  `streamSubscribers`, `uiPromptReleases`, `latestChildDeltas`,
  `planExecutionModeSources`.
- **Scheduling / launch queue** (currently `index.ts`; target scheduler
  modules): `launching`, `inFlightDrains`,
  `preparedWorkerLaunchDecisions` (immutable per-run decisions prepared with the
  brief and consumed once at launch), `shuttingDown`, `agentBusy`,
  `activeInspector`, `suspendedInspector`,
  `pendingWorkerUiPrompts`, `uiPromptLock`, widget timer/state variables
  (`widgetTui`, `widgetTimer`, `widgetTimerIntervalMs`, `spinnerTick`,
  `statusUi`, `widgetInstalled`), and management-exposure memo variables
  (`appliedManagementExposure`, `managementToolsRegistered`).
- **Plans** (planning domain `plan.ts`): `PlanRecord` objects and their
  `steps`, `runIds`, derived usage and status transitions; the runtime's
  `plans`, `announcedPlans` and `planWaiters` are the coordination handles
  currently in `index.ts`.
- **Persistence / recovery sequencing** (`persistence/coordinator.ts`): one
  coordinator instance per extension load owns `persistChain`, session id/run
  dir, legacy/canonical index paths, the one-shot reload latch and GC of
  expired session directories. Transcript occupancy and resume claims are
  owned by `worker-owner.ts`.
- **RPC worker ownership** (`rpc-supervisor.ts`): per-worker child process
  handle, activity tracker, pending request/command maps, usage attribution,
  edited-file/command snapshots, and the returned `RpcWorkerHandle`; these are
  instance-scoped, not module-scoped.
- **Transcript/inspector buffers** (`attach-cli.ts`): `TranscriptAccumulator`
  line/entry buffers are owned by that instance; no module-level mutable
  collection exists.
- **Pure helper modules** (`domain/run.ts`, `plan.ts`, `status.ts`,
  `tui-format.ts`, `cards.ts`, `widget.ts`, `listview.ts`, `usage.ts`,
  `recovery.ts`, `report.ts`, `handoff.ts`, `worker-brief.ts`, `shell.ts`,
  `turn-budget.ts`, `worker-options.ts`, `configuration.ts`,
  `presentation/run-view.ts`): no module-level mutable state. `plan.ts` mutates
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
  `rpcHandles.set/delete`, `waiters.forEach`, `splice`, `push` into plan steps)
  outside the documented owner.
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
