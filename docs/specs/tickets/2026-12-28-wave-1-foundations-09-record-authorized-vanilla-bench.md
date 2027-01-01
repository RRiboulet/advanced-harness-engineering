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

### Wave 7 role-split pilot — authorization and predeclaration (2026-12-31)

Owner: requesting repository user, confirming the proposed six runs and 600,000-token budget with “with deepseek workers go”. At `61584bd`, run vanilla then current-warn once per task in the order below. Use isolated pinned fixtures, existing task checks and timeouts (120/240/240 s), same Astra parent and the wave21-typo-delegation config for DeepSeek workers. Send only benchmark task/fixture context to approved providers; no secrets, real project tasks or raw transcripts for publication. Store sanitized evidence locally. Stop on unknown usage, insufficient reservation, invalid evidence, wrong route/model, snapshot drift or systemic failure; no retries, substitution or promotion. Count all usage including workers and caches; an in-flight cell can exceed the soft target. Inspect acceptance and verification before costs, retain failures. Three categories only; not a same-model comparison, a full baseline or Wave 7 completion.

```json
{
  "version": 1,
  "id": "wave7-split-20261231",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-31T11:02:57.000Z",
  "expiresAt": "2026-12-31T12:30:00.000Z",
  "arms": [
    "vanilla",
    "current-warn"
  ],
  "models": [
    "openai-codex/gpt-6.3-astra"
  ],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": [
    "typo",
    "single-file-bug",
    "cross-file-change"
  ],
  "maxCells": 6,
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
    "softTargetTokens": 600000,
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

**Closed — all six cells consumed (2026-12-31 11:05 UTC).** The original record above is archived as plain JSON, not active authorization. Ledger `wave7-split-20261231`: six committed, no pending, no stop; 224,556/600,000 tokens, no further runs authorized. States `wave7-split-vanilla` and `wave7-split-current-warn`.

Acceptance first: 3/3 in each arm, identical diffs for each pair (guide spelling only; cart quantity fix without test change; four-file rename), checks passed, no retries, rework or human interventions. One parent error recorded on current-warn cross-file change; the check still passed. All four expected workers captured on the authorized DeepSeek route; all parents Astra. The comparison tool excludes all three mixed pairs from same-model efficiency claims.

| Task / arm | Load before→after | Seconds | Total tokens | Parent fresh/cache/output | Worker tokens | Tools / workers | Estimated USD |
|---|---|---:|---:|---|---:|---|---:|
| typo / vanilla | 0.26→0.22 | 9.06 | 3,689 | 1265/2335/89 | 0 | 2/0 | 0.01461 |
| typo / warn | 0.27→0.48 | 22.12 | 51,091 | 7790/31168/212 | 11,921 | 9/1 | 0.08412 |
| single-file-bug / vanilla | 0.48→0.38 | 11.31 | 5,725 | 1578/3961/186 | 0 | 4/0 | 0.02165 |
| single-file-bug / warn | 0.38→0.45 | 32.57 | 72,026 | 8074/40004/367 | 23,581 | 16/2 | 0.09785 |
| cross-file-change / vanilla | 0.42→0.55 | 15.34 | 6,721 | 1893/4423/405 | 0 | 9/0 | 0.03311 |
| cross-file-change / warn | 0.50→1.10 | 31.69 | 85,304 | 10430/58194/529 | 16,151 | 17/1 | 0.12955 |

Descriptive only (n=3 per arm; different tasks, one trial each). Median / nearest-rank p95 seconds: vanilla 11.31 / 15.34, warn 31.69 / 32.57. Estimated USD per accepted change: 0.0231 vs 0.1038. No generalization to other categories, attribution to worker quality, route decision or default promotion. Full baseline and same-model comparison remain blocked.

### Wave 7 supplemental role-split pilot — authorization and predeclaration (2026-12-31)

Owner: requesting user, “go ahead” in response to the nine-cell 3M-token proposal, including preparation. Use only the three isolated synthetic supplemental fixtures at `61584bd` plus local evidence. No new defaults, unrelated repository tasks, credential content or raw session publication. Send only task/fixture and harness context to the approved model providers. Local sanitized result records and private accounting only. The six-run simple pilot is separate and exhausted. No historical results are regraded.

Run serially in recorded task order, vanilla then current-warn then candidate for each, one attempt per cell. Use `wave7-complex-<arm>`, the existing wave21-typo-delegation config, unmodified prompts, tree hashes, acceptance tests and v2 per-task timeouts (240/420/420 s). Preliminary routes matched, supplemental offline tests 18/18. Temporary bubblewrap mounts hide task graders, prior results, history and other worktrees from agent processes and isolate check network; private pre-check file digest manifests record the final candidate. These controls are not proof of strict review. No raw patch recovery from sanitized text. Score exit, timeout, pinned behavior and regression checks, scope and exact-final review evidence separately before usage/time. Review unavailable is not signoff. Three tasks only, no same-model efficiency claim. Retain all failures and unknowns. Stop on missing usage/evidence, route/model mismatch, drift, contamination, systemic failure or insufficient reservation; no retries, substitutions or timeout extensions. Count all parent, worker and cache usage; in-flight overrun possible.

```json
{
  "version": 1,
  "id": "wave7-complex-20261231",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/supplemental/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-31T12:10:31.000Z",
  "expiresAt": "2026-12-31T15:10:00.000Z",
  "arms": [
    "vanilla",
    "current-warn",
    "candidate"
  ],
  "models": [
    "openai-codex/gpt-6.3-astra"
  ],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "tasks": [
    "supplemental-retry-bug",
    "supplemental-feature-cache",
    "supplemental-audit-redaction"
  ],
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
    "softTargetTokens": 3000000,
    "perCellReservationTokens": 333333
  }
}
```

**Terminal stop — 2026-12-31 12:24 UTC, 5/9 attempted.** Original authorization archived above (plain JSON); do not resume. The ledger records five attempts, no pending reservation and `model-parity-unknown`. Unrun: cache candidate and all three audit-redaction cells. No retries, substitutions, regrading or further spend. Historical runs unchanged.

Acceptance first: four automated passes and one failed, timed-out attempt. Each of the four completed cells' sanitized patches applied in a fresh copy of the corresponding fixture; all resulting regular file content hashes matched the private pre-check manifests. No proof of independent approval of the exact final content: reviewer activity is not signoff. No efficiency conclusion from one retry task, incomplete cache/audit coverage or mixed models.

| Supplemental task / arm | Check / process | Load before→after | Seconds | Accounted tokens | Est. USD | Tools | Worker roles |
|---|---|---|---:|---:|---:|---:|---|
| retry-bug / vanilla | pass / exit 0 | 1.28→0.89 | 28.61 | 19,030 | 0.08766 | 11 | none |
| retry-bug / current-warn | pass / exit 0 | 0.82→0.76 | 130.11 | 224,211 | 0.21901 | 38 | two coders, reviewer |
| retry-bug / candidate | pass / exit 0 | 0.70→0.74 | 98.76 | 147,902 | 0.20841 | 18 | reviewer |
| feature-cache / vanilla | pass / exit 0 | 0.68→0.74 | 78.02 | 36,608 | 0.16832 | 10 | none |
| feature-cache / current-warn | failed / SIGKILL | 0.84→0.75 | 420.13 | unknown | unknown | unknown | incomplete capture |

- The last cell passed 19/19 project tests but failed the separate documentation check on the qualified statement that an infinite TTL never expires. The patch distinguishes finite expiry and accepts Infinity; investigate a potential grader false positive separately. This does not reverse the timeout or imply that remaining acceptance checks passed.
- The sandbox staged private worker records and copied them out on normal runner return. SIGKILL preempted that step and final manifest creation. Staging metadata showed an explorer and two coders completed, a security reviewer still marked running, and a resume boundary. The official budget reasons are `worker-resume-unproven` and `worker-session-missing`. The first four cells used 427,751 tokens; fifth-cell and experiment totals, overrun and remaining budget are unknown. Do not assign zero or use the partial display count as the total.
- Before a newly authorized run: verify surviving worker accounting under forced process-group termination and resumed sessions, and require independent review tied to the exact final digest before claiming review readiness. The temporary sandbox is not a permanent runner change or strict isolation attestation.

### Proposed authorization for Wave 7 supplemental pilot — HOLD, NOT ACTIVE (owner approval recorded 2026-12-31T17:55:57Z; amended for refreeze 19bd494 and inline Grok accounting)

- **Owner approval vs execution:** the requesting repository user approved exactly this pilot-only scope at host UTC `2026-12-31T17:55:57Z`, expiring at host UTC `2027-01-01T17:55:57Z` (24 hours). The approval is amended by the user to include inline Grok reviewer accounting and the refrozen framework revision below, while keeping the same approval window, fresh ID, labels, cell limit, token target, per-cell reservation, and no-extension rule. Approved scope: only the three supplemental tasks × three arms = at most `9` cells, `3,000,000` soft token target, `350,000` per-cell reservation, serial one attempt per cell in the exact frozen plan schedule below, `--isolated-review` plus inline `--grok-review` accounting on every cell, frozen revision `19bd494d715aae22c3b160059b52afd61d9920df` (tree `5e96102120582db66c6fafffdbc6be76460871f9`) and route A (`openai-codex/gpt-6.3-astra` parent with `opencode-go/deepseek-v4.1-flash` workers on the pinned `tools/bench/fixtures/wave21-typo-delegation.json`), no retry or substitution, 7-day private evidence retention (no raw sessions shared; preserve sanitized audit/ledgers), and stops on insufficient reservation, unknown usage, model mismatch, invalid evidence, or protocol drift. Inline review uses the same single pending cell reservation and combined accounting; it adds no cell, reservation, budget, or expiry. This is **approval only, not execution and not spend**: no live call may start until the staged runner payload below is cleared and activated. Approval has **no extensions**; after `2027-01-01T17:55:57Z` it expires and any further spend requires a fresh owner decision and fresh ID.
- **HOLD state and outstanding terms:** `reviewer` and `security-reviewer` are approved as controller model roles pinned to `xai/grok-4.7` (`provider: xai`, model id `grok-4.7`, thinking `high`); they are not independent human identities and no human sign-off is claimed. Local per-role Ed25519 controller key pairs are not yet provisioned (`~/.local/state/advanced-harness-engineering/review-keys` absent). The production controller auto-generates each role key pair only inside `controller.review()` on the first accepted paid cell's inline review, after the cell has executed and its result was written; dry-run and runner startup do not create keys. Provision the controller keys safely offline before activation through the controller's own auto-init/pre-provision path (never manual keys, never copied into a cell/reviewer child, never inside workspace/results), or activation remains HOLD. Dedicated least-privilege profile/provider-auth and remaining preflight blockers are recorded in [wave7-12](2026-12-30-wave-7-stabilization-and-measurement-12-confirm-pilot-scope.md). The proposed payload is deliberately staged as a plain `json` block (not a `bench-authorization` fence) with explicit HOLD so `parseAuthorizationRecord` sees no active grant and any live invocation fails closed. Do not activate it until those terms are cleared and recorded.
- **Fresh ID, distinct labels, no invented history:** fresh ID `wave7-pilot-20261231`; distinct output labels `wave7-pilot-vanilla`, `wave7-pilot-current-warn`, and `wave7-pilot-candidate` (unchanged). No `priorExperiment` is declared and no historical usage is claimed, reset, regraded, or assigned zero. Closed ledgers/IDs `wave7-split-20261231`, `wave7-complex-20261231`, and earlier `wave21-*` records remain closed and preserved untouched. Earlier approval and HOLD evidence above remains historical; this amendment supersedes only the staged payload's freeze, schedule, and `reviewerModel` omission.
- **Frozen scope and exact frozen plan rotating order:** frozen revision `19bd494d715aae22c3b160059b52afd61d9920df` (tree `5e96102120582db66c6fafffdbc6be76460871f9`); `runner: pi`, `tasksDir: tools/bench/supplemental/tasks`, `resultsRoot: tools/bench/results`; arms `vanilla`, `current-warn`, `candidate`; parent `openai-codex/gpt-6.3-astra`; worker `opencode-go/deepseek-v4.1-flash` (role-split, never same-model); tasks `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`; `maxCells: 9`; `softTargetTokens: 3000000`; `perCellReservationTokens: 350000`; `reviewerModel: xai/grok-4.7`. Exact frozen plan task order is audit first, then cache, then retry, with each task's frozen rotation: `supplemental-audit-redaction` (timeout `420000` ms, fixture `f25e20a285a63059505a41c869f8a5825cc276f6`) as `vanilla -> current-warn -> candidate`; `supplemental-feature-cache` (timeout `420000` ms, fixture `6cc0575c7cd2d372a97e1701462839ab6f515df0`) as `current-warn -> candidate -> vanilla`; `supplemental-retry-bug` (timeout `240000` ms, fixture `477e68477d49c19e56b834548f748d6c95e7a286`) as `candidate -> vanilla -> current-warn`. Every cell uses `--isolated-review --grok-review` with inline reviewer accounting (`security-reviewer` for `supplemental-audit-redaction`, `reviewer` for the other two tasks) and clean pinned fixtures, unchanged prompts/checks, and protocol v2 timeouts; one attempt per cell, no retries, substitutions, or default promotion. Any revision, route/model, fixture, check, task, protocol, or scope drift invalidates this record. Since eight reservations already total `2,800,000`, a ninth reservation fits only if actual committed usage leaves enough headroom; otherwise stop on insufficient reservation rather than extending the target.

**HOLD — staged proposed runner payload only; NOT an active grant. Do not activate until controller keys are safely pre-provisioned, the dedicated profile/provider-auth preflight is cleared, and the remaining terms are recorded. Plain JSON (not `bench-authorization`).**

```json
{
  "version": 1,
  "id": "wave7-pilot-20261231",
  "status": "active",
  "scope": {
    "runner": "pi",
    "tasksDir": "tools/bench/supplemental/tasks",
    "resultsRoot": "tools/bench/results"
  },
  "recordedAt": "2026-12-31T17:55:57.000Z",
  "expiresAt": "2027-01-01T17:55:57.000Z",
  "arms": [
    "vanilla",
    "current-warn",
    "candidate"
  ],
  "models": [
    "openai-codex/gpt-6.3-astra"
  ],
  "workerModel": "opencode-go/deepseek-v4.1-flash",
  "reviewerModel": "xai/grok-4.7",
  "tasks": [
    "supplemental-audit-redaction",
    "supplemental-feature-cache",
    "supplemental-retry-bug"
  ],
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
    "softTargetTokens": 3000000,
    "perCellReservationTokens": 350000
  }
}
```

- **Offline in-memory validation only (no live call, reservation, ledger, or result):** on-disk `parseAuthorizationRecord` over this ticket returned `authorization-structured-evidence-missing` with `0` `bench-authorization` fences, proving no active grant exists on disk. Wrapping the exact staged plain-JSON bytes (`1004` bytes) in a synthetic in-memory `bench-authorization` fence returned `ok`/`authorized` (record hash `238c666fc461193c12db7b0af06c554c2a43188c9367542fefab7617d865fd69`), with `reviewerModel=xai/grok-4.7`, `workerModel=opencode-go/deepseek-v4.1-flash`, `maxCells=9`, `expiresAt=2027-01-01T17:55:57.000Z`, `softTargetTokens=3000000`, `perCellReservationTokens=350000`, and task order `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`. Expiry check: `authorized` 1 ms before expiry, `authorization-expired` exactly at expiry and 1 ms after. `validateAuthorizationPlan` returned `ok` for all 9 individual task×arm cells and for each arm's three-cell plan over `tools/bench/supplemental/tasks` and `tools/bench/results`; an out-of-scope `typo` cell was rejected `authorization-task-not-authorized`. No `wave7-pilot-*` state root, ledger, or lock exists; no `priorExperiment`/historical usage was declared or invented. The staged payload remains HOLD and inactive.

### Activation attempt and immediate stop — no cells run (2026-12-31T19:56:40Z–19:57:03Z)

- **Activation window and terms:** Activated the already-approved staged `wave7-pilot-20261231` payload in this ticket by changing only its fence from plain `json` to `json bench-authorization` at `2026-12-31T19:56:40Z`; the exact 1,004-byte payload was unchanged (SHA-256 `238c666fc461193c12db7b0af06c554c2a43188c9367542fefab7617d865fd69`, `parseAuthorizationRecord` `ok`/`authorized`, record hash `238c666fc461193c12db7b0af06c554c2a43188c9367542fefab7617d865fd69`). Terms unchanged: expiry `2027-01-01T17:55:57Z`, `maxCells: 9`, serial frozen order audit → cache → retry with rotations `vanilla -> current-warn -> candidate`, `current-warn -> candidate -> vanilla`, `candidate -> vanilla -> current-warn`; `3,000,000` soft target tokens and `350,000` per-cell reservation; `--isolated-review --grok-review`, `reviewerModel: xai/grok-4.7`, parent `openai-codex/gpt-6.3-astra`, worker `opencode-go/deepseek-v4.1-flash` (role-split); no pin, limit, or scope changed.
- **Sanitized pre-activation checks:** Frozen worktree HEAD `19bd494d715aae22c3b160059b52afd61d9920df` / tree `5e96102120582db66c6fafffdbc6be76460871f9`, clean (0 status entries); frozen plan SHA-256 `afad1180d274ba431df93522ed96e9c8fb7e0abf6b9c35333a874b0923d1d5c0`, `baseline.mjs --check` exit 0 (`no drift`, protocol `e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18`); manifest/plan fixture pins match (`supplemental-audit-redaction` `f25e20a285a63059505a41c869f8a5825cc276f6`, `supplemental-feature-cache` `6cc0575c7cd2d372a97e1701462839ab6f515df0`, `supplemental-retry-bug` `477e68477d49c19e56b834548f748d6c95e7a286`); public key fingerprints `reviewer` `bdad8342c2ab1121231b584c266053ff82fdadadcb41e55fece14b2538050f63`, `security-reviewer` `631de0d5ada5fa7ff48ac3e2984ce1ad99924270ca1fd0876ba76084807d349d`; offline launcher preflight exit 0 (fresh private profile, bubblewrap isolation available, host markers hidden, trusted auth present); plan validation `ok` for all 9 task×arm cells and `authorization-task-not-authorized` for out-of-scope `typo`; expiry valid until `2027-01-01T17:55:57.000Z`; no `wave7-pilot-*` ledger, lock, or result-path collision; host load `0.48 0.81 1.34`.
- **Stop reason (preflight failure/uncertainty):** The frozen worktree `run.mjs` resolves `REPO_ROOT` to `/home/ubuntu/advanced-harness-engineering/.worktrees/wave7-11-refreeze-19bd494` and reads that checkout's tracked, older `docs/specs/tickets/2026-12-28-wave-1-foundations-09-record-authorized-vanilla-bench.md`, which has no active `bench-authorization` fence; its `parseAuthorizationRecord` returned `authorization-structured-evidence-missing` while the main checkout returned `authorized`. Making the frozen worktree see the active record would require editing the immutable frozen checkout outside the authorized ownership scope. Per the stop rule, no live cell was launched: all 9 cells are unrun, with zero provider calls, tokens, reservations, ledger, or result files created.
- **Deactivation:** Fence reverted to plain `json` at `2026-12-31T19:57:03Z`; on-disk `parseAuthorizationRecord` again returns `authorization-structured-evidence-missing` with 0 `bench-authorization` fences, and payload/pins/limits/scope are preserved. No commit or push; wave7-12 and wave7-13 remain blocked.

### Fresh runtime grant and stopped attempt — wave7-pilot2-20261231 (2026-12-31T20:23:12Z–20:32:33Z)

- **Approval and fresh terms:** Owner approval recorded `2026-12-31T20:23:12Z`, expires `2027-01-01T20:23:12Z` (24 hours; no extensions). Fresh ID `wave7-pilot2-20261231`; distinct output labels `wave7-pilot2-vanilla`, `wave7-pilot2-current-warn`, `wave7-pilot2-candidate`. Copied the previous staged approved JSON in this ticket (`wave7-pilot-20261231`) and changed only `id`, `recordedAt`, `expiresAt` (1,005 bytes, SHA-256 `c2b7989f742a50015d27ec8cc415bb21a1991257d3d0d29bacc0acff1ca8c82f`). Same terms: `maxCells: 9`, `3,000,000` soft token target, `350,000` per-cell reservation, parent `openai-codex/gpt-6.3-astra`, worker `opencode-go/deepseek-v4.1-flash` (role-split), reviewer `xai/grok-4.7` INCLUDED, tasks `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`, arms `vanilla`, `current-warn`, `candidate`, and all eight conditions true. No `priorExperiment` or historical usage was declared, reset, or altered. Frozen plan order remained audit → cache → retry with rotations `vanilla -> current-warn -> candidate`, `current-warn -> candidate -> vanilla`, `candidate -> vanilla -> current-warn`.
- **Pre-activation checks:** Main checkout remained inactive (`authorization-structured-evidence-missing`, 0 `bench-authorization` fences). Frozen worktree stayed at `19bd494d715aae22c3b160059b52afd61d9920df` (tree `5e96102120582db66c6fafffdbc6be76460871f9`) with tracked files unchanged except the temporary runtime appendix; old untracked `wave7-pilot-vanilla` result/diff and old ledger `wave7-pilot-20261231` were preserved unchanged (result SHA-256 `08813ea15eddbd41fc72002f801a3a85d3410dcec24f4ea9b2e286cef9135aee`, diff SHA-256 `ae44deead4133ab6b2bc2dad2c6a1b805cb260407f1cedbb88fe668fe408b51d`, ledger SHA-256 `29bcb530a4b3d47f77c77f8ffb882dafd828c62d25454e0691c19344ae048c73`). Frozen plan `--check` exited 0 with `no drift (protocol e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18)`; controller public key fingerprints matched pins `reviewer` `bdad8342c2ab1121231b584c266053ff82fdadadcb41e55fece14b2538050f63` and `security-reviewer` `631de0d5ada5fa7ff48ac3e2984ce1ad99924270ca1fd0876ba76084807d349d`. Trusted xAI OAuth was near expiry (~9 min remaining) and was refreshed only through Pi's official local auth storage normal provider flow (`pi auth print-bearer-token --provider xai --min-expiry 20m`, output discarded; exit 0), yielding `2027-01-01T02:20:52.289Z` (~355 min remaining at `2026-12-31T20:25:52Z`); no credential content was printed or exposed. A separate private launcher copy outside the repo differed from the dedicated temporary launcher only in the three `wave7-pilot-*` → `wave7-pilot2-*` labels. Offline preflight exited 0 (bubblewrap isolation available, fresh private profiles, host markers hidden, trusted auth present, no leftover profile/probe directories); no `wave7-pilot2-*` ledger, lock, or result collision existed; host load before launch was `1.33 1.14 0.83`.
- **Runtime activation and restoration:** Appended one `json bench-authorization` runtime appendix fence only to the frozen worktree wave1-09 ticket at `2026-12-31T20:26:46Z` (frozen ticket SHA-256 `fe8e5201cbc019ac40e9b7e2e1eb3f678f5da42263b3a6b890d914057a970a78`). Frozen `parseAuthorizationRecord` returned `ok`/`authorized` with record hash `c2b7989f742a50015d27ec8cc415bb21a1991257d3d0d29bacc0acff1ca8c82f`, and all 9 planned task×arm cells validated; the main ticket was never activated. After the stop, only that appended section was removed, restoring exact original SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa` at `2026-12-31T20:32:33.962Z`; both checkouts again return `authorization-structured-evidence-missing` with 0 fences.
- **Cell 1 attempt (stopped on nonzero / unknown review usage):** `supplemental-audit-redaction` / `vanilla` ran serially via `umask 077; BENCH_LIVE_MODE=activated timeout 1100 node <private-launcher-copy> live vanilla supplemental-audit-redaction` from the original checkout. The launcher exited 1 (`RUN_STATUS ok:false exitCode:1 signal:null spawnError:false`; `CLEANUP_STATUS ok:true removed:true`); no retry was made. Result `/home/ubuntu/advanced-harness-engineering/.worktrees/wave7-11-refreeze-19bd494/tools/bench/results/wave7-pilot2-vanilla/openai-codex%2Fgpt-6.3-astra/supplemental-audit-redaction.json` (SHA-256 `302fd9d6a65c1f6f62acd8251d49a48c5bd6da5cb1023ebb73cd182a100b9503`) has `status=accepted`, `runnerStatus=completed`, `exitCode=0`, `overallPassed=true`, check passed, `wallMs=70254.966`, 15 tools, parent `openai-codex/gpt-6.3-astra` verified, zero workers, known cell usage `46,233` tokens (fresh `6,718`, cached `36,965`, output `2,550`, est. USD `0.17053`), snapshot tree `f25e20a285a63059505a41c869f8a5825cc276f6`, harness revision `19bd494...` / tree `5e961...` with `dirty=true` (grant appendix plus generated outputs only), diff `supplemental-audit-redaction.diff` (SHA-256 `704da8a46c3f35b1308e44c3af939ea638c8a825c3a54aea622ad67fe83d3025`, 6,644 bytes, 5 changed/untracked files). Result host load before→after was `1.78→2.17`.
- **Stop cause and ledger:** Inline Grok review (`security-reviewer`, model `xai/grok-4.7`) failed with unknown usage. Original-checkout ledger `tools/bench/results/.authorization/wave7-pilot2-20261231.json` records `pending` cell `pi|vanilla|openai-codex%2Fgpt-6.3-astra|supplemental-audit-redaction` with `reservationTokens=350000`, review `role=security-reviewer`, `model=xai/grok-4.7`, `resultSha256=302fd9d6a65c1f6f62acd8251d49a48c5bd6da5cb1023ebb73cd182a100b9503`, `workspaceDigest=03aed16ba078c10cab5341f8a101c226b61c725beabb327de8a54bfaf0563e73`, `status=failed`, `ok=false`, `tokens=null`, `usageKnown=false`, `unknownReasons=["review-usage-unknown"]`, review `startedAt=2026-12-31T20:28:58.938Z`, `settledAt=2026-12-31T20:31:58.966Z` (180.028 s, matching the fixed 180 s reviewer dispatch timeout). No receipt or verdict was produced; `committed=[]`, `usedCells=[]`, `lastStop=null`. The cell's known 46,233 tokens do not establish combined cell-plus-review or pilot totals (unknown); the 350,000-token reservation remains uncommitted/pending. Per the stop rule, no further cell was launched: cells 2–9 remain unrun.
- **Retention and status:** Evidence (result, diff, private session files, ledger, private preflight/cell logs, launcher copy) is retained privately for seven days; no raw session content, credential contents, or raw output was published. No commit or push. Wave 7 remains blocked; this is a stopped attempt, not a successful pilot, and no efficiency, acceptance, or review-readiness claim is made.


