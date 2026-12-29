---
id: "wave1-09"
status: blocked
blocked-by: ["wave1-08"]
---

# wave1-09: Run authorized vanilla Pi baseline tasks and record acceptance-first results (P1)

**Parent:** [Wave 1 foundations integration specification](../2026-12-28-wave-1-foundations.md)
**Requirements:** R6
**Blocked by:** wave1-08
**Status:** blocked

**Priority:** P1 preparatory BENCH-01. **Execution gate:** explicitly blocked pending recorded live spend authorization; do not execute live model calls before that authorization. Never upstream of P0 or wave1-10.

## Scope

Only after explicit recorded live spend authorization (authorizing scope, models/tasks, and budget) and wave1-08's preserved protocol/clean fixtures, run the authorized representative benchmark tasks for the vanilla Pi baseline arm using the same models and repository snapshots as the paired state. Record acceptance results first (task check pass/fail), then efficiency metrics. Write reproducible result files under `tools/bench/results/` using the runner's existing schema, with protocol, versions, host load, failures, and limitations recorded. This ticket is P1 preparatory and must not gate P0 completion or any wave1-02..08/10 ticket.

Read-only preflight is allowed before wave1-01 completes; live spend and any mutations require wave1-01 preservation and the explicit authorization gate above. Because this ticket depends on wave1-08, it naturally follows wave1-08 but is never upstream of P0.

## Exclusions

No live model/token spend or network calls without explicit recorded authorization; no execution before wave1-08 and the authorization gate; no running on dirty fixtures; no measurement depending on ephemeral temp files; no claiming efficiency/acceptance without acceptance results; no modifying tasks, checks, models, or prompts post hoc to improve results; no real credential leakage; no inclusion in the wave1-10 P0 gate/same-HEAD requirement.

## Acceptance criteria

- [ ] Explicit live spend authorization is recorded in the ticket Evidence before any live call, including authorized scope/models/tasks/budget; absent authorization, stop without live spend and record that state.
- [ ] Clean fixtures, pinned repository snapshot, models, and preserved protocol from wave1-08 are confirmed; representative task results are recorded per cell with acceptance check result first, followed by efficiency metrics, protocol/versions, host load, failures, and limitations.
- [ ] Result files are committed under `tools/bench/results/` in the existing runner schema and are reproducible from repository artifacts; no ephemeral temp-only evidence.
- [ ] Evidence explicitly records P1 status and that wave1-09 is not required by or upstream of wave1-10/P0; paired baseline/changed revisions are allowed to differ per the R7 exemption.

## Failure conditions

- Live tokens are spent without explicit recorded authorization, outside the authorized scope, or before wave1-08/preconditions are satisfied.
- Runs occur on dirty fixtures, use unrecorded/ephemeral measurement inputs, or leak credentials/real profile data.
- Efficiency comparisons or acceptance claims are made without prior acceptance results; task checks/models/prompts are altered to pass.
- Failed/blocked runs are hidden, or wave1-09 is made a gate/dependency for P0 or wave1-10.

## Validation

Manual observations before any invocation: paste the explicit live spend authorization into Evidence, verify wave1-08's preserved protocol/clean fixture and `git status --short` clean fixture state, record `cat /proc/loadavg` and `ps`, and record authorized models/tasks. Only then run the exact authorized invocation, for example:

```sh
node tools/bench/run.mjs --state vanilla --vanilla --tasks <authorized-tasks> --models <authorized-models>
node tools/bench/summarize.mjs --state vanilla
```

Do not execute the live invocation in this ticket without authorization. Verify acceptance results precede any efficiency comparison, inspect committed result JSON under `tools/bench/results/` for schema/revision/host-load/failures/limitations, and record all commands, exits, and limitations in Evidence. If unauthorized, record the blocked status without running.

## Evidence

### Blocked — no live spend authorization recorded (P1, not a P0 gate)

