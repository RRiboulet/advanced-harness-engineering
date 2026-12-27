# Refactor the subagent extension without changing its behavior

## Objective and scope

Make `.pi/extensions/subagent/` understandable and testable one responsibility at a time. Replace the shared factory closure with explicit state owners and narrow interfaces. Cover the entire extension, including the RPC supervisor, not just the entry point. Migrate incrementally; each phase must leave a usable extension and be independently reversible without converting stored sessions.

This is an internal refactor. Preserve the [subagent contract](../harness/subagents.md) and [capability and context decisions](2026-12-22-unified-capability-execution-and-context-architecture.md). The requirements below are agreed decisions. Suggested filenames, function signatures and fixture techniques are implementation choices.

## Current behavior and evidence

Source inspection, not a runtime baseline. Paths below are relative to `.pi/extensions/subagent/` unless specified otherwise.

- At discovery, 18 production TypeScript files contained 16,113 lines. `index.ts` accounted for 6,925 and `rpc-supervisor.ts` for 2,373. The factory starting near line 2176 selects child or parent behavior at invocation time. Child registration consumes and clears launch environment variables.
- The parent closure holds runs, RPC handles, subscriptions, plans, waiters and timers. `promptInterruptedRun` awaits the RPC result before changing run status, clearing announcement state, persisting and refreshing the widget. A wait can finish while the worker still owns its transcript.
- `buildRunWorkerLaunchRecord` and `buildRunWorkerBrief` independently derive overlapping permissions. This is a risk of drift, not evidence that a grant is currently wrong.
- `persist` synchronizes plan usage and chains atomic writes of `runs.json` then `plans.json`. The pair is not atomic. `loadPersistedRuns` and `plan.ts` reconciliation handle reload. `status.ts` separates display classification from lifecycle decisions.
- `cards.ts` has a type dependency back into the entry point. `test/export.test.ts` asserts the factory and `__test__` shape. The test directory also contains unrelated repository checks; counting its files does not establish behavioral coverage.

## Interface and data constraints

Keep the registered extension path, default factory, public named exports, tool names, schemas, results, errors, management-tool exposure, commands, shortcuts, event contracts and user-visible output compatible. Preserve role and model selection, handoff and resume behavior, environment defaults and timing, authorization and redaction, usage attribution, RPC wire messages, persisted paths and formats, and cleanup policy. Use the existing orchestrator event boundary; do not modify Pi itself.

Tools and presentation consume runtime operations or read-only views. Runtime code coordinates planning, worker and persistence capabilities. Lower layers depend on domain contracts, not concrete callers. Inject side effects where necessary; pure functions can be imported directly. Domain types live with their owners; only genuinely shared contracts belong in a common module. No shared writable runtime bag or new internal event bus.

## Verification conventions

Run from the repository root with the dependencies and host-load rules in [testing.md](../harness/testing.md). **Suite** below means `node --test --test-concurrency=8 .pi/extensions/subagent/test/*.test.ts` (reduce concurrency as required by host load). It must discover every new case below, including any moved tests. **Gate** means `node tools/quality-gate.mjs --stage final_gate` and `node tools/branch-base.mjs`. These are implementation acceptance commands, not claims that they ran during specification.

Use isolated session directories, controlled RPC peers and deterministic barriers or clocks for races. Bound waits and clean up only test-owned workers. Observe public results and durable effects before asserting details of a new implementation.

## Requirements and acceptance criteria

### R1 — Characterize before moving behavior

Before each extraction, record current behavior at the affected boundary. Add missing characterization cases first, then unit tests against the extracted domain. Keep a passing integration path throughout migration. If an agreed invariant fails on the original code, record and resolve the discrepancy separately rather than silently changing the contract.

- **Boundary / acceptance:** A registered extension driven through the lifecycle harness handles launch, status, wait, interrupt, resume, cancel and clean. Compare success and refusal results, events and files before and after each relevant move. Include existing public import consumers and orchestrator integration.
- **Verify:** Run **Suite** before migration and after each phase; compare discovered cases and results, accounting explicitly for moved or added tests.

