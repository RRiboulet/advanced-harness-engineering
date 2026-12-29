# Subagent extension tests

Unit and behaviour tests for `.pi/extensions/` — the `subagent/` tree,
`orchestrator/`, plus sibling extensions (`todos.ts`, `review.ts`, `rtk.ts`, `jira/`, `session-cost/`, `mcp-servers.ts`, `onboarding/`),
which lives here because this is where the test harness and the linked pi
packages are. Node runs these `.ts` files directly (native type stripping) —
there is no build step and no compiler in the loop, so type errors are not
caught here.

## Running

```bash
# 1. Link the globally installed pi packages into node_modules (idempotent)
.pi/extensions/subagent/test/setup-deps.sh

# 2. Run the suite from the repository root
node tools/run-subagent-tests.mjs .pi/extensions/subagent/test/*.test.ts
```

`setup-deps.sh` accepts both npm layouts: dependencies nested inside
`pi-coding-agent/node_modules` or flat beside `pi-coding-agent` in the global
root. Set `PI_GLOBAL_ROOT` to override `npm root -g`. It resolves every package
before creating `node_modules`, so an incomplete installation fails without
leaving partial or dangling links.

No `--test-force-exit` is needed: `session_shutdown` sets a `shuttingDown` flag
that stops RPC settlement/widget timers cleanly, so the suite drains its event
loop and exits on its own.
`lifecycle-shutdown.test.ts` pins that behaviour.

The suite is safe to run from inside a pi subagent child: `createHarness` clears
`PI_TMUX_SUBAGENT_CHILD`, which the extension factory
otherwise branches on, and `lifecycle-launch.test.ts` guards that with a
regression test.

## Layout

### Domain layout and discovery

Subagent-specific tests live under domain-boundary directories that mirror the
production owners:

| Directory | Scope |
|---|---|
| `domain/` | planning, handoff, reports, usage, worker launch/brief/policy and pure helpers |
| `runtime/` | lifecycle, scheduling/plan execution, recovery, takeover, clean/configuration wiring and runtime owners |
| `authorization/` | worker authorization, guardrails, UCE and security-policy integration |
| `rpc/` | RPC supervisor, JSONL/transport, activity attribution, owned termination and usage |
| `persistence/` | persistence coordinator and restart recovery |
| `presentation/` | cards, status/classifier, list view, widget, TUI formatting and live inspector |
| `adapters/` | tool adapters, tool validation, wait tool and codemode catalog |
| `composition/` | entry point, parent composition and compatible export surface |
| `support/` | subagent harness helpers: `lifecycle-harness.ts`, `rpc-harness.ts`, `worker-startup-fixture.ts` |

The default **Suite** command expands only top-level `test/*.test.ts` and runs
them through `node tools/run-subagent-tests.mjs`. Every moved `<name>.test.ts`
keeps a top-level `test/<name>.test.ts` entry that enables Node's module compile
cache and then imports `./<domain>/<name>.test.ts` in-process (no wrapper
process; equivalent assertions). The launcher batches only its explicit
verified compatibility-wrapper allowlist: each allowlisted group shares one
Node process/module graph, while unlisted/new files and stateful suites each
run in their own process. `test-discovery.test.ts` guards that every nested
domain test has its discoverable root entry. The root
`lifecycle-harness.ts` and `rpc-harness.ts` paths remain compatibility
re-exports for existing root harness tests; `support/worker-startup-fixture.ts`
is imported directly (its unused root re-export was removed). Unrelated
repository/harness checks (orchestrator, sibling extensions, skills, tooling,
architecture, manifest, changelog) remain at the test root.

The table below names test files; a moved subagent test lives in its domain
directory while the root file of the same name is its discovery entry.