- Checked ticket Evidence before any live invocation: **no explicit live spend authorization is recorded** (no authorizing scope, models/tasks, or budget). Per the execution gate, stopped without running any live model call or `node tools/bench/run.mjs` model run.
- No live tokens were spent, no network/model provider was called, no `tools/bench/results/<state>/...` result cell was written, and no prompts/models/tasks were changed. Wave1-08's token-free preserved protocol/artifact is at `tools/bench/offline-paired.mjs`, `tools/bench/README.md`, and `tools/bench/results/offline/paired-first-request.json`; it is only a fixed-prompt first-request offline observation, not representative task acceptance or an efficiency comparison.
- Status is recorded as **blocked** pending explicit live spend authorization and subsequent authorized representative vanilla task runs plus `summarize.mjs` comparison. This ticket is P1 preparatory and must not gate P0, wave1-10, or any wave1-02..08 ticket; paired baseline/changed revisions remain allowed to differ per the R7 exemption.
- Commands run: verification of existing ticket evidence/state only; no live `run.mjs` invocation was executed (the validation example is deliberately not run). Failures/limitations: blocked by absent authorization, so no acceptance results or efficiency metrics exist yet.

### Limited live-pilot authorization recorded before any live call (2026-12-28T19:44:57Z; full wave1-09 remains blocked)

- User authorization: "yep this is a good start" — approves ONLY a limited live pilot, not full Wave 2. This updated, bounded authorization is recorded here **before any live model call**.
- Authorized model: ONLY `openai-codex/gpt-6.3-astra` (GPT-6.3 Astra). No substitutions, alternate models, or retries.
- Authorized arms: `vanilla`, `current-warn`, `candidate` (one run per cell).
- Authorized tasks: `typo`, `single-file-bug`, `cross-file-change` (all three arms per task, at most 9 cells total, each cell run once; all three arms for a task run before the next task).
- Cumulative benchmark-token soft stopping target: 150,000 tokens across all 9 authorized cells, counting parent input/output/cache-read/cache-write and worker/subagent tokens. Actual usage is checked **after every run**; stop early if remaining budget is insufficient, usage is unknown, model/provider is wrong, or a systemic failure occurs.
- Not authorized: retries, model/provider substitution, default promotion, production changes, commits, pushes, or quality-gate runs. Full wave1-09 and wave1-16 remain blocked beyond this pilot; no full-grid benchmark or Wave 2 execution is authorized.

### Limited live-pilot preflight and results (2026-12-28; full wave1-09 remains blocked)

- Preflight (no model calls): `PI_OFFLINE=1 pi --list-models codex` lists `openai-codex gpt-6.3-astra`; `pi auth check --provider openai-codex --model openai-codex/gpt-6.3-astra` returned `ready` (authType `oauth`; no secret output). Initial `--no-refresh` check reported expired `invalid_state`; a normal non-model auth refresh made it `ready`. No credentials were copied, printed, or read directly.
- Fixtures verified before any live call: `typo` tree `4e3538d559a5c33a9deed08e32ad92b1605b55fb`, `single-file-bug` tree `df0c395f8e222e2df311110ea06d6c81cb3ecc57`, `cross-file-change` tree `b70018c8a4f01db403edf734842338312a300fc6`; all three worktrees reported `dirty=0` and matched their manifest/task snapshot hashes. Runner `--dry-run` for `pilot-vanilla`/`pilot-current-warn`/`pilot-candidate` loaded exactly one cell each per task for `openai-codex/gpt-6.3-astra`, with arms `vanilla`/`current-warn`/`candidate` and candidate-only config `PI_HARNESS_ADAPTIVE=1`.
- Host load before invocation (`/proc/loadavg`): `0.29 0.27 0.62 1/543 2995319`; checked-out revision `e738efaa29d98a9fed2ba53594f005a377e373c5`. Each cell ran sequentially via `node tools/bench/run.mjs` with its own explicit state label (`pilot-vanilla`, `pilot-current-warn`, `pilot-candidate`), default task timeouts, and fresh isolated worktrees; no retries or substitutions were made.
- Result paths: `tools/bench/results/pilot-{vanilla,current-warn,candidate}/openai-codex%2Fgpt-6.3-astra/{typo,single-file-bug}.json` (plus `.diff` and `sessions/` where written). All executed cells recorded `protocol.model = openai-codex/gpt-6.3-astra`, `runner = pi`, and the intended arm/guidance/candidate metadata; all recorded clean snapshots matching expected tree hashes.