### R2 — Enforce dependency direction and ownership

Add repository-native checks to the normal CI test path. Reject production import cycles including type-only edges, internal imports of the extension entry point, forbidden domain edges and direct lifecycle writes outside the owner where reliably detectable. Include re-exports. Record existing violations individually; reject new violations even if the total falls. Remove entries as violations disappear; finish with no exemptions for these rules.

- **Boundary / acceptance:** Exercise the checker against a valid graph and isolated invalid fixtures for each rule, including a type-only cycle and a substituted violation with an unchanged count. Document allowed edges, the owner of every mutable collection, and any mutation patterns requiring manual review.
- **Verify:** Run **Suite**; inspect the final graph report for zero violations and no remaining migration baseline. Review uncheckable mutations against the ownership inventory.

### R3 — Separate bootstrap, configuration and shared contracts

The entry point must be fewer than 100 lines and contain only composition, registration selection and compatible exports. Separate parent and child registration. Read configuration at the original time, not during module import. Extract pure helpers without introducing a catch-all shared module.

- **Boundary / acceptance:** Import once, then construct isolated parent and child instances with different environments. Assert the original tool and guard surfaces, legacy child selection, defaults and environment cleanup. Import alone must have no registration or process side effects.
- **Verify:** Run **Suite**, including strict ESM loading and factory tests; inspect `wc -l .pi/extensions/subagent/index.ts` and the entry point responsibilities.

### R4 — Keep presentation observational and tools thin

Move cards, inspector, widget, list and formatting concerns behind read-only views. Route user actions through runtime operations. Tool adapters validate and translate inputs and outputs, not scheduling, persistence or lifecycle transitions.

- **Boundary / acceptance:** Compare tool results and TUI output for queued, active, stalled, interrupted and completed runs. Deliver stale activity after newer activity. Neither a stale snapshot nor a stall may settle a run, wake the parent or override interruption. Verify TUI-only rendering stays out of RPC mode.
- **Verify:** Run **Suite** with controlled activity timestamps and a fake UI; inspect adapter imports against R2.

### R5 — Resolve worker permissions once per launch

Derive one immutable decision for the launch record and brief, including role, mode, effective tools and integrations. Preserve policy fingerprints, sanitization and independent child enforcement. Do not reuse stale grants across launches or expand the parent's authority.

- **Boundary / acceptance:** Compare the effective permissions in both artifacts for default, restricted and explicitly requested tools. Verify a disallowed request cannot become permitted through either path, a rejected or stale grant remains rejected, and sensitive context stays redacted. Exercise child enforcement independently of the builder.
- **Verify:** Run **Suite**, including authorization and worker tests; obtain dedicated security review of decision construction and enforcement.

### R6 — Coordinate persistence and restart recovery

One coordinator owns serialization, ordered writes and reload sequencing. Keep plan reconciliation in the planning domain and lifecycle changes with the lifecycle owner. Preserve existing file formats, write ordering, usage accounting and retention of transcripts still in use.

- **Boundary / acceptance:** Load pre-refactor indexes in an isolated directory. Stop after replacing `runs.json` but before replacing `plans.json`, then restart with a fresh instance. Confirm completed work is not relaunched, incomplete steps follow existing dependency rules, usage is not doubled and a second reload is stable. Exercise cleanup with a resumed run referencing its ancestor's transcript.
- **Verify:** Run **Suite**, including `test/lifecycle-plan-reload.test.ts` or its discovered successor and a controlled write-boundary failure case.

### R7 — Centralize lifecycle and distinguish worker ownership

One lifecycle service validates transitions and owns run-status mutation. The registry tracks run identity; the worker owner controls live handles and transcript occupancy. Expose separate answers for wait completion and worker occupancy. Waiters and notifications observe transitions without mutating run status.