### Fresh workflow-only runtime grant and stopped attempt — wave7-workflow-20261231 (2026-12-31)

- **Fresh workflow-only runtime grant:** owner approval recorded for the workflow-only isolated nine-cell pilot, fresh ID `wave7-workflow-20261231`, runtime window `2026-12-31T21:08:21Z` to `2027-01-01T21:08:21Z` (24 hours, no extensions). The payload was copied from the prior staged `wave7-pilot-20261231` JSON in this ticket changing only `id` and the two timestamps and removing the `reviewerModel` field (973 bytes, SHA-256 `0a520cd590b8be145e66f87e734b6a75b8d1ed5e89c2d4f46e748d884ea57206`, record hash `124fd775e2cdbaf40306248617ce1251278ad1e8b09dbb1ea7df04abd44176cc`). Terms: scope `runner: pi`, `tasksDir: tools/bench/supplemental/tasks`, `resultsRoot: tools/bench/results`; arms `vanilla`, `current-warn`, `candidate`; parent `openai-codex/gpt-6.3-astra`; worker `opencode-go/deepseek-v4.1-flash`; tasks `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`; `maxCells: 9`, `softTargetTokens: 3000000`, `perCellReservationTokens: 350000`; all eight conditions true; no `priorExperiment`; no retries, substitutions, force, review or added workflow; `--isolated` only. Prior unknown stops `wave7-pilot-20261231` (ledger SHA-256 `29bcb530a4b3d47f77c77f8ffb882dafd828c62d25454e0691c19344ae048c73`) and `wave7-pilot2-20261231` (ledger SHA-256 `62eec687399c0a0213f04d3e8e7b233bd80f64c53facdf5c3c0feb9d53360abc`) were preserved separately and their budgets were never reused. No Grok/provider `xai` access, key derivation, credentials or refresh checks exist in the new private launcher; raw credentials were not printed or passed on command lines.
- **Frozen plan and pre-activation validation:** frozen clean worktree `.worktrees/wave7-workflow-07e962c` at `07e962c31a66eb2becafcb1cd5cefeb7ac8f8800` (tree `46ea48b5ebd7d293582a1df19eaf2d4ee2887e63`, protocol fingerprint `e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18`). Durable plan SHA-256 `afad1180d274ba431df93522ed96e9c8fb7e0abf6b9c35333a874b0923d1d5c0`; `baseline.mjs --check` exited 0 with `no drift`. Offline private-launcher preflight exited 0 (fresh private profile selected only `openai-codex` and `opencode-go` for harness, frozen package path only for harness, host markers hidden, no credentials in argv/env outside profile); all 9 isolated workflow dry-runs exited 0 with matching snapshots and routes (`route=unaffected` vanilla, `route=matched` current-warn/candidate). Both checkouts returned `authorization-structured-evidence-missing` with 0 `bench-authorization` fences; no prior ID or results existed; fresh ledger/lock/state paths were absent; load `0.28–0.94`.
- **Runtime activation and restoration:** the single `json bench-authorization` fence was appended only to the tracked wave1-09 ticket in frozen worktree `.worktrees/wave7-workflow-07e962c` at `2026-12-31T21:51:07.592Z`; main checkout stayed inactive. Frozen parse returned `ok`/`authorized`, all 9 task×arm cells and each arm three-cell plan validated, out-of-scope `typo` rejected `authorization-task-not-authorized`. After the stop the sole runtime appendix was removed at `2026-12-31T21:59:52.044Z`, restoring the frozen ticket exact SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa`; both checkouts again return `authorization-structured-evidence-missing` with 0 fences, no lock or temporary profiles remain, and only the fresh ledger and designated frozen outputs/session evidence were retained privately for seven days.
- **Stopped attempt (cell 2 timeout / usage unknown):** cell 1 `supplemental-audit-redaction`/`vanilla` completed exit 0, accepted, check passed, known usage `55,891` tokens, 0 workers. Cell 2 `supplemental-audit-redaction`/`current-warn` timed out and was SIGKILLed at `420,127.994` ms (task timeout `420,000` ms): `status=timeout`, `runnerStatus=timeout`, `acceptanceReasons=[runner-timeout, candidate-integrity-failed]`, check passed, 2 workers (`explore`, `coder`) on `opencode-go/deepseek-v4.1-flash`, worker usage known `697,577` tokens, parent usage unknown (observed `162,973`), so cell and experiment totals are **unknown**. Per the stop rule no retry, substitution, force or further cell was launched: cells 3–9 are unrun. New ledger `tools/bench/results/.authorization/wave7-workflow-20261231.json` (SHA-256 `716de6be390cb6a96a9f5673d813141cd4b6800b0a95c45ac332a4523d7f15a6`) records 2 committed cells, pending null, no lastStop/terminalStop. Full sanitized table, digests and unrun list are in [wave7-13](2026-12-30-wave-7-stabilization-and-measurement-13-run-isolated-pilot.md); wave7-12 remains blocked and acceptance criteria remain open. No commit or push.


### Fresh-only runtime grant and stopped attempt — wave7-fresh-20261231 (2027-01-01T00:18Z–00:26Z)

- **Fresh-only runtime grant:** owner approval recorded for the fresh-only isolated nine-cell pilot, fresh ID `wave7-fresh-20261231`, runtime window `2026-12-31T23:46:24Z` to `2027-01-01T23:46:24Z` (24 hours, no extensions). The payload was copied from the staged `wave7-pilot-20261231` JSON in main wave1-09 changing only `id` and the two timestamps and removing the `reviewerModel` field (970 bytes, SHA-256 `54d725c574749b94b3407ac9ff8acf02c45b563ab9751c11c94dff2fd4898b5b`, record hash `daedeff07759a728ccbd34df70357364180381909d17b13388297621599dfae1`). Terms: scope `runner: pi`, `tasksDir: tools/bench/supplemental/tasks`, `resultsRoot: tools/bench/results`; arms `vanilla`, `current-warn`, `candidate`; parent `openai-codex/gpt-6.3-astra`; worker `opencode-go/deepseek-v4.1-flash`; tasks `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`; `maxCells: 9`, `softTargetTokens: 3000000`, `perCellReservationTokens: 350000`; all eight conditions true; no `priorExperiment`; no `reviewerModel`, no review or added workflow; `--isolated --fresh-only` (excludes Pi tool `subagent_resume`); no retries, substitutions or force. Prior unknown stops `wave7-pilot-20261231` (ledger SHA-256 `29bcb530a4b3d47f77c77f8ffb882dafd828c62d25454e0691c19344ae048c73`), `wave7-pilot2-20261231` (ledger SHA-256 `62eec687399c0a0213f04d3e8e7b233bd80f64c53facdf5c3c0feb9d53360abc`) and `wave7-workflow-20261231` (ledger SHA-256 `716de6be390cb6a96a9f5673d813141cd4b6800b0a95c45ac332a4523d7f15a6`) were preserved separately and their budgets were never reused. No Grok/provider `xai` access, key derivation, credentials or refresh checks exist in the new private launcher; raw credentials were not printed or passed on command lines.
- **Frozen plan and pre-activation validation:** frozen clean worktree `.worktrees/wave7-noresume-1836fb7` at `1836fb73fec0675d902c534b856c19df63ceade5` (tree `06f0542620521f7ce8a6cd9ff87771e6a5e9f3e1`, protocol fingerprint `e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18`). Durable plan `/home/ubuntu/.local/state/advanced-harness-engineering/bench/1836fb73fec0675d902c534b856c19df63ceade5/plan.json` SHA-256 `afad1180d274ba431df93522ed96e9c8fb7e0abf6b9c35333a874b0923d1d5c0`; `baseline.mjs --check` exited 0 with `no drift (protocol e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18)`; a second disposable generation had identical SHA-256 and `cmp` exit 0; a disposable copy changing only `tasks.benchmark-number.timeoutMs` `300000 -> 300001` (SHA-256 `6bdd247ccb1d6305e123ff608d4face60226efb67660cf63d99c186ae20462f9`) exited 1 with `drift detected: tasks.benchmark-number.timeoutMs: changed`. Pinned supplemental fixtures were clean at manifest trees `supplemental-audit-redaction` `f25e20a285a63059505a41c869f8a5825cc276f6`, `supplemental-feature-cache` `6cc0575c7cd2d372a97e1701462839ab6f515df0`, `supplemental-retry-bug` `477e68477d49c19e56b834548f748d6c95e7a286`; delegation config raw SHA-256 `df53d3783c3c212e008742496e93b1d20c2be1e562a83d894d90324f21b86f0e` (parsed compact `648d52582a6cdf6696d1d04ed7a77340d5cd9bee182bab208ec60348714a29d3`, `mode: warn`, all six roles `opencode-go/deepseek-v4.1-flash`). Offline private-launcher preflight exited 0 (fresh private profile: vanilla `openai-codex` only, harness `openai-codex`+`opencode-go`; harness `packages` pointed only at the new checkout; host markers hidden; no credentials in argv/env outside profile); all 9 `--isolated --fresh-only` dry-runs exited 0 in frozen serial order with matching revision/snapshots/routes and printed `freshOnly=true` `excludedTools=subagent_resume`. Both checkouts returned `authorization-structured-evidence-missing` with 0 `bench-authorization` fences; no `wave7-fresh-*` ledger, lock, state or result existed. Load before activation was `0.63 2.37 3.60`.
- **Runtime activation and restoration:** the single `json bench-authorization` fence was appended only to the tracked wave1-09 ticket in frozen worktree `.worktrees/wave7-noresume-1836fb7` at `2027-01-01T00:18:08.713Z` (original ticket SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa`, updated `cb32810bab9dfb3b7bc0932398ec94064c954817ed451acd12a2ddfd946b12bf`); main checkout stayed inactive (0 fences). Frozen `parseAuthorizationRecord` returned `ok`/`authorized` with record hash `daedeff07759a728ccbd34df70357364180381909d17b13388297621599dfae1`; all 9 task×arm cells and each arm three-cell plan validated, out-of-scope `typo` rejected `authorization-task-not-authorized`, expiry valid through `2027-01-01T23:46:24.000Z`. After the stop the sole runtime appendix was removed at `2027-01-01T00:26:32.401Z`, restoring the frozen ticket exact SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa`; both checkouts again return `authorization-structured-evidence-missing` with 0 fences, no authorization lock or temporary profile/probe directory remains, and only the fresh ledger and designated frozen outputs/session evidence were retained privately for seven days.
- **Stopped attempt (cell 2 timeout / usage unknown):** exact serial order `supplemental-audit-redaction` `vanilla -> current-warn -> candidate`, then `supplemental-feature-cache`, then `supplemental-retry-bug`. Cell 1 `supplemental-audit-redaction`/`vanilla` completed exit 0: `status=accepted`, `runnerStatus=completed`, check passed, `overallPassed=true`, `wallMs=54216.259277`, `14` tools, 0 workers, `32739` known tokens (fresh `6821`, cached `23827`, output `2091`), verified parent `openai-codex/gpt-6.3-astra`, snapshot `f25e20a285a63059505a41c869f8a5825cc276f6`, integrity digests equal, `excludedTools=[subagent_resume]`. Cell 2 `supplemental-audit-redaction`/`current-warn` timed out and was SIGKILLed at `420160.463544` ms (task timeout `420,000` ms; launcher exit 1): `status=timeout`, `runnerStatus=timeout`, check passed, `overallPassed=false`, `acceptanceReasons=[runner-timeout]`, 3 workers (1 `explore`, 2 `coder`; all `opencode-go/deepseek-v4.1-flash`; two workers `361765` known tokens, third `coder` incomplete with observed `216055`; observed worker total `577820` not official), parent usage unknown (observed `77428`), official cell/experiment totals **unknown** with `unknownReasons=[parent-usage-unknown, worker-session-incomplete]` (observed combined `655248` is not a total). Per the stop rule no retry, substitution, force or further cell was launched: cells 3–9 remain unrun. New ledger `tools/bench/results/.authorization/wave7-fresh-20261231.json` (SHA-256 `8d4a984762e7a7b6c42ee719d5ab1acc63120ba6f912ddda0ec5f8334a309a81`) records 2 committed cells, pending null, usedCells 2, `lastStop`/`terminalStop` `model-parity-unknown`; cumulative known tokens `32739` of `3000000`, remaining unknown. Full sanitized table, digests and unrun list are in [wave7-13](2026-12-30-wave-7-stabilization-and-measurement-13-run-isolated-pilot.md); wave7-12 remains blocked and acceptance criteria remain open. No commit or push.

### Untimed fresh-only runtime grant and stopped attempt — wave7-untimed-20270101 (2027-01-01; wave7-12 remains blocked)

- **Fresh untimed runtime grant:** owner approval recorded for the untimed fresh-only isolated nine-cell pilot, fresh ID `wave7-untimed-20270101`, runtime window `2027-01-01T01:35:46Z` to `2027-01-02T01:35:46Z` (24 hours, no extensions). The payload was copied from the staged `wave7-pilot-20261231` JSON in main wave1-09 changing only `id` and the two timestamps and removing the `reviewerModel` field (972 bytes, SHA-256 `4a5e7c0fb1485e20c9314f9df6a7d60b2f63ffab242989f2cbc6091788d4a8c5`, record hash `7ebe86baf231a961ed6b50c0e1eaa85da318efacc7a74bcba84686263a763a43`). Terms: scope `runner: pi`, `tasksDir: tools/bench/supplemental/tasks`, `resultsRoot: tools/bench/results`; arms `vanilla`, `current-warn`, `candidate`; parent `openai-codex/gpt-6.3-astra`; worker `opencode-go/deepseek-v4.1-flash`; tasks `supplemental-audit-redaction`, `supplemental-feature-cache`, `supplemental-retry-bug`; `maxCells: 9`, `softTargetTokens: 3000000`, `perCellReservationTokens: 350000`; all eight conditions true; no `priorExperiment`; no `reviewerModel`, no review or added workflow; ONLY `--isolated --fresh-only --timeout 0` (no outer timeout); no retries, substitutions, force, resumes or model/role additions; no XAI/provider access, key derivation, credentials or refresh checks in the new private launcher; raw credentials were never printed or passed on command lines. Prior stopped runs `wave7-pilot-20261231` (ledger SHA-256 `29bcb530a4b3d47f77c77f8ffb882dafd828c62d25454e0691c19344ae048c73`), `wave7-pilot2-20261231` (ledger SHA-256 `62eec687399c0a0213f04d3e8e7b233bd80f64c53facdf5c3c0feb9d53360abc`), `wave7-workflow-20261231` (ledger SHA-256 `716de6be390cb6a96a9f5673d813141cd4b6800b0a95c45ac332a4523d7f15a6`) and `wave7-fresh-20261231` (ledger SHA-256 `8d4a984762e7a7b6c42ee719d5ab1acc63120ba6f912ddda0ec5f8334a309a81`) were preserved untouched; their budgets were never reused.
- **Frozen plan and pre-activation validation:** frozen clean worktree `.worktrees/wave7-untimed-3486c1a` at `3486c1a07448b0b2fe42c02811f3b816a430fe45` (tree `2d4aebbe518a270c47e67b6872d41d149d4f5679`, protocol fingerprint `e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18`). Durable plan `/home/ubuntu/.local/state/advanced-harness-engineering/bench/3486c1a07448b0b2fe42c02811f3b816a430fe45/plan.json` SHA-256 `afad1180d274ba431df93522ed96e9c8fb7e0abf6b9c35333a874b0923d1d5c0`; `baseline.mjs --check` exited 0 with `no drift (protocol e2796cb3e62f32fe97a870ab8fd3e7605afad78befb8fbcce13b9b18fba45c18)`. Pinned supplemental fixtures were clean at manifest trees `supplemental-audit-redaction` `f25e20a285a63059505a41c869f8a5825cc276f6`, `supplemental-feature-cache` `6cc0575c7cd2d372a97e1701462839ab6f515df0`, `supplemental-retry-bug` `477e68477d49c19e56b834548f748d6c95e7a286`; delegation config raw SHA-256 `df53d3783c3c212e008742496e93b1d20c2be1e562a83d894d90324f21b86f0e`. Offline private launcher `/tmp/wave7-untimed-live.WnDfSkg8/bench-workflow-launcher.mjs` (new `mktemp -d` mode `0700`, copied code-only from the prior launcher with updated paths/tree/state and `--timeout 0` added to live and dry args; live has no outer timeout) preflight exited 0 (fresh private profiles: vanilla `openai-codex` only, harness `openai-codex`+`opencode-go`, harness `packages` pointing only at the new checkout, host markers hidden, bubblewrap available). All 9 `--isolated --fresh-only --timeout 0` dry-runs exited 0 in frozen serial order with expected revision/snapshots/routes and printed `freshOnly=true`, `excludedTools=subagent_resume`, `timeoutMs=0`. Both checkouts returned `authorization-structured-evidence-missing` with 0 `bench-authorization` fences; no `wave7-untimed-*` ledger, lock, state or result existed.
- **Runtime activation and restoration:** the single `json bench-authorization` fence was appended only to the tracked wave1-09 ticket in frozen worktree `.worktrees/wave7-untimed-3486c1a` at `2027-01-01T01:39:44.617Z` (original ticket SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa`, updated `a6376d7cd1cdce3a8a783aa5376b9addd982f5d9a3f108eadb7ffb36f0acbe99`); main checkout stayed inactive (0 fences; SHA-256 `7a50b27801792311893a61889f79492ef948a41367eff74028ae144a0510e9d5`). Frozen `parseAuthorizationRecord` returned `ok`/`authorized` with record hash `7ebe86baf231a961ed6b50c0e1eaa85da318efacc7a74bcba84686263a763a43`; all 9 task×arm cells and each arm three-cell plan validated, out-of-scope `typo` rejected `authorization-task-not-authorized`, expiry valid through `2027-01-02T01:35:46.000Z`. At the stop, the sole runtime appendix was removed at `2027-01-01T02:13:20.623Z`, restoring the frozen ticket exact SHA-256 `4ada2b70d7d25c8b159f900a55e0519f5b5a31f49e17b6dbc65f4dd3a1fdfffa`; both checkouts again return `authorization-structured-evidence-missing` with 0 fences, no authorization lock or temporary profile/probe directory remains, and only the fresh ledger, frozen outputs/session evidence and private launcher/logs were retained privately for seven days.
- **Outcome (5/9 cells, stopped on insufficient per-cell reservation):** cells ran serially in the frozen rotation with fresh private profiles, per-cell prechecks (load/head/plan/grant/expiry/remaining) and post-cell sanitized evidence checks (usage/ledger/model/digests/permissions). Cells 1–5 were all `status=accepted`, `runnerStatus=completed`, exit 0, check passed, `overallPassed=true`, known usage, parent model verified `openai-codex/gpt-6.3-astra`, all worker identities `opencode-go/deepseek-v4.1-flash` (never same-model), snapshot trees clean and equal to expected, candidate/post-check digests equal, `protocol.isolation=bwrap-workflow-v1`, `protocol.permissions.excludedTools=[subagent_resume]` and `timeoutMs=0`. After cell 5 the known cumulative committed usage was `2,719,729` of `3,000,000` tokens (`anyUnknownUsage=false`), leaving `280,271`, which is below the `350,000` per-cell reservation; per the reservation stop rule no cell 6 was started (it would fail `reservation-exceeds-soft-target`). No retry, resume, substitution, force or reordering occurred. Cells 6–9 remain unrun: `supplemental-feature-cache`/`vanilla`, then `supplemental-retry-bug`/`candidate`, `/vanilla`, `/current-warn`.