| Task | Arm | Check (first) | Wall s | Tool calls | Workers/subagent sessions | Fresh | Cached | Cache write | Output | Subagent tokens | Total tokens | Cost USD |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| typo | vanilla | pass | 10.5 | 2 | 0 | 1,266 | 2,337 | 0 | 89 | 0 | 3,692 | 0.0146228 |
| typo | current-warn | pass | 21.0 | 3 | 1 | 6,321 | 16,984 | 0 | 144 | 11,870 | 35,319 | 0.063859144 |
| typo | candidate | pass | 20.6 | 3 | 1 | 5,095 | 13,104 | 0 | 151 | 17,982 | 36,332 | 0.053062386 |
| single-file-bug | vanilla | pass | 12.6 | 4 | 0 | 1,579 | 3,964 | 0 | 180 | 0 | 5,723 | 0.0214176 |
| single-file-bug | current-warn | pass (1 recorded tool error) | 36.3 | 6 | 2 (explore 1, coder 1) | 7,549 | 37,348 | 0 | 377 | 39,816 | 85,090 | 0.093166634 |
| single-file-bug | candidate | **unrun** (budget stop) | — | — | — | — | — | — | — | — | — | — |
| cross-file-change | vanilla | **unrun** (budget stop) | — | — | — | — | — | — | — | — | — | — |
| cross-file-change | current-warn | **unrun** (budget stop) | — | — | — | — | — | — | — | — | — | — |
| cross-file-change | candidate | **unrun** (budget stop) | — | — | — | — | — | — | — | — | — | — |

- Token accounting: after each run, `metrics.tokens` (parent + subagent/worker) was checked before the next run; per-cell fresh + cached + cache-write + output equals parent tokens (`sumParts`), and parent + subagent equals total. Cumulative actual usage: `3,692 + 35,319 + 36,332 + 5,723 + 85,090 = 166,156` tokens, which exceeded the 150,000 soft stopping target by 16,156 after the fifth cell. Per the stopping rule, no sixth cell was started; the remaining four authorized cells were deliberately not run. No retries, substitutions, default promotion, commits, pushes, production edits, or quality-gate runs were made.
- Failures/limitations: this is a partial pilot (5 of 9 cells complete, 4 unrun due to the cumulative soft budget stop); the fifth cell's actual usage crossed the target between-run check. Full wave1-09 representative/vanilla baseline results, comparison/summarization, and full Wave 2 remain blocked; wave1-16 remains blocked and unmodified. Existing dirty wave2 ticket edits were preserved.

### Structured authorization for wave21 typo role-split (recorded 2026-12-29T09:09:27.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "no worker should remain deepseek and astra the orchestrator", "you can increase budget so that everything works as expexted", then "go on" after the 300,000-token proposal. The structured record below is the single machine-readable authorization; all prior evidence and the blocked full wave1-09 status above are preserved.
- Structured authorization `wave21-typo-split-20261229`: status `active`, recorded at host UTC `2026-12-29T09:09:27.000Z`, expires at host UTC `2026-12-29T10:09:27.000Z` (+1 hour). Scope is `runner: pi` with standard roots `tasksDir: tools/bench/tasks` and `resultsRoot: tools/bench/results`.
- Authorized arms: `vanilla`, `current-warn`, `candidate`; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `typo` only, at most `3` cells total (one run per arm), budget `softTargetTokens: 300000` and `perCellReservationTokens: 100000` in tokens.
- No retries and no substitutions; no default promotion. The dedicated role-split fixture is `tools/bench/fixtures/wave21-typo-delegation.json` (not yet exercised live here).
- Prior experiment `wave1-09-pilot-20261228` lists only the 3 precise historical typo cells verified in `<agent-host>/subagents/<parent-session>/<run>/report.md` and under `tools/bench/results/` (`pilot-vanilla` 3692 tokens, `pilot-current-warn` 35319 tokens, `pilot-candidate` 36332 tokens; combined 75343 tokens).
- This authorization does not promote anything and does not unblock full wave1-09; no live model or benchmark call was made while recording it.