- **Boundary / acceptance:** Interrupt a live run. Wait returns the interrupted result, but the worker still occupies its slot and a second process cannot open its transcript. A rejected prompt must not mark it running. A successful steering prompt reuses the same worker. Concurrent completions must resolve the correct waiters once and obey existing notification suppression.
- **Verify:** Run **Suite** with controlled prompt responses, overlapping waiters and duplicate completion delivery; inspect process counts and notification records.

### R8 — Isolate scheduling and plan execution

Separate queue and concurrency decisions from dependency evaluation and worker transport. Preserve concurrency limits, retry limits, failure policies, step ordering and plan wait behavior. Keep the existing pure planning rules independently testable.

- **Boundary / acceptance:** Saturate capacity, enqueue additional runs, cancel during launch and release two workers together. Assert no unintended worker survives cancellation, no slot leaks or oversubscription occur and each eligible step starts once per allowed attempt. Exercise both stop and continue policies with failed dependencies and bounded retries.
- **Verify:** Run **Suite** with launch barriers, invocation counts and observed peak occupancy; repeat the restart case in R6.

### R9 — Split RPC responsibilities without changing the protocol

Separate worker coordination, process lifetime, JSONL transport, message contracts, activity tracking and settlement. RPC settlement reports outcomes to the lifecycle service; it is not a second run-state owner.

- **Boundary / acceptance:** Drive a controlled child through a successful exchange, split and combined JSONL frames, early exit and a race between final result and exit. Compare outcomes with characterization tests. Shut down while callbacks are pending; verify no timer re-arms, no duplicate settlement occurs and only workers allowed by existing shutdown policy remain.
- **Verify:** Run **Suite** with RPC fixtures and a test-owned child process. Confirm termination without forcing the test runner to exit.

### R10 — Preserve compatibility while moving tests

Keep `__test__` and existing import paths usable during migration. Move subagent-specific tests toward their domain boundaries without reorganizing unrelated harness checks. Retire only internal test exports proven unused after migration; update their shape tests in the same change. Retain the public factory and public exports regardless of internal usage.

- **Boundary / acceptance:** Inventory consumers, including re-exports and test helpers, before and after moving symbols. Preserve equivalent assertions. If a consumer cannot be ruled out, retain the compatibility surface. Ensure the default test command still executes moved cases, not just the files left at the old location.
- **Verify:** Compare **Suite** case inventories with R1 and inspect repository references to each proposed removal. Run **Gate**.

### R11 — Finish with maintainable modules and current documentation

Target 300 lines per production file. Flag files over 500 lines for review and document each accepted exception with its cohesive responsibility and rationale. Size alone is not a hard failure except for R3. Update architecture and test documentation; remove stale references to deleted modules and obsolete patch history while retaining required attribution and relevant invariants.

- **Boundary / acceptance:** Review the production file inventory, state ownership, allowed dependencies, recovery order, extension registration and test paths against the resulting tree. No broad replacement factory or shared mutable context may hide the old coupling. Close security and concurrency review findings before acceptance.
- **Verify:** Inspect a recursive production line-count report excluding tests and compare it with documented exceptions. Run **Suite** and **Gate** on the integrated tree.

## Migration order

Establish characterization and the shrinking architectural baseline first. Extract contracts, configuration and pure helpers, then presentation and bootstrap. Consolidate launch decisions and isolate recovery before moving lifecycle ownership, waiters, scheduling and plan execution. Decompose RPC behind the established boundaries. Finish adapters and composition before retiring test-only scaffolding, updating documentation and eliminating the baseline. Apply the relevant failure tests before each move, not just at the end.

## Non-goals

No new user features, authorization policy changes, storage migrations, RPC redesign, replacement orchestration framework, unrelated bug fixes or repository-wide test overhaul. Do not trade behavior compatibility for a file-size target.

## Implementation checkpoint (2026-12-27)