| File | Covers |
|---|---|
| `test-discovery.test.ts` | test-layout guard: every nested domain test has a top-level Suite entry importing it, harness helpers with root consumers keep compatibility re-exports, and the unused root worker-startup-fixture entry stays removed |
| `export.test.ts` | the `__test__` block re-exported by `index.ts` (defined in `composition/compatibility.ts`) still exists (guards a future re-vendor) |
| `composition-characterization.test.ts` | composition boundary: default/named/`__test__` exports, import purity, attach/legacy-child/parent selection and isolated parent/child surfaces |
| `entrypoint-composition.test.ts` | structural guard: `index.ts` stays a sub-100-line composition/registration selector |
| `parent-runtime-characterization.test.ts` | session-switch characterization: `session_switch` clears deferred completion notifications and fails pending parent takeover delivery closed |
| `parent-composition.test.ts` | structural guard: `bootstrap/parent.ts` stays under 500 lines of composition wiring with no mutable closure collections |
| `parent-runtime-owners.test.ts` | runtime owner units: stream subscriptions, management exposure memo, wait-abort formatting, status widget TUI/ordering and session reload restoration |
| `pure.test.ts` | `shellQuote` (now in `shell.ts`), `PI_SUBAGENT_*` env parsing, `isSameOrDescendant`, `resolveModel`, `validateCwd`, `--attach-subagent` parsing |
| `status.test.ts` | `runSummary`, `isTerminal`, `holdsChild`, `runDirOwnsLiveTranscript`, `statusDetail`, `formatDuration`, `truncateToolText`, `textFromAssistant` |
| `classifier.test.ts` | the status classifier: phase classification, stall/recovery transitions, monotonicity against stale snapshots, `interrupted` authority |
| `listview.test.ts` | the bounded `subagent_status` list: the total detail budget, `compact`, one-line rows, the withheld-output note, and the run→row projection |
| `widget.test.ts` | `renderStatusRows` and the widget component: icons, capping, task trimming, width fitting, and the click surface (`onRowClick`, press-before-click gating, the un-clickable overflow line, ignored wheel/right/middle/move/drag, and the input-inert default) |
| `report.test.ts` | the child report contract (`report.ts`): envelope extraction (the last block wins, an unrelated JSON fence is ignored, an unterminated block is still read), every required field and list type, a compatible older/newer version accepted with skew recorded, an incompatible version reported as skew rather than thrown, missing and malformed reports as values, structured-field-vs-text resolution, bounded report fields with pi's limits, the run-record builder, the bounded artifact head with its full size, and the prompt and parser agreeing on the fence tag |
| `subagent-wait.test.ts` | `subagent_wait`: the scripted three-child fan-out (3 starts + 1 wait, zero `subagent_status` calls), a settle resolving within ~1s of the child's result, a still-running child that neither resolves early nor returns before its timeout (current record + latest pane), a queued run reported as `queued`, every terminal transition (cancel, interrupt, dead pane, failed-to-start) returning at once, the `ids` timeout returning settled plus still-running runs, argument validation, a pending wait released by `session_shutdown`, and the descriptions' start-then-wait-once teaching |
| `rpc-supervisor.test.ts` | the RPC child supervisor (`rpc-supervisor.ts` compatibility facade over `rpc/*`): JSONL stream framing, `agent_settled` and turn completion handling, `extension_ui_request` capability confirmation forwarding, abort/cancel cleanup, and live activity snapshots |
| `rpc-supervisor-hardening.test.ts` | RPC supervisor edge cases: malformed/oversized JSONL lines, mid-stream process exit, stderr capture, and race-free settlement |
| `rpc-decomposition-characterization.test.ts` | pre-extraction RPC characterization: controlled test-owned child successful exchange and clean termination, split/combined JSONL frames with UTF-8, early exit, final-result/exit race, and pending-callback shutdown with no timer re-arm or duplicate settlement |
| `rpc-owners.test.ts` | RPC owner units: JSONL parser/transport, stream journal, usage tracker, settlement gate/payload, failure state and activity summary |
| `live-inspector.test.ts` | the in-TUI live inspector overlay and CLI attach (`inspector.ts`): transcript accumulation, scroll/follow-tail state, widget click opening `ctx.ui.custom`, and `runAttachSubagentCli` streaming |
| `orchestrator-policy.test.ts` | the capability & host-integrity policy (`orchestrator/policy.ts`): user-only skill lock/unlock, host-integrity shell/chmod/symlink/path-bypass blocks, capability detection (`git:push`, `gh:write`, `env:deploy`, `system:sudo`), and `PI_ALLOW_CAPABILITIES` / interactive confirmation gating |
| `usage.test.ts` | child session usage/cost accounting |
| `handoff.test.ts` | child launch argv per mode, lineage/fork session seeding, live-branch fork ordering, and the usage baseline |
| `lifecycle-launch.test.ts` | the front of the lifecycle: launch, task/cwd validation, concurrency queueing, `subagent_cancel`, `subagent_status` (list, one run, the pane budget, the withheld-output note), `subagent_clean`, and the two harness self-checks (the fake exercises the parent branch even inside a child; a socket path containing `-V` is not read as the version probe) |
| `plan.test.ts` | the pure dependency-plan rules (`plan.ts`): readiness with no edges, dependency order and a diamond, cycle/self-dependency/unknown-dependency/duplicate-id rejection at creation, the `stop` and `continue` failure policies, transitive dependent cancellation, independent-sibling survival, the retry cap with per-attempt run ids and visible attempts, an attempt counted before launch so a broken launch cannot retry forever, settlement idempotency (duplicate and stale attempts launch nothing), cancellation settling a step under each policy and taking a whole plan without disturbing completed records, and reload reconciliation (live children left alone, unrecorded runs adopted, missed settlements folded in, orphaned attempts failed and never completed, and idempotency on a second pass), plus the launch-abandonment helpers (`cancelPreparedPlanStep`, `abandonQueuedPlanStep`) |
| `scheduling-plan-characterization.test.ts` | pre-extraction scheduling/plan characterization: saturated capacity with peak occupancy and no slot leak/oversubscription, queued cancellation spawning no worker, simultaneous slot release, simultaneous plan dependency settlement launching only eligible work once per attempt, bounded retry attempts, both `stop` and `continue` policies with failed dependencies, plan wait behavior and test-owned worker cleanup |
| `scheduling-plan-execution-owners.test.ts` | owner units: `scheduler.ts` capacity/launch-barrier admission, cancellation during admission, shutdown drain wait and simultaneous release; `planning-execution.ts` stop/continue retry and dependency policies, simultaneous settlement, duplicate settlement and reload reconciliation; `rpc/worker-transport.ts` adapter forwarding launch options and returning a handle |
| `lifecycle-plan.test.ts` | fan-out and plans through the real factory: one request launching N children with per-step overrides returned in request order, the shared concurrency budget with a standalone run, a dependent step waiting for its dependency, cycle/self-dependency rejection leaving nothing launched, `stop` abandoning a queued step and failing the plan, `continue` cancelling only dependents while an independent sibling completes, the retry cap across two new run ids with the attempts in `plans.json`, and `task`/`tasks` mutual exclusion |
| `lifecycle-plan-reload.test.ts` | a plan across a reload, and the crash window between the two indexes: two harnesses over one agent dir proving orphaned/reconciled runs and hand-seeded indexes settle properly: a step the plan never recorded is adopted instead of relaunched, a completed step is never run again, a step with no live run is reported failed (never complete) under both policies, a cancellation recorded only in `runs.json` is folded in, a resumed step settling right after `session_start` produces one attempt, and a resumed fork handoff taking the loading session's branch |
| `persistence-coordinator.test.ts` | the persistence coordinator (`persistence/coordinator.ts`): `runs.json` then `plans.json` write order with the existing pretty JSON/0600 format, call-time snapshots and serialized concurrent writes, persist-time plan usage synced once, plans→runs→persist→reconcile reload sequencing (one-shot), legacy fallback only on missing canonical indexes, and expired session-dir GC preserving the active session |
| `persistence-recovery.test.ts` | restart recovery across the partial-write window: a newer `runs.json` than `plans.json` adopts completed work without relaunching it, follows dependency order, keeps summed usage stable on a second reload, cleanup after a restart retains a resumed run's ancestor transcript, and a controlled `plans.json` write failure leaves the partial write that a fresh instance recovers |
| `lifecycle-plan-cancel.test.ts` | the cancel cascade: a cancelled step settling a `continue` plan instead of wedging it, dependents cancelled while an independent branch finishes, `stop` starting nothing further and ending the plan as `cancelled`, a plan-level cancel stopping live children and keeping completed records, a plan that is already over, an interrupted child released by the cancel that settles its plan, and the reply naming the plan effect (a standalone cancel unchanged) |
| `lifecycle-plan-status.test.ts` | plan status inside the list budget: a plan as one row with its step runs folded in (the machine-readable list still holds every run), a ten-step plan spending one detail block, a plan plus standalone runs both reported within `LIST_DETAIL_BUDGET`, `compact` as one line per plan and per run, the stop reason on the one-line row and in the block, inspection by plan id with every step's run id, and `subagent_wait({ plan })` resolving only when every wave is over (plus its timeout and plan-id-in-`ids` errors) |
| `lifecycle-result.test.ts` | result finalisation: RPC settlement completing or failing a run, the notification staying inert, and usage accounting on completion, cancellation, and failure |
| `lifecycle-report.test.ts` | the report artifact at settlement: the complete final text written to the report artifact including text beyond the display cap, the bounded copy plus pointer in the run record with `output` unchanged, a missing or malformed report degrading while the run still completes, a newer compatible version accepted with skew and an incompatible one degraded rather than failing the run, a text-only envelope read when no structured field arrived, `runs.json` never holding the tail, and the failure path still leaving a readable artifact |
| `lifecycle-failures.test.ts` | failure detection: RPC worker spawn failure, mid-stream exit, aborted/errored turns, and cancel-mid-settle handling |
| `lifecycle-interrupt.test.ts` | turn-level interrupt: RPC `abort` delivery, confirmation from `agent_settled(aborted: true)`, unconfirmed interrupt handling, the interrupted status keeping its concurrency slot, consecutive interrupts, and `subagent_cancel` releasing it |
| `lifecycle-shutdown.test.ts` | shutdown and reload: timers stopping on `session_shutdown`, the flag being per load, state persisted cleanly, and kill-on-shutdown terminating live RPC workers and recording usage |
| `lifecycle-widget.test.ts` | the live widget: lazy install above the editor and TUI-only, the row following the child, an interrupted run never reading as active, the ticker refreshing elapsed time, clear-on-last-finish, interrupted rows sorting last, elapsed time measured from the start, and clicking a widget row opening the Live Inspector overlay (`ctx.ui.custom`) |
| `lifecycle-handoff.test.ts` | context handoff and resume: fork inheriting only the live branch, lineage linking without copying, one transcript per resume (including two fired in parallel), resume refusing a live child (when `mode` is omitted), and `subagent_clean` retaining a run dir that still owns a live run's transcript |
| `lifecycle-ownership.test.ts` | lifecycle characterization: overlapping waits resolve on interrupt while the worker still owns its slot/transcript and refuses a second process; controlled prompt failure leaves the run interrupted, successful steering reuses the same worker |
| `lifecycle-service.test.ts` | lifecycle owner units: validated lifecycle transitions and separate wait-completion/settled answers, run identity registry, worker handles and transcript occupancy |
| `lifecycle-waiters-notifications.test.ts` | waiter/notification characterization: overlapping run/plan waiters resolve once under out-of-order duplicate completions with notification suppression; aborting one overlapping waiter keeps the other's claim; interrupt settlement order for status, capture, persistence, announcement, waiters and widget refresh; stale activity and repeated interrupt confirmation authority; controlled prompt response gating rejected/successful resume ordering and announcement reset; pending completion notification dedup during an active turn |
| `lifecycle-waiter-notification-owners.test.ts` | waiter/notification owner units: `waiters.ts` overlap/abort/timeout/end and plan wait semantics; `notifications.ts` delivery claims, duplicate/pending/review/shutdown suppression, operational-warning dedup, announcement dedup/reset and snapshot filtering; neither mutates run status |
| `lifecycle-exposure.test.ts` | lazy tool exposure: declared when pi cannot reach them on demand, hidden behind codemode/`tool_search` but never `subagent`, re-checked on `/tools` changes, the note only when hidden, one registration per load, and an unbound `pi` leaving everything declared |
| `tool-adapters-characterization.test.ts` | pre-extraction tool-boundary characterization: exact tool schemas/descriptions/exposure, command/shortcut registration, and queued/active/stalled/interrupted/completed results, refusals and clean summaries |
| `tool-adapters.test.ts` | adapter units over fake runtime operations: thin validation/translation for `subagent` launch, wait/status/cancel/interrupt/resume/clean tools and command/shortcut routing; frozen snapshots stay unmutated and validation refusals skip the runtime |
| `worker-extension-paths.test.ts` | stale optional RTK path recovery: standalone, bundled, duplicate and removed RTK paths load once with one handler from temporary agent directories, required/unknown/authorization failures are diagnosed, and a stale path is surfaced through launch diagnostics |
| `worker-startup-smoke.ts` | isolated real Pi RPC startup smoke (run explicitly by the final gate/CI): deterministic local provider, extension registration marker, RPC request/response, settlement, removed-RTK-path coverage, missing-prerequisite and timeout failure paths, and teardown/leak checks; uses `support/worker-startup-fixture.ts` |
| `worker-launch-characterization.test.ts` | launch-boundary characterization: launch record and brief identity, role/mode, effective tools, capability ceiling, policy version/fingerprint and redaction for default, restricted and explicitly requested workers |
| `worker-launch-authorization.test.ts` | immutable per-launch decision: artifact agreement for default/restricted/explicit permissions, stale/mismatched/broadened grant rejection, and independent child enforcement of role ceilings, capability scope and stale grant responses |
| `support/lifecycle-harness.ts` (root compatibility re-export: `lifecycle-harness.ts`) | the fake `ExtensionAPI` and `rpc-harness.ts` the `lifecycle-*.test.ts` files drive, plus their waits (`waitForRunStatus`, `completeRun`); registered commands/shortcuts are recorded, `ctx.ui.confirm` is recorded and scripted (`confirmAnswer`) and `ctx.hasUI` is an option, so the human gate is exercised in both modes |
| `review.test.ts` | the vendored `/review`: strict-ESM load guard, the `__test__` surface, arg parsing (`tokenizeArgs`/`parseArgs`/`parseReviewPaths`/`parsePrReference`), and the verdict/findings rubric (`hasNeedsAttentionVerdict`, `hasBlockingReviewFindings`, code-fence skipping, verdict fall-through) |
| `orchestrator-gate.test.ts` | the settlement gate (`.pi/extensions/orchestrator/`): the pure decision function's five conditions and their reasons, report-only with no config, a configured condition blocking once and then reporting, `attemptCap` bounding every block and `0` disabling them, an override reporting instead of blocking, a child session never acting, a timed-out verification failing open while a passing or failing one still continues once, `reconstructGateState`'s last-entry/blocked-condition/loop-entry/ticket-08/malformed cases, `scanEditVerification` (the ticket-08 proxy with no command; only the configured command with one; the gate's own passing run) and `scanFailures`, the todo reader's format/closed-status/missing-dir/non-directory cases, the config reader's defaults/malformed/invalid/legacy-`retryCap` cases, and the factory through `fake-pi.ts` — every condition in one verdict, `gate-decided` published with `action: "settle"`, an earlier handler's entries carried forward, `continue` left alone when a goal owns it, block-then-settle across a simulated resume, an override consumed once, resume and tree navigation preserving the budget and blocked conditions, a non-completed outcome and an unevaluable todo condition reported rather than acted on, the override tool registered only for an opted-in project, and `/gate` with and without `--json` (the JSON now carries the advisor record as well) |
| `orchestrator-loop.test.ts` | the loop breaker: the pure no-progress rules (no fire on status polling or on a status command after each edit, fire on the third identical invocation with no edit in between, fire on a repeated failure signature across edits, no fire on a changed result or a two-call retry, a result-less record is not evidence, order-independent signatures, the bounded window) and the `tool_call` guard through `fake-pi.ts` — inert with no config, the third identical call blocked and recorded with the override named, non-loop tools never blocked, the override letting the call through and being consumed, the per-turn cap with the next turn re-arming it, the branch budget bounding loop blocks, a child session never blocking, a blocked call not becoming evidence, and `/gate` showing the loop block |
| `orchestrator-verify.test.ts` | the verification runner and the boundary's use of it: the platform shell invocation, bounded head-and-tail output, result classification (passed/failed/killed/truncated/malformed) and the fail-open set, an injected `exec` mapped through every outcome, the timeout/`maxBuffer`/signal handed to the host, a real process killed at its timeout, and the settlement boundary through `fake-pi.ts` — no command without config, a passing command continuing once with its result and not re-running on the next boundary, a failing command continuing once with its output, a timed-out command settling with the timeout in the verdict and the session still usable, an `exec` that throws reported as unavailable, and no run at all when there are no edits or in a child session |
| `orchestrator-advisor.test.ts` | the advisor (`.pi/extensions/orchestrator/advisor.ts`): the config block (defaults, a half-configured advisor off with a warning, invalid and capped numbers, `budget: 0` as a value), the trigger rules (one settlement block is not a trigger and the same conditions twice is, different conditions are not a repeat, `minGateBlocks`, an answered key, a loop block triggering on its own, an override not, the newest unanswered loop, a loop beating a gate trigger), the cooldown/budget/disabled skip reasons, `readAdvisorState`, the digest (bounded, `[digest truncated]`, carrying the failure signature and the verification *summary* while no tool output body reaches it), and `consultAdvisor` against a fake registry (one completion with the digest, no call and a provider-naming refusal without credentials, an unknown status treated as usable, a missing catalogue model, a provider error, an empty answer); plus the factory through `fake-pi.ts` — no advisor means no call or section, one consultation per trigger with an additive `sections.advisor`, an untouched `systemPrompt` and every other section identical, no `setModel`/`setThinkingLevel`, the verdict in a session entry, usage reaching `sessionManager.appendUsage`, no second consultation for a trigger already answered on the branch, cooldown and an exhausted budget making no call, a credential refusal surfaced as a notice that names the provider, an untrusted project and a delegated child doing nothing, and a digest with no tool output body end to end |
| `orchestrator-events.test.ts` | the typed orchestration bus and its emitters: payload round-trip through subscribe, a missing bus and a throwing bus/subscriber leaving the publisher intact, a `todo` create publishing and a `list` not, a completed subagent run publishing `run-settled`, and a completed plan publishing `plan-settled` exactly once through the lifecycle harness |
| `orchestrator-credentials.test.ts` | relocated credential lookup (`.pi/extensions/orchestrator/credentials.ts`): `authSourceFromRegistry` precedence, env-var fallback, missing/unknown auth handling, `providerEnvVar`, and `credentialFix` |
| `todos-tool.test.ts` | the sibling `.pi/extensions/todos.ts` tool: the six id-taking actions' missing-id / malformed-id / not-found responses, pinned against the pre-dedup output, plus a create→mutate→delete round trip |
| `rtk.test.ts` | the sibling `.pi/extensions/rtk.ts` bash rewrite hook: unavailable version probe (including rejected exec) disables with status and safe warning, exact literal allowlisted commands rewrite with exit codes 0/3, restricted/mutating/compound and arbitrary-argument commands are never sent to `rtk`, arbitrary or altered stdout is rejected, frozen and orchestrator-frozen inputs are skipped before invoking `rtk`, `RTK_DISABLED=1`, already-wrapped commands, non-bash/blank inputs, fail-open with no sensitive logs, and manifest-order integration proving read-only rewrites happen before orchestrator policy while policy still blocks restricted commands |
| `onboarding-config.test.ts` | the onboarding config/models core: dynamic provider-grouped registry models with no presets, preview/apply/backups/atomic writes, unrelated-key preservation, global vs trusted-project scope and override precedence, role config read back by the real `readDelegationConfig` reader, stale/invalid/symlink/untrusted/unavailable-model/read-only-tool refusals, and secret-stripping draft sanitization |
| `onboarding-startup.test.ts` | onboarding startup state contract: bootstrap marker shape, no-file silence, TUI-only/CI/subagent/configured-user/completed/dismissed/invalid exclusions, remind cooldown and skip, happy dashboard apply/completion, interrupted progress + resume at the saved step, and safe non-secret progress persistence |
| `onboarding-flow.test.ts` | the onboarding dashboard and commands: themed progress/revisit/back/skip/cancel, all-six role editor (model/thinking/enabled/read-only tools/baseline skills), preferences/review/guided feature screen, native `models`/`delegation`/`preferences`/`status`/`doctor` flows, document-level and confirmation cancellation, and local integration checks plus explicit-consent network/process gates |
| `onboarding-bootstrap.test.ts` | `scripts/bootstrap.sh`: read-only check/json/help, fresh local-path install verification, exclusive pending marker creation with mode 0600 and exact shape, existing-user silence/no synthesis, marker preservation, and no privileged installs |
| `onboarding-harness.ts` | onboarding fake host: scripted native prompts/confirmations/inputs, model-registry fixtures, temp workspace, and a keyboard driver for the custom TUI component |
| `devc.test.ts` | `bin/devc` run against stubbed `docker`/`devcontainer`/`tmux` (none of these bugs is visible from the dry run alone): the config hash tolerating a project with no `.dockerignore` and still covering one that exists, dry-run argv parity for `exec_in` and both attach forms, the rebuild lock being held while the container is replaced, a dry-run rebuild writing no config stamp, and `devc doctor`'s per-project report for both config layouts — a root-style `.devcontainer.json` project getting its section, uid line and stale line, and the Docker-in-Docker check proving the root config is actually read rather than only the layout being detected; each sandbox is removed when the file's tests finish, so a run leaves nothing in `$TMPDIR` (it used to leave ~33 directories per run) |
| `pi-wrapped.test.ts` | `bin/pi-wrapped` run against a stub `pi` first on PATH: argument passthrough (pi's own flags, `--`, a value with spaces, `@file`, `=`-joined pairs, and nothing added when there are no arguments), an agent dir already in the environment winning and a blank one counting as unset, the in-repo / subdirectory / real `git worktree add` selection agreeing with the dir `bin/pi-agent-dir` creates, the non-repository and never-created-dir fallbacks reported on stderr without the wrapper creating anything, pi's exit status passing through, and the executable/LF shape |
| `tmux-config.test.ts` | the truecolor claims in `.devcontainer/shell/tmux.conf` and the two skills that describe them: that the falsified `terminal-features` sentence stays gone, that `setenv -g` is named as what flips pi, and that both skills say a config edit needs a server restart and what that restart kills |
| `fake-pi.ts` | the fake extension host: records flags/tools/commands/shortcuts in order, dispatches events in registration order over one mutable event object (later handlers see earlier mutations; the last non-undefined result is what the double returns), records messages with delivery options and appended session entries, runs a registered tool with the host context, records `sessionManager.appendUsage` (the session's usage accounting), `pi.setModel` and `pi.setThinkingLevel` rather than applying them, and implements `pi.exec` over a real `execFile` (a timeout kills the process; `killed`/`truncated`/`128 + signal` follow pi's contract) unless a test supplies its own `exec`. `ctx.modelRegistry` is whatever the test supplies and absent by default: a model call is never invented, so the test that expects one supplies `find`/`complete` and counts the calls. It deliberately does not model pi's chained-transform composition (`before_agent_start` system-prompt chaining, `context` feedback), boundary-proposal merging, `tool_result` chaining, provider hooks, argument validation or interactive UI answers |
| `helpers.ts` | env/temp-dir isolation and polling helpers |
| `setup-deps.test.ts` | `setup-deps.sh` against sandboxed nested and flat global installs, plus missing-package preflight proving no repository links are created; every run uses a temporary script/repository copy |

The `lifecycle-*.test.ts` files drive the real extension factory with a fake
`ExtensionAPI`; all tmux access goes through `pi.exec`, so no tmux server or
child pi process is required. `PI_CODING_AGENT_DIR` is redirected to a temp
directory, so the tests never touch the real `~/.pi/agent` tree.

They are split by topic on purpose, and should stay split. Node runs test FILES
in parallel but tests inside one file strictly sequentially, and this behaviour
is mostly waiting: 89 tests, 71 `waitFor` calls, 20 fixed sleeps, ~96 s of wall
clock at 4% CPU while they were one file. That file alone set the 8-lane floor
for the whole suite. Split, the waits overlap; the heaviest of these files is
~20 s, and each passes alone. Merging two of them back together buys nothing
and costs the parallelism again.

`lifecycle-harness.ts` is the shared half: the fake `pi`, the waits that report
WHY a run never reached a status, and the fixtures. A per-test harness is a
fresh object inside a fresh temp agent dir, so these files are safe to run
concurrently with each other and with the rest of the suite.

## Not covered here

The parent composition wiring in `bootstrap/parent.ts` is largely straight
owner assembly over the tested runtime/presentation owners. The remaining
behavioral gaps, in rough order of size:

- **the widget's placement in a real terminal.** The tests render the component
  directly with a fake TUI and theme, so `setWidget` is called with the right
  key and placement but nothing proves the strip looks right in a live TUI.
  See "Manual check" below.
- **the child reporter** (`bootstrap/child.ts`) — its activity wiring is exercised
  (the harness fires the events and reads the snapshot back), as is the
  interrupted settle, but the atomic result writing and the shutdown fallback
  still need a real child pi process.
- **`attachToSubagentAndExit`** — spawns `attach-cli.ts` synchronously and ends in `process.exit`; `live-inspector.test.ts` covers `runAttachSubagentCli` and early-return behavior directly.
- **`subagent_clean` `all_sessions`** — only the in-session path is covered;
  `delete_files` in-session is now covered, including the transcript accounting
  and the retention of a run dir that still owns a live run's session file.
- **Context handoff against a real child.** `handoff.test.ts` and the lifecycle
  tests cover the argv, the seeded session files and the usage baseline without
  launching pi, but the end-to-end path — a real `pi` opening a forked or
  resumed transcript — needs credentials and is not part of the suite.
- **Escalation against a live child process.** The RPC supervisor and policy tests drive `extension_ui_request` confirmation forwarding in-process against the real factory, while live model credentialed end-to-end child runs require an opt-in integration harness.

Anything requiring a live child pi process — real context handoff on resume, RPC
`abort` against a real model turn, and liveness when a child hangs — needs an
opt-in integration harness with model credentials, which this devcontainer does
not have.

## Environment

Read once, when the extension factory runs:

| Variable | Default | Effect |
|---|---|---|
| `PI_SUBAGENT_MAX_CONCURRENT` | `8` | children running at once; the rest queue |
| `PI_SUBAGENT_NOTIFY` | `true` | push a message into the main session when a run ends |
| `PI_SUBAGENT_GC_DAYS` | `7` | delete run dirs older than this |
| `PI_SUBAGENT_KILL_ON_SHUTDOWN` | `false` | kill live children when the parent exits |
| `PI_SUBAGENT_INTERRUPT_CONFIRM_MS` | `3000` | how long `subagent_interrupt` waits for confirmation; `0` returns immediately |
| `PI_SUBAGENT_STALL_SECONDS` | `180` | silence, in whole seconds, before the widget calls a run stalled |
| `PI_SUBAGENT_TOOL_STALL_SECONDS` | `900` | the same, for a run inside a tool call, which is silent by construction |

A value that is set but is not a positive whole number is reported on stderr and
ignored, in favour of the default.

Integers are parsed strictly: `"3m"`, `"1e9"` and `"3.9"` are ignored in favour of
the default, because a threshold silently shortened by a typo is worse than one
that was never set.

## Tool exposure

`lifecycle-exposure.test.ts` covers lazy tool exposure: the six management tools are
registered with `exposure: "codemode"` when the harness reports
`codemode`/`tool_search` in the ACTIVE set, and plain otherwise; `subagent` is
never hidden; `/tools` switching discovery off mid-session re-registers them direct
on the next turn; the "these tools are hidden" note is added through
`prepareLoadout` only when they are; and an unbound `pi` (which throws from
`getActiveTools`, exactly as pi does before the runtime binds) leaves everything
declared.

The harness models pi's **declared set**, not just the definitions: a tool is
declared iff it is in the active set and its exposure is not `hidden`. Asserting
on `definition.exposure` instead is what let the first version of this feature —
which changed the exposure and removed nothing — pass 200 green tests (the suite is larger now; the point is that the payload assertion alone was not enough).

## Flakiness

`waitFor` polls with a 30s bound, because `node --test` runs test FILES in
parallel on a loaded machine and waits can slip by seconds. These waits take
well under a second in practice, so the bound only fires for a real break.

Driving the extension from a subagent shell needs `env -u PI_TMUX_SUBAGENT_CHILD`:
the factory checks that variable first and takes the child branch, registering
only the worker guards.

## Manual check for turn-level interrupt

With credentials available:

1. `subagent({ task: "count slowly from 1 to 200" })`, note the id.
2. `subagent_interrupt({ id })` mid-stream — it should report `interrupted`.
3. Confirm the transcript is intact and still writable. Attach
   (`pi --attach-subagent <id>`) or steer via `subagent_resume({ id, message, mode: "steer" })`,
   and watch it answer.
4. `subagent_cancel({ id })` to stop the child and release the concurrency slot.
   Resuming the transcript afterwards without `mode` requires `subagent_cancel`
   first — `subagent_resume` refuses while the interrupted child still holds the file.

## Manual check for the live widget

1. In a TUI session, start a run with a long task. A strip appears above the
   editor within a second: `◔ <id>  starting · 0s · <task>`.
2. Watch it follow the child: `● <id>  active 45s (bash) · 2m 0s · <task>` while
   it works, `◌ <id>  waiting 12s · 4m 3s · <task>` when the child goes quiet.
   Elapsed times must tick on their own, with nothing else happening.
3. Give the child a silent long tool (`sleep 600`): the row must stay `active`
   for `PI_SUBAGENT_TOOL_STALL_SECONDS` (default 900), not 180. A quiet tool is
   working, not hung.
4. Start a second run and check the cap: at most four rows, then `+N more`.
   After `subagent_interrupt`, the interrupted row sorts last so it cannot push a
   live run out of view.
5. `subagent_cancel` the last run: the strip disappears.
6. Run in `--mode rpc` and confirm no widget appears (RPC cannot render one).