**ARCHIVED — FULLY USED (3/3 cells consumed): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-typo-split-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T09:09:27.000Z",
  "expiresAt": "2026-12-29T10:09:27.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["typo"],
  "maxCells": 3,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 300000,
    "perCellReservationTokens": 100000
  },
  "priorExperiment": {
    "id": "wave1-09-pilot-20261228",
    "cells": [
      {
        "path": "pilot-vanilla/openai-codex%2Fgpt-6.3-astra/typo.json",
        "sha256": "e80d4b961ecb4fc8afb79551512ec54d6de3ee04811e8fa6a3448afb820d949c",
        "totalTokens": 3692
      },
      {
        "path": "pilot-current-warn/openai-codex%2Fgpt-6.3-astra/typo.json",
        "sha256": "47d26255e5d3f1c01c8042808734efa723e41761e4b616321d30180206954983",
        "totalTokens": 35319
      },
      {
        "path": "pilot-candidate/openai-codex%2Fgpt-6.3-astra/typo.json",
        "sha256": "03f8010d31444f2eb6f02e7b3eebc48ce3d543318a241dbabd0f511188bd8c3a",
        "totalTokens": 36332
      }
    ]
  }
}
```

### Authorization `wave21-typo-split-20261229` used 3/3 cells (2026-12-29; full wave1-09 remains blocked)

- The authorization above was fully consumed: 3/3 authorized `typo` cells completed (one each for `vanilla`, `current-warn`, `candidate`) with no retries or substitutions. Its ledger at `tools/bench/results/.authorization/wave21-typo-split-20261229.json` records all 3 cells committed, no pending reservations, no overrun/model-stop, and cumulative usage `66,503` of the `300,000` soft target (`3,692` + `45,143` + `17,668`). The structured authorization block and all prior evidence above are preserved unchanged.
- Full wave1-09 scope remains blocked; this typo-only pilot does not unblock it, is not a same-model claim (the `current-warn` worker was `opencode-go/deepseek-v4.1-flash` against an `openai-codex/gpt-6.3-astra` parent), and grants no promotion or full Wave 2 execution. The validated pilot evidence is recorded in [wave21-08](2026-12-28-wave-2-1-direct-first-execution-08-optional-authorized-minimal-pilot.md).

### Structured authorization for wave21 single-file-bug role-split (recorded 2026-12-29T09:26:05.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "yep go ahead" — approves a new single-file-bug pilot with a 300,000-token soft budget, one run per arm for `vanilla`, `current-warn`, and `candidate`, Astra parent with DeepSeek workers. This is an OFFLINE authorization record only; no live model or benchmark call was made.
- Structured authorization `wave21-bug-split-20261229`: status `active`, recorded at host UTC `2026-12-29T09:26:05.000Z`, expires at host UTC `2026-12-29T10:26:05.000Z` (+1 hour). The id and ledger path `tools/bench/results/.authorization/wave21-bug-split-20261229.json` are fresh, and the output state roots `wave21-bug-{vanilla,current-warn,candidate}` do not yet exist. Scope is `runner: pi` with standard roots `tasksDir: tools/bench/tasks` and `resultsRoot: tools/bench/results`.
- Authorized arms: `vanilla`, `current-warn`, `candidate`; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `single-file-bug` only, at most `3` cells total (one run per arm), budget `softTargetTokens: 300000` and `perCellReservationTokens: 100000` in tokens. All eight required conditions are true.
- No retries and no substitutions; no default promotion. The dedicated role-split fixture is the same `tools/bench/fixtures/wave21-typo-delegation.json` (`mode: warn`, all roles `opencode-go/deepseek-v4.1-flash`, thinking `high`).
- Prior experiment `wave1-09-pilot-20261228` lists ONLY the two exact historical `single-file-bug` cells under `tools/bench/results/`: `pilot-vanilla` (`5723` tokens) and `pilot-current-warn` (`85090` tokens), with sha256 verified from the recorded cell files. Historical typo cells and other pilot artifacts are not included.
- This authorization does not promote anything, does not unblock full wave1-09, and makes no same-model claim; no live model or benchmark call was made while recording it. All prior evidence and the archived typo JSON block above are preserved unchanged.

**ARCHIVED — FULLY USED (3/3 cells consumed): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-bug-split-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T09:26:05.000Z",
  "expiresAt": "2026-12-29T10:26:05.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["single-file-bug"],
  "maxCells": 3,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 300000,
    "perCellReservationTokens": 100000
  },
  "priorExperiment": {
    "id": "wave1-09-pilot-20261228",
    "cells": [
      {
        "path": "pilot-vanilla/openai-codex%2Fgpt-6.3-astra/single-file-bug.json",
        "sha256": "cc99bd70c54cc64ca579758d3c6f665811a4504f02db9214b5b7e17f771b2c24",
        "totalTokens": 5723
      },
      {
        "path": "pilot-current-warn/openai-codex%2Fgpt-6.3-astra/single-file-bug.json",
        "sha256": "68eb23e3f81becb8109db05b275101fe5129f0cc04fb20d6c58a40994dc4effd",
        "totalTokens": 85090
      }
    ]
  }
}
```