SUB-01 through SUB-16 are implemented and recorded in their tickets. SUB-17 is now runnable; SUB-16's final Gate result is recorded in its ticket. The draft PR branch is `fix/pi-reliability-and-subagent-refactor`, based on `origin/dev` at `d6ea6ca106517fd7d0fabf7b7663773eef223ec6`. The working history also contains security-review follow-ups for recorded-scope recovery, actor-aware role ceilings, historical finding redaction and identity, deep decision immutability, and scoped takeover delivery (49 focused regression tests pass on the latest handoff). Other integrated retro and review follow-ups share the tree and are tracked in [their checkpoint](2026-12-26-pi-session-retro.md). Earlier fresh gates timed out in `pi-subagent-tests` under host contention, and newer security fixes have not yet received a stable fresh/cached gate. Re-run the gate under the host-load rule before treating the branch as fully verified. A new session should read both checkpoints and the ticket dependency graph, preserve the committed handoff and concurrent peer edits, verify the integrated delta, and resume at SUB-17 after confirming the remaining reviews are clean. SUB-09 centralized validated run-status transitions in `lifecycle.ts`, run identity in `registry.ts`, and worker handles/transcript occupancy in `worker-owner.ts`; the architecture baseline then held only the 2 out-of-scope planning writes. A fresh post-SUB-09 **Suite** passed 2,349/2,349 tests under the host-load rule (loadavg 1.50→7.16; focused lifecycle/ownership suite 149/149). SUB-10 moved waiter registration/resolution and notification/suppression state into `waiters.ts` and `notifications.ts` without changing lifecycle ownership, RPC, scheduling or wait shapes/notification policy; its focused 21-file check passed 201/201 and a fresh post-SUB-10 **Suite** passed 2,360/2,360 tests (loadavg 0.53→7.01; 277.1s, +11 cases over SUB-09), while the architecture baseline then remained only the 2 out-of-scope planning writes. SUB-11 moved queue/concurrency decisions into `scheduler.ts` behind the `domain/worker-transport.ts` contract, plan execution coordination into `planning-execution.ts`, the concrete RPC start adapter into `rpc/worker-transport.ts`, and the last two planning status writes into `plan.ts` helpers; the architecture baseline is now empty (37 production files, 96 internal edges, 0 violations). Its focused lifecycle/plan/reload/persistence/RPC set passed 297/297, and a fresh post-SUB-11 **Suite** passed 2,373/2,373 tests under the host-load rule (`--test-concurrency=4` after unrelated concurrency-8 timing flakes that passed alone; +13 exact SUB-11 cases over SUB-10). SUB-12 decomposed the RPC supervisor into cohesive `rpc/*` owners behind the compatible `rpc-supervisor.ts` facade (JSONL transport/framing, stream journal, process lifetime, activity/usage/failure owners, security/UI channels, message handling, settlement gate/payloads and worker coordinator); settlement reports outcomes to the lifecycle service through the existing callbacks and never mutates run status. Its pre-extraction characterization and owner tests added 13 exact cases (5 controlled-child/frame/race/pending-shutdown cases characterized on the unchanged tree before extraction, 8 owner units failing first with `ERR_MODULE_NOT_FOUND`), the architecture graph remained at 0 violations (55 production files, 152 internal edges, empty baseline), and a fresh post-SUB-12 **Suite** passed 2,386/2,386 tests under the host-load rule (`--test-concurrency=8`, loadavg 0.95→11.40; +13 exact cases over SUB-11; vs SUB-01 +191 net accounting for intervening tickets/peers). SUB-13 moved the tool, management-tool, command and shortcut handlers into `adapters/*` over the narrow `SubagentToolRuntime`/`SubagentCommandRuntime` contracts; adapters validate/translate inputs/outputs and format read-only views, while `index.ts` retains the runtime operations and existing ownership/registration (no schema, result/error, exposure, command, shortcut or event-contract changes). Its pre-extraction characterization added 5 cases (characterized on the unchanged tree before extraction) and 9 adapter unit cases failed first with `ERR_MODULE_NOT_FOUND`; the architecture graph stayed at 0 violations (66 production files, 190 internal edges, empty baseline), and a fresh post-SUB-13 **Suite** passed 2,400/2,400 tests under the host-load rule (`--test-concurrency=8`, loadavg 2.56 at start; 242.8s; +14 exact cases over SUB-12; vs SUB-01 +205 net). The final_gate attempt passed 8 of 9 steps and timed out only `pi-subagent-tests` at its 240s cap under loadavg 7.05; the separate full **Suite** passed 2,400/2,400 on the same integrated tree and no check was weakened. SUB-14 reduced `index.ts` to a 91-line composition entry selecting attach/child/parent registration and re-exporting the compatible surface; parent registration/runtime moved to `bootstrap/parent.ts`, with helpers split across `domain/worker-launch.ts`, `worker-skills.ts`, `domain/handoff-session.ts`, `domain/run-text.ts`, `runtime/helpers.ts` and `composition/compatibility.ts` (no new broad factory or shared mutable context; closure ownership unchanged). Its pre-move characterization added 4 passing cases and the structural entry-point guard was observed failing on the 4,751-line entry and passing on the 91-line result; the architecture graph holds at 0 violations (73 production files, 227 internal edges, empty baseline). A final host-load-adjusted **Suite** (`--test-concurrency=4`, loadavg 6.24→7.39) passed 2,405/2,405 (273.1s; +5 exact cases over SUB-13, +210 net over SUB-01); focused batches passed 129/129, 175/175 and 3/3, and `branch-base` is correct. Two earlier concurrency-8 attempts hit unrelated timing flakes that passed alone; no check was weakened.