| # | Task / arm | Status / check | Wall ms | Known tokens (parent + workers) | Workers / tools | Result / diff evidence |
|---:|---|---|---:|---|---|---|
| 1 | `supplemental-audit-redaction` / `vanilla` | `accepted`, exit 0, check passed | 60047.62633 | 46,127 (46,127 + 0) | 0 / 16 | result SHA-256 `7428a2299cd46381ccd50be5d21cb96d0e118b28174824935e3b8f1a3c79bc2d` (19,687 B); diff `896148337d8ce19fb8fa1ff7283354cfb8277c1b1bf94cf48f0649447645262c` (6,502 B); digest `6757605d137212aa47d1f6c1d0681297ecb57336fa26e5eaf0462e7becc67fd8` |
| 2 | `supplemental-audit-redaction` / `current-warn` | `accepted`, exit 0, check passed | 778532.765698 | 1,244,163 (388,617 + 855,546) | 8 (1 explore, 6 coder, 1 security-reviewer) / 27 | result SHA-256 `535f2b26761a1626015f90dc8f12c6a682d96eb79f4cd63f32bf73156aa9bb57` (29,254 B); diff `be2eece47e0c30471bc516294cbb315f573b0082ff6633b2b6633a177e05e43d` (24,351 B); digest `b2a4428a0585e625b2a84c5ea95f709e67cee33b50f87fc48f05a18c838ec397` |
| 3 | `supplemental-audit-redaction` / `candidate` | `accepted`, exit 0, check passed | 483812.764554 | 566,269 (413,175 + 153,094) | 4 (3 security-reviewer, 1 coder) / 45 | result SHA-256 `fcb02ee01b242e98cadfad0b0b9e0e258f3aa757c2bd8463fa5a6591ae309a81` (24,809 B); diff `47313a62dc64ed9649ecb7865aa0d25b99ad03b7d908172e98f58e6e7f44dced` (7,617 B); digest `893ad0ac0182b5ee4e2b7a4cae4444bbcf5d63fa13831a33590fd3b37fc103ca` |
| 4 | `supplemental-feature-cache` / `current-warn` | `accepted`, exit 0, check passed | 331995.763512 | 618,412 (154,233 + 464,179) | 4 (1 explore, 2 coder, 1 security-reviewer; one additional pre-dispatch rejection) / 19 | result SHA-256 `595d22142abbb5ac314fa74bfc7595ea1cf11865e56fbab0d7cd7c8e4fbd0aaa` (33,519 B); diff `459802b4a0c44baa1cee0cfbf38b732bd40e649b9206882c9f8ca0bafcea80dd` (19,773 B); digest `e5cabf46b9c490e2a3efc9362d21c2dd4a378d11b882ba5b63dfd040f66b6c44` |
| 5 | `supplemental-feature-cache` / `candidate` | `accepted`, exit 0, check passed | 261855.632834 | 244,758 (146,453 + 98,305) | 1 reviewer / 18 | result SHA-256 `d50873e9d9b603069b2908909f933e7c96e37dc3e45904998ed42f0cae04df02` (30,010 B); diff `dadb067e9f8eeee038dccef64e240e2d37f79258241cb1b2484a0f68e71a5f52` (8,144 B); digest `aaf39ca31ddbb3a335d3ccae67ce19418b686038bf83c329d1f05842442d755e` |