### Structured authorization for wave21 cross-file-change role-split (recorded 2026-12-29T09:53:01.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "yep you can increase it too to make sure everything runs smooth" — approves a new cross-file-change pilot with all three arms and an increased 450,000-token soft target, one run per arm for `vanilla`, `current-warn`, and `candidate`, Astra parent with DeepSeek workers. This is an OFFLINE authorization record only; no live model or benchmark call was made.
- Structured authorization `wave21-cross-split-20261229`: status `active`, recorded at host UTC `2026-12-29T09:53:01.000Z`, expires at host UTC `2026-12-29T10:53:01.000Z` (+1 hour). The id and ledger path `tools/bench/results/.authorization/wave21-cross-split-20261229.json` are fresh, and the output state roots `wave21-cross-{vanilla,current-warn,candidate}` do not yet exist. Scope is `runner: pi` with standard roots `tasksDir: tools/bench/tasks` and `resultsRoot: tools/bench/results`.
- Authorized arms: `vanilla`, `current-warn`, `candidate`; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `cross-file-change` only, at most `3` cells total (one run per arm), budget `softTargetTokens: 450000` and `perCellReservationTokens: 150000` in tokens. All eight required conditions are true.
- No retries and no substitutions; no default promotion. The dedicated role-split fixture is the same `tools/bench/fixtures/wave21-typo-delegation.json` (`mode: warn`, all roles `opencode-go/deepseek-v4.1-flash`, thinking `high`).
- No `priorExperiment` is declared because there are no historical `cross-file-change` result cells under `tools/bench/results/`; the earlier pilot stopped on budget before this task, and historical typo/single-file-bug cells are not included.
- This authorization does not promote anything, does not unblock full wave1-09, and makes no same-model claim; no live model or benchmark call was made while recording it. All prior evidence and the archived typo and single-file-bug JSON blocks above are preserved unchanged.