SUB-14 correction (2026-12-27, superseding the earlier SUB-14 summary above): the first pass left the parent runtime as a 3,704-line `bootstrap/parent.ts` replacement factory, which R11 forbids. The correction added pre-move `parent-runtime-characterization.test.ts` (2/2 on the unchanged tree) and the `parent-composition.test.ts` structural guard (observed failing on 3,704 lines, passing on 499), then split the runtime into cohesive named owners behind narrow typed inputs: session/event wiring (`runtime/session-coordinator.ts`, `session-events.ts`, `dispatch-events.ts`, `role-check.ts`, `management-tool-exposure.ts`, `plan-registry.ts`, `stream-subscriptions.ts`), launch/execution/lifecycle (`runtime/run-preparation.ts`, `run-launch-service.ts`, `run-launch-executor.ts`, `run-rpc-event-handlers.ts`, `run-settlement.ts`, `run-cancellation.ts`, `run-usage-capture.ts`, `plan-run-builder.ts`), recovery/takeover/operations (`runtime/failure-recovery.ts`, `parent-takeover.ts`, `plan-run-views.ts`, `parent-launch-operation.ts`, `run-wait-status-operations.ts`, `run-control-operations.ts`, `resume-operations.ts`, `clean-operations.ts`) and presentation/composition (`presentation/status-widget-controller.ts`, `wait-abort-messages.ts`, `composition/inspector-coordinator.ts`, `parent-commands.ts`, `parent-renderers.ts`, `parent-tool-runtime.ts`). The tool-runtime contract moved to `domain/parent-tool-runtime.ts` (compat re-export from `adapters/tool-runtime.ts`) and `truncateToolText` to `domain/run-text.ts` (compat re-export from `presentation/run-view.ts`). `bootstrap/parent.ts` is now 499 lines of composition/registration wiring only, owns no mutable collections and defines only `registerParentExtension`; `index.ts` remains 91 lines. R1 evidence: pre-move Suite with new characterization + guard 2,408 tests / 2,406 pass / 2 fail (expected guard + one unrelated load-sensitive `rpc-supervisor` case that passed in focused batch); owner units 5/5; focused batch 434/434; docs/architecture checks 46/46; architecture checker PASS (103 production files, 422 internal edges, 0 violations, empty baseline). Final host-load-adjusted **Suite** (`--test-concurrency=4`, loadavg 9.32→6.78, 234.6s) passed 2,413/2,413 (+8 exact cases over previous HEAD `c17c959`/2,405; +218 net over SUB-01/2,195). All new production modules are ≤463 lines; production files over 500 are documented with responsibilities in `docs/harness/subagent-architecture.md`; `branch-base` is correct and `git diff --check` clean. `final_gate` was not required or run in this ticket.