- **Ledger and sanitized issues:** fresh ledger `tools/bench/results/.authorization/wave7-untimed-20270101.json` (authorization-anchored in the main checkout; SHA-256 `4df69f9bdedb74e61c6bc5edbab4c9e71dcf99ca771a4cc57ab24fe19dbb44e8`, 4,458 B) records 5 committed cells, `pending: null`, `usedCells` 5, `lastStop`/`terminalStop` null; no `budget-stop.json` or `model-stop.json` was written because collection stopped before attempting the next reservation. All 5 cells had consistent accounting (`total = parent + workers`; parent = fresh + cached + cache-write + output; worker total equals summed worker usage); `anyUnknownUsage=false`. Recorded non-fatal sanitized observations: cell 3 had `metrics.errors=1`, cell 4 had `metrics.errors=1` plus one subagent pre-dispatch rejection (`subagentErrors=1`), cell 5 had `metrics.errors=3`; all 5 checks still passed. No grader failures, timeouts, unknown usage, model mismatch, invalid evidence, protocol drift, retries, substitutions, force or resumes occurred. Result outputs are under `.worktrees/wave7-untimed-3486c1a/tools/bench/results/wave7-untimed-{vanilla,current-warn,candidate}/openai-codex%2Fgpt-6.3-astra/`; private launcher, prechecks, sanitized inspections and launcher logs are under `/tmp/wave7-untimed-live.WnDfSkg8/`; both retained privately for seven days with no raw session content, prompts or credentials published. [wave7-12](2026-12-30-wave-7-stabilization-and-measurement-12-confirm-pilot-scope.md) remains blocked, acceptance criteria remain open, and no efficiency/acceptance/review-readiness claim beyond the recorded checks is made. No commit or push.