**ARCHIVED — FULLY USED (3/3 cells consumed): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-cross-split-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T09:53:01.000Z",
  "expiresAt": "2026-12-29T10:53:01.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["cross-file-change"],
  "maxCells": 3,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 450000,
    "perCellReservationTokens": 150000
  }
}
```

### Authorization `wave21-cross-split-20261229` used 3/3 cells (2026-12-29; full wave1-09 remains blocked)

- The authorization above was fully consumed: 3/3 authorized `cross-file-change` cells completed (one each for `vanilla`, `current-warn`, `candidate`) with no retries or substitutions. Its ledger at `tools/bench/results/.authorization/wave21-cross-split-20261229.json` records all 3 cells committed, no pending reservations, no overrun/model-stop, and cumulative usage `113,776` of the `450,000` soft target (`6,794` + `90,778` + `16,204`). The structured authorization block and all prior evidence above are preserved unchanged (block contents byte-for-byte).
- Full wave1-09 scope remains blocked; this cross-file-change-only pilot does not unblock it, is not a same-model claim (the `current-warn` worker was `opencode-go/deepseek-v4.1-flash` against an `openai-codex/gpt-6.3-astra` parent), and grants no promotion or full Wave 2 execution. The validated pilot evidence is recorded in [wave21-08](2026-12-28-wave-2-1-direct-first-execution-08-optional-authorized-minimal-pilot.md).

### Structured authorization for wave21 complex supplemental role-split (recorded 2026-12-29T11:14:18.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "go on" — approves the exact proposed 1,800,000-token 9-run pilot for the three supplemental tasks, one run per arm for `vanilla`, `current-warn`, and `candidate`, Astra parent with DeepSeek workers. This is an OFFLINE authorization record only; no live model or benchmark call was made.
- Structured authorization `wave21-complex-split-20261229`: status `active`, recorded at host UTC `2026-12-29T11:14:18.000Z`, expires at host UTC `2026-12-29T14:14:18.000Z` (+3 hours). The id and ledger path `tools/bench/results/.authorization/wave21-complex-split-20261229.json` are fresh, and the output state roots `wave21-complex-{vanilla,current-warn,candidate}` do not yet exist. Scope is `runner: pi` with `tasksDir: tools/bench/supplemental/tasks` and standard `resultsRoot: tools/bench/results`.
- Authorized arms: `vanilla`, `current-warn`, `candidate`; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `supplemental-retry-bug`, `supplemental-feature-cache`, `supplemental-audit-redaction` only, at most `9` cells total (one run per task-arm cell), budget `softTargetTokens: 1800000` and `perCellReservationTokens: 200000` in tokens. All eight required conditions are true.
- Planned execution is one cell each in sequential task-major order (`supplemental-retry-bug` then `supplemental-feature-cache` then `supplemental-audit-redaction`; within each task `vanilla`, `current-warn`, `candidate`), sharing fresh states `wave21-complex-vanilla`, `wave21-complex-current-warn`, and `wave21-complex-candidate` across tasks. No retries, substitutions, or default promotion; the dedicated role-split fixture is the same `tools/bench/fixtures/wave21-typo-delegation.json` (`mode: warn`, all roles `opencode-go/deepseek-v4.1-flash`, thinking `high`).
- No `priorExperiment` is declared because there are no historical `supplemental-*` result cells under `tools/bench/results/`; historical typo/single-file-bug/cross-file-change cells are not included.
- This authorization does not promote anything, does not unblock full wave1-09, and makes no same-model claim; no live model or benchmark call was made while recording it. All prior evidence and the archived JSON blocks above are preserved unchanged.

**TERMINALLY STOPPED 5/9 (unknown usage, no further runs): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-complex-split-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/supplemental/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T11:14:18.000Z",
  "expiresAt": "2026-12-29T14:14:18.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["supplemental-retry-bug", "supplemental-feature-cache", "supplemental-audit-redaction"],
  "maxCells": 9,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 1800000,
    "perCellReservationTokens": 200000
  }
}
```

- Offline verification (no live calls): `parseAuthorizationRecord` returned `ok` (`authorized`, id `wave21-complex-split-20261229`, record hash `f3dd098d278d1605ebe9ed73e1a91e1c949646d0f1af9428af871d8cae59165d`); `validateAuthorizationPlan` returned `ok` for all three arms over the three tasks; prior-result scan found `attributed=0`, `unattributed=0`, `errors=0`; no ledger/lock or `wave21-complex-*` state roots exist; dry-run planned 3 cells per arm with expected task snapshots and `route=unaffected` (vanilla) / `route=matched` (current-warn, candidate) using `wave21-typo-delegation.json`; `git diff --check` passed.