SUB-15 moved 95 subagent-specific test files from the test root into domain directories (`adapters/` 5, `authorization/` 17, `composition/` 6, `domain/` 16, `persistence/` 2, `presentation/` 9, `rpc/` 10, `runtime/` 30) and moved `worker-startup-smoke.ts`, `lifecycle-harness.ts`, `rpc-harness.ts` and `worker-startup-fixture.ts` behind `support/` compatibility re-exports. Every original test path remains a one-line in-process root entry for the default Suite glob; `test-discovery.test.ts` (2 new cases) guards that discovery and the helper compatibility entries, and no wrapper process was added. Unrelated repository/harness checks remain at the root untouched. Consumer inventory before/after (26 → 20 `__test__` keys) retired six internal `__test__` entries with no behavioral consumer (`abortableDelay`, `attachFlagValue`, `resolveWaitTimeout`, `tmuxSessionName`, `updateAttachCommand`, `writeJsonAtomic`); the export shape test now pins the exact remaining keys and rejects the retired names, while the public factory/named exports/`__test__` object and compatibility paths remain usable. Pre-move focused boundary batch passed 145/145 and architecture PASS (103 production files, 422 edges, 0 violations, empty baseline); post-move architecture PASS unchanged. Integrated Suite passed 2,446/2,446 (host-load concurrency 4; loadavg 2.35→9.67; 394.7s; previous HEAD `ac508b6` 2,413; +33 = SUB-15's 3 + concurrent peer 30, 0 removed; vs SUB-01 +251 with no lost coverage beyond the previously recorded peer renames). Gate timed out in `pi-subagent-tests` at its 240s cap under host contention after safe compile-cache improvements; separate Suite passed 2,446/2,446; recorded in SUB-15 ticket evidence.

SUB-16 finished compatibility cleanup and documentation: removed the unused migration-only `adapters/tool-runtime.ts` re-export, the `truncateToolText` re-export from `presentation/run-view.ts` (sole internal consumer switched to `domain/run-text.ts`) and root `test/worker-startup-fixture.ts` (no consumers), retired stale/obsolete module and local-patch references, and documented the current owner graph, compatibility surface, line-count exceptions (102 production files, 21,725 lines; 9 files over 500 with dispositions), test paths and recovery/registration order in `docs/harness/subagent-architecture.md`, `docs/harness/subagents.md`, `docs/harness/testing.md` and `.pi/extensions/subagent/test/README.md`. Pre- and post-cleanup focused batches passed 106/106; architecture PASS (102 files, 411 edges, 0 violations, empty baseline); integrated Suite passed 2,453/2,453 (+7 concurrent peer web_fetch cases vs previous HEAD 2,446, 0 cases removed/renamed by SUB-16; +258 vs SUB-01 2,195). A final Gate rerun passed all 9 steps (2,720 tests passed); details are recorded in the SUB-16 ticket.
## Assumptions and open risks

- Exact file layout and checker implementation are not prescribed. Existing test discovery is assumed to remain available; use discoverable entry files if domain grouping would otherwise hide tests.
- Moving an `await` can change which operation wins a race. Preserve observed ordering and use controlled interleavings rather than relying on repeated timing-sensitive runs.
- Stored snapshots and external consumers may outlive this checkout. Keep uncertain interfaces and old-format fixtures; absence of local imports alone does not establish that a public export is private.
- No design decision remains open. A demonstrated conflict between current behavior and an acceptance case requires an explicit scope decision before changing that behavior.