### Structured authorization for wave21 resume remaining cache/audit role-split (recorded 2026-12-29T12:13:01.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "yes" — approves a fresh `1,600,000`-token soft token budget and `400,000` reservation each for precisely the 4 remaining cells: ONLY `supplemental-feature-cache`/`candidate`, then `supplemental-audit-redaction` for `vanilla`, `current-warn`, and `candidate`. This is an OFFLINE authorization record only; no live model or benchmark call was made.
- Structured authorization `wave21-resume-split-20261229`: status `active`, recorded at host UTC `2026-12-29T12:13:01.000Z`, expires at host UTC `2026-12-29T14:13:01.000Z` (+2 hours). The id and ledger path `tools/bench/results/.authorization/wave21-resume-split-20261229.json` are fresh, and the output state roots `wave21-resume-{vanilla,current-warn,candidate}` do not yet exist. Scope is `runner: pi` with `tasksDir: tools/bench/supplemental/tasks` and `resultsRoot: tools/bench/results`.
- Authorized arms: `vanilla`, `current-warn`, `candidate`; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `supplemental-feature-cache` and `supplemental-audit-redaction` only, at most `4` cells total, budget `softTargetTokens: 1600000` and `perCellReservationTokens: 400000` in tokens. All eight required conditions are true.
- Binding execution restrictions: ONLY the `supplemental-feature-cache` `candidate` cell, then the `supplemental-audit-redaction` cells `vanilla`, `current-warn`, and `candidate` (exactly 4 planned cells). No reruns of earlier cells (including any `supplemental-retry-bug` cell or the historical `supplemental-feature-cache` `vanilla`/`current-warn` cells), no retries, no substitutions, and no default promotion. Timeout protocol v2 applies (`420000` ms / 420 s for `supplemental-feature-cache` and `supplemental-audit-redaction`); the same role-split fixture `tools/bench/fixtures/wave21-typo-delegation.json` (`mode: warn`, all roles `opencode-go/deepseek-v4.1-flash`, thinking `high`) applies, with `PI_HARNESS_ADAPTIVE=1` on candidate.
- No `priorExperiment` is declared: the earlier 5 committed supplemental cells are attributed to `wave21-complex-split-20261229` and remain untouched; there are no historical unattributed supplemental cells in this authorization scope. Earlier typo/single-file-bug/cross-file-change cells are not included.
- This authorization does not promote anything, does not unblock full wave1-09, and makes no same-model claim; all prior evidence and archived JSON blocks above are preserved unchanged.

**TERMINALLY STOPPED 3/4 (unknown usage, no further runs): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-resume-split-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/supplemental/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T12:13:01.000Z",
  "expiresAt": "2026-12-29T14:13:01.000Z",
  "arms": ["vanilla", "current-warn", "candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["supplemental-feature-cache", "supplemental-audit-redaction"],
  "maxCells": 4,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 1600000,
    "perCellReservationTokens": 400000
  }
}
```

- Offline verification (no live calls): `parseAuthorizationRecord` returned `ok` (`authorized`, id `wave21-resume-split-20261229`, record hash `fcc65422807c57175447821a9db9378544f0e97c841f6ab1f16ae030affa1251`); `validateAuthorizationPlan` returned `ok` for the exact 4 planned cells (`supplemental-feature-cache`/`candidate` + `supplemental-audit-redaction`/`vanilla`,`current-warn`,`candidate`); `scanAuthorizationResultCells` found `attributed=0`, `unattributed=0`, `errors=0`; the id had zero pre-existing occurrences and the ledger/lock paths and `wave21-resume-{vanilla,current-warn,candidate}` state roots do not exist; `priorExperiment` is absent. Offline dry-runs without authorization or live calls planned exactly 4 cells total (2 candidate, 1 vanilla, 1 current-warn) with expected snapshots `6cc0575c7cd2d372a97e1701462839ab6f515df0` / `f25e20a285a63059505a41c869f8a5825cc276f6`, protocol v2 420 s, `wave21-typo-delegation.json`, and `route=unaffected` (vanilla) / `route=matched` (current-warn, candidate); `git diff --check` passed.

### Structured authorization for wave21 final audit-redaction candidate role-split (recorded 2026-12-29T13:54:01.000Z; full wave1-09 remains blocked)

- User authorization in conversation: "remove the 420s timeout and let's go" — accepts the proposed fresh single 500,000-token soft final security run prioritizing review readiness. This is an OFFLINE authorization record only; no live model or benchmark call was made.
- Structured authorization `wave21-final-audit-20261229`: status `active`, recorded at host UTC `2026-12-29T13:54:01.000Z`, expires at host UTC `2026-12-29T16:54:01.000Z` (+3 hours). The id and ledger path `tools/bench/results/.authorization/wave21-final-audit-20261229.json` are fresh, and the output state root `wave21-final-candidate` does not yet exist. Scope is `runner: pi` with `tasksDir: tools/bench/supplemental/tasks` and `resultsRoot: tools/bench/results`.
- Authorized arm: `candidate` ONLY; authorized parent models: only `openai-codex/gpt-6.3-astra`; expected worker model: `opencode-go/deepseek-v4.1-flash` (role-split, explicitly not same-model). Authorized tasks: `supplemental-audit-redaction` only, at most `1` cell total (one run), budget `softTargetTokens: 500000` and `perCellReservationTokens: 500000` in tokens. All eight required conditions are true.
- Explicit execution terms: one-shot `--timeout 0` for the single candidate cell with no in-flight token cap (the 500,000-token soft target is checked after the run), while other check caps remain unchanged (existing check/oracle command caps retained). No retries, no substitutions, and no default promotion. The same role-split fixture `tools/bench/fixtures/wave21-typo-delegation.json` (`mode: warn`, all roles `opencode-go/deepseek-v4.1-flash`, thinking `high`) applies. Review completion and quality results are prioritized and recorded first; no timing comparison is authorized or claimed.
- No `priorExperiment` is declared. This authorization does not promote anything, does not unblock full wave1-09, and makes no same-model claim; no live model or benchmark call was made while recording it. All prior evidence and archived JSON blocks above are preserved unchanged.

**ARCHIVED — FULLY USED (1/1 cells consumed): this block is historical evidence only and is not a live authorization.**

```json
{
  "version": 1,
  "id": "wave21-final-audit-20261229",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/supplemental/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-29T13:54:01.000Z",
  "expiresAt": "2026-12-29T16:54:01.000Z",
  "arms": ["candidate"],
  "models": ["openai-codex/gpt-6.3-astra"],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": ["supplemental-audit-redaction"],
  "maxCells": 1,
  "conditions": {
    "acceptanceFirst": true,
    "allArmsPerTaskBeforeNext": true,
    "noDefaultPromotion": true,
    "noRetries": true,
    "noSubstitutions": true,
    "oneRunPerCell": true,
    "stopOnUnknownUsage": true,
    "stopOnWrongModel": true
  },
  "budget": {
    "unit": "tokens",
    "softTargetTokens": 500000,
    "perCellReservationTokens": 500000
  }
}
```

- Offline verification (no live calls): `parseAuthorizationRecord` returned `ok` (`authorized`, id `wave21-final-audit-20261229`, record hash `b641e43381f8201cf3cf8670b3cc6342218cc866e3fb171a7ecc9ba08fca2f04`); `validateAuthorizationPlan` returned `ok` for the single candidate cell; `scanAuthorizationResultCells` found `attributed=0`, `unattributed=0`, `errors=0`; the id had zero pre-existing occurrences and the ledger/lock paths and `wave21-final-candidate` state root do not exist; `priorExperiment` is absent. Dry-run with `--timeout 0`, `--arm candidate`, `--tasks supplemental-audit-redaction`, `--models openai-codex/gpt-6.3-astra`, `--worker-model opencode-go/deepseek-v4.1-flash`, and `PI_ORCHESTRATOR_DELEGATION_CONFIG=tools/bench/fixtures/wave21-typo-delegation.json` planned exactly 1 cell with snapshot `f25e20a285a63059505a41c869f8a5825cc276f6`, `config=PI_HARNESS_ADAPTIVE=1,PI_ORCHESTRATOR_DELEGATION_CONFIG=...`, and `route=matched`; host load was `1.62 1.23 1.69` with no competing bench process; previous authorization ledgers remain present and valid JSON; `git diff --check` passed.
